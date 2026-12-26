// Separate shutdown smoke for disposable, authenticated fixture releases only.
// The host/guest harness must independently observe the actual worker process.
// Neither an armed marker nor this in-process witness alone proves clean exit.
use std::{fs::OpenOptions,io::Write,sync::atomic::{AtomicBool,AtomicU64,Ordering},time::{Duration,Instant,SystemTime,UNIX_EPOCH}};
use tauri::{AppHandle,Manager,ipc::IpcResponse};
static ARMED:AtomicBool=AtomicBool::new(false);
static DEFERRED:AtomicBool=AtomicBool::new(false);
static FAILED:AtomicBool=AtomicBool::new(false);
static CANCELLED:AtomicBool=AtomicBool::new(false);
static DEFERRED_MS:AtomicU64=AtomicU64::new(0);
fn now_ms()->u64 {SystemTime::now().duration_since(UNIX_EPOCH).ok().and_then(|d|u64::try_from(d.as_millis()).ok()).unwrap_or(0)}
pub(crate) fn worker_finished(result:&Result<serde_json::Value,&'static str>){
    if ARMED.load(Ordering::Acquire)&&DEFERRED.load(Ordering::Acquire){
        if matches!(result,Err(reason) if *reason==crate::worker::lifecycle::CANCELLED){
            CANCELLED.store(true,Ordering::Release);
        }else{FAILED.store(true,Ordering::Release);}
    }
}

fn enabled(app:&AppHandle)->bool {app.state::<crate::smoke::Smoke>().shutdown_mode}
fn write(app:&AppHandle,name:&str,body:serde_json::Value)->Result<(),String>{
    let state=app.state::<crate::custody::Release>();
    let tmp=state.state.join(format!("{name}.in-progress"));
    let final_path=state.state.join(name);
    let mut f=OpenOptions::new().create_new(true).write(true).open(&tmp).map_err(|_|"shutdown witness open failed")?;
    f.write_all(body.to_string().as_bytes()).map_err(|_|"shutdown witness write failed")?;
    f.sync_all().map_err(|_|"shutdown witness sync failed")?;
    drop(f);
    std::fs::rename(tmp,final_path).map_err(|_|"shutdown witness rename failed".into())
}
pub(crate) fn on_deferred(app:&AppHandle){
    if enabled(app)&&ARMED.load(Ordering::Acquire){DEFERRED_MS.store(now_ms(),Ordering::Release);DEFERRED.store(true,Ordering::Release);}
}
pub(crate) fn on_drained(app:&AppHandle,code:i32)->i32{
    if !enabled(app){return code}
    if code!=0||!ARMED.load(Ordering::Acquire)||!DEFERRED.load(Ordering::Acquire)||FAILED.load(Ordering::Acquire)||!CANCELLED.load(Ordering::Acquire){return 68}
    let result=write(app,"native-shutdown-drained.json",serde_json::json!({
        "schema":1,"buildId":crate::custody::ID,"pid":std::process::id(),
        "exitDeferred":true,"ticketDrained":true,"workerCancelled":true,
        "deferredMs":DEFERRED_MS.load(Ordering::Acquire),"drainedMs":now_ms()
    }));
    if result.is_ok(){0}else{68}
}
pub(crate) fn run(app:&AppHandle){
    if !enabled(app){app.exit(68);return}
    let Some(window)=app.get_webview_window("monitor") else {app.exit(68);return};
    let handle=app.clone();
    let (tx,rx)=std::sync::mpsc::sync_channel::<bool>(1);
    let task=tauri::async_runtime::spawn(async move {
        // Retry only busy/null outcomes before the arm. No retry after child spawn.
        let retry=Instant::now()+Duration::from_secs(3);
        loop {
            let app=handle.clone();
            let signal=tx.clone();
            let result=crate::monitor::sample_with_observer(window.clone(),move|phase|{
                if phase!="after-spawn"||ARMED.swap(true,Ordering::AcqRel){return}
                let success=write(&app,"native-shutdown-armed.json",serde_json::json!({
                    "schema":1,"buildId":crate::custody::ID,"pid":std::process::id(),"phase":"after-spawn"
                })).is_ok();
                if !success { FAILED.store(true,Ordering::Release); }
                let _=signal.send(success);
                // Child has been spawned, but stdin has not yet been handed off.
                // Hold until the actual native ExitRequested handler defers exit.
                let until=Instant::now()+Duration::from_secs(5);
                while success&&!DEFERRED.load(Ordering::Acquire)&&Instant::now()<until{
                    std::thread::sleep(Duration::from_millis(5));
                }
                if !DEFERRED.load(Ordering::Acquire){FAILED.store(true,Ordering::Release);}
            }).await;
            if ARMED.load(Ordering::Acquire){break}
            let busy=match result {
                Ok(reply)=>reply.body().ok().and_then(|b|b.deserialize::<serde_json::Value>().ok()).is_some_and(|v|v.is_null()),
                Err(_)=>false,
            };
            if busy&&Instant::now()<retry {std::thread::sleep(Duration::from_millis(25));}
            else {let _=tx.send(false);break}
        }
    });
    // Dropping Tauri's join handle does not cancel the spawned task.
    drop(task);
    if rx.recv_timeout(Duration::from_secs(6))!=Ok(true){FAILED.store(true,Ordering::Release);app.exit(68);return}
    // Give the independent guest process observer time to hold an OS handle.
    std::thread::sleep(Duration::from_millis(2300));
    let handle=app.clone();
    if app.run_on_main_thread(move||crate::monitor::request_exit(&handle)).is_err(){
        FAILED.store(true,Ordering::Release);app.exit(68);
    }
}
