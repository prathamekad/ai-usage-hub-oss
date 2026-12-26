// Supervises the existing synthetic pipeline. The sealed fixture shell does not
// call this. Account secrets stay in Credential Manager and never enter the child.
use crate::credential_store::{delete_account, get_account, put_account};
use crate::refresh_service::{Completion, PublishOutcome, Publisher, Request, Service, Settings, Trigger};
use serde_json::{json, Value};
use std::{io::{BufRead, BufReader, Write}, path::{Path, PathBuf}, process::{Child, ChildStdin, Command, Stdio}, time::{Duration, Instant}};
const REFUSED: &str = "Synthetic host refused";
struct Count(u64);
impl Publisher for Count {
    type Snapshot = ();
    fn generation(&mut self) -> Result<u64, ()> { Ok(self.0) }
    fn publish(&mut self, expected: u64, _: ()) -> PublishOutcome {
        if expected != self.0 { return PublishOutcome::RolledBack; }
        self.0 += 1;
        PublishOutcome::Committed
    }
}
pub struct NativeHost {
    home: PathBuf,
    child: Child,
    input: ChildStdin,
    output: BufReader<std::process::ChildStdout>,
    service: Service<Count>,
    started: Instant,
}
fn same(left: &Path, right: &Path) -> bool {
    left.to_string_lossy().to_ascii_lowercase() == right.to_string_lossy().to_ascii_lowercase()
}
fn under(root: &Path, parent: &Path) -> bool {
    same(root, parent) || root.to_string_lossy().to_ascii_lowercase().starts_with(&(parent.to_string_lossy().to_ascii_lowercase() + "\\"))
        || root.to_string_lossy().to_ascii_lowercase().starts_with(&(parent.to_string_lossy().to_ascii_lowercase() + "/"))
}
pub fn authorize_home(home: &Path) -> Result<PathBuf, String> {
    let root = home.canonicalize().map_err(|_| REFUSED.to_string())?;
    if let Ok(profile) = std::env::var("USERPROFILE") {
        if under(&root, Path::new(&profile)) && (same(&root, Path::new(&profile)) || under(&root, &Path::new(&profile).join(".hermes"))) {
            return Err(REFUSED.into());
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if under(&root, &Path::new(&local).join("hermes")) { return Err(REFUSED.into()); }
    }
    let marker = root.join("synthetic-authorization.json");
    let text = std::fs::read_to_string(&marker).map_err(|_| REFUSED.to_string())?;
    let parsed: Value = serde_json::from_str(&text).map_err(|_| REFUSED.to_string())?;
    if parsed["version"] != 1 || parsed["purpose"] != "authorized-synthetic-home" { return Err(REFUSED.into()); }
    Ok(root)
}
impl NativeHost {
    pub fn open(home: &Path, node: &Path, bridge: &Path) -> Result<Self, String> {
        let root = authorize_home(home)?;
        let mut child = Command::new(node);
        child.arg(bridge).arg(&root)
            .env_clear()
            .env("SystemRoot", std::env::var("SystemRoot").map_err(|_| REFUSED)?)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        let mut child = child.spawn().map_err(|_| REFUSED.to_string())?;
        let input = child.stdin.take().ok_or(REFUSED)?;
        let output = BufReader::new(child.stdout.take().ok_or(REFUSED)?);
        let mut host = Self {
            home: root,
            child,
            input,
            output,
            service: Service::new(0, Settings { interval_ms: 300_000, background: true, on_launch: false, local_authorized: true }, Count(0)),
            started: Instant::now(),
        };
        let settings = host.ask(&json!({"op":"settings-get"}))?;
        host.apply_settings(&settings["settings"])?;
        Ok(host)
    }
    fn now(&self) -> u64 { self.started.elapsed().as_millis().min(u64::MAX as u128) as u64 }
    fn apply_settings(&self, settings: &Value) -> Result<(), String> {
        let minutes = settings["refreshIntervalMinutes"].as_u64().filter(|n| [5, 15, 30, 60].contains(n)).ok_or(REFUSED)?;
        let background = settings["runInBackground"].as_bool().ok_or(REFUSED)?;
        if !self.service.configure(self.now(), Settings { interval_ms: minutes * 60_000, background, on_launch: false, local_authorized: true }) {
            return Err(REFUSED.into());
        }
        Ok(())
    }
    fn ask(&mut self, request: &Value) -> Result<Value, String> {
        writeln!(self.input, "{request}").map_err(|_| REFUSED)?;
        self.input.flush().map_err(|_| REFUSED)?;
        let (tx, rx) = std::sync::mpsc::channel();
        let output = &mut self.output;
        let child = &mut self.child;
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let mut line = String::new();
                let read = output.read_line(&mut line);
                let _ = tx.send((read, line));
            });
            match rx.recv_timeout(Duration::from_secs(20)) {
                Ok((Ok(0), _)) => Err(REFUSED.into()),
                Ok((Ok(_), line)) => serde_json::from_str(line.trim()).map_err(|_| REFUSED.into()),
                Ok((Err(_), _)) => Err(REFUSED.into()),
                Err(_) => {
                    let _ = child.kill();
                    let _ = rx.recv_timeout(Duration::from_secs(2));
                    Err(REFUSED.into())
                }
            }
        })
    }
    pub fn settings(&mut self) -> Result<Value, String> {
        let reply = self.ask(&json!({"op":"settings-get"}))?;
        if reply["status"] != "ok" { return Err(REFUSED.into()); }
        Ok(reply["settings"].clone())
    }
    pub fn set_settings(&mut self, minutes: u64, background: bool) -> Result<Value, String> {
        let reply = self.ask(&json!({"op":"settings-set","minutes":minutes,"background":background}))?;
        if reply["status"] != "ok" { return Err(REFUSED.into()); }
        self.apply_settings(&reply["settings"])?;
        Ok(reply)
    }
    pub fn refresh(&mut self, trigger: Trigger) -> Result<Value, String> {
        let now = self.now();
        match self.service.request(now, trigger) {
            Request::Disabled => Ok(json!({"status":"disabled"})),
            Request::NotDue => Ok(json!({"status":"not-due"})),
            Request::Join(id) => Ok(json!({"status":"join","id":id})),
            Request::Start(ticket) => {
                let name = match trigger { Trigger::Timer | Trigger::Resume => "timer", _ => "manual" };
                let reply = self.ask(&json!({"op":"refresh","trigger":name}))?;
                let published = reply["status"] == "published";
                let done = self.service.complete(self.now(), ticket, if published { Ok(()) } else { Err(()) });
                if published && !matches!(done, Completion::Published(_)) { return Err(REFUSED.into()); }
                Ok(reply)
            }
            _ => Err(REFUSED.into()),
        }
    }
    pub fn create_account(&mut self, provider: &str, alias: &str) -> Result<Value, String> {
        let reply = self.ask(&json!({"op":"account-create","provider":provider,"alias":alias}))?;
        if reply["status"] != "ok" { return Err(REFUSED.into()); }
        Ok(reply)
    }
    pub fn disconnect(&mut self, account_id: &str) -> Result<Value, String> {
        delete_account(account_id).map_err(|_| REFUSED)?;
        self.ask(&json!({"op":"disconnect","accountId":account_id}))
    }
    pub fn save_account_secret(&self, account_id: &str, secret: &[u8]) -> Result<(), String> {
        put_account(account_id, secret).map_err(|_| REFUSED.to_string())
    }
    pub fn read_account_secret(&self, account_id: &str) -> Result<Option<Vec<u8>>, String> {
        get_account(account_id).map_err(|_| REFUSED.to_string())
    }
    // Host surface kept complete for tooling/tests; the GUI reaches these
    // through snapshot-page and the refresh rejection path respectively.
    #[allow(dead_code)]
    pub fn read_page(&mut self, generation: u64, section: &str, page: u64) -> Result<Value, String> {
        self.ask(&json!({"op":"page","generation":generation,"section":section,"page":page}))
    }
    pub fn accounts(&mut self) -> Result<Value, String> {
        let reply = self.ask(&json!({"op":"accounts-list"}))?;
        if reply["status"] != "ok" || !reply["accounts"].is_array() { return Err(REFUSED.into()); }
        Ok(reply)
    }
    pub fn snapshot_head(&mut self) -> Result<Value, String> {
        self.ask(&json!({"op":"snapshot-head"}))
    }
    pub fn snapshot_page(&mut self, generation: u64, section: &str, page: u64) -> Result<Value, String> {
        self.ask(&json!({"op":"snapshot-page","generation":generation,"section":section,"page":page}))
    }
    pub fn valuation(&mut self) -> Result<Value, String> {
        let reply = self.ask(&json!({"op":"valuation"}))?;
        if reply["status"] != "ok" { return Err(REFUSED.into()); }
        Ok(reply)
    }
    #[allow(dead_code)]
    pub fn cancel(&mut self) -> Result<Value, String> {
        self.ask(&json!({"op":"cancel"}))
    }
    pub fn ui_ready(&mut self) -> Result<Value, String> {
        let reply = self.ask(&json!({"op":"ui-ready"}))?;
        if reply["status"] != "ok" { return Err(REFUSED.into()); }
        Ok(reply)
    }
    pub fn credential_present(&self, account_id: &str) -> bool {
        matches!(self.read_account_secret(account_id), Ok(Some(_)))
    }
    pub fn shutdown(&mut self) {
        let _ = writeln!(self.input, "{}", json!({"op":"shutdown"}));
        let _ = self.input.flush();
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if matches!(self.child.try_wait(), Ok(Some(_))) { return; }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
impl Drop for NativeHost { fn drop(&mut self) { self.shutdown(); } }
pub fn helper_line(line: &str) -> String {
    let Ok(request) = serde_json::from_str::<Value>(line) else { return r#"{"status":"error"}"#.into(); };
    let id = request["accountId"].as_str().unwrap_or("");
    let status = match request["op"].as_str() {
        Some("put") => {
            let Ok(secret) = base64_decode(request["secret"].as_str().unwrap_or("")) else { return r#"{"status":"error"}"#.into(); };
            if put_account(id, &secret).is_ok() { "ok" } else { "error" }
        }
        Some("get") => match get_account(id) {
            Ok(Some(secret)) => return json!({"status":"ok","secret":base64_encode(&secret)}).to_string(),
            Ok(None) => "missing",
            Err(_) => "error",
        },
        Some("delete") => if delete_account(id).is_ok() { "ok" } else { "error" },
        _ => "error",
    };
    json!({"status":status}).to_string()
}
fn base64_encode(bytes: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { T[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[(n & 63) as usize] as char } else { '=' });
    }
    out
}
fn base64_decode(text: &str) -> Result<Vec<u8>, ()> {
    fn val(c: u8) -> Result<u8, ()> {
        Ok(match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62, b'/' => 63, _ => return Err(()),
        })
    }
    let bytes = text.as_bytes();
    if bytes.len() % 4 != 0 { return Err(()); }
    let mut out = Vec::new();
    for chunk in bytes.chunks(4) {
        let (a, b) = (val(chunk[0])?, val(chunk[1])?);
        let c = if chunk[2] == b'=' { None } else { Some(val(chunk[2])?) };
        let d = if chunk[3] == b'=' { None } else { Some(val(chunk[3])?) };
        let n = ((a as u32) << 18) | ((b as u32) << 12) | ((c.unwrap_or(0) as u32) << 6) | d.unwrap_or(0) as u32;
        out.push((n >> 16) as u8);
        if c.is_some() { out.push((n >> 8) as u8); }
        if d.is_some() { out.push(n as u8); }
    }
    Ok(out)
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn refuses_real_hermes_home() {
        let local = std::env::var("LOCALAPPDATA").unwrap();
        let hermes = PathBuf::from(local).join("hermes");
        if hermes.is_dir() { assert!(authorize_home(&hermes).is_err()); }
    }
    #[test]
    fn host_publishes_settings_and_account_secret_then_joins() {
        let node = which_node();
        let bridge = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../native-host-bridge.mjs");
        let home = std::env::temp_dir().join(format!("aiuh-host-{}", std::process::id()));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(&home).unwrap();
        fs::write(home.join("synthetic-authorization.json"), r#"{"version":1,"purpose":"authorized-synthetic-home"}"#).unwrap();
        let mut host = NativeHost::open(&home, &node, &bridge).expect("host");
        let settings = host.set_settings(15, false).expect("settings");
        assert_eq!(settings["settings"]["refreshIntervalMinutes"], 15);
        assert_eq!(host.refresh(Trigger::Timer).unwrap()["status"], "disabled");
        let published = host.refresh(Trigger::Manual).expect("refresh");
        assert_eq!(published["status"], "published");
        let created = host.create_account("openai", "desk").expect("account");
        let id = created["accountId"].as_str().unwrap();
        host.save_account_secret(id, b"synthetic-account-secret").unwrap();
        assert_eq!(host.read_account_secret(id).unwrap().as_deref(), Some(b"synthetic-account-secret".as_slice()));
        let disconnected = host.disconnect(id).unwrap();
        assert_eq!(disconnected["outstanding"], "cancelled");
        assert_eq!(disconnected["enabled"], false);
        assert_eq!(host.read_account_secret(id).unwrap(), None);
        host.shutdown();
        assert!(host.child.try_wait().unwrap().is_some());
        let _ = fs::remove_dir_all(&home);
    }
    fn which_node() -> PathBuf {
        let path = std::env::var("PATH").unwrap_or_default();
        for dir in path.split(';') {
            let candidate = PathBuf::from(dir).join("node.exe");
            if candidate.is_file() { return candidate; }
        }
        panic!("node.exe not on PATH");
    }
    #[test]
    fn helper_refuses_provider_name() {
        let line = helper_line(r#"{"op":"put","accountId":"openai","secret":"YQ=="}"#);
        assert!(line.contains("error"));
    }
}
