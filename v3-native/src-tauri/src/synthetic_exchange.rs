//! One-shot transport and Windows containment for a pinned synthetic worker.
use std::{
    ffi::c_void,
    io::{Read, Write},
    os::windows::{io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle}, process::CommandExt},
    process::{Child, Command, ExitStatus, Stdio},
    ptr::null,
    thread,
    time::{Duration, Instant},
};

const MAX_INPUT: usize = 8 * 1024 * 1024;
const MAX_OUTPUT: usize = 128 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ExchangeError {
    Unavailable,
    InvalidReply,
    InputTooLarge,
    OutputTooLarge,
    Cancelled,
    Deadline,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ExchangeEvent {
    Started(u32),
    Exited,
    Drained,
}

struct ChildGuard {
    child: Child,
    status: Option<ExitStatus>,
    job: Option<OwnedHandle>,
}

impl ChildGuard {
    fn spawn(mut command: Command) -> Result<Self, ExchangeError> {
        let job = single_process_job()?;
        let child = command.creation_flags(0x0800_0004) // CREATE_NO_WINDOW | CREATE_SUSPENDED
            .spawn().map_err(|_| ExchangeError::Unavailable)?;
        let guard = Self { child, status: None, job: Some(job) };
        let process = guard.child.as_raw_handle();
        if unsafe { AssignProcessToJobObject(guard.job.as_ref().unwrap().as_raw_handle(), process) } == 0 {
            // Never resume an uncontained child (including under an incompatible host Job).
            return Err(ExchangeError::Unavailable);
        }
        resume_initial_thread(guard.child.id())?;
        Ok(guard)
    }

    fn try_wait(&mut self) -> Result<Option<ExitStatus>, ExchangeError> {
        if self.status.is_none() {
            self.status = self.child.try_wait().map_err(|_| ExchangeError::Unavailable)?;
        }
        Ok(self.status)
    }

    fn reap(&mut self) -> Result<(), ExchangeError> {
        if !matches!(self.try_wait(), Ok(Some(_))) {
            // Explicit kill also handles assignment refusal; closing an assigned
            // Job provides an independent kill guarantee before waiting.
            let _ = self.child.kill();
            drop(self.job.take());
            self.status = Some(self.child.wait().map_err(|_| ExchangeError::Unavailable)?);
        }
        Ok(())
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.reap();
    }
}

#[repr(C)] // JOBOBJECT_BASIC_LIMIT_INFORMATION
#[derive(Default)]
struct BasicLimits {
    process_time: i64,
    job_time: i64,
    flags: u32,
    working_set_min: usize,
    working_set_max: usize,
    active_processes: u32,
    affinity: usize,
    priority: u32,
    scheduling_class: u32,
}

#[repr(C)] // JOBOBJECT_EXTENDED_LIMIT_INFORMATION
#[derive(Default)]
struct ExtendedLimits {
    basic: BasicLimits,
    io_counters: [u64; 6],
    memory_limits_and_peaks: [usize; 4],
}

#[repr(C)] // THREADENTRY32
#[derive(Default)]
struct ThreadEntry {
    size: u32,
    usage: u32,
    thread: u32,
    process: u32,
    base_priority: i32,
    delta_priority: i32,
    flags: u32,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateJobObjectW(attributes: *const c_void, name: *const u16) -> RawHandle;
    fn SetInformationJobObject(job: RawHandle, class: i32, data: *const c_void, size: u32) -> i32;
    fn AssignProcessToJobObject(job: RawHandle, process: RawHandle) -> i32;
    fn CreateToolhelp32Snapshot(flags: u32, process: u32) -> RawHandle;
    fn Thread32First(snapshot: RawHandle, entry: *mut ThreadEntry) -> i32;
    fn Thread32Next(snapshot: RawHandle, entry: *mut ThreadEntry) -> i32;
    fn OpenThread(access: u32, inherit: i32, thread: u32) -> RawHandle;
    fn GetProcessIdOfThread(thread: RawHandle) -> u32;
    fn ResumeThread(thread: RawHandle) -> u32;
}

fn checked_handle(raw: RawHandle) -> Result<OwnedHandle, ExchangeError> {
    if raw.is_null() || raw as isize == -1 {
        return Err(ExchangeError::Unavailable);
    }
    Ok(unsafe { OwnedHandle::from_raw_handle(raw) })
}

fn single_process_job() -> Result<OwnedHandle, ExchangeError> {
    // Anonymous and non-inheritable; never allow breakaway.
    let job = checked_handle(unsafe { CreateJobObjectW(null(), null()) })?;
    let limits = ExtendedLimits {
        basic: BasicLimits {
            flags: 0x2008, // KILL_ON_JOB_CLOSE | ACTIVE_PROCESS_LIMIT
            active_processes: 1,
            ..BasicLimits::default()
        },
        ..ExtendedLimits::default()
    };
    if unsafe { SetInformationJobObject(job.as_raw_handle(), 9, (&limits as *const ExtendedLimits).cast(),
        size_of::<ExtendedLimits>() as u32) } == 0 { // JobObjectExtendedLimitInformation
        return Err(ExchangeError::Unavailable);
    }
    Ok(job)
}

fn resume_initial_thread(process: u32) -> Result<(), ExchangeError> {
    // std::process closes the primary thread handle internally. With the
    // process suspended (and its handle held), locate its sole initial thread.
    let snapshot = checked_handle(unsafe { CreateToolhelp32Snapshot(4, 0) })?; // TH32CS_SNAPTHREAD
    let mut entry = ThreadEntry { size: size_of::<ThreadEntry>() as u32, ..ThreadEntry::default() };
    if unsafe { Thread32First(snapshot.as_raw_handle(), &mut entry) } == 0 {
        return Err(ExchangeError::Unavailable);
    }
    let mut initial = None;
    loop {
        if entry.size < 16 { // Must include th32OwnerProcessID.
            return Err(ExchangeError::Unavailable);
        }
        if entry.process == process && initial.replace(entry.thread).is_some() {
            return Err(ExchangeError::Unavailable);
        }
        entry.size = size_of::<ThreadEntry>() as u32;
        if unsafe { Thread32Next(snapshot.as_raw_handle(), &mut entry) } == 0 {
            if std::io::Error::last_os_error().raw_os_error() != Some(18) { // ERROR_NO_MORE_FILES
                return Err(ExchangeError::Unavailable);
            }
            break;
        }
    }
    let thread = checked_handle(unsafe { OpenThread(0x0802, 0, initial.ok_or(ExchangeError::Unavailable)?) })?;
    // THREAD_QUERY_LIMITED_INFORMATION | THREAD_SUSPEND_RESUME
    if unsafe { GetProcessIdOfThread(thread.as_raw_handle()) } != process
        || unsafe { ResumeThread(thread.as_raw_handle()) } != 1 {
        return Err(ExchangeError::Unavailable);
    }
    Ok(())
}

/// Run a pinned, single-process synthetic worker off the UI thread. Callers own
/// executable/argument admission and any external sandboxing. The worker is
/// bound to a single-process Job before executing. This replaces all three
/// stdio settings and Windows creation flags, not arguments, environment or cwd.
///
/// Input (max 8 MiB) is sent verbatim, then stdin closes. Stdout must reach EOF
/// (max 128 KiB), stdin delivery must complete, and the child must exit zero.
/// Only after reaping the child and joining both pumps is `decode` called; it
/// must be a bounded, side-effect-free validator for exactly one complete reply.
///
/// `cancelled` must be nonblocking and stay true once cancelled. The monotonic
/// deadline controls acceptance and initiates cleanup, not an upper bound on
/// OS spawn/termination or thread joins. Keep the caller's lifecycle ticket
/// through this call and recheck it at the caller's own publication boundary.
pub(crate) fn exchange<T>(
    command: Command,
    input: &[u8],
    cancelled: impl Fn() -> bool,
    deadline: Instant,
    decode: impl FnOnce(&[u8]) -> Option<T>,
) -> Result<T, ExchangeError> {
    exchange_bounded(command,input,MAX_INPUT,MAX_OUTPUT,cancelled,deadline,decode)
}

// Selected production-protocol caps can differ from the generic legacy probe;
// the caller may only choose limits within the hard ceilings here.
pub(crate) fn exchange_bounded<T>(
    command: Command,
    input: &[u8],
    input_cap: usize,
    output_cap: usize,
    cancelled: impl Fn() -> bool,
    deadline: Instant,
    decode: impl FnOnce(&[u8]) -> Option<T>,
) -> Result<T, ExchangeError> {
    exchange_observed(command, input, input_cap, output_cap, cancelled, deadline, |_| {}, decode)
}

/// Observer runs on the blocking transport owner, never on a pipe pump. It
/// must not block waiting for shutdown or panic. Exited means a confirmed wait;
/// Drained means both pumps have terminated, including on cancellation/error.
pub(crate) fn exchange_observed<T>(
    mut command: Command,
    input: &[u8],
    input_cap: usize,
    output_cap: usize,
    cancelled: impl Fn() -> bool,
    deadline: Instant,
    observe: impl Fn(ExchangeEvent),
    decode: impl FnOnce(&[u8]) -> Option<T>,
) -> Result<T, ExchangeError> {
    use ExchangeError::Unavailable;
    if input_cap > MAX_INPUT || output_cap > 272 * 1024 {return Err(Unavailable);}
    let check = || {
        if cancelled() {
            Err(ExchangeError::Cancelled)
        } else if Instant::now() >= deadline {
            Err(ExchangeError::Deadline)
        } else {
            Ok(())
        }
    };
    check()?;
    if input.len() > input_cap {
        return Err(ExchangeError::InputTooLarge);
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut exited = false;
    let result = thread::scope(|scope| {
        check()?;
        // Guard drops before the scope joins, including on partial setup failure.
        let mut process = ChildGuard::spawn(command)?;
        observe(ExchangeEvent::Started(process.child.id()));
        let result = (|| {
            check()?;
            let mut stdin = process.child.stdin.take().ok_or(Unavailable)?;
            let stdout = process.child.stdout.take().ok_or(Unavailable)?;
            let mut writer = Some(
                thread::Builder::new()
                    .spawn_scoped(scope, move || stdin.write_all(input).map_err(|_| Unavailable))
                    .map_err(|_| Unavailable)?,
            );
            let mut reader = Some(
                thread::Builder::new()
                    .spawn_scoped(scope, move || {
                        let mut bytes = Vec::new();
                        stdout
                            .take((output_cap + 1) as u64)
                            .read_to_end(&mut bytes)
                            .map_err(|_| Unavailable)?;
                        if bytes.len() > output_cap {
                            return Err(ExchangeError::OutputTooLarge);
                        }
                        Ok(bytes)
                    })
                    .map_err(|_| Unavailable)?,
            );
            let mut bytes = None;
            loop {
                check()?;
                if writer.as_ref().is_some_and(|pump| pump.is_finished()) {
                    writer.take().unwrap().join().map_err(|_| Unavailable)??;
                }
                if reader.as_ref().is_some_and(|pump| pump.is_finished()) {
                    bytes = Some(reader.take().unwrap().join().map_err(|_| Unavailable)??);
                }
                if let Some(status) = process.try_wait()? {
                    if !status.success() {
                        return Err(Unavailable);
                    }
                    if writer.is_none() {
                        if let Some(bytes) = bytes.take() {
                            return Ok(bytes);
                        }
                    }
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                thread::sleep(Duration::from_millis(5).min(remaining));
            }
        })();
        process.reap()?;
        exited = true;
        observe(ExchangeEvent::Exited);
        result
    });
    if exited { observe(ExchangeEvent::Drained); }
    let bytes = result?;
    check()?;
    if bytes.is_empty() {
        return Err(ExchangeError::InvalidReply);
    }
    let decoded = decode(&bytes);
    check()?;
    decoded.ok_or(ExchangeError::InvalidReply)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(script: &str) -> Command {
        let mut command = Command::new(env!("HUB_M0_TEST_NODE"));
        command.env_clear()
            .env("SystemRoot", crate::custody::system_root().unwrap())
            .args(["-e", script]);
        command
    }

    #[test]
    fn worker_cannot_start_a_descendant() {
        // No Node permission model: this measures the OS Job, independently.
        let script = "const r=require('node:child_process').spawnSync(process.execPath,['-e','process.exit(0)']);process.stdout.write(r.error ? 'blocked' : 'launched');";
        let reply = exchange(node(script), b"", || false, Instant::now()+Duration::from_secs(10),
            |bytes| String::from_utf8(bytes.to_vec()).ok());
        assert_eq!(reply, Ok("blocked".into()));
    }

    #[test]
    fn job_close_terminates_the_child_and_exit_status_is_cached() {
        let mut child = ChildGuard::spawn(node("setInterval(()=>{},1000)")).unwrap();
        assert_eq!(child.try_wait(), Ok(None));
        drop(child.job.take());
        let deadline = Instant::now() + Duration::from_secs(5);
        let first_exit = loop {
            if let Some(status) = child.try_wait().unwrap() { break status; }
            assert!(Instant::now() < deadline, "Job close failed to terminate child");
            thread::sleep(Duration::from_millis(5));
        };
        assert_eq!(child.status, Some(first_exit));
        assert_eq!(child.try_wait(), Ok(Some(first_exit)));
    }

    #[test]
    fn blocked_pipes_drain_after_cancellation_before_transport_returns() {
        use std::cell::{Cell, RefCell};
        let started = Cell::new(None);
        let events = RefCell::new(Vec::new());
        let result = exchange_observed(
            node("setInterval(()=>{},1000)"), &vec![0; MAX_INPUT], MAX_INPUT, MAX_OUTPUT,
            || started.get().is_some_and(|at: Instant| at.elapsed() >= Duration::from_millis(300)),
            Instant::now() + Duration::from_secs(10),
            |event| {
                if let ExchangeEvent::Started(_) = event { started.set(Some(Instant::now())); }
                events.borrow_mut().push(event);
            },
            |_| -> Option<()> { panic!("cancelled worker must not decode") },
        );
        assert_eq!(result, Err(ExchangeError::Cancelled));
        assert!(matches!(events.into_inner().as_slice(),
            [ExchangeEvent::Started(_), ExchangeEvent::Exited, ExchangeEvent::Drained]));
    }
}
