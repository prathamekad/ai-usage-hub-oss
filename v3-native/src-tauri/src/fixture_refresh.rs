// Fixture-only native scheduling adapter. No live paths, credentials, external
// workers, new IPC commands, or network. Input is admitted by Release::json.
use crate::refresh_service::{Service,Publisher,PublishOutcome,Completion,Request,Settings,Trigger};
use rusqlite::{Connection,params};
use serde_json::Value;
use std::{sync::{Arc,Mutex,Condvar},thread::{self,JoinHandle},time::{Instant,Duration}};
const MAX_BYTES:usize=32*1024*1024;
const REFUSED:&str="Fixture refresh unavailable";
#[derive(Clone)]
struct Store(Arc<Mutex<Connection>>);
impl Store{
 fn new(snapshot:&Value)->Result<Self,String>{
  let text=serde_json::to_string(snapshot).map_err(|_|REFUSED)?;
  if text.len()>MAX_BYTES{return Err(REFUSED.into())}
  let db=Connection::open_in_memory().map_err(|_|REFUSED)?;
  db.execute_batch("CREATE TABLE head(id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL, payload TEXT NOT NULL)").map_err(|_|REFUSED)?;
  db.execute("INSERT INTO head VALUES(1,0,?)",[text]).map_err(|_|REFUSED)?;
  Ok(Self(Arc::new(Mutex::new(db))))
 }
 fn read(&self)->Result<Value,String>{
  let db=self.0.lock().map_err(|_|REFUSED)?;
  let text:String=db.query_row("SELECT payload FROM head WHERE id=1",[],|r|r.get(0)).map_err(|_|REFUSED)?;
  if text.len()>MAX_BYTES{return Err(REFUSED.into())}
  serde_json::from_str(&text).map_err(|_|REFUSED.into())
 }
}
impl Publisher for Store{
 type Snapshot=Value;
 fn generation(&mut self)->Result<u64,()>{self.0.lock().map_err(|_|())?.query_row("SELECT generation FROM head WHERE id=1",[],|r|r.get(0)).map_err(|_|())}
 fn publish(&mut self,expected:u64,snapshot:Value)->PublishOutcome{
  let Ok(text)=serde_json::to_string(&snapshot)else{return PublishOutcome::RolledBack};
  if text.len()>MAX_BYTES{return PublishOutcome::RolledBack}
  let Some(next)=expected.checked_add(1).filter(|n|*n<=i64::MAX as u64)else{return PublishOutcome::RolledBack};
  let Ok(mut db)=self.0.lock()else{return PublishOutcome::Indeterminate};
  let Ok(tx)=db.transaction()else{return PublishOutcome::Indeterminate};
  match tx.execute("UPDATE head SET generation=?,payload=? WHERE id=1 AND generation=?",params![next,text,expected]){
   Ok(1)=>if tx.commit().is_ok(){PublishOutcome::Committed}else{PublishOutcome::Indeterminate},
   _=>if tx.rollback().is_ok(){PublishOutcome::RolledBack}else{PublishOutcome::Indeterminate}
  }
 }
}
fn settings(v:&Value)->Result<Settings,String>{
 if v["version"].as_u64()!=Some(1)||v["offline"].as_bool()!=Some(true){return Err(REFUSED.into())}
 let interval=v["refreshIntervalMinutes"].as_u64().filter(|n|[5,15,30,60].contains(n)).ok_or(REFUSED)?;
 Ok(Settings{interval_ms:interval*60000,background:v["runInBackground"].as_bool().ok_or(REFUSED)?,
 on_launch:v["refreshOnLaunch"].as_bool().ok_or(REFUSED)?,local_authorized:true})
}
struct Owner{service:Service<Store>,source:Value,epoch:Instant,#[cfg(test)] offset:std::sync::atomic::AtomicU64}
impl Owner{
 fn now(&self)->u64{
  let base=self.epoch.elapsed().as_millis().min(u64::MAX as u128) as u64;
  #[cfg(test)] { return base.saturating_add(self.offset.load(std::sync::atomic::Ordering::Acquire)); }
  #[cfg(not(test))] { base }
 }
 fn refresh(&self,trigger:Trigger)->Result<(),String>{
  // Read-only replay of the authenticated immutable fixture. Do not claim a
  // fresh collector observation or change the original generatedAt/range.
  match self.service.request(self.now(),trigger){
   Request::Start(t)=>match self.service.complete(self.now(),t,Ok(self.source.clone())){
     Completion::Published(_)=>Ok(()),_=>Err(REFUSED.into())},
   Request::NotDue|Request::Disabled if trigger!=Trigger::Manual=>Ok(()),
   _=>Err(REFUSED.into())
  }
 }
}
pub struct FixtureRefresh{
 owner:Arc<Owner>,store:Store,pages:crate::fixture_pages::Pages,
 stop:Arc<(Mutex<bool>,Condvar)>,thread:Mutex<Option<JoinHandle<()>>>
}
impl FixtureRefresh{
 pub fn new(source:Value,config:Value)->Result<Self,String>{
  let config=settings(&config)?;
  let pages=crate::fixture_pages::Pages::new(&source)?;
  let store=Store::new(&source)?;
  let owner=Arc::new(Owner{service:Service::new(0,config,store.clone()),source,epoch:Instant::now(),#[cfg(test)] offset:std::sync::atomic::AtomicU64::new(0)});
  owner.refresh(Trigger::Startup)?;
  let stop=Arc::new((Mutex::new(false),Condvar::new()));
  let signal=stop.clone();let o=owner.clone();
  let handle=thread::Builder::new().name("hub-fixture-refresh".into()).spawn(move||{
   let (lock,cv)=&*signal;
   let Ok(mut done)=lock.lock()else{return};
   while !*done{
    if o.service.next_due().is_some_and(|due|o.now()>=due){let _=o.refresh(Trigger::Timer);}
    let delay=o.service.next_due().map(|due|Duration::from_millis(due.saturating_sub(o.now()).max(1))).unwrap_or(Duration::from_secs(60));
    let Ok((guard,_))=cv.wait_timeout(done,delay)else{return};done=guard;
    if *done{break}
    // No window handle or renderer dependency. No catch-up replay.
    if o.service.next_due().is_some_and(|due|o.now()>=due){let _=o.refresh(Trigger::Timer);}
   }
  }).map_err(|_|REFUSED)?;
  Ok(Self{owner,store,pages,stop,thread:Mutex::new(Some(handle))})
 }
 pub fn snapshot(&self)->Result<Value,String>{self.store.read()}
 pub fn read(&self,from:&str,to:&str,mode:Option<&str>,generation:Option<u64>,section:Option<&str>,page:Option<usize>)->Result<Value,String>{
  if !self.pages.range_matches(from,to){return Err(REFUSED.into())}
  let db=self.store.0.lock().map_err(|_|REFUSED)?;
  let raw:u64=db.query_row("SELECT generation FROM head WHERE id=1",[],|r|r.get(0)).map_err(|_|REFUSED)?;
  let pin=raw.checked_add(1).filter(|g|*g<=9007199254740991).ok_or(REFUSED)?;
  match (mode,generation,section,page){
   (Some("head"),None,None,None)=>Ok(self.pages.head(pin)),
   (Some("page"),Some(g),Some(s),Some(p)) if g==pin&&s.len()<=129&&p<4096=>self.pages.page(g,s,p),
   // Backward-compatible smoke path only for small fixtures; bounded too.
   (None,None,None,None)=>{
    let text:String=db.query_row("SELECT payload FROM head WHERE id=1",[],|r|r.get(0)).map_err(|_|REFUSED)?;
    if text.len()>256*1024{return Err(REFUSED.into())}
    serde_json::from_str(&text).map_err(|_|REFUSED.into())
   },
   _=>Err(REFUSED.into())
  }
 }
 pub fn manual(&self)->Result<(),String>{
  let (lock,cv)=&*self.stop;let done=lock.lock().map_err(|_|REFUSED)?;
  if *done{return Err(REFUSED.into())}
  let r=self.owner.refresh(Trigger::Manual);cv.notify_one();r
 }
 pub fn shutdown(&self){
  let (lock,cv)=&*self.stop;
  if let Ok(mut done)=lock.lock(){*done=true;self.owner.service.shutdown();cv.notify_all();}
  if let Ok(mut slot)=self.thread.lock(){if let Some(h)=slot.take(){let _=h.join();}}
 }
}
impl Drop for FixtureRefresh{fn drop(&mut self){self.shutdown();}}
#[cfg(test)]
mod tests{
 use super::*;use serde_json::json;
 fn config()->Value{json!({"version":1,"offline":true,"refreshIntervalMinutes":5,"runInBackground":true,"refreshOnLaunch":false})}
 fn source()->Value{json!({"metadata":{"generatedAt":"2026-12-05T00:00:00.000Z","range":{"from":"2026-12-05","to":"2026-12-05"}},"fixture":true})}
 #[test]fn strict_settings(){let mut c=config();assert_eq!(settings(&c).unwrap().interval_ms,300000);c["offline"]=json!(false);assert!(settings(&c).is_err());c=config();c["refreshIntervalMinutes"]=json!(1);assert!(settings(&c).is_err());c=config();c["runInBackground"]=json!("true");assert!(settings(&c).is_err());}
 #[test]fn manual_replay_preserves_capture_and_shutdown_joins(){let r=FixtureRefresh::new(source(),config()).unwrap();assert_eq!(r.store.clone().generation(),Ok(0));r.manual().unwrap();assert_eq!(r.store.clone().generation(),Ok(1));assert_eq!(r.snapshot().unwrap(),source());r.shutdown();assert!(r.thread.lock().unwrap().is_none());assert!(r.manual().is_err());assert_eq!(r.store.clone().generation(),Ok(1));}
 #[test]fn startup_option_and_atomic_compare_and_swap(){let mut c=config();c["refreshOnLaunch"]=json!(true);let r=FixtureRefresh::new(source(),c).unwrap();let mut store=r.store.clone();assert_eq!(store.generation(),Ok(1));assert_eq!(store.publish(0,json!({"invalid":true})),PublishOutcome::RolledBack);assert_eq!(r.snapshot().unwrap(),source());r.shutdown();}
 #[test]fn pinned_read_rejects_old_generation_and_bad_shape(){
  let r=FixtureRefresh::new(source(),config()).unwrap();let d="2026-12-05";
  let h=r.read(d,d,Some("head"),None,None,None).unwrap();assert_eq!(h["generation"],1);
  assert!(r.read(d,d,Some("page"),Some(1),Some("metadata"),Some(0)).is_ok());
  assert!(r.read(d,d,Some("head"),Some(1),None,None).is_err());
  assert!(r.read("2026-12-04",d,Some("head"),None,None,None).is_err());
  r.manual().unwrap();assert!(r.read(d,d,Some("page"),Some(1),Some("metadata"),Some(0)).is_err());
  assert_eq!(r.read(d,d,Some("head"),None,None,None).unwrap()["generation"],2);r.shutdown();
 }
 fn advance(r:&FixtureRefresh,ms:u64){
  let (lock,cv)=&*r.stop;let _guard=lock.lock().unwrap();
  r.owner.offset.store(ms,std::sync::atomic::Ordering::Release);cv.notify_all();
 }
 #[test]fn timer_thread_refreshes_after_simulated_five_minute_wake_without_window(){
  let r=FixtureRefresh::new(source(),config()).unwrap();
  assert_eq!(r.store.clone().generation(),Ok(0));advance(&r,300001);
  let deadline=Instant::now()+Duration::from_secs(2);
  while r.store.clone().generation()==Ok(0)&&Instant::now()<deadline{thread::sleep(Duration::from_millis(5));}
  assert_eq!(r.store.clone().generation(),Ok(1));assert_eq!(r.snapshot().unwrap(),source());
  r.shutdown();assert!(r.manual().is_err());assert_eq!(r.store.clone().generation(),Ok(1));
 }
 #[test]fn disabled_background_cannot_refresh_on_simulated_wake(){
  let mut c=config();c["runInBackground"]=json!(false);
  let r=FixtureRefresh::new(source(),c).unwrap();advance(&r,900000);
  assert_eq!(r.owner.service.next_due(),None);assert_eq!(r.store.clone().generation(),Ok(0));
  r.manual().unwrap();assert_eq!(r.store.clone().generation(),Ok(1));r.shutdown();
 }
}