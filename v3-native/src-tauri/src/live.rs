//! Opt-in, local-only worker host. No fixture or credential state is linked here.
use crate::{boundary, custody, worker};
use serde_json::{json, Value};
use std::{
    fs::{self, File, OpenOptions},
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, TryLockError, atomic::{AtomicBool, Ordering}},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};


pub(crate) const MODE: &str = "live-local-v1";
const FAILED: &str = "Local live worker unavailable";
const STOPPED: &str = "Local live worker stopped";
const WORKER: &str = r"live-worker-dist\worker.mjs";
const MIN_NODE: u32 = 24;
/// Node 24 has no `--allow-net` option and refuses to start when given one.
const NET_GATED_NODE: u32 = 25;
type Reply = Result<Value, String>;

#[derive(Clone)]
pub(crate) struct Live(Arc<Inner>);
struct Inner {
    root: PathBuf,
    node: PathBuf,
    net_gated: bool,
    script: PathBuf,
    home: PathBuf,
    local: Option<PathBuf>,
    roaming: Option<PathBuf>,
    _tree: Vec<File>,
    _profile: File,
    /// Serializes refresh and other writes. Read-only calls do not take it.
    write: Mutex<()>,
    stopping: AtomicBool,
    gate: Mutex<Gate>,
    idle: Condvar,
    scheduler: Mutex<Option<JoinHandle<()>>>,
    state: Mutex<State>,
    wake: Condvar,
}
struct Gate {
    stopping: bool,
    inflight: usize,
}
struct State {
    interval: Duration,
    background: bool,
    last: Option<Instant>,
    active: Option<Arc<Flight>>,
    launch_pending: bool,
}
impl State {
    fn admit_startup(&mut self, output: &Value, now: Instant) {
        let settings = output.get("settings").unwrap_or(output);
        if self.last.is_none() {
            // Opt-in still waits for the cached snapshot before the first refresh.
            // The periodic timer stays armed either way.
            self.launch_pending = settings["refreshOnLaunch"] == true;
            self.last = Some(now);
        }
    }

    fn delay(&self, now: Instant) -> Duration {
        self.last.map_or(Duration::ZERO, |last| self.interval.saturating_sub(now.saturating_duration_since(last)))
    }
}

#[derive(Default)]
struct Flight {
    outcome: Mutex<Option<Reply>>,
    done: Condvar,
}

fn within(path: &Path, base: &Path) -> bool {
    let path = path.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    let base = base.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    path == base || path.strip_prefix(&base).is_some_and(|part| part.starts_with('\\'))
}

fn node_major(node: &Path) -> Option<u32> {
    let output = worker::base(node, node.parent()?).ok()?.arg("--version").output().ok()?;
    String::from_utf8(output.stdout).ok()?.trim().strip_prefix('v')?.split('.').next()?.parse().ok()
}

/// A Node shipped beside the executable wins, then the enrolled toolchain, then an installed one.
fn find_node(app: &Path, workspace: &Path) -> Option<(PathBuf, u32)> {
    let installed = std::env::var_os("ProgramFiles").map(|dir| PathBuf::from(dir).join("nodejs"));
    let search = std::env::var_os("PATH").unwrap_or_default();
    [app.to_path_buf(), workspace.join("toolchain")].into_iter()
        .chain(installed)
        .chain(std::env::split_paths(&search))
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("node.exe"))
        .filter(|node| node.is_file())
        .find_map(|node| node_major(&node).filter(|major| *major >= MIN_NODE).map(|major| (node, major)))
}

/// Session stores a refresh may read, each as narrow as its collector allows.
/// Kiro's sign-in database (`AppData\Local\kiro-cli`) must never be added here.
fn session_sources(home: &Path, local: Option<&Path>, roaming: Option<&Path>) -> Vec<PathBuf> {
    let mut sources: Vec<_> = [r".kiro\sessions", r".config\claude\projects", r".local\share\opencode", r".cline\data\tasks"]
        .map(|rel| home.join(rel)).into();
    sources.extend(local.map(|dir| dir.join("opencode")));
    let Some(roaming) = roaming else { return sources };
    sources.extend(["state.vscdb", "state.vscdb-wal", "state.vscdb-journal"]
        .map(|file| roaming.join(r"Cursor\User\globalStorage").join(file)));
    for editor in ["Code", "Code - Insiders", "VSCodium", "Cursor", "Windsurf"] {
        for extension in ["saoudrizwan.claude-dev", "rooveterinaryinc.roo-cline"] {
            sources.push(roaming.join(editor).join(r"User\globalStorage").join(extension).join("tasks"));
        }
    }
    sources
}

