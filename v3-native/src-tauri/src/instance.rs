// Local Windows-session mutex. A second shortcut launch restores the original
// main window rather than starting another tray monitor or snapshot worker.
#[cfg(windows)]
pub struct Instance(*mut std::ffi::c_void);
#[cfg(windows)]
impl Instance {
 pub fn acquire()->Option<Self>{
  use std::{ffi::c_void,ptr::null_mut};
  #[link(name="kernel32")]
  unsafe extern "system" {
   fn CreateMutexW(attributes:*mut c_void,initial_owner:i32,name:*const u16)->*mut c_void;
   fn GetLastError()->u32;
   fn CloseHandle(handle:*mut c_void)->i32;
  }
  #[link(name="user32")]
  unsafe extern "system" {
   fn FindWindowW(class:*const u16,title:*const u16)->*mut c_void;
   fn ShowWindow(window:*mut c_void,command:i32)->i32;
   fn SetForegroundWindow(window:*mut c_void)->i32;
  }
  let name:Vec<u16>="Local\\AIUsageHubM0Fixture_20261203".encode_utf16().chain(Some(0)).collect();
  unsafe{
   let h=CreateMutexW(null_mut(),0,name.as_ptr());
   let last=GetLastError();
   if h.is_null(){return None;}
   if last==183{
    CloseHandle(h);
    let title:Vec<u16>="AI Usage Hub | M0 Synthetic Fixture".encode_utf16().chain(Some(0)).collect();
    let w=FindWindowW(std::ptr::null(),title.as_ptr());
    if !w.is_null(){ShowWindow(w,9);SetForegroundWindow(w);}
    return None;
   }
   Some(Self(h))
  }
 }
}
#[cfg(windows)]
impl Drop for Instance{
 fn drop(&mut self){
  #[link(name="kernel32")]
  unsafe extern "system"{fn CloseHandle(handle:*mut std::ffi::c_void)->i32;}
  unsafe{CloseHandle(self.0);}
 }
}
