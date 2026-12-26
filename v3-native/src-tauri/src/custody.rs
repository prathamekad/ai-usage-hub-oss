//! Fixture-only native release boundary; the guest, not Node permissions, is the OS sandbox.
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{collections::{BTreeMap, BTreeSet}, ffi::OsString, fs::{File, OpenOptions}, io::{Read, Seek}, os::windows::{ffi::OsStringExt, fs::{MetadataExt, OpenOptionsExt}, io::AsRawHandle}, path::{Component, Path, PathBuf}};

pub const ID: &str = match option_env!("HUB_M0_BUILD_ID") { Some(id) => id, None => "unsealed" };
const PINS: &str = match option_env!("HUB_M0_ACTIVATION_SHA256") { Some(pin) => pin, None => "" };
pub(crate) type Check<'a> = &'a dyn Fn(&'static str) -> Result<(), &'static str>;
const REFUSED: &str = "Fixture release integrity check failed";
const LIMIT: u64 = 16 * 1024 * 1024;
const REPARSE: u32 = 0x400;
const OPEN_REPARSE: u32 = 0x0020_0000;
const DIRECTORY: u32 = 0x0200_0000;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Activation {
    build_id: String,
    assembly: BTreeMap<String, String>,
    fixture: BTreeMap<String, String>,
}

pub struct Release {
    pub root: PathBuf,
    pub state: PathBuf,
    pub telemetry: PathBuf,
    activation: Activation,
    _path_locks: Vec<File>,
}

#[repr(C)]
struct FileInfo {
    attributes: u32,
    times: [u32; 6],
    serial: u32,
    size_hi: u32,
    size_lo: u32,
    links: u32,
    file_id_hi: u32,
    file_id_lo: u32,
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetFileInformationByHandle(handle: *mut std::ffi::c_void, info: *mut FileInfo) -> i32;
    fn GetSystemWindowsDirectoryW(buffer: *mut u16, size: u32) -> u32;
    fn GetFinalPathNameByHandleW(handle: *mut std::ffi::c_void, buf: *mut u16, size: u32, flags: u32) -> u32;
    fn GetDriveTypeW(root: *const u16) -> u32;
}

pub fn system_root() -> Result<OsString, &'static str> {
    let mut buf = [0u16; 260];
    let len = unsafe { GetSystemWindowsDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    if len == 0 || len >= buf.len() { return Err(REFUSED); }
    Ok(OsString::from_wide(&buf[..len]))
}

// Compare normalized spelling by handle rather than by a second pathname open.
fn exact_spelling(file: &File, path: &Path) -> Result<(), &'static str> {
    let mut buf = [0u16; 1024];
    let n = unsafe { GetFinalPathNameByHandleW(file.as_raw_handle(), buf.as_mut_ptr(), buf.len() as u32, 0) } as usize;
    if n == 0 || n >= buf.len() { return Err(REFUSED); }
    let actual = String::from_utf16(&buf[..n]).map_err(|_| REFUSED)?;
    if actual.strip_prefix(r"\\?\") != path.to_str() { return Err(REFUSED); }
    Ok(())
}

pub fn protect_tree(path: &Path) -> Result<Vec<File>, &'static str> {
    protect_tree_checked(path, &|_| Ok(()))
}
fn protect_tree_checked(path: &Path, check: Check<'_>) -> Result<Vec<File>, &'static str> {
    check("tree")?;
    let text = path.to_str().ok_or(REFUSED)?;
    if !crate::boundary::local_path(text) { return Err(REFUSED); }
    let drive: Vec<u16> = text[..3].encode_utf16().chain(Some(0)).collect();
    if unsafe { GetDriveTypeW(drive.as_ptr()) } != 3 { return Err(REFUSED); }
    let mut held = Vec::new();
    for parent in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        if parent.parent().is_none() { continue; }
        check("ancestor")?;
        let f = OpenOptions::new().read(true).share_mode(3)
            .custom_flags(DIRECTORY | OPEN_REPARSE).open(parent).map_err(|_| REFUSED)?;
        exact_spelling(&f, parent)?;
        let m = f.metadata().map_err(|_| REFUSED)?;
        if !m.is_dir() || m.file_attributes() & REPARSE != 0 { return Err(REFUSED); }
        held.push(f);
    }
    Ok(held)
}

