// Native OS credential store for the account-management path.
// A bare round-trip is not that path. Account secrets use account UUIDs only.
// This is not Electron safeStorage and it does not store a provider key.
use std::ffi::c_void;
extern "system" {
    fn CredWriteW(credential: *const Credential, flags: u32) -> i32;
    fn CredReadW(target: *const u16, kind: u32, flags: u32, out: *mut *mut Credential) -> i32;
    fn CredDeleteW(target: *const u16, kind: u32, flags: u32) -> i32;
    fn CredFree(credential: *mut Credential);
}
#[repr(C)]
struct Credential {
    flags: u32, kind: u32, target: *mut u16, comment: *mut u16,
    last_written: i64, size: u32, blob: *mut u8, persist: u32,
    attribute_count: u32, attributes: *mut c_void, target_alias: *mut u16, user: *mut u16,
}
fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain(std::iter::once(0)).collect() }
const GENERIC: u32 = 1;
pub const ACCOUNT_PREFIX: &str = "AIUsageHub/account/";
pub fn is_account_id(id: &str) -> bool {
    let b = id.as_bytes();
    if b.len() != 36 { return false; }
    b.iter().enumerate().all(|(i, c)| match i {
        8 | 13 | 18 | 23 => *c == b'-',
        14 => matches!(*c, b'1'..=b'8'),
        19 => matches!(*c, b'8' | b'9' | b'a' | b'b' | b'A' | b'B'),
        _ => c.is_ascii_hexdigit(),
    })
}
pub fn account_target(account_id: &str) -> Result<String, ()> {
    if !is_account_id(account_id) { return Err(()); }
    Ok(format!("{ACCOUNT_PREFIX}{account_id}"))
}
fn os_error() -> i32 { std::io::Error::last_os_error().raw_os_error().unwrap_or(-1) }
fn write_target(target: &str, user_name: &str, secret: &[u8]) -> Result<(), i32> {
    if secret.is_empty() || secret.len() > 4096 { return Err(-1); }
    let mut name = wide(target);
    let mut user = wide(user_name);
    let mut blob = secret.to_vec();
    let credential = Credential {
        flags: 0, kind: GENERIC, target: name.as_mut_ptr(), comment: std::ptr::null_mut(),
        last_written: 0, size: u32::try_from(blob.len()).map_err(|_| -1)?, blob: blob.as_mut_ptr(),
        persist: 1, attribute_count: 0, attributes: std::ptr::null_mut(),
        target_alias: std::ptr::null_mut(), user: user.as_mut_ptr(),
    };
    if unsafe { CredWriteW(&credential, 0) } == 0 { return Err(os_error()); }
    Ok(())
}
pub fn put_account(account_id: &str, secret: &[u8]) -> Result<(), i32> {
    write_target(&account_target(account_id).map_err(|_| -1)?, "account", secret)
}
pub fn get_account(account_id: &str) -> Result<Option<Vec<u8>>, i32> {
    let name = wide(&account_target(account_id).map_err(|_| -1)?);
    let mut out = std::ptr::null_mut();
    if unsafe { CredReadW(name.as_ptr(), GENERIC, 0, &mut out) } == 0 {
        let err = os_error();
        return if err == 1168 { Ok(None) } else { Err(err) };
    }
    let copied = unsafe { std::slice::from_raw_parts((*out).blob, (*out).size as usize) }.to_vec();
    unsafe { CredFree(out); }
    Ok(Some(copied))
}
pub fn delete_account(account_id: &str) -> Result<(), i32> {
    let name = wide(&account_target(account_id).map_err(|_| -1)?);
    if unsafe { CredDeleteW(name.as_ptr(), GENERIC, 0) } == 0 {
        let err = os_error();
        if err != 1168 { return Err(err); }
    }
    Ok(())
}
pub fn round_trip(target: &str, secret: &[u8]) -> Result<Vec<u8>, i32> {
    let mut name = wide(target);
    let mut user = wide("synthetic");
    let mut blob = secret.to_vec();
    let credential = Credential {
        flags: 0, kind: 1, target: name.as_mut_ptr(), comment: std::ptr::null_mut(),
        last_written: 0, size: u32::try_from(blob.len()).map_err(|_| -1)?, blob: blob.as_mut_ptr(),
        persist: 1, attribute_count: 0, attributes: std::ptr::null_mut(),
        target_alias: std::ptr::null_mut(), user: user.as_mut_ptr(),
    };
    if unsafe { CredWriteW(&credential, 0) } == 0 { return Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(-1)); }
    let mut out = std::ptr::null_mut();
    let read = unsafe { CredReadW(name.as_ptr(), 1, 0, &mut out) };
    if read == 0 {
        unsafe { CredDeleteW(name.as_ptr(), 1, 0); }
        return Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(-1));
    }
    let copied = unsafe { std::slice::from_raw_parts((*out).blob, (*out).size as usize) }.to_vec();
    unsafe { CredFree(out); CredDeleteW(name.as_ptr(), 1, 0); }
    Ok(copied)
}
#[cfg(windows)]
#[test]
fn windows_credential_manager_round_trip_is_not_electron() {
    let target = format!("AIUsageHubSynthetic/{:x}", std::process::id() as u64);
    let secret = b"synthetic-not-a-provider-key";
    let got = round_trip(&target, secret).expect("os credential store");
    assert_eq!(got, secret);
    let name = wide(&target);
    let mut leftover = std::ptr::null_mut();
    assert_eq!(unsafe { CredReadW(name.as_ptr(), 1, 0, &mut leftover) }, 0);
}
#[cfg(windows)]
#[test]
fn account_management_path_stores_only_account_ids() {
    let id = "11111111-1111-4111-8111-111111111111";
    let secret = b"synthetic-account-secret";
    delete_account(id).ok();
    put_account(id, secret).expect("account put");
    assert_eq!(get_account(id).expect("account get").as_deref(), Some(secret.as_slice()));
    assert_eq!(account_target(id).unwrap(), format!("{ACCOUNT_PREFIX}{id}"));
    delete_account(id).expect("account delete");
    assert_eq!(get_account(id).expect("absent"), None);
    assert!(put_account("openai", secret).is_err());
    assert!(account_target("not-an-account").is_err());
}
