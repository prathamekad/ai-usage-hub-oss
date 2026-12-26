use std::{sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}}, time::Instant};

pub(crate) const CANCELLED: &str = "Fixture monitor worker cancelled";
pub(crate) const EXPIRED: &str = "Fixture monitor worker timed out";
pub(crate) struct Run {
    deadline: Instant,
    cancelled: AtomicBool,
}
impl Run {
    pub(crate) fn new(deadline: Instant) -> Self { Self { deadline, cancelled: false.into() } }
    pub(crate) fn check(&self, _phase: &'static str) -> Result<(), &'static str> {
        self.check_at(Instant::now())
    }
    pub(crate) fn check_at(&self, now:Instant) -> Result<(), &'static str> {
        if self.cancelled.load(Ordering::Acquire) { Err(CANCELLED) }
        else if now >= self.deadline { Err(EXPIRED) } else { Ok(()) }
    }
}
#[derive(Default)]
struct State { visible: bool, stopped: bool, active: Option<Arc<Run>>, on_drain: Option<Box<dyn FnOnce()+Send>> }
pub(crate) struct Lifecycle(Mutex<State>);
impl Lifecycle {
    pub(crate) const fn new() -> Self { Self(Mutex::new(State{visible:false,stopped:false,active:None,on_drain:None})) }
    pub(crate) fn visibility(&self, visible: bool) {
        if let Ok(mut state)=self.0.lock() {
            if let Some(run)=&state.active { run.cancelled.store(true, Ordering::Release); }
            state.visible = visible;
        }
    }
    pub(crate) fn shutdown(&self) { if let Ok(mut state)=self.0.lock() {
            if let Some(run)=&state.active { run.cancelled.store(true, Ordering::Release); }
            state.stopped = true;
        } }
    pub(crate) fn defer_exit(&self, after:Box<dyn FnOnce()+Send>) -> bool {
        // The callback only queues a new exit request; never block the UI thread.
        let mut state=self.0.lock().unwrap_or_else(|poison|poison.into_inner());
        state.stopped=true;
        if let Some(run)=&state.active {
            run.cancelled.store(true, Ordering::Release);
            if state.on_drain.is_none(){state.on_drain=Some(after)}
            true
        } else {false}
    }
    pub(crate) fn begin(&self, deadline: Instant) -> Option<Ticket<'_>> {
        let mut state = self.0.lock().ok()?;
        if state.stopped || !state.visible || state.active.is_some() { return None; }
        let run = Arc::new(Run::new(deadline));
        state.active = Some(run.clone()); Some(Ticket{run, lifecycle:self})
    }
}
pub(crate) struct Ticket<'a> { pub(crate) run: Arc<Run>, lifecycle: &'a Lifecycle }
impl Ticket<'_> {
    pub(crate) fn publish<T>(&self, value:T) -> Result<T,&'static str> {
        let state = self.lifecycle.0.lock().map_err(|_| CANCELLED)?;
        if !state.visible || state.stopped {return Err(CANCELLED)}
        self.run.check("publish")?; Ok(value)
    }
}
impl Drop for Ticket<'_> {
    fn drop(&mut self) {
        let after={
            let mut state=self.lifecycle.0.lock().unwrap_or_else(|poison|poison.into_inner());
            state.active=None; state.on_drain.take()
        };
        if let Some(callback)=after {callback();}
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    #[test] fn r3_repeated_request_hide_show_and_shutdown() {
        let life = Lifecycle::new(); let until = Instant::now()+Duration::from_secs(8);
        assert!(life.begin(until).is_none()); life.visibility(true);
        let first = life.begin(until).unwrap(); assert_eq!(first.publish(1),Ok(1));
        assert!(life.begin(until).is_none()); life.visibility(false); life.visibility(true);
        assert_eq!(first.publish(2),Err(CANCELLED)); assert_eq!(first.run.check("in flight"),Err(CANCELLED));
        drop(first); let next = life.begin(until).unwrap(); assert_eq!(next.publish(3),Ok(3));
        life.shutdown(); assert_eq!(next.run.check("in flight"),Err(CANCELLED));
        drop(next); life.visibility(true); assert!(life.begin(until).is_none());
    }
    #[test] fn r3_normal_exit_waits_once_for_active_cleanup() {
        use std::sync::atomic::AtomicU32;
        let life=Lifecycle::new(); life.visibility(true);
        let active=life.begin(Instant::now()+Duration::from_secs(8)).unwrap();
        let count=Arc::new(AtomicU32::new(0));
        for _ in 0..2 {
            let counter=count.clone();
            assert!(life.defer_exit(Box::new(move||{counter.fetch_add(1,Ordering::Relaxed);} )));
        }
        assert_eq!(active.publish(1),Err(CANCELLED));assert_eq!(count.load(Ordering::Relaxed),0);
        drop(active);assert_eq!(count.load(Ordering::Relaxed),1);
        assert!(!life.defer_exit(Box::new(||panic!("already drained"))));
    }
    #[test] fn r3_expiry_at_publication_never_returns_a_value() {
        let life=Lifecycle::new(); life.visibility(true);
        let ticket=life.begin(Instant::now()).unwrap(); assert_eq!(ticket.publish(1),Err(EXPIRED));
    }
}