fn open_profile(root: &Path, home: &Path, local: Option<&Path>) -> Result<(Vec<File>, File), &'static str> {
    if !root.to_str().is_some_and(boundary::local_path) { return Err(FAILED); }
    let parent = root.parent().filter(|p| p.parent().is_some()).ok_or(FAILED)?;
    let protected = [".codex", ".gemini", ".t3", ".hermes", ".claude", ".kiro", ".cline", r".config\claude", r".local\share\opencode"]
        .into_iter()
        .map(|leaf| home.join(leaf))
        .chain(local.into_iter().flat_map(|dir| ["hermes", "ai-usage-hub", "ai_usage_hub", "kiro-cli", "opencode"].map(|leaf| dir.join(leaf))));
    for forbidden in protected {
        if within(root, &forbidden) || within(&forbidden, root) { return Err(FAILED); }
    }
    let _parents = custody::protect_tree(parent)?;
    match fs::create_dir(root) {
        Ok(()) => (),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => (),
        Err(_) => return Err(FAILED),
    }
    let tree = custody::protect_tree(root)?;
    let marker = root.join(".aiuh-live-v1");
    // Acquire an exclusive per-profile handle. Refuse to enroll nonempty state
    // belonging to another mode, a source agent, or a sealed assembly.
    let open = || OpenOptions::new().read(true).share_mode(0).custom_flags(0x0020_0000).open(&marker);
    let lease = match open() {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if fs::read_dir(root).map_err(|_| FAILED)?.next().is_some() { return Err(FAILED); }
            OpenOptions::new().write(true).create_new(true).share_mode(0).open(marker).map_err(|_| FAILED)?
        }
        Err(_) => return Err(FAILED),
    };
    let metadata = lease.metadata().map_err(|_| FAILED)?;
    if !metadata.is_file() || metadata.len() != 0 || metadata.file_attributes() & 0x400 != 0 { return Err(FAILED); }
    for item in fs::read_dir(root).map_err(|_| FAILED)? {
        let item = item.map_err(|_| FAILED)?;
        if item.file_name() == ".aiuh-live-v1" { continue; }
        let metadata = item.path().symlink_metadata().map_err(|_| FAILED)?;
        if metadata.file_attributes() & 0x400 != 0 { return Err(FAILED); }
        if metadata.is_file() { custody::ordinary_live_leaf(&item.path())?; }
        else if !metadata.is_dir() { return Err(FAILED); }
    }
    Ok((tree, lease))
}

fn writes(request: &Value) -> bool {
    match request.get("op").and_then(Value::as_str) {
        Some("refresh" | "refresh-pricing") => true,
        Some("settings") => request.get("input").is_some_and(|value| !value.is_null()),
        Some("fx") => request.get("refresh") == Some(&Value::Bool(true)),
        Some("ledger") => !matches!(request.get("action").and_then(Value::as_str), Some("read" | "valuation" | "accounts-list")),
        Some("snapshot" | "pricing" | "monitor" | "bootstrap") => false,
        _ => true,
    }
}

struct Inflight<'a>(&'a Live);
impl Drop for Inflight<'_> {
    fn drop(&mut self) { self.0.leave(); }
}

