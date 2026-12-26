//! Bounded child I/O shared by the pinned monitor and opt-in live backend.
#[path="monitor_lifecycle.rs"]
pub(crate) mod lifecycle;
#[path="monitor_completion.rs"]
mod completion;
use crate::custody::{self, Check, Release};
use lifecycle::Run;
use serde_json::Value;
use std::{io::{Read,Write}, os::windows::process::CommandExt, path::Path, process::{Child, Command, Stdio}, time::Duration};

const MAX_OUTPUT: u64 = 128 * 1024;
const FAILED: &str = "Fixture monitor worker unavailable";
pub(crate) const TIMEOUT: Duration = Duration::from_secs(8);

pub(crate) fn unavailable_monitor(run: &Run) -> Result<Value, &'static str> {
    run.check("native-no-live-input")?;
    Ok(serde_json::json!({"checkedAt": completion::wall_iso()?, "sources": []}))
}

struct ChildGuard(Child);
impl Drop for ChildGuard {
    fn drop(&mut self) {
        if matches!(self.0.try_wait(), Ok(Some(_))) { return; }
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

// Blocking pipe I/O stays off the deadline supervisor thread. No descendant or
// inherited input pipe in the pinned worker. Reap first on *all* exits, then
// join both pumps: failure/timeout never publishes or releases a busy slot early.
pub(crate) fn exchange(mut command: Command, input: Vec<u8>, limit: u64, check: Check<'_>) -> Result<Vec<u8>, &'static str> {
    check("before-spawn")?;
    command.stdin(Stdio::piped());
    let mut child = ChildGuard(command.spawn().map_err(|_| FAILED)?);
    check("after-spawn")?;
    let mut stdin = child.0.stdin.take().ok_or(FAILED)?;
    let stdout = child.0.stdout.take().ok_or(FAILED)?;
    std::thread::scope(|scope| {
        // Put the child in this scope so unwinding kills it before scoped joins.
        let mut child=child;
        let writer=std::thread::Builder::new().spawn_scoped(scope,move || stdin.write_all(&input).map_err(|_| FAILED)).map_err(|_| FAILED)?;
        let reader=std::thread::Builder::new().spawn_scoped(scope,move || {
            let mut buf=Vec::new(); stdout.take(limit+1).read_to_end(&mut buf).map_err(|_|FAILED)?;
            if buf.len() as u64 > limit {Err("Fixture worker output limit exceeded")} else {Ok(buf)}
        }).map_err(|_| FAILED)?;
        let result=(|| {
            let (mut writer,mut reader)=(Some(writer),Some(reader)); let mut bytes=None;
            loop {
                check("child-io")?;
                if reader.as_ref().is_some_and(|h|h.is_finished()) {bytes=Some(reader.take().unwrap().join().map_err(|_|FAILED)??);}
                if writer.as_ref().is_some_and(|h|h.is_finished()) {writer.take().unwrap().join().map_err(|_|FAILED)??;}
                if let Some(status)=child.0.try_wait().map_err(|_|FAILED)? {
                    if !status.success() {return Err(FAILED);}
                    if writer.is_none() && bytes.is_some() {check("child-exit")?; return Ok(bytes.take().unwrap());}
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        })();
        drop(child); result
    }).and_then(|out|{ check("post-cleanup")?; Ok(out) })
}

#[cfg(test)]
fn bounded_output(command:Command,limit_time:Duration,limit:u64,cancelled:impl Fn()->bool)->Result<Vec<u8>,&'static str>{
    let run=Run::new(std::time::Instant::now()+limit_time);
    exchange(command,vec![],limit,&|phase| if cancelled(){Err(lifecycle::CANCELLED)}else{run.check(phase)})
}
pub(crate) fn base(runtime: &Path, cwd: &Path) -> Result<Command, &'static str> {
    let mut command = Command::new(runtime);
    command.current_dir(cwd).env_clear().env("SystemRoot", custody::system_root()?)
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null())
        .creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    Ok(command)
}

// Only the checked script and its imported dependency receive filesystem grants.
// The command line is independent of the number/length of fixture filenames.
fn monitor_command(runtime:&Path, script:&Path, dependency:&Path)->Result<Command,&'static str>{
    let mut cmd=base(runtime,script.parent().ok_or(FAILED)?)?;
    cmd.args(["--permission","--no-warnings"]);
    for path in [script,dependency] {cmd.arg(format!("--allow-fs-read={}",path.display()));}
    cmd.arg(script).arg("--m0-pinned-stdin-v1"); Ok(cmd)
}

pub(crate) fn monitor(release:&Release, run:&Run, observe:impl Fn(&str))->Result<Value,&'static str> {
    sample_checked(release,&|phase| { run.check(phase)?; observe(phase); run.check(phase) })
}
pub(crate) fn sample_checked(release:&Release, check: Check<'_>)->Result<Value,&'static str>{
    let value=sample_with_pins(release,check)?;
    check("locks-released")?; Ok(value)
}
fn sample_with_pins(release:&Release,check:Check<'_>)->Result<Value,&'static str>{
    check("start")?;
    let (runtime,_runtime_pin)=release.resource_checked("runtime/node.exe",check)?;
    let (script,_script_pin)=release.resource_checked("workers/live-monitor.mjs",check)?;
    let (dep,_dep_pin)=release.resource_checked("workers/hermes-stream-reader.mjs",check)?;
    let (records,_telemetry_pins)=release.telemetry_input(check)?;
    check("encode")?;
    let input=serde_json::to_vec(&records).map_err(|_| FAILED)?;
    if input.len()>8*1024*1024 {return Err(FAILED)}
    let cmd=monitor_command(&runtime,&script,&dep)?;
    let earliest=completion::wall_iso()?;
    let bytes=exchange(cmd,input,MAX_OUTPUT,check)?;
    check("decode")?;
    let value:Value=serde_json::from_slice(&bytes).map_err(|_|FAILED)?;
    completion::validate(&records,&value,&earliest,check)?;
    check("completed")?;
    Ok(value)
}
#[cfg(test)]
mod tests {
    use super::*;
    // The candidate build driver passes the exact same Node image used in packaging.
    fn probe(js: &str) -> Command {
        let runtime = Path::new(env!("HUB_M0_TEST_NODE"));
        let mut c = base(runtime, runtime.parent().unwrap()).unwrap();
        c.args(["--permission", "--no-warnings", "-e", js]);
        c
    }
    #[test]
    fn output_exit_timeout_and_cancel_have_limits() {
        assert_eq!(bounded_output(probe("process.stdout.write('ok')"), TIMEOUT, 16, || false).unwrap(), b"ok");
        assert_eq!(bounded_output(probe("process.stdout.write('x'.repeat(4096))"), TIMEOUT, 16, || false).unwrap_err(), "Fixture worker output limit exceeded");
        assert_eq!(bounded_output(probe("process.exit(2)"), TIMEOUT, 16, || false).unwrap_err(), FAILED);
        assert_eq!(bounded_output(probe("setInterval(()=>{},1000)"), Duration::from_millis(200), 16, || false).unwrap_err(), "Fixture monitor worker timed out");
        assert_eq!(bounded_output(probe("setInterval(()=>{},1000)"), TIMEOUT, 16, || true).unwrap_err(), "Fixture monitor worker cancelled");
    }
    #[test]
    fn r3_pre_cancel_refuses_before_even_a_failed_spawn() {
        let cmd = Command::new(std::env::temp_dir().join("absent-r3-synthetic-program.exe"));
        assert_eq!(bounded_output(cmd, TIMEOUT, 16, || true).unwrap_err(), "Fixture monitor worker cancelled");
    }

    #[test]
    fn r3_blocked_pipe_writer_does_not_prevent_timeout_and_next_run() {
        let run=Run::new(std::time::Instant::now()+Duration::from_millis(300));
        let result=exchange(probe("setInterval(()=>{},1000)"),vec![0;1024*1024],16,&|p|run.check(p));
        assert_eq!(result.unwrap_err(),lifecycle::EXPIRED);
        assert_eq!(bounded_output(probe("process.stdout.write('next')"),TIMEOUT,16,||false).unwrap(),b"next");
    }
    #[test]
    fn minimal_worker_env_and_permission_denials() {
        let js = "const a=require('node:assert/strict');a.deepEqual(Object.keys(process.env).map(k=>k.toLowerCase()),['systemroot']);a.equal(process.permission.has('net'),false);a.equal(process.permission.has('child'),false);a.equal(process.permission.has('fs.write'),false);const socket=require('node:net').connect({host:'127.0.0.1',port:9});socket.once('connect',()=>process.exit(3));socket.once('error',e=>{a.equal(e.code,'ERR_ACCESS_DENIED');process.stdout.write('ok')})";
        assert_eq!(bounded_output(probe(js), TIMEOUT, 16, || false).unwrap(), b"ok");
    }
}