fn plain_file(path: &Path) -> Result<File, &'static str> {
    // FILE_SHARE_READ only: no replacement/writes between verification and use.
    let file = OpenOptions::new().read(true).share_mode(1)
        .custom_flags(OPEN_REPARSE).open(path).map_err(|_| REFUSED)?;
    exact_spelling(&file, path)?;
    let mut info = std::mem::MaybeUninit::<FileInfo>::uninit();
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 { return Err(REFUSED); }
    let info = unsafe { info.assume_init() };
    if info.links != 1 || info.attributes & (REPARSE | 0x10) != 0 { return Err(REFUSED); }
    Ok(file)
}

// Startup check for a writable live profile. Unlike a fixture pin, the
// caller must be able to update the admitted file after this handle closes.
pub(crate) fn ordinary_live_leaf(path: &Path) -> Result<(), &'static str> {
    plain_file(path).map(drop)
}

fn hex(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 16] = b"0123456789abcdef";
    let mut encoded = String::with_capacity(bytes.len() * 2);
    for &b in bytes { encoded.push(ALPHABET[(b >> 4) as usize] as char); encoded.push(ALPHABET[(b & 15) as usize] as char); }
    encoded
}

pub(crate) fn digest_file(path: &Path, expected: &str, cap: u64) -> Result<File, &'static str> {
    digest_checked(path,expected,cap,&|_| Ok(()))
}
fn digest_checked(path: &Path, expected: &str, cap: u64, check: Check<'_>) -> Result<File, &'static str> {
    check("file-open")?;
    let mut file = plain_file(path)?;
    if file.metadata().map_err(|_| REFUSED)?.len() > cap { return Err(REFUSED); }
    let mut digest = Sha256::new();
    let mut buf = [0u8; 16384];
    loop {
        check("hash-chunk")?;
        let n = file.read(&mut buf).map_err(|_| REFUSED)?;
        if n == 0 { break; }
        digest.update(&buf[..n]);
    }
    check("hash-complete")?;
    if hex(&digest.finalize()) != expected { return Err(REFUSED); }
    file.rewind().map_err(|_| REFUSED)?;
    Ok(file)
}

fn relative(base: &Path, name: &str) -> Result<PathBuf, &'static str> {
    let rel = Path::new(name);
    if name.is_empty() || name.contains('\\') || name.split('/').any(|part| {
        !matches!(Path::new(part).components().collect::<Vec<_>>().as_slice(), [Component::Normal(_)])
    }) || rel.components().any(|c| !matches!(c, Component::Normal(_))) { return Err(REFUSED); }
    // Manifest paths use portable '/' separators; construct native paths a component at a time.
    let full = name.split('/').fold(base.to_path_buf(), |mut path, part| { path.push(part); path });
    if !full.to_str().is_some_and(crate::boundary::local_path) { return Err(REFUSED); }
    Ok(full)
}

