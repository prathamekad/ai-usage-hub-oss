//! Reviewed Windows retained-handle primitives, scoped to the proposed fixture contract.
use std::{
    ffi::c_void,
    fs::{File, OpenOptions},
    io::{self, Read, Seek, Write},
    os::windows::{ffi::OsStrExt, fs::{MetadataExt, OpenOptionsExt}, io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle}},
    path::{Path, PathBuf},
    ptr::null_mut,
};

const REFUSED: &str = "Synthetic assembly not admitted";

pub(crate) struct Admission {
    pub(crate) node: PathBuf,
    pub(crate) worker: PathBuf,
    pub(crate) seed: PathBuf,
    stage: PathBuf,
    manifest_pin: String,
    seed_pin: String,
    seed_lock: File,
    _locks: Vec<File>,
}

const OPEN_REPARSE: u32 = 0x0020_0000;
const AUTHORIZATION: &[u8] = br#"{"version":1,"purpose":"authorized-synthetic-home"}"#;
const STATE_RECORD: &str = "native-bootstrap-v1";

pub(crate) struct PrivateState {
    path: PathBuf,
    home: PathBuf,
    _lease: File,
    _seed: File,
    _authorization: File,
    _directories: Vec<File>,
}

impl PrivateState {
    /// Only the fixed sibling of the admitted stage may hold mutable state.
    /// The wrapper owns selection of a disposable, non-production run root.
    pub(crate) fn open(path: &Path, admission: &mut Admission) -> Result<Self, &'static str> {
        Self::open_checked(path, admission).map_err(|_| REFUSED)
    }

    pub(crate) fn path(&self) -> &Path { &self.path }
    pub(crate) fn home(&self) -> &Path { &self.home }

    fn open_checked(path: &Path, admission: &mut Admission) -> io::Result<Self> {
        let run = admission.stage.parent().ok_or_else(refused)?;
        if admission.stage.as_os_str() != run.join("stage").as_os_str()
            || path.as_os_str() != run.join("state").as_os_str() {
            return Err(refused());
        }
        let mut directories = hold(run)?;
        let acl = PrivateAcl::new()?;
        let fresh = match acl.create_directory(path) {
            Ok(()) => true,
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => false,
            Err(e) => return Err(e),
        };
        let mut ids = String::new();
        write_directory_id(&mut ids, directories.last().ok_or_else(refused)?)?;
        let home = path.join("worker");
        let hermes = home.join(".hermes");
        let webview = path.join("webview");
        for dir in [path, &home, &hermes, &webview] {
            if fresh && dir != path { acl.create_directory(dir)?; }
            let held = hold(dir)?;
            let leaf = held.last().ok_or_else(refused)?;
            acl.verify(leaf, true)?;
            write_directory_id(&mut ids, leaf)?;
            directories.extend(held);
        }

        let record = format!("aiuh-private-state-v1\n{}\n{}\n{ids}", admission.manifest_pin, admission.seed_pin);
        let lease_path = path.join(STATE_RECORD);
        // The exclusive record handle is retained across worker and WebView use.
        // A crash before writing the record leaves an intentionally refused root.
        let mut lease = if fresh {
            OpenOptions::new().read(true).write(true).create_new(true).share_mode(0).open(&lease_path)?
        } else {
            let mut file = OpenOptions::new().read(true).share_mode(0)
                .custom_flags(OPEN_REPARSE).open(&lease_path)?;
            acl.verify(&file, false)?;
            verify_record(&mut file, record.as_bytes())?;
            file
        };

        let authorization_path = home.join("synthetic-authorization.json");
        let seed_path = hermes.join("state.db");
        if fresh {
            let mut file = File::create_new(&authorization_path)?;
            file.write_all(AUTHORIZATION)?;
            file.sync_all()?;
            admission.copy_seed(&seed_path)?;
        }
        exact_inventory(&hermes, &["state.db"]).map_err(|_| refused())?;
        // The worker may use its own mutable output, but never a link, nested
        // directory, or file exposed to additional principals on restart.
        for entry in home.read_dir()? {
            let entry = entry?;
            let name = entry.file_name();
            if name == ".hermes" { continue; }
            if !name.to_str().is_some_and(worker_state_name) { return Err(refused()); }
            let file = open_metadata(&entry.path())?;
            acl.verify(&file, false)?;
        }
        let seed_metadata = open_metadata(&seed_path)?;
        acl.verify(&seed_metadata, false)?;
        let seed = crate::custody::digest_file(&seed_path, &admission.seed_pin, 32 * MIB)
            .map_err(|_| refused())?;
        acl.verify(&seed, false)?;
        let mut authorization = OpenOptions::new().read(true).share_mode(1)
            .custom_flags(OPEN_REPARSE).open(authorization_path)?;
        acl.verify(&authorization, false)?;
        verify_record(&mut authorization, AUTHORIZATION)?;
        if fresh {
            acl.verify(&lease, false)?;
            lease.write_all(record.as_bytes())?;
            lease.sync_all()?;
        }
        Ok(Self { path: path.to_owned(), home, _lease: lease, _seed: seed,
            _authorization: authorization, _directories: directories })
    }
}

