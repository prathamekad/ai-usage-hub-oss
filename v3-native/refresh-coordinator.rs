// M6 native-owned scheduling decision core. Monotonic milliseconds supplied by
// the caller; no IO, provider access, WebView dependence or live timer here.
// The future native owner must serialize coordinator calls AND commit admission.
const MIN_INTERVAL_MS:u64=300_000;
const MAX_INTERVAL_MS:u64=86_400_000;
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Trigger {Startup,Manual,Timer,Resume}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Decision {Start(u64),Join(u64),NotDue,Disabled,InvalidClock,Exhausted}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub struct Settings {pub interval_ms:u64,pub background:bool,pub on_launch:bool,pub local_authorized:bool}
impl Default for Settings {fn default()->Self{Self{interval_ms:MIN_INTERVAL_MS,background:true,on_launch:true,local_authorized:false}}}
#[derive(Debug)]
pub struct Coordinator {
 settings:Settings,last_clock:u64,due:u64,active:Option<u64>,cancelled:bool,serial:u64,
 paused:bool,closed:bool,started:bool,last_success:Option<u64>,
}
impl Coordinator {
 pub fn new(now:u64,settings:Settings)->Self{
  let settings=Self::normalized(settings);
  Self{settings,last_clock:now,due:now.saturating_add(settings.interval_ms),active:None,cancelled:false,serial:0,paused:false,closed:false,started:false,last_success:None}
 }
 fn normalized(mut s:Settings)->Settings{s.interval_ms=s.interval_ms.clamp(MIN_INTERVAL_MS,MAX_INTERVAL_MS);s}
 fn clock(&mut self,now:u64)->bool{if now<self.last_clock{return false}self.last_clock=now;true}
 pub fn configure(&mut self,now:u64,s:Settings)->bool{
  if self.closed||!self.clock(now){return false}
  self.settings=Self::normalized(s);
  self.due=now.saturating_add(self.settings.interval_ms);
  if !self.settings.local_authorized&&self.active.is_some(){self.cancelled=true;}
  true
 }
 pub fn request(&mut self,now:u64,trigger:Trigger)->Decision{
  if !self.clock(now){return Decision::InvalidClock}
  if self.closed||self.paused||!self.settings.local_authorized{return Decision::Disabled}
  if trigger==Trigger::Startup{
   if self.started{return Decision::NotDue}
   self.started=true;
   if !self.settings.on_launch{return Decision::NotDue}
  }
  if matches!(trigger,Trigger::Timer|Trigger::Resume)&&!self.settings.background{return Decision::Disabled}
  if let Some(id)=self.active{return if self.cancelled{Decision::Disabled}else{Decision::Join(id)}}
  if matches!(trigger,Trigger::Timer|Trigger::Resume)&&now<self.due{return Decision::NotDue}
  let Some(id)=self.serial.checked_add(1) else{return Decision::Exhausted};
  self.serial=id;self.active=Some(id);self.cancelled=false;Decision::Start(id)
 }
 // Caller must commit within the same serialization boundary as this decision,
 // and call finish only after the actual worker is drained and commit resolved.
 pub fn may_publish(&self,id:u64)->bool{self.active==Some(id)&&!self.cancelled&&!self.closed&&!self.paused&&self.settings.local_authorized}
 pub fn admit_completion(&mut self,now:u64,id:u64)->bool{self.active==Some(id)&&self.clock(now)}
 pub fn finish(&mut self,now:u64,id:u64,committed:bool)->bool{
  if !self.clock(now)||self.active!=Some(id){return false}
  let accepted=committed&&self.may_publish(id);
  if accepted{self.last_success=Some(now);}
  self.active=None;self.cancelled=false;
  self.due=now.saturating_add(self.settings.interval_ms);true
 }
 pub fn pause(&mut self,now:u64)->bool{
  if self.closed||!self.clock(now){return false}
  self.paused=true;if self.active.is_some(){self.cancelled=true;}true
 }
 pub fn resume(&mut self,now:u64)->Decision{
  if self.closed{return Decision::Disabled}
  if !self.clock(now){return Decision::InvalidClock}
  self.paused=false;self.request(now,Trigger::Resume)
 }
 pub fn shutdown(&mut self){self.closed=true;self.cancelled=self.active.is_some();}
 pub fn next_due(&self)->Option<u64>{if self.closed||self.paused||!self.settings.local_authorized||!self.settings.background||self.active.is_some(){None}else{Some(self.due)}}
 pub fn last_success(&self)->Option<u64>{self.last_success}
}
#[cfg(test)]
mod tests{
 use super::*;
 fn settings()->Settings{Settings{local_authorized:true,..Settings::default()}}
 fn service()->Coordinator{Coordinator::new(0,settings())}
 #[test]fn default_is_fail_closed(){let mut c=Coordinator::new(0,Settings::default());assert_eq!(c.request(0,Trigger::Manual),Decision::Disabled);assert_eq!(c.next_due(),None);}
 #[test]fn five_minute_cadence_from_completion(){let mut c=service();assert_eq!(c.request(0,Trigger::Startup),Decision::Start(1));assert!(c.may_publish(1));assert!(c.finish(20,1,true));assert_eq!(c.next_due(),Some(300020));assert_eq!(c.request(300019,Trigger::Timer),Decision::NotDue);assert_eq!(c.request(300020,Trigger::Timer),Decision::Start(2));}
 #[test]fn coalesces_manual_timer_and_resume(){let mut c=service();assert_eq!(c.request(0,Trigger::Manual),Decision::Start(1));assert_eq!(c.request(300000,Trigger::Timer),Decision::Join(1));assert_eq!(c.resume(300001),Decision::Join(1));assert_eq!(c.request(300002,Trigger::Manual),Decision::Join(1));}
 #[test]fn suspend_gap_does_not_replay_missed_intervals(){let mut c=service();assert_eq!(c.resume(3_600_000),Decision::Start(1));assert!(c.finish(3_600_100,1,true));assert_eq!(c.request(3_600_101,Trigger::Timer),Decision::NotDue);}
 #[test]fn background_disabled_still_allows_explicit_manual(){let mut c=Coordinator::new(0,Settings{background:false,on_launch:false,..settings()});assert_eq!(c.request(0,Trigger::Startup),Decision::NotDue);assert_eq!(c.request(300000,Trigger::Timer),Decision::Disabled);assert_eq!(c.request(300000,Trigger::Manual),Decision::Start(1));}
 #[test]fn pause_latches_cancellation_until_drain(){let mut c=service();assert_eq!(c.request(0,Trigger::Manual),Decision::Start(1));assert!(c.pause(10));assert!(!c.may_publish(1));assert_eq!(c.resume(20),Decision::Disabled);assert_eq!(c.request(30,Trigger::Manual),Decision::Disabled);assert!(c.finish(40,1,false));assert_eq!(c.request(41,Trigger::Manual),Decision::Start(2));assert!(!c.may_publish(1));}
 #[test]fn revoked_local_authorization_blocks_late_commit(){let mut c=service();assert_eq!(c.request(0,Trigger::Manual),Decision::Start(1));assert!(c.configure(1,Settings::default()));assert!(c.configure(2,settings()));assert!(!c.may_publish(1));assert!(c.finish(3,1,true));assert_eq!(c.last_success(),None);}
 #[test]fn shutdown_never_rearms(){let mut c=service();c.request(0,Trigger::Manual);c.shutdown();assert!(!c.may_publish(1));assert!(c.finish(1,1,false));assert_eq!(c.next_due(),None);assert_eq!(c.resume(2),Decision::Disabled);}
 #[test]fn failed_refresh_retains_last_success_and_avoids_retry_storm(){let mut c=service();c.request(0,Trigger::Manual);c.finish(10,1,true);c.request(300010,Trigger::Timer);c.finish(300020,2,false);assert_eq!(c.last_success(),Some(10));assert_eq!(c.next_due(),Some(600020));}
 #[test]fn interval_changes_are_clamped(){let mut c=service();assert!(c.configure(1,Settings{interval_ms:1,..settings()}));assert_eq!(c.next_due(),Some(300001));assert!(c.configure(2,Settings{interval_ms:600000,..settings()}));assert_eq!(c.next_due(),Some(600002));}
 #[test]fn clock_regression_and_stale_completion_refused(){let mut c=service();c.request(10,Trigger::Manual);assert_eq!(c.request(9,Trigger::Timer),Decision::InvalidClock);assert!(!c.finish(11,9,true));assert!(c.may_publish(1));assert!(c.finish(12,1,true));assert!(!c.finish(13,1,true));}
 #[test]fn startup_once_even_when_no_window_exists(){let mut c=service();assert_eq!(c.request(0,Trigger::Startup),Decision::Start(1));c.finish(1,1,true);assert_eq!(c.request(2,Trigger::Startup),Decision::NotDue);}
}