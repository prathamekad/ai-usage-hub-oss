//! Fixture-only native worker and IPC validation.

use crate::{custody, refresh_service::{Settings, Trigger}, synthetic_admission::Admission,
    synthetic_exchange::{exchange_observed, ExchangeError, ExchangeEvent}, synthetic_scheduler::{ResultKind, Schedule, Scheduler}};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::{cell::Cell, collections::{BTreeMap, HashMap, HashSet, VecDeque}, fs::{self, File, OpenOptions},
    io::{Read, Write}, os::windows::{fs::OpenOptionsExt, process::CommandExt}, path::PathBuf,
    process::Command, sync::{atomic::{AtomicBool, Ordering}, Arc, Condvar, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH}};

pub(crate) const MODE: &str = "native-pinned-fixture-v1";
const FROM: &str = "2026-12-01";
const TO: &str = "2026-12-07";
const ERR: &str = "Pinned fixture operation unavailable";
const REQUEST: usize = 4096;
const REPLY: usize = 272 * 1024;
const PAGE_BYTES: usize = 256 * 1024;
const TOTAL: usize = 32 * 1024 * 1024;
const MAX_GENERATION: u64 = 9_007_199_254_740_991;
const MAX_PAGES: usize = 4096;
const TIMEOUT: Duration = Duration::from_secs(25);
type Result<T> = std::result::Result<T, String>;