fn refused() -> io::Error { io::Error::new(io::ErrorKind::PermissionDenied, REFUSED) }

fn open_metadata(path: &Path) -> io::Result<File> {
    OpenOptions::new().access_mode(0x0002_0080) // READ_CONTROL | FILE_READ_ATTRIBUTES
        .share_mode(1).custom_flags(OPEN_REPARSE).open(path)
}

fn worker_state_name(name: &str) -> bool {
    if matches!(name, "synthetic-authorization.json" | "operational-settings-v1.json"
        | "api-account-profiles-v1.json" | "api-account-profiles-v1.json.tmp"
        | "subscription-ledger-v2.json" | "subscription-ledger-v2.json.tmp"
        | "subscription-observations-v1.json" | "subscription-observations-v1.json.tmp"
        | "usage.db" | "usage.db-wal" | "usage.db-shm" | "usage.db-journal") {
        return true;
    }
    let Some(uuid) = name.strip_prefix("operational-settings-v1.json.in-progress-") else { return false; };
    uuid.len() == 36 && uuid.bytes().enumerate().all(|(i, b)| {
        if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() && !b.is_ascii_uppercase() }
    })
}

fn hold(path: &Path) -> io::Result<Vec<File>> {
    crate::custody::protect_tree(path).map_err(|_| refused())
}

fn verify_record(file: &mut File, expected: &[u8]) -> io::Result<()> {
    let mut buf = Vec::new();
    file.take(expected.len() as u64 + 1).read_to_end(&mut buf)?;
    if buf != expected { return Err(refused()); }
    Ok(())
}

#[repr(C)]
struct SecurityAttributes { length: u32, descriptor: *mut c_void, inherit: i32 }
#[repr(C)]
struct FileId { volume: u64, id: [u8; 16] }
#[repr(C)]
struct FileStandardInfo { allocation: i64, size: i64, links: u32, deleting: u8, directory: u8 }

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentProcess() -> RawHandle;
    fn LocalFree(memory: *mut c_void) -> *mut c_void;
    fn CreateDirectoryW(path: *const u16, attributes: *const SecurityAttributes) -> i32;
    fn GetFileInformationByHandleEx(file: RawHandle, class: i32, info: *mut c_void, size: u32) -> i32;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn OpenProcessToken(process: RawHandle, access: u32, token: *mut RawHandle) -> i32;
    fn GetTokenInformation(token: RawHandle, class: i32, info: *mut c_void, size: u32, required: *mut u32) -> i32;
    fn ConvertSidToStringSidW(sid: *const c_void, result: *mut *mut u16) -> i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl: *const u16, revision: u32,
        result: *mut *mut c_void, length: *mut u32) -> i32;
    fn ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor: *const c_void, revision: u32,
        requested: u32, result: *mut *mut u16, length: *mut u32) -> i32;
    fn GetSecurityInfo(object: RawHandle, kind: i32, requested: u32, owner: *mut *mut c_void,
        group: *mut *mut c_void, dacl: *mut *mut c_void, sacl: *mut *mut c_void,
        descriptor: *mut *mut c_void) -> u32;
}

