// M6 fixture integration. One serialized owner controls scheduling and commit.
// Collection must finish/drain outside the lock; only the owner publishes.
#[path="refresh-coordinator.rs"]
mod coordinator;
pub use coordinator::{Coordinator,Decision,Settings,Trigger};
use std::sync::Mutex;
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub struct Ticket {id:u64,base:u64}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Request {Start(Ticket),Join(u64),NotDue,Disabled,InvalidClock,Unavailable}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Completion {Published(u64),Cancelled,Failed,Rejected,Indeterminate}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum PublishOutcome {Committed,RolledBack,Indeterminate}
pub trait Publisher {
 type Snapshot;
 fn generation(&mut self)->Result<u64,()>;
 // Must be atomic: error leaves previous head unchanged. Success means
 // expected+1 committed. Caller does not retry a possibly committed operation.
 fn publish(&mut self,expected:u64,snapshot:Self::Snapshot)->PublishOutcome;
}
struct Inner<P>{coord:Coordinator,publisher:P,ticket:Option<Ticket>,uncertain:bool}
pub struct Service<P>{inner:Mutex<Inner<P>>}
impl<P:Publisher> Service<P>{
 pub fn new(now:u64,settings:Settings,publisher:P)->Self{Self{inner:Mutex::new(Inner{coord:Coordinator::new(now,settings),publisher,ticket:None,uncertain:false})}}
 fn dispatch(x:&mut Inner<P>,now:u64,d:Decision)->Request{
  match d {
   Decision::Start(id)=>match x.publisher.generation(){
    Ok(base) if base<u64::MAX=>{let t=Ticket{id,base};x.ticket=Some(t);Request::Start(t)},
    _=>{x.coord.finish(now,id,false);Request::Unavailable}
   },
   Decision::Join(id)=>Request::Join(id),
   Decision::NotDue=>Request::NotDue,Decision::Disabled=>Request::Disabled,
   Decision::InvalidClock=>Request::InvalidClock,Decision::Exhausted=>Request::Unavailable
  }
 }
 pub fn request(&self,now:u64,trigger:Trigger)->Request{
  let Ok(mut x)=self.inner.lock() else{return Request::Unavailable};
  if x.uncertain{return Request::Unavailable}
  let d=x.coord.request(now,trigger);Self::dispatch(&mut x,now,d)
 }
 pub fn resume(&self,now:u64)->Request{
  let Ok(mut x)=self.inner.lock() else{return Request::Unavailable};
  if x.uncertain{return Request::Unavailable}
  let d=x.coord.resume(now);Self::dispatch(&mut x,now,d)
 }
 pub fn configure(&self,now:u64,settings:Settings)->bool{self.inner.lock().map(|mut x|x.coord.configure(now,settings)).unwrap_or(false)}
 pub fn pause(&self,now:u64)->bool{self.inner.lock().map(|mut x|x.coord.pause(now)).unwrap_or(false)}
 pub fn shutdown(&self){if let Ok(mut x)=self.inner.lock(){x.coord.shutdown();}}
 pub fn next_due(&self)->Option<u64>{let x=self.inner.lock().ok()?;if x.uncertain{None}else{x.coord.next_due()}}
 pub fn last_success(&self)->Option<u64>{self.inner.lock().ok()?.coord.last_success()}
 // Only invoke after producer has actually drained. The caller's Result
 // does not attest process termination; native lifecycle integration must.
 pub fn complete(&self,now:u64,t:Ticket,result:Result<P::Snapshot,()>)->Completion{
  let Ok(mut x)=self.inner.lock() else{return Completion::Rejected};
  if x.ticket!=Some(t)||!x.coord.admit_completion(now,t.id){return Completion::Rejected}
  let status=if !x.coord.may_publish(t.id){Completion::Cancelled}
   else{match result{Err(())=>Completion::Failed,Ok(dto)=>match x.publisher.publish(t.base,dto){
    PublishOutcome::Committed=>Completion::Published(t.base+1),PublishOutcome::RolledBack=>Completion::Failed,
    PublishOutcome::Indeterminate=>{x.uncertain=true;Completion::Indeterminate}
   }}};
  x.coord.finish(now,t.id,matches!(status,Completion::Published(_)));x.ticket=None;status
 }
}
#[cfg(test)]
mod tests {
 use super::*;
 use std::{io::{BufRead,BufReader,Write},process::{Child,ChildStdin,ChildStdout,Command,Stdio},sync::{Arc,Barrier}};
 struct Mock{generation:u64,fail:bool}
 impl Publisher for Mock{type Snapshot=u64;fn generation(&mut self)->Result<u64,()>{Ok(self.generation)}fn publish(&mut self,expected:u64,_:u64)->PublishOutcome{if self.fail||expected!=self.generation{return PublishOutcome::RolledBack}self.generation+=1;PublishOutcome::Committed}}
 fn settings()->Settings{Settings{local_authorized:true,..Settings::default()}}
 fn mock()->Service<Mock>{Service::new(0,settings(),Mock{generation:0,fail:false})}
 fn ticket(r:Request)->Ticket{match r{Request::Start(t)=>t,_=>panic!("not started: {r:?}")}}
 #[test]fn single_owner_concurrent_requests(){let s=Arc::new(mock());let b=Arc::new(Barrier::new(9));let threads:Vec<_>=(0..8).map(|_|{let s=s.clone();let b=b.clone();std::thread::spawn(move||{b.wait();s.request(0,Trigger::Manual)})}).collect();b.wait();let decisions:Vec<_>=threads.into_iter().map(|h|h.join().unwrap()).collect();assert_eq!(decisions.iter().filter(|r|matches!(r,Request::Start(_))).count(),1);assert_eq!(decisions.iter().filter(|r|**r==Request::Join(1)).count(),7);}
 #[test]fn cancelled_work_never_commits_after_resume(){let s=mock();let t=ticket(s.request(0,Trigger::Manual));assert!(s.pause(1));assert_eq!(s.resume(2),Request::Disabled);assert_eq!(s.complete(3,t,Ok(7)),Completion::Cancelled);assert_eq!(s.last_success(),None);let t=ticket(s.request(4,Trigger::Manual));assert_eq!(t.base,0);assert_eq!(s.complete(5,t,Ok(8)),Completion::Published(1));}
 #[test]fn stale_or_regressed_completion_cannot_publish(){let s=mock();let t=ticket(s.request(10,Trigger::Manual));assert_eq!(s.complete(9,t,Ok(1)),Completion::Rejected);assert_eq!(s.complete(11,t,Ok(1)),Completion::Published(1));let t2=ticket(s.request(12,Trigger::Manual));assert_eq!(s.complete(13,t,Ok(1)),Completion::Rejected);assert_eq!(s.complete(14,t2,Ok(2)),Completion::Published(2));}
 #[test]fn failed_publisher_preserves_success_and_cadence(){let s=Service::new(0,settings(),Mock{generation:2,fail:true});let t=ticket(s.request(0,Trigger::Manual));assert_eq!(s.complete(1,t,Ok(9)),Completion::Failed);assert_eq!(s.next_due(),Some(300001));assert_eq!(s.last_success(),None);assert_eq!(ticket(s.request(2,Trigger::Manual)).base,2);}
 #[test]fn shutdown_refuses_commit(){let s=mock();let t=ticket(s.request(0,Trigger::Manual));s.shutdown();assert_eq!(s.complete(1,t,Ok(1)),Completion::Cancelled);assert_eq!(s.next_due(),None);}
 struct Uncertain;
 impl Publisher for Uncertain{type Snapshot=u64;fn generation(&mut self)->Result<u64,()>{Ok(1)}fn publish(&mut self,_:u64,_:u64)->PublishOutcome{PublishOutcome::Indeterminate}}
 #[test]fn unknown_commit_outcome_latches_no_retry(){let s=Service::new(0,settings(),Uncertain);let t=ticket(s.request(0,Trigger::Manual));assert_eq!(s.complete(1,t,Ok(5)),Completion::Indeterminate);assert_eq!(s.last_success(),None);assert_eq!(s.next_due(),None);assert_eq!(s.request(2,Trigger::Manual),Request::Unavailable);s.configure(3,settings());assert_eq!(s.resume(300003),Request::Unavailable);}
 // Real Node SQLite generation store, in-memory only, fixed synthetic protocol.
 // No production worker or credential paths. This is a fixture transport,
 // not an approved native process-launch/IPC implementation.
 struct Node {child:Child,input:ChildStdin,output:BufReader<ChildStdout>}
 impl Node{
  fn new()->Self{
   let mut child=Command::new(env!("HUB_M6_NODE")).env_clear().env("SystemRoot",std::env::var("SystemRoot").unwrap())
    .arg(env!("HUB_M6_FIXTURE")).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
   let input=child.stdin.take().unwrap();let output=BufReader::new(child.stdout.take().unwrap());Self{child,input,output}
  }
  fn ask(&mut self,line:&str)->Result<String,()>{writeln!(self.input,"{line}").map_err(|_|())?;self.input.flush().map_err(|_|())?;let mut reply=String::new();if self.output.read_line(&mut reply).map_err(|_|())?==0{return Err(())}Ok(reply.trim().to_owned())}
 }
 impl Drop for Node{fn drop(&mut self){let _=self.child.kill();let _=self.child.wait();}}
 impl Publisher for Node{type Snapshot=u64;fn generation(&mut self)->Result<u64,()>{self.ask("head")?.parse().map_err(|_|())}fn publish(&mut self,expected:u64,n:u64)->PublishOutcome{match self.ask(&format!("publish {expected} {n}")).as_deref(){Ok("ok")=>PublishOutcome::Committed,Ok("error")=>PublishOutcome::RolledBack,_=>PublishOutcome::Indeterminate}}}
 #[test]fn real_sqlite_publication_with_cancel_and_transaction_failure(){
  let s=Service::new(0,settings(),Node::new());let a=ticket(s.request(0,Trigger::Startup));
  assert_eq!(s.complete(1,a,Ok(12)),Completion::Published(1));assert_eq!(s.last_success(),Some(1));
  let b=ticket(s.request(2,Trigger::Manual));s.pause(3);assert_eq!(s.resume(4),Request::Disabled);assert_eq!(s.complete(5,b,Ok(99)),Completion::Cancelled);
  let c=ticket(s.request(6,Trigger::Manual));assert_eq!(c.base,1);
  // 999 triggers an actual SQLite abort during page insertion.
  assert_eq!(s.complete(7,c,Ok(999)),Completion::Failed);assert_eq!(s.last_success(),Some(1));
  {let mut x=s.inner.lock().unwrap();assert_eq!(x.publisher.ask("value").unwrap(),"12");}
  let d=ticket(s.request(300007,Trigger::Timer));assert_eq!(s.complete(300008,d,Ok(13)),Completion::Published(2));
  {let mut x=s.inner.lock().unwrap();assert_eq!(x.publisher.ask("value").unwrap(),"13");}
 }
}