impl Live {
    pub(crate) fn open(root: PathBuf) -> Result<Self, &'static str> {
        let native = Path::new(env!("CARGO_MANIFEST_DIR")).parent().ok_or(FAILED)?;
        let workspace = native.ancestors().nth(2).ok_or(FAILED)?;
        let exe = std::env::current_exe().map_err(|_| FAILED)?;
        let app = exe.parent().ok_or(FAILED)?;
        let script = [app, native].map(|dir| dir.join(WORKER)).into_iter().find(|file| file.is_file()).ok_or(FAILED)?;
        let (node, major) = find_node(app, workspace).ok_or(FAILED)?;
        let home = std::env::var_os("USERPROFILE").map(PathBuf::from).ok_or(FAILED)?;
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
        let roaming = std::env::var_os("APPDATA").map(PathBuf::from);
        let (tree, profile) = open_profile(&root, &home, local.as_deref())?;
        Ok(Self(Arc::new(Inner {
            root, node, net_gated: major >= NET_GATED_NODE, script, home, local, roaming, _tree: tree, _profile: profile,
            write: Mutex::new(()), stopping: AtomicBool::new(false),
            gate: Mutex::new(Gate { stopping: false, inflight: 0 }), idle: Condvar::new(),
            scheduler: Mutex::new(None),
            state: Mutex::new(State { interval: Duration::from_secs(300), background: true, last: None, active: None, launch_pending: false }),
            wake: Condvar::new(),
        })))
    }

    pub(crate) fn webview(&self) -> Result<PathBuf, &'static str> {
        let parent = self.0.root.join("webview");
        for path in [&parent, &parent.join("main"), &parent.join("monitor")] {
            match fs::create_dir(path) {
                Ok(()) => (),
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => (),
                Err(_) => return Err(FAILED),
            }
            if !path.symlink_metadata().is_ok_and(|meta| meta.is_dir() && meta.file_attributes() & 0x400 == 0) {
                return Err(FAILED);
            }
        }
        Ok(parent)
    }

    pub(crate) fn call(&self, request: Value) -> Reply {
        self.call_checked(request, Instant::now() + Duration::from_secs(180), &|_| Ok(()))
    }

    pub(crate) fn call_checked(&self, request: Value, deadline: Instant, additional: custody::Check<'_>) -> Reply {
        let check = |phase| {
            if self.0.stopping.load(Ordering::Acquire) { return Err(STOPPED); }
            if Instant::now() >= deadline { return Err("Local live worker timed out"); }
            additional(phase)
        };
        self.enter()?;
        let _flight = Inflight(self);
        let _write = if writes(&request) {
            Some(loop {
                check("live-wait")?;
                match self.0.write.try_lock() {
                    Ok(slot) => break slot,
                    Err(TryLockError::WouldBlock) => thread::sleep(Duration::from_millis(10)),
                    Err(TryLockError::Poisoned(_)) => return Err(FAILED.into()),
                }
            })
        } else {
            None
        };
        let mut cmd = worker::base(&self.0.node, &self.0.root)?;
        cmd.args(["--permission", "--no-warnings"])
            .env("USERPROFILE", &self.0.home).env("HOME", &self.0.home)
            .env("TEMP", &self.0.root).env("TMP", &self.0.root);
        if let Some(local) = &self.0.local { cmd.env("LOCALAPPDATA", local); }
        if let Some(roaming) = &self.0.roaming { cmd.env("APPDATA", roaming); }
        if self.0.net_gated && (request["op"] == "refresh-pricing" || (request["op"] == "fx" && request["refresh"] == true)) {
            cmd.arg("--allow-net");
        }
        let mut reads = vec![self.0.root.clone(), self.0.script.clone()];
        if matches!(request["op"].as_str(), Some("refresh" | "monitor")) {
            for rel in [r".codex\sessions", r".codex\archived_sessions", r".claude\projects", r".gemini\antigravity\conversations", r".t3\userdata", ".hermes"] {
                reads.push(self.0.home.join(rel));
            }
            if let Some(local) = &self.0.local { reads.push(local.join("hermes")); }
        }
        if request["op"] == "refresh" {
            reads.extend(session_sources(&self.0.home, self.0.local.as_deref(), self.0.roaming.as_deref()));
        }
        for path in reads {
            cmd.arg(format!("--allow-fs-read={}", path.display()));
        }
        cmd.arg(format!("--allow-fs-write={}", self.0.root.display())).arg(&self.0.script).arg(&self.0.root);
        let input = serde_json::to_vec(&request).map_err(|_| FAILED)?;
        if input.len() > 64 * 1024 { return Err("Live request too large".into()); }
        let bytes = worker::exchange(cmd, input, 32 * 1024 * 1024, &check).map_err(|_| FAILED)?;
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| FAILED)?;
        if request["op"] == "settings" {
            self.configure(&value);
        } else if request["op"] == "bootstrap" {
            if let Some(settings) = value.get("settings") { self.configure(settings); }
        }
        if matches!(request["op"].as_str(), Some("snapshot" | "bootstrap")) { self.arm_launch(); }
        Ok(value)
    }

    fn enter(&self) -> Result<(), String> {
        let mut gate = self.0.gate.lock().map_err(|_| FAILED.to_string())?;
        if gate.stopping { return Err(STOPPED.to_string()); }
        gate.inflight += 1;
        Ok(())
    }

    fn leave(&self) {
        let Ok(mut gate) = self.0.gate.lock() else { return };
        gate.inflight = gate.inflight.saturating_sub(1);
        if gate.inflight == 0 { self.0.idle.notify_all(); }
    }

    fn arm_launch(&self) {
        let arm = {
            let Ok(mut state) = self.0.state.lock() else { return };
            if !state.launch_pending { return; }
            state.launch_pending = false;
            true
        };
        if !arm { return; }
        let live = self.clone();
        let _ = thread::Builder::new().name("aiuh-launch-refresh".into()).spawn(move || {
            let _ = live.request_refresh(false);
        });
    }

    fn configure(&self, output: &Value) {
        let settings = output.get("settings").unwrap_or(output);
        if let (Some(minutes @ (5 | 15 | 30 | 60)), Some(background)) = (settings["refreshIntervalMinutes"].as_u64(), settings["runInBackground"].as_bool()) {
            if let Ok(mut state) = self.0.state.lock() {
                state.interval = Duration::from_secs(minutes * 60);
                state.background = background;
                self.0.wake.notify_all();
            }
        }
    }

    pub(crate) fn background(&self) -> bool {
        self.0.state.lock().is_ok_and(|s| s.background)
    }

    pub(crate) fn identity(&self) -> Value {
        json!({"buildId":MODE,"mode":MODE,"dataDir":self.0.root,"databasePath":self.0.root.join("usage.db")})
    }

    pub(crate) fn refresh(&self) -> Reply { self.request_refresh(false) }

    fn request_refresh(&self, if_due: bool) -> Reply {
        let (flight, owner) = {
            let mut state = self.0.state.lock().map_err(|_| FAILED)?;
            if self.0.stopping.load(Ordering::Acquire) { return Err(STOPPED.into()); }
            if let Some(flight) = &state.active { (flight.clone(), false) }
            else {
                // A manual refresh may have completed after the timer woke.
                // Recheck eligibility while claiming the single shared flight.
                if if_due && !state.delay(Instant::now()).is_zero() { return Ok(Value::Null); }
                let flight = Arc::new(Flight::default());
                state.active = Some(flight.clone());
                (flight, true)
            }
        };
        if !owner {
            let result = flight.outcome.lock().map_err(|_| FAILED)?;
            return flight.done.wait_while(result, |r| r.is_none()).map_err(|_| FAILED)?.clone().ok_or(FAILED)?;
        }
        let reply = self.call(json!({"op":"refresh"}));
        {
            let mut state = self.0.state.lock().map_err(|_| FAILED)?;
            *flight.outcome.lock().map_err(|_| FAILED)? = Some(reply.clone());
            flight.done.notify_all();
            state.last = Some(Instant::now());
            state.active = None;
            self.0.wake.notify_all();
        }
        reply
    }

    pub(crate) fn start(&self) -> std::io::Result<Value> {
        let settings = self.call(json!({"op":"settings"})).unwrap_or(Value::Null);
        if let Ok(mut state) = self.0.state.lock() {
            state.admit_startup(&settings, Instant::now());
        }
        let live = self.clone();
        *self.0.scheduler.lock().map_err(|_| std::io::Error::other(FAILED))? = Some(thread::Builder::new().name("aiuh-live-scheduler".into()).spawn(move || {
            loop {
                let Ok(state) = live.0.state.lock() else { break };
                if live.0.stopping.load(Ordering::Acquire) { break; }
                let delay = state.delay(Instant::now());
                if !delay.is_zero() {
                    if live.0.wake.wait_timeout(state, delay).is_err() { break; }
                    continue;
                }
                drop(state);
                let _ = live.request_refresh(true);
            }
        })?);
        Ok(settings)
    }

    pub(crate) fn shutdown(&self) -> bool {
        // Change the wait predicate under its mutex to avoid a missed wakeup.
        let Ok(state) = self.0.state.lock() else { return false };
        self.0.stopping.store(true, Ordering::Release);
        if self.0.gate.lock().map(|mut gate| gate.stopping = true).is_err() { return false; }
        self.0.wake.notify_all();
        drop(state);
        let scheduler = match self.0.scheduler.lock() {
            Ok(mut slot) => slot.take(),
            Err(_) => return false,
        };
        if scheduler.is_some_and(|h| h.join().is_err()) { return false; }
        let Ok(mut gate) = self.0.gate.lock() else { return false };
        while gate.inflight > 0 {
            let Ok(next) = self.0.idle.wait(gate) else { return false };
            gate = next;
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_requires_an_empty_directory_and_holds_exclusive_lease() {
        let sandbox = std::env::temp_dir().join(format!("aiuh-live-lease-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir(&sandbox).unwrap();
        let nonempty = sandbox.join("nonempty");
        fs::create_dir(&nonempty).unwrap();
        fs::write(nonempty.join("sentinel"), b"unrelated state").unwrap();
        let home = sandbox.join("home");
        assert!(open_profile(&nonempty, &home, None).is_err());
        assert!(!nonempty.join(".aiuh-live-v1").exists());

        let profile = sandbox.join("profile");
        let first = open_profile(&profile, &home, None).unwrap();
        assert!(open_profile(&profile, &home, None).is_err());
        drop(first);
        let second = open_profile(&profile, &home, None).unwrap();
        drop(second);

        // A previously enrolled profile must not grant SQLite write access
        // to another database through a pre-existing hardlink.
        let source = nonempty.join("sentinel");
        fs::hard_link(&source, profile.join("usage.db")).unwrap();
        assert!(open_profile(&profile, &home, None).is_err());
        assert_eq!(fs::read(source).unwrap(), b"unrelated state");
        fs::remove_dir_all(sandbox).unwrap();
    }

    #[test]
    fn profile_never_creates_state_inside_an_agent_source_tree() {
        let sandbox = std::env::temp_dir().join(format!("aiuh-prod-exclusion-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let home = sandbox.join("operator");
        let source = home.join(r".codex\sessions");
        fs::create_dir_all(&source).unwrap();
        let requested = source.join("fresh-profile");
        let refused = open_profile(&requested, &home, None).is_err();
        let untouched = !requested.exists();
        fs::remove_dir_all(&sandbox).unwrap();
        assert!(refused && untouched, "must refuse before creating a directory");
    }

    #[test]
    fn refresh_on_launch_uses_persisted_opt_out_without_disabling_the_timer() {
        let mut state = State { interval: Duration::from_secs(300), background: true, last: None, active: None, launch_pending: false };
        let now = Instant::now();
        let envelope = json!({"settings":{"refreshOnLaunch":false}});
        state.admit_startup(&envelope, now);
        assert!(!state.launch_pending);
        assert_eq!(state.delay(now), Duration::from_secs(300));
        assert_eq!(state.delay(now+Duration::from_secs(299)),Duration::from_secs(1));
        assert_eq!(state.delay(now+Duration::from_secs(300)),Duration::ZERO);
        let mut enabled = State { last:None, launch_pending:false, ..state };
        enabled.admit_startup(&json!({"settings":{"refreshOnLaunch":true}}), now);
        assert!(enabled.launch_pending);
        assert_eq!(enabled.delay(now),Duration::from_secs(300));
    }

    #[test]
    fn session_grants_cover_each_tool_without_reaching_credential_stores() {
        let (home, local, roaming) = (Path::new(r"C:\u"), Path::new(r"C:\u\AppData\Local"), Path::new(r"C:\u\AppData\Roaming"));
        let sources = session_sources(home, Some(local), Some(roaming));
        let granted = |path: &str| sources.iter().any(|source| within(Path::new(path), source));
        for path in [r"C:\u\.kiro\sessions\ws\sess_1\messages.jsonl", r"C:\u\.config\claude\projects\p\s.jsonl",
                     r"C:\u\.local\share\opencode\opencode.db", r"C:\u\AppData\Roaming\Cursor\User\globalStorage\state.vscdb",
                     r"C:\u\AppData\Roaming\Code\User\globalStorage\saoudrizwan.claude-dev\tasks\1\ui_messages.json"] {
            assert!(granted(path), "{path}");
        }
        for path in [r"C:\u\AppData\Local\kiro-cli\data.sqlite3", r"C:\u\.kiro\settings\cli.json", r"C:\u\.kiro\identities\x",
                     r"C:\u\.claude\.credentials.json", r"C:\u\.cline\data\secrets.json", r"C:\u\AppData\Roaming\Code\User\globalStorage\state.vscdb"] {
            assert!(!granted(path), "{path}");
        }
    }

    #[test]
    fn node_lookup_prefers_a_bundled_runtime_and_skips_unusable_files() {
        let sandbox = std::env::temp_dir().join(format!("aiuh-node-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let (app, workspace) = (sandbox.join("app"), sandbox.join("workspace"));
        fs::create_dir_all(&app).unwrap();
        fs::create_dir_all(workspace.join("toolchain")).unwrap();
        fs::copy(env!("HUB_M0_TEST_NODE"), workspace.join(r"toolchain\node.exe")).unwrap();
        fs::write(app.join("node.exe"), b"not an executable").unwrap();
        let fallback = find_node(&app, &workspace).unwrap();
        fs::copy(env!("HUB_M0_TEST_NODE"), app.join("node.exe")).unwrap();
        let bundled = find_node(&app, &workspace).unwrap();
        fs::remove_dir_all(&sandbox).unwrap();
        assert_eq!(fallback.0, workspace.join(r"toolchain\node.exe"));
        assert_eq!(bundled.0, app.join("node.exe"));
        assert!(bundled.1 >= MIN_NODE);
    }

    fn disposable_live() -> (PathBuf, Live) {
        let root = std::env::temp_dir().join(format!("aiuh-cold-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir(&root).unwrap();
        let live = Live::open(root.clone()).unwrap_or_else(|err| panic!("open {}: {err}", root.display()));
        (root, live)
    }

    #[test]
    fn readonly_snapshot_runs_while_a_refresh_holds_the_write_lock() {
        let (root, live) = disposable_live();
        let guard = live.0.write.lock().unwrap();
        let blocked = live.clone();
        let done = Arc::new(AtomicBool::new(false));
        let flag = done.clone();
        let refresh = thread::spawn(move || {
            let reply = blocked.call(json!({"op":"refresh"}));
            flag.store(true, Ordering::Release);
            reply
        });
        thread::sleep(Duration::from_millis(300));
        assert!(!done.load(Ordering::Acquire), "refresh must wait on the write lock");
        let started = Instant::now();
        let snapshot = live.call(json!({"op":"snapshot","rolling24h":true}));
        assert!(started.elapsed() < Duration::from_secs(20), "snapshot waited on the write lock");
        assert!(snapshot.is_ok(), "{snapshot:?}");
        assert!(!done.load(Ordering::Acquire), "snapshot must not release the write lock");
        assert!(live.shutdown(), "shutdown should cancel the blocked refresh");
        let reply = refresh.join().unwrap();
        assert!(reply.is_err(), "{reply:?}");
        drop(guard);
        drop(live);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn shutdown_drains_concurrent_readonly_workers() {
        let (root, live) = disposable_live();
        let mut workers = Vec::new();
        for _ in 0..3 {
            let worker = live.clone();
            workers.push(thread::spawn(move || worker.call(json!({"op":"snapshot","rolling24h":true}))));
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        while live.0.gate.lock().map(|gate| gate.inflight).unwrap_or(0) == 0 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        assert!(live.0.gate.lock().unwrap().inflight > 0, "readers never became concurrent");
        assert!(live.shutdown());
        assert_eq!(live.0.gate.lock().unwrap().inflight, 0);
        for worker in workers { let _ = worker.join().unwrap(); }
        let refused = live.call(json!({"op":"snapshot","rolling24h":true}));
        let message = refused.as_ref().err().map(String::as_str).unwrap_or("");
        assert!(message.contains("stopped"), "{refused:?}");
        drop(live);
        fs::remove_dir_all(root).unwrap();
    }
}
