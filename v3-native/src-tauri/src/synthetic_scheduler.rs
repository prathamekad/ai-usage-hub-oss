//! Monotonic native scheduling owner, independent of WebView event delivery.
use crate::refresh_service::{Coordinator, Decision, Settings, Trigger};
use std::{sync::{Arc, atomic::{AtomicBool, Ordering}, Condvar, Mutex}, thread, time::{Duration,Instant}};

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ResultKind { Published, NotPublished, Unresolved }
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Schedule { Started(u64), Joined(u64), Unavailable }

fn valid_interval(milliseconds:u64)->bool{matches!(milliseconds,300_000|900_000|1_800_000|3_600_000)}

type Work = Box<dyn FnMut(Trigger,&AtomicBool)->ResultKind + Send + 'static>;

struct Job { id:u64, trigger:Trigger, cancel:Arc<AtomicBool> }
struct State { clock:Coordinator, pending:Option<Job>, active:Option<(Trigger,Arc<AtomicBool>)>, closed:bool, unresolved:bool }
struct Shared { started:Instant, state:Mutex<State>, wake:Condvar }

impl Shared {
    fn now(&self)->u64 {self.started.elapsed().as_millis().try_into().unwrap_or(u64::MAX)}
    fn request(&self,s:&mut State, trigger:Trigger)->Schedule {
        if s.closed||s.unresolved||s.active.as_ref().is_some_and(|(_,cancel)|cancel.load(Ordering::Acquire)) {return Schedule::Unavailable;}
        match s.clock.request(self.now(),trigger) {
            Decision::Start(id)=>{
                let cancel=Arc::new(AtomicBool::new(false));
                s.active=Some((trigger,Arc::clone(&cancel)));
                s.pending=Some(Job{id,trigger,cancel});
                self.wake.notify_one();
                Schedule::Started(id)
            }
            Decision::Join(id)=>Schedule::Joined(id),
            _=>Schedule::Unavailable,
        }
    }
}

pub(crate) struct Scheduler { shared:Arc<Shared>, owner:Option<thread::JoinHandle<()>> }
impl Scheduler {
    pub(crate) fn start(mut settings:Settings, mut job:Work)->Self {
        if !valid_interval(settings.interval_ms){settings.local_authorized=false;}
        let shared=Arc::new(Shared{started:Instant::now(),state:Mutex::new(State{
            clock:Coordinator::new(0,settings),pending:None,active:None,closed:false,unresolved:false,
        }),wake:Condvar::new()});
        let owner={
            let shared=Arc::clone(&shared);
            thread::spawn(move||{
                let Ok(mut s)=shared.state.lock() else{return};
                shared.request(&mut s,Trigger::Startup);
                loop{
                    if s.closed {break;}
                    if let Some(work)=s.pending.take(){
                        drop(s); // No blocking operation under the admission lock.
                        let result=std::panic::catch_unwind(std::panic::AssertUnwindSafe(||job(work.trigger,&work.cancel)))
                            .unwrap_or(ResultKind::Unresolved);
                        let Ok(next)=shared.state.lock() else{return};s=next;
                        let cancelled=work.cancel.load(Ordering::Acquire);
                        s.unresolved|=result==ResultKind::Unresolved||(result==ResultKind::Published&&cancelled);
                        let confirmed=result==ResultKind::Published&&!cancelled;
                        if !s.clock.finish(shared.now(),work.id,confirmed){s.unresolved=true;}
                        s.active=None;
                        continue;
                    }
                    let due=if s.unresolved {None} else {s.clock.next_due()};
                    if let Some(due)=due {
                        let wait=due.saturating_sub(shared.now());
                        if wait==0 {
                            shared.request(&mut s,Trigger::Timer);
                        }else{
                            let Ok((next,_))=shared.wake.wait_timeout(s,Duration::from_millis(wait))else{return};s=next;
                        }
                    }else{
                        let Ok(next)=shared.wake.wait(s)else{return};s=next;
                    }
                }
            })
        };
        Self{shared,owner:Some(owner)}
    }
    pub(crate) fn manual(&self)->Schedule{
        self.shared.state.lock().map(|mut s|self.shared.request(&mut s,Trigger::Manual)).unwrap_or(Schedule::Unavailable)
    }
    // `settings` must come from persisted validated readback, not the UI value.
    pub(crate) fn configure(&self,settings:Settings)->bool{
        if !valid_interval(settings.interval_ms){return false;}
        let Ok(mut s)=self.shared.state.lock()else{return false};
        if !s.clock.configure(self.shared.now(),settings){return false;}
        if let Some((trigger,cancel))=&s.active {
            if !settings.local_authorized||(!settings.background&&matches!(trigger,Trigger::Timer|Trigger::Resume)){
                cancel.store(true,Ordering::Release);
            }
        }
        self.shared.wake.notify_one();true
    }
    fn stop(&mut self)->bool{
        if let Ok(mut s)=self.shared.state.lock(){
            s.closed=true;s.clock.shutdown();
            if let Some((_,cancel))=&s.active {cancel.store(true,Ordering::Release);}
        }
        self.shared.wake.notify_one();
        self.owner.take().is_none_or(|h|h.join().is_ok())
    }
    pub(crate) fn shutdown(mut self)->bool{self.stop()}
}
impl Drop for Scheduler { fn drop(&mut self){self.stop();} }

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    fn settings() -> Settings { Settings{local_authorized:true,on_launch:false,..Settings::default()} }
    #[test]
    fn repeated_manual_dispatch_coalesces_while_a_worker_is_live_and_shutdown_drains() {
        let (started,observed)=mpsc::sync_channel(1);
        let (exited,drained)=mpsc::sync_channel(1);
        let s=Scheduler::start(settings(),Box::new(move |trigger,cancel|{
            started.send(trigger).unwrap();
            while !cancel.load(Ordering::Acquire){thread::sleep(Duration::from_millis(2));}
            exited.send(()).unwrap();ResultKind::NotPublished
        }));
        assert_eq!(s.manual(),Schedule::Started(1));
        assert_eq!(observed.recv_timeout(Duration::from_secs(2)).unwrap(),Trigger::Manual);
        assert_eq!(s.manual(),Schedule::Joined(1));
        assert!(s.configure(Settings{background:false,..settings()}));
        assert!(s.shutdown());
        assert!(drained.try_recv().is_ok());
    }
    #[test]
    fn indeterminate_completion_withholds_further_dispatch() {
        let (started,observed)=mpsc::sync_channel(1);
        let s=Scheduler::start(settings(),Box::new(move |_,_|{started.send(()).unwrap();ResultKind::Unresolved}));
        assert_eq!(s.manual(),Schedule::Started(1));
        observed.recv_timeout(Duration::from_secs(2)).unwrap();
        let until = Instant::now()+Duration::from_secs(2);
        loop {
            match s.manual() { Schedule::Unavailable=>break, Schedule::Joined(1)=>{}, other=>panic!("unexpected dispatch {other:?}") }
            assert!(Instant::now()<until);thread::yield_now();
        }
        assert!(s.shutdown());
    }
}
