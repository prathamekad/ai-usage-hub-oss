//! Exactly one background drain may authorize a subsequent Tauri exit.
use std::{sync::{Arc, atomic::{AtomicU8, Ordering}}, thread};

const IDLE: u8 = 0;
const DRAINING: u8 = 1;
const READY: u8 = 2;

#[derive(Default)]
pub(crate) struct DeferredExit(Arc<AtomicU8>);

impl DeferredExit {
    pub(crate) fn ready(&self) -> bool { self.0.load(Ordering::Acquire) == READY }

    pub(crate) fn start(&self, drain: impl FnOnce() -> bool + Send + 'static, exit: impl FnOnce() + Send + 'static) {
        if self.0.compare_exchange(IDLE, DRAINING, Ordering::AcqRel, Ordering::Acquire).is_err() {
            return;
        }
        let phase = Arc::clone(&self.0);
        // On spawn failure, panic, or negative drainage confirmation, stay deferred.
        let _ = thread::Builder::new().name("aiuh-native-drain".into()).spawn(move || {
            if drain() {
                phase.store(READY, Ordering::Release);
                exit();
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::mpsc, thread, time::Duration};

    #[test]
    fn first_request_drains_off_caller_and_only_success_allows_exit() {
        let gate = DeferredExit::default();
        let caller = thread::current().id();
        let (started, observe_start) = mpsc::channel();
        let (release, wait_release) = mpsc::channel();
        let (exit, observe_exit) = mpsc::channel();
        gate.start(move || {
            started.send(thread::current().id()).unwrap();
            wait_release.recv_timeout(Duration::from_secs(2)).is_ok()
        }, move || exit.send(()).unwrap());
        assert_ne!(observe_start.recv_timeout(Duration::from_secs(2)).unwrap(), caller);
        assert!(!gate.ready());
        gate.start(|| panic!("duplicate drain"), || panic!("duplicate exit"));
        assert!(observe_exit.try_recv().is_err());
        release.send(()).unwrap();
        observe_exit.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(gate.ready());
    }

    #[test]
    fn failed_drain_permanently_withholds_clean_exit() {
        let gate = DeferredExit::default();
        let (exit, observe_exit) = mpsc::channel();
        gate.start(|| false, move || exit.send(()).unwrap());
        assert_eq!(observe_exit.recv_timeout(Duration::from_secs(2)), Err(mpsc::RecvTimeoutError::Disconnected));
        assert!(!gate.ready());
        let (exit, observe_exit) = mpsc::channel();
        gate.start(|| true, move || exit.send(()).unwrap());
        assert_eq!(observe_exit.recv_timeout(Duration::from_secs(2)), Err(mpsc::RecvTimeoutError::Disconnected));
        assert!(!gate.ready());
    }
}