struct LocalMemory(*mut c_void);
impl Drop for LocalMemory {
    fn drop(&mut self) { unsafe { LocalFree(self.0); } }
}

fn sddl_text(text: *mut u16) -> io::Result<String> {
    if text.is_null() { return Err(refused()); }
    let _text = LocalMemory(text.cast());
    let mut len = 0;
    while unsafe { *text.add(len) } != 0 { len += 1; }
    String::from_utf16(unsafe { std::slice::from_raw_parts(text, len) }).map_err(|_| refused())
}

fn render_security(descriptor: *const c_void) -> io::Result<String> {
    let mut text = null_mut();
    if unsafe { ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, 1, 5, &mut text, null_mut()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    sddl_text(text)
}

struct PrivateAcl {
    descriptor: LocalMemory,
    // Render expected SDDL with the same API to account for well-known SID aliases.
    directory: String,
    file: String,
}

impl PrivateAcl {
    fn new() -> io::Result<Self> {
        let mut token = null_mut();
        if unsafe { OpenProcessToken(GetCurrentProcess(), 8, &mut token) } == 0 { // TOKEN_QUERY
            return Err(io::Error::last_os_error());
        }
        let token = unsafe { OwnedHandle::from_raw_handle(token) };
        let mut size = 0;
        if unsafe { GetTokenInformation(token.as_raw_handle(), 1, null_mut(), 0, &mut size) } != 0
            || io::Error::last_os_error().raw_os_error() != Some(122) || size == 0 || size > 4096 {
            return Err(refused());
        }
        let mut user = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
        if unsafe { GetTokenInformation(token.as_raw_handle(), 1, user.as_mut_ptr().cast(), size, &mut size) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // TOKEN_USER begins with a SID pointer into the aligned buffer above.
        let mut text = null_mut();
        if unsafe { ConvertSidToStringSidW(user[0] as *const c_void, &mut text) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let sid = sddl_text(text)?;
        let descriptor = Self::descriptor(&format!("O:{sid}D:P(A;OICI;FA;;;{sid})"))?;
        let directory = render_security(descriptor.0)?;
        let file_descriptor = Self::descriptor(&format!("O:{sid}D:(A;ID;FA;;;{sid})"))?;
        let file = render_security(file_descriptor.0)?;
        // Per-user ACL, not a security boundary against that same user or administrators.
        Ok(Self { descriptor, directory, file })
    }

    fn descriptor(sddl: &str) -> io::Result<LocalMemory> {
        let wide: Vec<u16> = sddl.encode_utf16().chain(Some(0)).collect();
        let mut descriptor = null_mut();
        if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(wide.as_ptr(), 1, &mut descriptor, null_mut()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(LocalMemory(descriptor))
    }

    fn create_directory(&self, path: &Path) -> io::Result<()> {
        let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        let attributes = SecurityAttributes { length: size_of::<SecurityAttributes>() as u32,
            descriptor: self.descriptor.0, inherit: 0 };
        if unsafe { CreateDirectoryW(wide.as_ptr(), &attributes) } == 0 { return Err(io::Error::last_os_error()); }
        Ok(())
    }

    fn verify(&self, file: &File, directory: bool) -> io::Result<()> {
        let metadata = file.metadata()?;
        if metadata.file_attributes() & 0x400 != 0 || metadata.is_dir() != directory { return Err(refused()); }
        if !directory {
            let info: FileStandardInfo = file_info(file, 1)?; // FileStandardInfo
            if info.links != 1 || info.deleting != 0 || info.directory != 0 { return Err(refused()); }
        }
        let mut descriptor = null_mut();
        let error = unsafe { GetSecurityInfo(file.as_raw_handle(), 1, 5, null_mut(), null_mut(),
            null_mut(), null_mut(), &mut descriptor) }; // SE_FILE_OBJECT, OWNER | DACL
        if error != 0 { return Err(io::Error::from_raw_os_error(error as i32)); }
        let descriptor = LocalMemory(descriptor);
        let actual = render_security(descriptor.0)?;
        let expected = if directory { &self.directory } else { &self.file };
        if actual != *expected { return Err(refused()); }
        Ok(())
    }
}

fn file_info<T>(file: &File, class: i32) -> io::Result<T> {
    // Only called with the matching repr(C) Win32 output type above.
    let mut info = std::mem::MaybeUninit::<T>::uninit();
    if unsafe { GetFileInformationByHandleEx(file.as_raw_handle(), class, info.as_mut_ptr().cast(), size_of::<T>() as u32) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { info.assume_init() })
}

fn write_directory_id(ids: &mut String, directory: &File) -> io::Result<()> {
    use std::fmt::Write as _;
    let identity: FileId = file_info(directory, 18)?; // FileIdInfo
    write!(ids, "{:016x}:", identity.volume).map_err(|_| refused())?;
    for byte in identity.id { write!(ids, "{byte:02x}").map_err(|_| refused())?; }
    ids.push('\n');
    Ok(())
}

const MANIFEST: &str = "synthetic-runtime-v1.json";
const MIB: u64 = 1024 * 1024;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    version: u8,
    kind: String,
    artifacts: Artifacts,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Artifacts {
    #[serde(rename = "runtime/node.exe")]
    node: String,
    #[serde(rename = "workers/synthetic-pipeline.mjs")]
    pipeline: String,
    #[serde(rename = "workers/synthetic-worker.mjs")]
    worker: String,
    #[serde(rename = "seed/hermes-state.db")]
    seed: String,
}

fn digest_format(digest: &str) -> bool {
    digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

// The caller must acquire `expected_digest` from independent custody. No pin
// is obtained from the assembly, process environment, PATH or IPC. This
// function deliberately has no launch authority and is not a guest sandbox.
impl Admission {
    // The seed is opened once under held custody. Copy from that handle, not
    // by reopening a source pathname; a fresh private target is mandatory.
    pub(crate) fn copy_seed(&mut self, destination:&Path)->io::Result<u64> {
        if !destination.to_str().is_some_and(crate::boundary::local_path) || destination.starts_with(&self.stage) {
            return Err(refused());
        }
        let held = hold(destination.parent().ok_or_else(refused)?)?;
        PrivateAcl::new()?.verify(held.last().ok_or_else(refused)?, true)?;
        let mut output=File::create_new(destination)?;
        self.seed_lock.rewind()?;
        let bytes=io::copy(&mut self.seed_lock,&mut output)?;
        output.sync_all()?;
        Ok(bytes)
    }
}

fn exact_inventory(directory: &Path, names: &[&str]) -> Result<(), &'static str> {
    let mut count = 0;
    for entry in directory.read_dir().map_err(|_| REFUSED)? {
        let name = entry.map_err(|_| REFUSED)?.file_name();
        if !names.iter().any(|expected| name == *expected) { return Err(REFUSED); }
        count += 1;
    }
    if count != names.len() { return Err(REFUSED); }
    Ok(())
}

pub(crate) fn admit(root: &Path, expected_digest: &str) -> Result<Admission, &'static str> {
    if !digest_format(expected_digest) { return Err(REFUSED); }
    let mut locks = crate::custody::protect_tree(root).map_err(|_| REFUSED)?;
    exact_inventory(root, &["runtime", "workers", "seed", MANIFEST])?;
    for home in ["runtime", "workers", "seed"] {
        locks.extend(crate::custody::protect_tree(&root.join(home)).map_err(|_| REFUSED)?);
    }
    let mut manifest = crate::custody::digest_file(&root.join(MANIFEST), expected_digest, 4096).map_err(|_| REFUSED)?;
    let parsed: Manifest = serde_json::from_reader(&mut manifest).map_err(|_| REFUSED)?;
    if parsed.version != 1 || parsed.kind != "aiuh-synthetic-runtime" { return Err(REFUSED); }
    locks.push(manifest);
    let node = root.join("runtime").join("node.exe");
    let pipeline = root.join("workers").join("synthetic-pipeline.mjs");
    let worker = root.join("workers").join("synthetic-worker.mjs");
    let seed = root.join("seed").join("hermes-state.db");
    let seed_pin = parsed.artifacts.seed.clone();
    for (path, digest, cap) in [(&node, parsed.artifacts.node, 160*MIB),
        (&pipeline, parsed.artifacts.pipeline, 16*MIB), (&worker, parsed.artifacts.worker, MIB),
        (&seed, parsed.artifacts.seed, 32*MIB)] {
        if !digest_format(&digest) { return Err(REFUSED); }
        locks.push(crate::custody::digest_file(path, &digest, cap).map_err(|_| REFUSED)?);
    }
    for (directory, names) in [("", &["runtime", "workers", "seed", MANIFEST][..]),
        ("runtime", &["node.exe"][..]),
        ("workers", &["synthetic-pipeline.mjs", "synthetic-worker.mjs"][..]),
        ("seed", &["hermes-state.db"][..])] {
        let path = if directory.is_empty() { root.to_owned() } else { root.join(directory) };
        exact_inventory(&path, names)?;
    }
    let seed_lock=locks.pop().ok_or(REFUSED)?;
    Ok(Admission { node, worker, seed, stage: root.to_owned(), manifest_pin: expected_digest.to_owned(),
        seed_pin, seed_lock, _locks: locks })
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::{fs, io, os::windows::fs::OpenOptionsExt, time::{SystemTime, UNIX_EPOCH}};

    const ASSETS: [(&str, &[u8]); 4] = [("runtime/node.exe", b"fixture-node-bytes"),
        ("workers/synthetic-pipeline.mjs", b"fixture-worker-bytes"),
        ("workers/synthetic-worker.mjs", b"fixture-entry-bytes"),
        ("seed/hermes-state.db", b"fixture-seed-bytes")];
    fn sha(bytes: &[u8]) -> String { Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect() }
    struct Fixture { root: PathBuf, pin: String }
    impl Fixture {
        fn new() -> Self {
            let nonce=SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let root=std::env::temp_dir().join(format!("aiuh-admission-{}-{nonce}",std::process::id()));
            fs::create_dir(&root).unwrap();
            for d in ["runtime","workers","seed"] { fs::create_dir(root.join(d)).unwrap(); }
            let mut pins=std::collections::BTreeMap::new();
            for (name, bytes) in ASSETS { fs::write(root.join(name), bytes).unwrap(); pins.insert(name,sha(bytes)); }
            let manifest=serde_json::to_vec(&serde_json::json!({"version":1,"kind":"aiuh-synthetic-runtime","artifacts":pins})).unwrap();
            fs::write(root.join("synthetic-runtime-v1.json"),&manifest).unwrap();
            Self {root,pin:sha(&manifest)}
        }
    }
    impl Drop for Fixture { fn drop(&mut self) {let _=fs::remove_dir_all(&self.root);} }
    fn open_write(path: &Path) -> io::Result<File> { fs::OpenOptions::new().write(true).share_mode(7).open(path) }

    #[test]
    fn authenticated_inputs_retain_deny_write_custody() {
        let f=Fixture::new();
        assert!(open_write(&f.root.join("seed/hermes-state.db")).is_ok());
        let admitted=admit(&f.root,&f.pin).expect("matching independent pin and exact inventory must admit");
        assert_eq!(admitted.node,f.root.join("runtime/node.exe"));
        assert_eq!(admitted.worker,f.root.join("workers/synthetic-worker.mjs"));
        assert_eq!(admitted.seed,f.root.join("seed/hermes-state.db"));
        for (name,_) in ASSETS { assert_eq!(open_write(&f.root.join(name)).unwrap_err().raw_os_error(),Some(32)); }
        drop(admitted);
        assert!(open_write(&f.root.join("seed/hermes-state.db")).is_ok());
    }
    #[test]
    fn no_ambient_pin_or_candidate_remint_and_no_extra_or_replaced_input() {
        let f=Fixture::new();
        assert!(admit(&f.root, "").is_err());
        assert!(admit(&f.root.join(".."),&f.pin).is_err());
        let extra=f.root.join("seed/unlisted.db"); fs::write(&extra,b"fixture").unwrap();
        assert!(admit(&f.root,&f.pin).is_err()); fs::remove_file(extra).unwrap();
        let seed=f.root.join("seed/hermes-state.db"); fs::write(&seed,b"changed-fixture").unwrap();
        assert!(admit(&f.root,&f.pin).is_err()); fs::write(seed,b"fixture-seed-bytes").unwrap();
        let manifest=f.root.join("synthetic-runtime-v1.json");
        let altered=fs::read_to_string(&manifest).unwrap()+"
"; fs::write(manifest,altered).unwrap();
        assert!(admit(&f.root,&f.pin).is_err());
    }
    #[test]
    fn hardlinked_seed_is_refused_even_if_bytes_match() {
        let f=Fixture::new();
        let linked=f.root.with_extension("hardlink-test");
        fs::hard_link(f.root.join("seed/hermes-state.db"), linked).unwrap();
        let refused=admit(&f.root,&f.pin).is_err();
        fs::remove_file(f.root.with_extension("hardlink-test")).unwrap();
        assert!(refused);
    }

    #[test]
    fn admission_refuses_extra_top_level_entries() {
        let f=Fixture::new();
        assert!(admit(&f.root,&f.pin).is_ok());
        fs::create_dir(f.root.join("unlisted")).unwrap();
        assert!(admit(&f.root,&f.pin).is_err());
    }

    #[test]
    fn seed_copy_refuses_an_unprovisioned_destination() {
        let f=Fixture::new();
        let mut admitted=admit(&f.root,&f.pin).unwrap();
        let destination=f.root.with_extension("unprovisioned-state");
        fs::create_dir(&destination).unwrap();
        let target=destination.join("unadmitted.db");
        assert!(admitted.copy_seed(&target).is_err());
        assert!(!target.exists());
        fs::remove_dir(destination).unwrap();
    }

    #[test]
    fn native_private_state_restarts_but_refuses_a_second_owner_and_changed_seed() {
        let f=Fixture::new();
        let stage=f.root.join("stage");
        fs::create_dir(&stage).unwrap();
        for leaf in ["runtime", "workers", "seed", MANIFEST] {
            fs::rename(f.root.join(leaf), stage.join(leaf)).unwrap();
        }
        let mut admission=admit(&stage,&f.pin).unwrap();
        let state=f.root.join("state");
        fs::create_dir(&state).unwrap();
        assert!(PrivateState::open(&state,&mut admission).is_err());
        assert_eq!(state.read_dir().unwrap().count(),0);
        fs::remove_dir(&state).unwrap();
        let held=PrivateState::open(&state,&mut admission).expect("fresh private state admits");
        assert_eq!(held.path(), state);
        let seed=held.home().join(".hermes").join("state.db");
        assert_eq!(fs::read(&seed).unwrap(), ASSETS[3].1);
        assert_eq!(open_write(&seed).unwrap_err().raw_os_error(),Some(32));
        assert!(PrivateState::open(&state,&mut admission).is_err());
        let mutable=held.home().join("operational-settings-v1.json");
        fs::write(&mutable,b"fixture settings").unwrap();
        let extra=held.home().join("not-worker-state.db");
        fs::write(&extra,b"synthetic arbitrary data").unwrap();
        drop(held);
        assert!(PrivateState::open(&state,&mut admission).is_err());
        fs::remove_file(extra).unwrap();
        let reopened=PrivateState::open(&state,&mut admission).expect("restart retains state");
        assert_eq!(fs::read(mutable).unwrap(),b"fixture settings");
        drop(reopened);
        fs::write(&seed,b"tampered synthetic seed").unwrap();
        assert!(PrivateState::open(&state,&mut admission).is_err());
        fs::write(seed,ASSETS[3].1).unwrap();
        assert!(PrivateState::open(&state,&mut admission).is_ok());
        let webview=state.join("webview");
        let removed=state.join("different-webview");
        fs::rename(&webview, &removed).unwrap();
        PrivateAcl::new().unwrap().create_directory(&webview).unwrap();
        assert!(PrivateState::open(&state,&mut admission).is_err(),"valid ACL is not directory continuity");
        fs::remove_dir(webview).unwrap();
        fs::rename(removed,state.join("webview")).unwrap();
        assert!(PrivateState::open(&state,&mut admission).is_ok());
    }
}
