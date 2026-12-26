// Actual native smoke lifecycle witness; no additional IPC surface.
use serde_json::{Value, json};
use std::{sync::{Arc, mpsc, atomic::{AtomicBool, Ordering}}, time::{Duration, Instant}};
use tauri::{AppHandle, Manager, ipc::{InvokeResponse, IpcResponse}};
use super::{invoke, classify};

fn visibility(app: &AppHandle, visible: bool) -> Result<(), String> {
    let (role, command) = if visible { ("main", "open_live_monitor") } else { ("monitor", "close_live_monitor") };
    if !matches!(invoke(app, role, command, json!({}))?, InvokeResponse::Ok(_)) {
        return Err(format!("native {command} did not resolve"));
    }
    let monitor = app.get_webview_window("monitor").ok_or("monitor not present")?;
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(2) {
        if monitor.is_visible().is_ok_and(|value| value == visible) { return Ok(()); }
        std::thread::sleep(Duration::from_millis(10));
    }
    Err(format!("native {command} did not transition visibility"))
}

pub(super) fn observe(app: &AppHandle) -> Result<Value, String> {
    let monitor = app.get_webview_window("monitor").ok_or("monitor not present")?;
    let held = |phase: &'static str, wait: Duration, hide_show: bool, expected: &'static str| {
        let window = monitor.clone();
        let released = Arc::new(AtomicBool::new(false));
        let started = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::sync_channel(1);
        let hold_until = Instant::now() + wait;
        let probe_release = released.clone();
        let probe_started = started.clone();
        drop(tauri::async_runtime::spawn(async move {
            let retry_until = Instant::now() + Duration::from_secs(2);
            let result = loop {
                let ready = probe_started.clone();
                let release = probe_release.clone();
                let next = crate::monitor::sample_with_observer(window.clone(), move |actual| {
                    if actual != phase || ready.swap(true, Ordering::AcqRel) { return; }
                    while Instant::now() < hold_until && !release.load(Ordering::Acquire) {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                }).await;
                match next {
                    Ok(reply) => match reply.body() {
                        Ok(body) => {
                            let value = body.deserialize::<Value>().map_err(|_| "native decode failed".to_owned());
                            if !probe_started.load(Ordering::Acquire) && Instant::now() < retry_until && value.as_ref().is_ok_and(Value::is_null) {
                                std::thread::sleep(Duration::from_millis(30));
                                continue;
                            }
                            break value;
                        }
                        Err(e) => break Err(e.to_string()),
                    },
                    Err(e) => break Err(e),
                }
            };
            let _ = tx.send(result);
        }));
        // Only the exact native phase is accepted; no channel is exposed to the renderer.
        let transitions = if hide_show {
            let ready_until = Instant::now() + Duration::from_secs(4);
            while !started.load(Ordering::Acquire) && Instant::now() < ready_until {
                std::thread::sleep(Duration::from_millis(5));
            }
            let result = if started.load(Ordering::Acquire) { visibility(app, false).and_then(|_| visibility(app, true)) }
                         else { Err("cancel witness phase not reached".into()) };
            released.store(true, Ordering::Release);
            result
        } else { Ok(()) };
        let response = rx.recv_timeout(Duration::from_secs(13)).map_err(|_| "lifecycle witness stalled")?;
        transitions?;
        let reached = started.load(Ordering::Acquire);
        if !reached || response.as_ref().err().map(String::as_str) != Some(expected) {
            let outcome = match &response { Ok(v) if v.is_null() => "empty reply", Ok(_) => "completed sample", Err(reason) => reason };
            return Err(format!("lifecycle witness {phase}: reached={reached}; expected {expected}; observed {outcome}"));
        }
        Ok::<_, String>(expected)
    };
    // Exercise timeout while the initial, positively corroborated monitor is
    // visible. Do not use the just-reopened window: the OS can still deliver
    // focus transitions from hide/show and a real cancellation takes priority.
    let timed_out = held("after-spawn", Duration::from_secs(11), false, crate::worker::lifecycle::EXPIRED)?;
    let cancelled = held("before-spawn", Duration::from_secs(7), true, crate::worker::lifecycle::CANCELLED)?;
    let start = Instant::now();
    let fresh = loop {
        let outcome = invoke(app, "monitor", "monitor_sample", json!({}))?;
        let good = classify("monitor-sample", "monitor_sample", outcome).0 == "allow";
        if good || start.elapsed() >= Duration::from_secs(2) { break good; }
        std::thread::sleep(Duration::from_millis(25));
    };
    if !fresh { return Err("a fresh monitor sample did not recover after cancellation and deadline".into()); }
    Ok(json!({"latchedHideShow":cancelled,"afterSpawnDeadline":timed_out,"freshSampleAfterwards":fresh}))
}