impl Release {
    pub fn load() -> Result<Self, &'static str> {
        if PINS.len() != 64 { return Err(REFUSED); }
        let exe = std::env::current_exe().map_err(|_| REFUSED)?;
        let root = exe.parent().ok_or(REFUSED)?.to_owned();
        let state = root.parent().ok_or(REFUSED)?.join("m0-synthetic-home");
        Self::verify(root, state, PINS, ID)
    }

    fn verify(root: PathBuf, state: PathBuf, pin: &str, id: &str) -> Result<Self, &'static str> {
        let mut held = protect_tree(&root)?;
        held.extend(protect_tree(&state)?);
        let telemetry = state.join("telemetry");
        held.extend(protect_tree(&telemetry)?);
        let manifest = digest_file(&root.join("activation.json"), pin, 512 * 1024)?;
        let activation: Activation = serde_json::from_reader(manifest).map_err(|_| REFUSED)?;
        if activation.build_id != id || activation.assembly.len() > 64 || activation.fixture.len() > 512 { return Err(REFUSED); }
        let release = Self { root, state, telemetry, activation, _path_locks: held };
        for name in release.activation.assembly.keys() { release.resource(name)?; }
        for name in release.activation.fixture.keys() { release.fixture_file(name)?; }
        release.exact_inventory(&release.root.join("runtime"), "runtime", &release.activation.assembly)?;
        release.exact_inventory(&release.root.join("workers"), "workers", &release.activation.assembly)?;
        release.exact_inventory(&release.telemetry, "telemetry", &release.activation.fixture)?;
        for required in ["runtime/node.exe", "workers/live-monitor.mjs", "workers/hermes-stream-reader.mjs"] { release.resource(required)?; }
        // Retain directory identity; immutable files are verified again when used.
        Ok(release)
    }

    pub fn resource(&self, name: &str) -> Result<(PathBuf, Vec<File>), &'static str> {
        self.resource_checked(name, &|_| Ok(()))
    }
    pub(crate) fn resource_checked(&self, name: &str, check: Check<'_>) -> Result<(PathBuf, Vec<File>), &'static str> {
        check("resource")?;
        let path = relative(&self.root, name)?;
        let mut held = protect_tree_checked(path.parent().ok_or(REFUSED)?,check)?;
        held.push(digest_checked(&path, self.activation.assembly.get(name).ok_or(REFUSED)?, 160 * 1024 * 1024,check)?);
        Ok((path, held))
    }

    pub fn fixture_file(&self, name: &str) -> Result<(PathBuf, Vec<File>), &'static str> {
        let path = relative(&self.state, name)?;
        let mut held = protect_tree(path.parent().ok_or(REFUSED)?)?;
        held.push(digest_file(&path, self.activation.fixture.get(name).ok_or(REFUSED)?, LIMIT)?);
        Ok((path, held))
    }

    pub fn json(&self, name: &str) -> Result<serde_json::Value, &'static str> {
        let (_, mut handles) = self.fixture_file(name)?;
        serde_json::from_reader(handles.last_mut().ok_or(REFUSED)?).map_err(|_| REFUSED)
    }

    fn exact_inventory(&self, directory: &Path, prefix: &str, pins: &BTreeMap<String, String>) -> Result<(), &'static str> {
        self.inventory_checked(directory,prefix,pins,&|_| Ok(()))
    }
    fn inventory_checked(&self, directory: &Path, prefix: &str, pins: &BTreeMap<String,String>, check: Check<'_>) -> Result<(), &'static str> {
        fn scan(directory: &Path, prefix: &str, pins: &BTreeMap<String, String>, seen: &mut BTreeSet<String>, check: Check<'_>) -> Result<(), &'static str> {
            check("inventory")?;
            let _held = protect_tree_checked(directory,check)?;
            for item in directory.read_dir().map_err(|_| REFUSED)? {
                check("entry")?;
                let item = item.map_err(|_| REFUSED)?;
                let leaf = item.file_name();
                let name = format!("{prefix}/{}", leaf.to_str().ok_or(REFUSED)?);
                let md = item.path().symlink_metadata().map_err(|_| REFUSED)?;
                if md.file_attributes() & REPARSE != 0 { return Err(REFUSED); }
                if md.is_dir() && pins.keys().any(|key| key.starts_with(&format!("{name}/"))) {
                    scan(&item.path(), &name, pins, seen, check)?;
                } else if md.is_file() && pins.contains_key(&name) {
                    seen.insert(name);
                } else { return Err(REFUSED); }
            }
            Ok(())
        }
        let mut seen = BTreeSet::new();
        scan(directory, prefix, pins, &mut seen, check)?;
        if seen.len() != pins.keys().filter(|key| key.starts_with(&format!("{prefix}/"))).count() { return Err(REFUSED); }
        Ok(())
    }

    pub(crate) fn telemetry_input(&self, check: Check<'_>) -> Result<(Vec<String>, Vec<File>), &'static str> {
        self.inventory_checked(&self.telemetry, "telemetry", &self.activation.fixture, check)?;
        let prefix = "telemetry/hermes-stream-local/";
        let pins: Vec<_> = self.activation.fixture.iter().filter(|(k,_)| k.starts_with("telemetry/")).collect();
        if pins.len() != 257 {return Err(REFUSED)}
        let mut locks=protect_tree_checked(&self.telemetry.join("hermes-stream-local"),check)?;
        let mut records=Vec::with_capacity(pins.len());
        for (index,(name,pin)) in pins.into_iter().enumerate() {
            check("telemetry-open")?;
            // This release admits the generated M0 seed only, not other telemetry formats.
            if name != &format!("{prefix}00000000-0000-4000-8000-{:012}.json",index+1) { return Err(REFUSED); }
            let mut file = plain_file(&relative(&self.state,name)?)?;
            if file.metadata().map_err(|_| REFUSED)?.len() > 4096 {return Err(REFUSED)}
            let mut bytes=Vec::new();
            check("telemetry-read")?;
            (&mut file).take(4097).read_to_end(&mut bytes).map_err(|_| REFUSED)?;
            if bytes.len()>4096 || hex(&Sha256::digest(&bytes)) != *pin { return Err(REFUSED); }
            check("telemetry-authenticated")?;
            records.push(String::from_utf8(bytes).map_err(|_| REFUSED)?);
            locks.push(file);
        }
        Ok((records,locks))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Tmp(PathBuf);
    impl Tmp {
        fn new() -> Self {
            let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            let dir = std::env::temp_dir().join(format!("hub-m0-test-{}-{nonce}", std::process::id()));
            std::fs::create_dir(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path { &self.0 }
    }
    impl Drop for Tmp { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); } }
    fn synthetic_dispatch() -> (Tmp,Release) {
        let tmp=Tmp::new(); let root=tmp.path().join("release"); let state=tmp.path().join("fixture");
        let telemetry=state.join("telemetry"); let stream=telemetry.join("hermes-stream-local");
        let workers=root.join("workers");
        for dir in [&stream,&workers,&root.join("runtime")] {std::fs::create_dir_all(dir).unwrap();}
        let mut assembly=BTreeMap::new(); let mut fixture=BTreeMap::new();
        let runtime=root.join("runtime/node.exe"); std::fs::copy(env!("HUB_M0_TEST_NODE"),&runtime).unwrap();
        assembly.insert("runtime/node.exe".into(),sha(&std::fs::read(runtime).unwrap()));
        let late=stream.join("late.json");
        let script=format!(r#"import fs from 'node:fs';
if (process.argv[2] !== '--m0-pinned-stdin-v1' || process.permission.has('fs.read',{}) || process.permission.has('fs.read',{})) process.exit(3);
try {{fs.readFileSync({});process.exit(6)}}catch(e){{if(e.code!=='ERR_ACCESS_DENIED')process.exit(7);}}
let chunks=[];for await(const b of process.stdin)chunks.push(b);let samples=JSON.parse(Buffer.concat(chunks)).map(s=>JSON.parse(s));
if(samples.length!==257)process.exit(4);
let stream=samples.sort((a,b)=>b.completed_at_ms-a.completed_at_ms).slice(0,8).map(s=>({{completedAt:new Date(s.completed_at_ms).toISOString(),model:s.model,kind:'client_text_stream',tps:40,ttftMs:1000,e2eMs:3000,contextPct:null,reasoningMs:null,promptTokens:100,outputTokens:50,reasoningTokens:10}}));
console.log(JSON.stringify({{checkedAt:new Date().toISOString(),sources:[{{id:'antigravity',label:'Antigravity',state:'unavailable',detail:'Completed generation telemetry · coverage may be partial',events:[]}},{{id:'hermes',label:'Hermes',state:'unavailable',detail:'Turn completion only · not streaming speed',events:[],usage:null,stream}}]}}));"#,serde_json::to_string(&late).unwrap(),serde_json::to_string(&telemetry).unwrap(),serde_json::to_string(&late).unwrap());
        for (name,bytes) in [("workers/live-monitor.mjs",script.as_bytes()),("workers/hermes-stream-reader.mjs",b"".as_slice())] {
            std::fs::write(relative(&root,name).unwrap(),bytes).unwrap(); assembly.insert(name.into(),sha(bytes));
        }
        for i in 1..=257 {
            let name=format!("telemetry/hermes-stream-local/00000000-0000-4000-8000-{i:012}.json");
            let bytes=serde_json::to_vec(&serde_json::json!({"version":1,"model":format!("Fixture-{i}"),"completed_at_ms":1000000+i*1000,"first_text_ms":1000,"request_ms":3000,"output_span_ms":1000,"output_tokens":50,"reasoning_tokens":10,"prompt_tokens":100,"text_delivery_tps":40,"text_delta_count":2})).unwrap();
            std::fs::write(relative(&state,&name).unwrap(),&bytes).unwrap(); fixture.insert(name,sha(&bytes));
        }
        let release=Release{root,state,telemetry,activation:Activation{build_id:"test".into(),fixture,assembly},_path_locks:vec![]};
        (tmp,release)
    }
    #[test] fn r3_dispatch_protocol_conserves_257_and_denies_late_name() {
        let (_tmp,release)=synthetic_dispatch(); let stream=release.telemetry.join("hermes-stream-local"); let late=stream.join("late.json");
        for _ in 0..2 {
            let result=crate::worker::sample_checked(&release,&|phase| {
                if phase=="before-spawn" {
                    std::fs::write(&late,b"not admitted").unwrap();
                    let leaf=stream.join("00000000-0000-4000-8000-000000000001.json");
                    assert!(std::fs::OpenOptions::new().write(true).open(leaf).is_err());
                }
                Ok(())
            }).unwrap();
            std::fs::remove_file(&late).unwrap();
            let rows=result["sources"][1]["stream"].as_array().unwrap(); assert_eq!(rows.len(),8);
            for (i,row) in rows.iter().enumerate() {assert_eq!(row["model"],format!("Fixture-{}",257-i));}
        }
        assert_eq!(stream.read_dir().unwrap().count(),257);
        for (name,pin) in &release.activation.fixture {assert_eq!(sha(&std::fs::read(relative(&release.state,name).unwrap()).unwrap()),*pin);}
    }
    // Integration gate: the production JS owner must implement the protocol;
    // a synthetic protocol double passing does not make the real worker green.
    #[test] fn r3_shipped_worker_repeats_exact_fixture_protocol() {
        let (_tmp,mut release)=synthetic_dispatch();
        for (key,bytes) in [
            ("workers/live-monitor.mjs",include_bytes!("../../live-monitor.mjs").as_slice()),
            ("workers/hermes-stream-reader.mjs",include_bytes!("../../hermes-stream-reader.mjs").as_slice())
        ] {
            std::fs::write(relative(&release.root,key).unwrap(),bytes).unwrap();
            release.activation.assembly.insert(key.into(),sha(bytes));
        }
        for _ in 0..2 {
            let run=crate::worker::lifecycle::Run::new(std::time::Instant::now()+crate::worker::TIMEOUT);
            let report=crate::worker::monitor(&release,&run, |_| {}).expect("shipped pinned-stdin worker must complete");
            let rows=report["sources"][1]["stream"].as_array().unwrap();
            assert_eq!(rows.len(),8);
            for (i,row) in rows.iter().enumerate(){assert_eq!(row["model"],format!("Fixture-{}",257-i));}
        }
        assert_eq!(release.telemetry.join("hermes-stream-local").read_dir().unwrap().count(),257);
        for (name,pin) in &release.activation.fixture {assert_eq!(sha(&std::fs::read(relative(&release.state,name).unwrap()).unwrap()),*pin);}
    }
    #[test] fn r3_refuses_inaccurate_completed_sample() {
        let (_tmp,mut release)=synthetic_dispatch();
        let key="workers/live-monitor.mjs";
        let file=relative(&release.root,key).unwrap(); let accurate=std::fs::read_to_string(&file).unwrap();
        let run=|| crate::worker::lifecycle::Run::new(std::time::Instant::now()+crate::worker::TIMEOUT);
        assert!(crate::worker::monitor(&release,&run(), |_| {}).is_ok());
        for mutation in ["stream.reverse();", "stream.pop();", "stream[0].completedAt=stream[1].completedAt;", "stream[0].model='wrong';", "stream[0].tps=0;", "stream[0].unexpected=true;"] {
            let wrong=accurate.replace("console.log",&format!("{mutation}console.log"));
            std::fs::write(&file,&wrong).unwrap();release.activation.assembly.insert(key.into(),sha(wrong.as_bytes()));
            assert!(crate::worker::monitor(&release,&run(), |_| {}).is_err(),"accepted {mutation}");
        }
    }
    #[test] fn r3_deadline_and_latched_visibility_at_each_dispatch_phase() {
        use crate::worker::lifecycle::{CANCELLED,EXPIRED,Lifecycle};
        use std::time::{Duration,Instant};
        let (_tmp,release)=synthetic_dispatch();
        for phase in ["start","resource","tree","ancestor","file-open","hash-chunk","hash-complete","inventory","entry","telemetry-open","telemetry-read","telemetry-authenticated","encode","before-spawn","after-spawn","child-io","child-exit","post-cleanup","decode","validate-record","completed","locks-released"] {
            for expiry in [false,true] {
                let life=Lifecycle::new(); life.visibility(true);
                let deadline=Instant::now()+Duration::from_secs(60); let ticket=life.begin(deadline).unwrap();
                let observed=std::cell::Cell::new(false);
                let result=crate::worker::sample_checked(&release,&|name| {
                    if name==phase {
                        observed.set(true);
                        if expiry {return ticket.run.check_at(deadline);}
                        life.visibility(false);life.visibility(true);
                    }
                    ticket.run.check(name)
                });
                assert!(observed.get(),"missing {phase}");
                assert_eq!(result.unwrap_err(),if expiry {EXPIRED}else{CANCELLED},"{phase}");
                if !expiry {assert_eq!(ticket.publish(1),Err(CANCELLED));}
            }
        }
    }
    fn sha(b: &[u8]) -> String { hex(&Sha256::digest(b)) }
    #[test]
    fn manifest_slash_paths_are_normalized_only_after_validation() {
        let base = Path::new(r"C:\M0\release");
        assert_eq!(relative(base, "frontend/app.js").unwrap().to_str(), Some(r"C:\M0\release\frontend\app.js"));
        for key in ["frontend//app.js", "frontend/../app.js", "frontend/app.js:alias", "frontend/file*", "/frontend/app.js"] {
            assert!(relative(base, key).is_err(), "{key}");
        }
    }
    #[test]
    fn r3_wrong_leaf_case_is_refused_even_with_matching_bytes() {
        let root = Tmp::new();
        std::fs::write(root.path().join("Actual.json"), b"fixed").unwrap();
        assert!(digest_file(&root.path().join("Actual.json"), &sha(b"fixed"), 10).is_ok());
        assert!(digest_file(&root.path().join("actual.json"), &sha(b"fixed"), 10).is_err());
    }

    #[test]
    fn tamper_links_and_replacement_are_refused() {
        let root = Tmp::new();
        let input = root.path().join("worker.mjs");
        std::fs::write(&input, b"fixed").unwrap();
        let held = digest_file(&input, &sha(b"fixed"), 10).unwrap();
        assert!(std::fs::write(&input, b"change").is_err());
        assert!(std::fs::rename(&input, root.path().join("replaced")).is_err());
        drop(held);
        std::fs::write(&input, b"change").unwrap();
        assert!(digest_file(&input, &sha(b"fixed"), 10).is_err());
        assert!(digest_file(&input, &sha(b"change"), 5).is_err());
        let link = root.path().join("link.mjs");
        std::fs::hard_link(&input, &link).unwrap();
        assert!(digest_file(&link, &sha(b"change"), 10).is_err());
        assert!(relative(root.path(), "../outside").is_err());
    }
}