fn refuse<T>() -> Result<T> { Err(ERR.into()) }
fn exact(v: &Value, keys: &[&str]) -> bool {
    v.as_object().is_some_and(|m| m.len() == keys.len() && keys.iter().all(|k| m.contains_key(*k)))
}
fn decode<T: DeserializeOwned>(v: Value) -> Result<T> {
    serde_json::from_value(v).map_err(|_| ERR.into())
}
fn encode<T: Serialize>(v: T) -> Result<Value> { serde_json::to_value(v).map_err(|_| ERR.into()) }
fn ok_body<T: DeserializeOwned>(mut v: Value, key: &str) -> Result<T> {
    if !exact(&v, &["status", key]) || v["status"] != "ok" { return refuse(); }
    decode(v[key].take())
}
fn status(v: &Value, s: &str) -> bool { exact(v, &["status"]) && v["status"] == s }
fn account_id(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36 && b.iter().enumerate().all(|(i, c)| match i {
        8 | 13 | 18 | 23 => *c == b'-', 14 => (b'1'..=b'8').contains(c),
        19 => b"89ab".contains(c), _ => c.is_ascii_digit() || (b'a'..=b'f').contains(c),
    })
}
fn section_name(s: &str) -> bool {
    fn part(s: &str) -> bool {
        (1..=64).contains(&s.len()) && s.as_bytes()[0].is_ascii_alphabetic()
            && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            && !matches!(s, "constructor" | "prototype")
    }
    match s.split_once('.') { Some((a, b)) => part(a) && part(b), None => part(s) }
}
fn alias(s: &str) -> bool {
    if !(2..=56).contains(&s.len()) || !s.as_bytes()[0].is_ascii_alphanumeric()
        || !s.bytes().all(|b| b.is_ascii_alphanumeric() || b" ._()-".contains(&b)) { return false; }
    let lower = s.to_ascii_lowercase();
    !["secret", "bearer", "token", "password", "cookie"].iter().any(|p| lower.contains(p)) &&
        !lower.as_bytes().windows(6).any(|b| b == b"apikey") &&
        !lower.as_bytes().windows(7).any(|b| &b[..3] == b"api" && &b[4..] == b"key")
}
fn provider(s: &str) -> bool { matches!(s, "openai" | "anthropic" | "xai" | "b-ai") }
pub(crate) fn day(s: &str) -> bool {
    let b = s.as_bytes();
    if !(b.len() == 10 && b[4] == b'-' && b[7] == b'-' &&
        b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())) { return false; }
    let y = s[0..4].parse::<u32>().unwrap_or(0);
    let m = s[5..7].parse::<u32>().unwrap_or(0);
    let d = s[8..10].parse::<u32>().unwrap_or(0);
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let max = match m { 1 | 3 | 5 | 7 | 8 | 10 | 12 => 31, 4 | 6 | 9 | 11 => 30,
        2 if leap => 29, 2 => 28, _ => 0 };
    d > 0 && d <= max
}
fn stamp(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 24 && b.iter().enumerate().all(|(i, c)| match i {
        4 | 7 => *c == b'-', 10 => *c == b'T', 13 | 16 => *c == b':',
        19 => *c == b'.', 23 => *c == b'Z', _ => c.is_ascii_digit(),
    }) && day(&s[..10]) && &s[11..13] < "24" && &s[14..16] < "60" && &s[17..19] < "60"
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Range { from: String, to: String }
impl Range {
    fn fixture() -> Self { Self { from: FROM.into(), to: TO.into() } }
    fn admitted(&self) -> bool { self.from == FROM && self.to == TO }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Head { generation: u64, generated_at: String, range: Range, sections: Vec<Section> }
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Section { name: String, kind: Kind, count: usize, page_count: usize }
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind { Array, Value }
impl Head {
    fn valid(&self) -> bool {
        if !(1..=MAX_GENERATION).contains(&self.generation) || !stamp(&self.generated_at)
            || !self.range.admitted() || !(1..=128).contains(&self.sections.len()) { return false; }
        let mut names = HashSet::new();
        let mut roots = HashMap::new();
        let mut pages = 0;
        for s in &self.sections {
            if !section_name(&s.name) || !names.insert(s.name.as_str()) || !(1..=MAX_PAGES).contains(&s.page_count) { return false; }
            let (root, nested) = s.name.split_once('.').map_or((s.name.as_str(), false), |(a, _)| (a, true));
            if roots.insert(root, nested).is_some_and(|prev| prev != nested) { return false; }
            if match s.kind {
                Kind::Value => s.count != 1 || s.page_count != 1,
                Kind::Array => s.count > s.page_count * 200 || s.page_count > s.count.max(1),
            } { return false; }
            if root == "metadata" && (nested || s.kind != Kind::Value) { return false; }
            pages += s.page_count;
        }
        pages <= MAX_PAGES && ["localUsage", "providerUsage", "providerState", "billing", "collection", "metadata"]
            .iter().all(|key| roots.contains_key(key))
    }
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Page { generation: u64, section: String, page: usize, value: Value }

#[derive(Default)]
struct Witness {
    delivered: BTreeMap<(String, usize), (usize, usize)>,
    bytes: usize,
    confirmed: bool,
    committed: bool,
}
impl Witness {
    fn page(&mut self, head: &Head, s: &Section, request: usize, p: &Page) -> Result<()> {
        if p.generation != head.generation || p.section != s.name || p.page != request || p.page >= s.page_count { return refuse(); }
        let rows = match s.kind {
            Kind::Array => p.value.as_array().map(Vec::len).filter(|n| *n <= 200 && (*n != 0 || s.count == 0)).ok_or(ERR)?,
            Kind::Value if !p.value.is_array() => 1,
            _ => return refuse(),
        };
        if s.name == "metadata" && (p.value["generatedAt"] != head.generated_at ||
            p.value["range"]["from"] != head.range.from || p.value["range"]["to"] != head.range.to) { return refuse(); }
        let bytes = serde_json::to_vec(&p.value).map_err(|_| ERR)?.len();
        if bytes > PAGE_BYTES { return refuse(); }
        let key = (p.section.clone(), p.page);
        if let Some(previous) = self.delivered.get(&key) {
            return if *previous == (rows, bytes) { Ok(()) } else { refuse() };
        }
        let section_rows = self.delivered.range((s.name.clone(), 0)..=(s.name.clone(), MAX_PAGES)).map(|(_, (n, _))| n).sum::<usize>();
        if self.bytes + bytes > TOTAL || section_rows + rows > s.count { return refuse(); }
        self.delivered.insert(key, (rows, bytes));
        self.bytes += bytes;
        Ok(())
    }
    fn complete(&self, head: &Head) -> bool {
        head.sections.iter().all(|s| {
            let mut rows = 0;
            for n in 0..s.page_count {
                let Some((r, _)) = self.delivered.get(&(s.name.clone(), n)) else { return false; };
                rows += r;
            }
            rows == s.count
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config { version: u8, refresh_interval_minutes: u64, run_in_background: bool }
fn minutes(n: u64) -> bool { matches!(n, 5 | 15 | 30 | 60) }
impl Config {
    fn read(reply: Value) -> Result<Self> {
        let value: Self = ok_body(reply, "settings")?;
        if value.version != 1 || !minutes(value.refresh_interval_minutes) { return refuse(); }
        Ok(value)
    }
    fn schedule(self, valid: bool) -> Settings {
        Settings { interval_ms: self.refresh_interval_minutes * 60_000, background: self.run_in_background,
            on_launch: false, local_authorized: valid }
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Account { id: String, provider: String, alias: String, enabled: bool, credential_state: String }
impl Account {
    fn valid(&self) -> bool {
        account_id(&self.id) && provider(&self.provider) && alias(&self.alias) && self.credential_state == "unavailable"
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Ledger {
    Accounts, Create { provider: String, alias: String }, Enable { id: String, enabled: bool },
    Settings { minutes: u64, background: bool }, Valuation, Read, Commit { generation: u64 },
}
impl Ledger {
    fn parse(action: &str, v: Option<Value>) -> Result<Self> {
        if v.is_none() {
            return match action { "accounts-list" => Ok(Self::Accounts), "valuation" => Ok(Self::Valuation),
                "read" => Ok(Self::Read), _ => refuse() };
        }
        let v = v.ok_or(ERR)?;
        match action {
            "account-create" if exact(&v, &["provider", "alias"]) => Ok(Self::Create {
                provider: v["provider"].as_str().filter(|s| provider(s)).ok_or(ERR)?.into(),
                alias: v["alias"].as_str().filter(|s| alias(s)).ok_or(ERR)?.into(),
            }),
            "account-set-enabled" if exact(&v, &["id", "enabled"]) => Ok(Self::Enable {
                id: v["id"].as_str().filter(|s| account_id(s)).ok_or(ERR)?.into(),
                enabled: v["enabled"].as_bool().ok_or(ERR)?,
            }),
            "settings-set" if exact(&v, &["minutes", "background"]) => Ok(Self::Settings {
                minutes: v["minutes"].as_u64().filter(|n| minutes(*n)).ok_or(ERR)?,
                background: v["background"].as_bool().ok_or(ERR)?,
            }),
            "renderer-commit" if exact(&v, &["generation", "range"]) => {
                let range: Range = decode(v["range"].clone())?;
                if !range.admitted() { return refuse(); }
                Ok(Self::Commit { generation: v["generation"].as_u64().filter(|n| (1..=MAX_GENERATION).contains(n)).ok_or(ERR)? })
            }
            _ => refuse(),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Pending { expected: u64, range: Range }

#[derive(Deserialize, Debug, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "kebab-case", deny_unknown_fields)]
enum Receipt {
    Published { generation: u64, #[serde(rename = "generatedAt")] generated_at: String },
    NotPublished { generation: u64 },
}
impl Receipt {
    fn matches(&self, expected: u64, head: Option<&Head>) -> bool {
        match self {
            Self::Published { generation, generated_at } => expected.checked_add(1) == Some(*generation) &&
                head.is_some_and(|h| h.generation == *generation && h.generated_at == *generated_at && h.range.admitted()),
            Self::NotPublished { generation } => *generation == expected && head.map_or(0, |h| h.generation) == expected,
        }
    }
}


struct Evidence { file: Mutex<File>, #[cfg(test)] path: PathBuf }
impl Evidence {
    fn event(&self, phase: &str, context: Value) -> bool {
        if phase.is_empty() || phase.len() > 64 || !phase.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
            return false;
        }
        let Ok(mut f) = self.file.lock() else { return false; };
        let Ok(now) = SystemTime::now().duration_since(UNIX_EPOCH) else { return false; };
        let line = json!({"phase":phase,"unixMs":now.as_millis() as u64,"context":context});
        f.metadata().is_ok_and(|m| m.len() < 16 * 1024 * 1024) &&
            writeln!(f, "{line}").and_then(|_| f.sync_data()).is_ok()
    }
}

struct Core {
    admission: Admission,
    state: PathBuf,
    home: PathBuf,
    _home_locks: Vec<File>,
    evidence: Arc<Evidence>,
    closed: Arc<AtomicBool>,
    transport_fault: Arc<AtomicBool>,
    head: Option<Head>,
    witness: Witness,
    worker_id: u64,
}
impl Core {
    fn ask(&mut self, request: Value, cancel: &AtomicBool) -> Result<Value> {
        let closed = || self.closed.load(Ordering::Acquire) || cancel.load(Ordering::Acquire);
        if closed() || self.transport_fault.load(Ordering::Acquire) { return refuse(); }
        let op = request["op"].as_str().ok_or(ERR)?;
        let payload = serde_json::to_vec(&request).map_err(|_| ERR)?;
        self.worker_id = self.worker_id.checked_add(1).ok_or(ERR)?;
        let worker = self.worker_id;
        let pipeline = self.admission.worker.with_file_name("synthetic-pipeline.mjs");
        let mut cmd = Command::new(&self.admission.node);
        cmd.current_dir(&self.home).env_clear().env("SystemRoot", custody::system_root()?)
            .env("TEMP", &self.home).env("TMP", &self.home)
            .creation_flags(0x0800_0000).args(["--permission", "--no-warnings"]);
        for file in [&self.home, &self.admission.worker, &pipeline] {
            cmd.arg(format!("--allow-fs-read={}", file.display()));
        }
        cmd.arg(format!("--allow-fs-write={}", self.home.display()));
        cmd.arg(&self.admission.worker).arg("--aiuh-pinned-worker-v1").arg(&self.home).args([FROM, TO]);
        let pid = Cell::new(None::<u32>);
        let stage = Cell::new(0u8);
        let logged_cancel = Cell::new(false);
        let record = |phase| {
            if !self.evidence.event(phase, json!({"worker":worker,"op":op,"pid":pid.get()})) {
                self.transport_fault.store(true, Ordering::Release);
            }
        };
        record("worker-dispatched");
        let cancelled = || {
            let stop = closed() || self.transport_fault.load(Ordering::Acquire);
            if stop && stage.get() == 1 { logged_cancel.set(true); }
            stop
        };
        let observe = |event| match event {
            ExchangeEvent::Started(child) if stage.get() == 0 => {
                pid.set(Some(child)); stage.set(1); record("worker-active");
            }
            ExchangeEvent::Exited if stage.get() == 1 => {
                if logged_cancel.get() { record("worker-cancel-requested"); }
                stage.set(2); record("child-exited");
            }
            ExchangeEvent::Drained if stage.get() == 2 => { stage.set(3); record("pipes-drained"); }
            _ => self.transport_fault.store(true, Ordering::Release),
        };
        let reply = exchange_observed(cmd, &payload, REQUEST, REPLY, cancelled,
            Instant::now() + TIMEOUT, observe, |b| serde_json::from_slice(b).ok());
        // If process creation or containment failed without a complete observer
        // trace, treat cleanup as unconfirmed. Never start another worker or
        // approve shutdown drainage on that evidence.
        if stage.get() != 3 && !(stage.get() == 0 && matches!(reply, Err(ExchangeError::Cancelled | ExchangeError::Deadline))) {
            self.transport_fault.store(true, Ordering::Release);
            record("drain-unconfirmed");
        }
        record("exchange-returned");
        if cancelled() { return refuse(); }
        reply.map_err(|_| ERR.into())
    }
    fn read_head(&mut self, cancel: &AtomicBool) -> Result<Option<Head>> {
        let v = self.ask(json!({"op":"snapshot-head","from":FROM,"to":TO}), cancel)?;
        if status(&v, "empty") { return Ok(None); }
        let head: Head = ok_body(v, "head")?;
        if !head.valid() { return refuse(); }
        Ok(Some(head))
    }
    fn settings(&mut self, cancel: &AtomicBool) -> Result<Config> {
        Config::read(self.ask(json!({"op":"settings-get"}), cancel)?)
    }
    fn accounts(&mut self, cancel: &AtomicBool) -> Result<Vec<Account>> {
        let accounts: Vec<Account> = ok_body(self.ask(json!({"op":"accounts-list"}), cancel)?, "accounts")?;
        let mut ids = HashSet::new();
        let mut aliases = HashSet::new();
        if accounts.len() > 48 || !accounts.iter().all(|a| a.valid() && ids.insert(&a.id) &&
            aliases.insert((&a.provider, a.alias.to_ascii_lowercase()))) { return refuse(); }
        Ok(accounts)
    }
    fn verified_account(&mut self, request: Value, accept: impl FnOnce(&Account) -> bool, cancel: &AtomicBool) -> Result<Value> {
        let account: Account = ok_body(self.ask(request, cancel)?, "account")?;
        if !account.valid() || !accept(&account) || !self.accounts(cancel)?.contains(&account) { return refuse(); }
        Ok(json!({"status":"ok","account":account}))
    }
    fn pending_path(&self) -> PathBuf { self.state.join("native-refresh-pending-v1.json") }
    fn stash(&self, base: u64) -> Result<()> {
        let mut f = OpenOptions::new().write(true).create_new(true).share_mode(0).open(self.pending_path()).map_err(|_| ERR)?;
        serde_json::to_writer(&mut f, &Pending { expected: base, range: Range::fixture() }).map_err(|_| ERR)?;
        f.sync_all().map_err(|_| ERR.into())
    }
    fn pending(&self) -> Result<Option<Pending>> {
        let f = match OpenOptions::new().read(true).share_mode(1).custom_flags(0x0020_0000).open(self.pending_path()) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return refuse(),
        };
        if !single_ordinary_file(&f) { return refuse(); }
        let mut bytes = Vec::new();
        f.take((REQUEST + 1) as u64).read_to_end(&mut bytes).map_err(|_| ERR)?;
        if bytes.len() > REQUEST { return refuse(); }
        let pending: Pending = serde_json::from_slice(&bytes).map_err(|_| ERR)?;
        if !pending.range.admitted() || pending.expected >= MAX_GENERATION { return refuse(); }
        Ok(Some(pending))
    }
    fn reconcile(&mut self, base: u64, known: Option<Receipt>, cancel: &AtomicBool) -> Result<bool> {
        // This path is reachable only after the prior one-shot exchange returned
        // (including its process/pipe joins), or after exclusive home restart.
        let receipt: Receipt = match known {
            Some(r) => r,
            None => {
                let raw = self.ask(json!({"op":"refresh-recover","from":FROM,"to":TO,"expected":base}), cancel)?;
                decode(raw)?
            }
        };
        let after = self.read_head(cancel)?;
        if !receipt.matches(base, after.as_ref()) { return refuse(); }
        match (&self.head, &after) {
            (Some(before), Some(after)) if before.generation == after.generation && before != after => return refuse(),
            (Some(before), Some(after)) if before.generated_at > after.generated_at => return refuse(),
            _ => (),
        }
        // A close/cancel after a commit is not permission to acknowledge or erase
        // recovery state. Preserve the marker for the next trusted startup.
        if self.closed.load(Ordering::Acquire) || cancel.load(Ordering::Acquire) { return refuse(); }
        let published = matches!(receipt, Receipt::Published { .. });
        if !self.evidence.event(if published { "generation-published" } else { "refresh-not-published" },
            json!({"expected":base,"head":after.as_ref().map(|h| h.generation),"generatedAt":after.as_ref().map(|h| &h.generated_at)})) {
            return refuse();
        }
        fs::remove_file(self.pending_path()).map_err(|_| ERR)?;
        if self.head != after { self.witness = Witness::default(); }
        self.head = after;
        Ok(published)
    }
    fn run_refresh(&mut self, trigger: Trigger, cancel: &AtomicBool) -> ResultKind {
        if self.closed.load(Ordering::Acquire) || cancel.load(Ordering::Acquire) { return ResultKind::NotPublished; }
        let expected = self.head.as_ref().map_or(0, |h| h.generation);
        if expected >= MAX_GENERATION || self.stash(expected).is_err() { return ResultKind::Unresolved; }
        let trigger = match trigger { Trigger::Timer | Trigger::Resume => "timer", _ => "manual" };
        let v = self.ask(json!({"op":"refresh","from":FROM,"to":TO,"trigger":trigger,"expected":expected}), cancel);
        // Even a transport refusal or a disabled reply is not used to erase a
        // pending durable intent. Resolve via a fresh host-owned request instead.
        let known = v.ok().and_then(|v| decode::<Receipt>(v).ok()).filter(|r| matches!(r, Receipt::Published { .. }));
        match self.reconcile(expected, known, cancel) {
            Ok(true) => ResultKind::Published,
            Ok(false) => ResultKind::NotPublished,
            Err(_) => ResultKind::Unresolved,
        }
    }
}

fn single_ordinary_file(f: &File) -> bool {
    use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
    #[repr(C)]
    struct StandardInfo { allocation: i64, end: i64, links: u32, delete_pending: u8, directory: u8 }
    #[link(name = "kernel32")]
    unsafe extern "system" { fn GetFileInformationByHandleEx(handle: *mut std::ffi::c_void, class: i32,
        info: *mut std::ffi::c_void, len: u32) -> i32; }
    if !f.metadata().is_ok_and(|m| m.is_file() && m.file_attributes() & 0x400 == 0) { return false; }
    let mut info = std::mem::MaybeUninit::<StandardInfo>::uninit();
    // FileStandardInfo = 1; the handle is open without following the leaf reparse point.
    if unsafe { GetFileInformationByHandleEx(f.as_raw_handle(), 1, info.as_mut_ptr().cast(), std::mem::size_of::<StandardInfo>() as u32) } == 0 {
        return false;
    }
    let info = unsafe { info.assume_init() };
    info.links == 1 && info.delete_pending == 0 && info.directory == 0
}

#[derive(Default)]
struct Completions { sequence: u64, recent: VecDeque<(u64, bool)> }
struct Owner {
    core: Arc<Mutex<Core>>,
    evidence: Arc<Evidence>,
    closed: Arc<AtomicBool>,
    transport_fault: Arc<AtomicBool>,
    scheduler: Mutex<Option<Scheduler>>,
    completion: Arc<(Mutex<Completions>, Condvar)>,
    drain: Mutex<Option<bool>>,
}

/// Host-owned fixture backend. All methods that can touch the worker or wait
/// for shutdown must be called off the Tauri event-loop thread.
#[derive(Clone)]
pub(crate) struct Native(Arc<Owner>);
impl Native {
    pub(crate) fn new(admission: Admission, state: PathBuf) -> Result<Self> {
        // Bootstrap holds PrivateState for this fixed state root. The worker
        // permissions cover its `worker` child only: journal and lifecycle
        // evidence are host-owned ordinary files above that child.
        let run = admission.worker.parent().and_then(|p| p.parent()).and_then(|p| p.parent()).ok_or(ERR)?;
        if state.as_os_str() != run.join("state").as_os_str() { return refuse(); }
        let home = state.join("worker");
        let home_locks = custody::protect_tree(&home)?;
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| ERR)?.as_nanos();
        let path = state.join(format!("native-events-{}-{nonce}.jsonl", std::process::id()));
        let evidence = Arc::new(Evidence {
            file: Mutex::new(OpenOptions::new().write(true).create_new(true).share_mode(1).open(&path).map_err(|_| ERR)?),
            #[cfg(test)] path,
        });
        let closed = Arc::new(AtomicBool::new(false));
        let transport_fault = Arc::new(AtomicBool::new(false));
        let mut core = Core { admission, state, home, _home_locks: home_locks, evidence: evidence.clone(), closed: closed.clone(),
            transport_fault: transport_fault.clone(), head: None, witness: Witness::default(), worker_id: 0 };
        let cancel = AtomicBool::new(false);
        let settings = core.settings(&cancel)?;
        let restarted = match core.pending()? {
            Some(p) => { core.reconcile(p.expected, None, &cancel)?; true },
            None => { core.head = core.read_head(&cancel)?; false },
        };
        // Seed exactly one initial generation if empty and there was no failed
        // or ambiguous prior dispatch. Never retry an unresolved genesis write.
        if core.head.is_none() && (restarted || core.run_refresh(Trigger::Startup, &cancel) != ResultKind::Published) { return refuse(); }
        if !evidence.event("native-ready", json!({"generation":core.head.as_ref().map(|h| h.generation)})) { return refuse(); }
        let core = Arc::new(Mutex::new(core));
        let completion = Arc::new((Mutex::new(Completions::default()), Condvar::new()));
        let scheduler = Scheduler::start(settings.schedule(true), Box::new({
            let core = core.clone();
            let completion = completion.clone();
            move |trigger, cancel| {
                let outcome = core.lock().map_or(ResultKind::Unresolved, |mut c| c.run_refresh(trigger, cancel));
                // The scheduler starts at ID 1, has no launch dispatch, and
                // invokes its single callback once per started ID in order.
                let Ok(mut done) = completion.0.lock() else { return ResultKind::Unresolved; };
                done.sequence += 1;
                let seq = done.sequence;
                done.recent.push_back((seq, outcome == ResultKind::Published && !cancel.load(Ordering::Acquire)));
                if done.recent.len() > 128 { done.recent.pop_front(); }
                completion.1.notify_all();
                outcome
            }
        }));
        Ok(Self(Arc::new(Owner { core, evidence, closed, transport_fault, scheduler: Mutex::new(Some(scheduler)),
            completion, drain: Mutex::new(None) })))
    }
    pub(crate) fn record(&self, phase: &str) -> bool { self.0.evidence.event(phase, Value::Null) }
    pub(crate) fn shutdown(&self) -> bool {
        let Ok(mut state) = self.0.drain.lock() else { return false; };
        if let Some(result) = *state { return result; }
        self.0.closed.store(true, Ordering::Release);
        self.0.completion.1.notify_all();
        let scheduler = self.0.scheduler.lock().ok().and_then(|mut s| s.take());
        let drained = scheduler.is_some_and(Scheduler::shutdown)
            // Join any worker IPC already in flight. Waiters behind the lock
            // see the latched close before acquiring launch authority.
            && self.0.core.lock().is_ok() && !self.0.transport_fault.load(Ordering::Acquire);
        let result = drained && self.record("native-drained");
        *state = Some(result);
        result
    }
    fn with_core<T>(&self, action: impl FnOnce(&mut Core, &AtomicBool) -> Result<T>) -> Result<T> {
        if self.0.closed.load(Ordering::Acquire) { return refuse(); }
        let mut c = self.0.core.lock().map_err(|_| ERR)?;
        if self.0.closed.load(Ordering::Acquire) || self.0.transport_fault.load(Ordering::Acquire) { return refuse(); }
        action(&mut c, &self.0.closed)
    }
    pub(crate) fn identity(&self) -> Value {
        json!({"buildId":MODE,"mode":MODE,"range":Range::fixture()})
    }
    pub(crate) fn settings(&self) -> Result<Value> {
        self.with_core(|c, cancel| encode(c.settings(cancel)?))
    }
    pub(crate) fn refresh(&self) -> Result<()> {
        let (done, wake) = &*self.0.completion;
        let mut done = done.lock().map_err(|_| ERR)?;
        if self.0.closed.load(Ordering::Acquire) { return refuse(); }
        let (id, joined) = match self.0.scheduler.lock().map_err(|_| ERR)?.as_ref().ok_or(ERR)?.manual() {
            Schedule::Started(id) => (id, false),
            Schedule::Joined(id) => (id, true),
            Schedule::Unavailable => return refuse(),
        };
        if !self.0.evidence.event("refresh-requested", json!({"ticket":id,"joined":joined})) { return refuse(); }
        loop {
            if self.0.closed.load(Ordering::Acquire) { return refuse(); }
            if done.sequence >= id {
                return if done.recent.iter().any(|r| *r == (id, true)) { Ok(()) } else { refuse() };
            }
            let (next, wait) = wake.wait_timeout(done, TIMEOUT * 5).map_err(|_| ERR)?;
            done = next;
            if wait.timed_out() && done.sequence < id { return refuse(); }
        }
    }
    pub(crate) fn snapshot(&self, from: &str, to: &str, mode: Option<&str>, generation: Option<u64>,
        section: Option<&str>, page: Option<usize>) -> Result<Value> {
        if from != FROM || to != TO { return refuse(); }
        match (mode, generation, section, page) {
            (Some("head"), None, None, None) => self.with_core(|c, cancel| {
                let read = c.read_head(cancel)?;
                if read != c.head { return refuse(); }
                let head = read.ok_or(ERR)?;
                if c.witness.complete(&head) { c.witness.confirmed = true; }
                encode(head)
            }),
            (Some("page"), Some(g), Some(s), Some(p)) if (1..=MAX_GENERATION).contains(&g) && section_name(s) && p < MAX_PAGES => {
                self.with_core(|c, cancel| {
                    let head = c.head.as_ref().filter(|h| h.generation == g).ok_or(ERR)?.clone();
                    let section = head.sections.iter().find(|x| x.name == s && p < x.page_count).ok_or(ERR)?;
                    let page: Page = ok_body(c.ask(json!({"op":"snapshot-page","from":FROM,"to":TO,
                        "generation":g,"section":s,"page":p}), cancel)?, "page")?;
                    c.witness.page(&head, section, p, &page)?;
                    encode(page)
                })
            }
            _ => refuse(),
        }
    }
    pub(crate) fn ledger(&self, action: &str, input: Option<Value>) -> Result<Value> {
        let op = Ledger::parse(action, input)?;
        self.with_core(|c, cancel| match op {
            Ledger::Accounts => encode(c.accounts(cancel)?),
            Ledger::Create { provider, alias } => c.verified_account(json!({"op":"account-create","provider":&provider,"alias":&alias}),
                |a| a.provider == provider && a.alias == alias && a.enabled, cancel),
            Ledger::Enable { id, enabled } => {
                let before = c.accounts(cancel)?.into_iter().find(|a| a.id == id).ok_or(ERR)?;
                c.verified_account(json!({"op":"account-set-enabled","id":&id,"enabled":enabled}),
                    |a| a.id == id && a.enabled == enabled && a.provider == before.provider && a.alias == before.alias, cancel)
            }
            Ledger::Settings { minutes, background } => {
                let proposal = Config { version: 1, refresh_interval_minutes: minutes, run_in_background: background };
                let ack = c.ask(json!({"op":"settings-set","minutes":minutes,"background":background}), cancel).and_then(Config::read);
                let readback = c.settings(cancel);
                let schedule = readback.as_ref().map_or(proposal.schedule(false), |s| s.schedule(true));
                let changed = self.0.scheduler.lock().map_err(|_| ERR)?.as_ref().is_some_and(|s| s.configure(schedule));
                if !changed || ack.ok() != Some(proposal) || readback.ok() != Some(proposal) { return refuse(); }
                Ok(json!({"status":"ok","settings":proposal}))
            }
            Ledger::Valuation | Ledger::Read => {
                let view: Value = ok_body(c.ask(json!({"op":"valuation","from":FROM,"to":TO}), cancel)?, "view")?;
                // The renderer consumes SubscriptionLedgerState, not valuation
                // metrics. A forecast entry exists for every persisted profile;
                // the pinned ledger validates that all readings refer to a profile.
                // Only the empty fixture is representable; never synthesize rows.
                if !exact(&view, &["availability", "roi", "forecasts"]) ||
                    !view["forecasts"].as_array().is_some_and(Vec::is_empty) ||
                    view["roi"]["profiles"].as_u64() != Some(0) ||
                    view["availability"]["total"].as_u64() != Some(0) { return refuse(); }
                Ok(json!({"subscriptions":[],"readings":[]}))
            }
            Ledger::Commit { generation } => {
                let head = c.head.as_ref().filter(|h| h.generation == generation).ok_or(ERR)?.clone();
                if !c.witness.confirmed || !c.witness.complete(&head) || c.read_head(cancel)?.as_ref() != Some(&head) { return refuse(); }
                if !c.witness.committed && !c.evidence.event("renderer-commit", json!({"generation":generation,
                    "range":&head.range,"generatedAt":&head.generated_at})) { return refuse(); }
                c.witness.committed = true;
                Ok(json!({"status":"ok","generation":generation}))
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn admits_only_worker_identities_and_fixture_labels() {
        assert!(account_id("49e3aab2-3aa2-48d9-9850-3631fd2d1234"));
        assert!(!account_id("49E3AAB2-3aa2-48d9-9850-3631fd2d1234"));
        assert!(!account_id("49e3aab2-3aa2-08d9-9850-3631fd2d1234"));
        assert!(section_name("localUsage.observations"));
        assert!(!section_name("localUsage.constructor"));
        assert!(!section_name("localUsage.observations.extra"));
        assert!(alias("Synthetic fixture"));
        assert!(!alias("API-key 1"));
        assert!(!alias(".fixture"));
    }

    fn head_fixture() -> Head {
        Head { generation: 2, generated_at: "2026-12-07T12:00:00.000Z".into(), range: Range::fixture(),
            sections: ["localUsage.observations", "providerUsage", "providerState", "billing", "collection", "metadata"]
                .into_iter().map(|name| Section { name: name.into(), kind: Kind::Value, count: 1, page_count: 1 }).collect() }
    }
    #[test]
    fn exact_ledger_operations_exclude_recovery_credentials_and_unknown_fields() {
        let id = "49e3aab2-3aa2-48d9-9850-3631fd2d1234";
        let set = json!({"id":id,"enabled":true});
        assert_eq!(Ledger::parse("account-set-enabled", Some(set.clone())).unwrap(), Ledger::Enable { id:id.into(), enabled:true });
        let mut scoped = set;
        scoped["profile"] = json!("outside");
        assert!(Ledger::parse("account-set-enabled", Some(scoped)).is_err());
        assert!(Ledger::parse("credential-status", Some(json!({"id":id}))).is_err());
        assert!(Ledger::parse("refresh-recover", None).is_err());
        assert!(Ledger::parse("account-create", Some(json!({"provider":"openai","alias":"Fixture 1","scopeId":"x"}))).is_err());
        assert!(Ledger::parse("settings-set", Some(json!({"minutes":5,"background":false}))).is_ok());
        assert!(Ledger::parse("settings-set", Some(json!({"minutes":500,"background":false}))).is_err());
        assert!(Ledger::parse("renderer-commit", Some(json!({"generation":1,"range":Range::fixture()}))).is_ok());
        assert!(Ledger::parse("renderer-commit", Some(json!({"generation":MAX_GENERATION + 1,"range":Range::fixture()}))).is_err());
    }
    #[test]
    fn receipt_is_accepted_only_for_its_base_exact_stamp_and_current_range() {
        let h = head_fixture();
        assert!(h.valid());
        let wire = json!({"status":"published","generation":2,"generatedAt":h.generated_at});
        let receipt: Receipt = decode(wire.clone()).unwrap();
        assert!(receipt.matches(1, Some(&h)));
        assert!(!receipt.matches(2, Some(&h)));
        let mut changed = h.clone();
        changed.generated_at = "2026-12-07T13:00:00.000Z".into();
        assert!(!receipt.matches(1, Some(&changed)));
        changed = h.clone();
        changed.range.from = "2026-12-02".into();
        assert!(!receipt.matches(1, Some(&changed)));
        let mut extra = wire;
        extra["unexpected"] = json!(true);
        assert!(decode::<Receipt>(extra).is_err());
    }
    #[test]
    fn witness_requires_exact_current_pages_and_metadata_identity() {
        let h = head_fixture();
        let mut witness = Witness::default();
        let meta = h.sections.last().unwrap();
        let mut p = Page { generation: 1, section: meta.name.clone(), page: 0,
            value: json!({"range":h.range,"generatedAt":h.generated_at}) };
        assert!(witness.page(&h, meta, 0, &p).is_err());
        p.generation = h.generation;
        p.value["range"]["to"] = json!(FROM);
        assert!(witness.page(&h, meta, 0, &p).is_err());
        p.value["range"]["to"] = json!(TO);
        witness.page(&h, meta, 0, &p).unwrap();
        assert!(!witness.complete(&h));
        for s in &h.sections[..h.sections.len()-1] {
            let p = Page { generation:h.generation, section:s.name.clone(), page:0, value:json!({}) };
            witness.page(&h, s, 0, &p).unwrap();
        }
        assert!(witness.complete(&h));
    }

    #[test]
    #[ignore = "requires a pinned stage in a fresh disposable sibling root (HUB_NATIVE_TEST_STAGE and HUB_RUNTIME_EXPECTED_TEST_PIN)"]
    fn approved_stage_exercises_runtime_service_and_restart() {
        use crate::synthetic_admission::{admit, PrivateState};
        let stage = PathBuf::from(std::env::var_os("HUB_NATIVE_TEST_STAGE").unwrap());
        let pin = std::env::var("HUB_RUNTIME_EXPECTED_TEST_PIN").unwrap();
        let state_dir = stage.with_file_name("state");
        assert!(!state_dir.exists(), "never mutate a pre-existing run root");
        let open = || {
            let mut permit = admit(&stage, &pin).unwrap();
            let private = PrivateState::open(&state_dir, &mut permit).unwrap();
            let native = Native::new(permit, private.path().to_owned()).unwrap();
            let evidence = native.0.evidence.path.clone();
            (native, private, evidence)
        };
        let (native, private, path) = open();
        let get_head = || native.snapshot(FROM, TO, Some("head"), None, None, None).unwrap();
        let h: Head = decode(get_head()).unwrap();
        assert_eq!(h.generation, 1);
        let commit = json!({"generation":1,"range":Range::fixture()});
        assert!(native.ledger("renderer-commit", Some(commit.clone())).is_err());
        assert!(native.snapshot(FROM, FROM, Some("head"), None, None, None).is_err());
        for s in &h.sections { for p in 0..s.page_count {
            native.snapshot(FROM, TO, Some("page"), Some(1), Some(&s.name), Some(p)).unwrap();
        }}
        assert!(native.ledger("renderer-commit", Some(commit.clone())).is_err(), "must re-confirm stable head after complete read");
        assert_eq!(decode::<Head>(get_head()).unwrap(), h);
        assert_eq!(native.ledger("renderer-commit", Some(commit)).unwrap()["generation"], 1);
        assert_eq!(native.ledger("valuation", None).unwrap(), json!({"subscriptions":[],"readings":[]}));
        let a = native.ledger("account-create", Some(json!({"provider":"openai","alias":"Synthetic test"}))).unwrap();
        let id = a["account"]["id"].as_str().unwrap();
        for enabled in [false, true] {
            let response = native.ledger("account-set-enabled", Some(json!({"id":id,"enabled":enabled}))).unwrap();
            assert_eq!(response["account"]["enabled"], enabled);
        }
        assert_eq!(native.ledger("accounts-list", None).unwrap(), json!([a["account"]]));
        assert_eq!(a["account"]["credentialState"], "unavailable");
        native.ledger("settings-set", Some(json!({"minutes":15,"background":false}))).unwrap();
        std::thread::scope(|s| {
            let blocked = native.0.core.lock().unwrap();
            let a = s.spawn(|| native.refresh());
            let b = s.spawn(|| native.refresh());
            let until = Instant::now() + Duration::from_secs(5);
            while !fs::read_to_string(&path).unwrap().lines().any(|line| {
                serde_json::from_str::<Value>(line).is_ok_and(|v| v["phase"] == "refresh-requested" && v["context"]["joined"] == true)
            }) && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
            drop(blocked);
            assert!(Instant::now() < until, "manual requests failed to coalesce while dispatch was blocked");
            assert!(a.join().unwrap().is_ok());
            assert!(b.join().unwrap().is_ok());
        });
        assert_eq!(get_head()["generation"], 2);
        assert!(native.snapshot(FROM, TO, Some("page"), Some(1), Some("metadata"), Some(0)).is_err());
        // Exercise a lost acknowledgement using the exact process, not a fake
        // receipt: publish a third generation, drain the transport, then drop
        // its reply before native acceptance. Reopening must recover, not write.
        {
            let mut core = native.0.core.lock().unwrap();
            core.stash(2).unwrap();
            let reply = core.ask(json!({"op":"refresh","from":FROM,"to":TO,"trigger":"manual","expected":2}),
                &AtomicBool::new(false)).unwrap();
            assert_eq!(reply["status"], "published");
            assert_eq!(reply["generation"], 3);
        }
        assert!(native.shutdown());
        assert!(native.refresh().is_err());
        drop(native);
        drop(private);
        let (native, private, evidence) = open();
        assert_eq!(native.settings().unwrap(), json!({"version":1,"refreshIntervalMinutes":15,"runInBackground":false}));
        assert_eq!(native.snapshot(FROM, TO, Some("head"), None, None, None).unwrap()["generation"], 3);
        let pending = state_dir.join("native-refresh-pending-v1.json");
        assert!(!pending.exists(), "verified recovery clears the pending marker");
        let events = || fs::read_to_string(&evidence).unwrap().lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).collect::<Vec<_>>();
        let recovered = events();
        assert_eq!(recovered.iter().filter(|e| e["phase"] == "worker-dispatched" && e["context"]["op"] == "refresh-recover").count(), 1);
        assert!(!recovered.iter().any(|e| e["context"]["op"] == "refresh"), "restart must not reissue the write");
        // These are the exact durable bytes left when Gate L stops a fresh
        // child before the next SQLite intent begins. Keep the prior receipt.
        native.0.core.lock().unwrap().stash(3).unwrap();
        assert!(native.shutdown());
        drop(native);
        drop(private);
        let (native, private, evidence) = open();
        let events = || fs::read_to_string(&evidence).unwrap().lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).collect::<Vec<_>>();
        assert!(!pending.exists());
        assert_eq!(native.snapshot(FROM, TO, Some("head"), None, None, None).unwrap()["generation"], 3);
        assert!(events().iter().any(|e| e["phase"] == "refresh-not-published" && e["context"]["expected"] == 3));
        assert!(!events().iter().any(|e| e["context"]["op"] == "refresh"));
        std::thread::scope(|s| {
            let running = s.spawn(|| native.refresh());
            let until = Instant::now() + Duration::from_secs(5);
            let worker = loop {
                if let Some(e) = events().into_iter().find(|e| e["phase"] == "worker-active" && e["context"]["op"] == "refresh") {
                    break e["context"]["worker"].clone();
                }
                assert!(Instant::now() < until, "did not observe a real admitted worker");
                std::thread::sleep(Duration::from_millis(1));
            };
            assert!(native.record("test-exit-deferred"));
            assert!(native.shutdown());
            assert!(running.join().unwrap().is_err());
            let phases: Vec<_> = events().into_iter().filter(|e| e["context"]["worker"] == worker)
                .map(|e| e["phase"].as_str().unwrap().to_owned()).collect();
            assert_eq!(phases, ["worker-dispatched", "worker-active", "worker-cancel-requested", "child-exited", "pipes-drained", "exchange-returned"]);
        });
        drop(native);
        drop(private);
    }
}

