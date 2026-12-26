//! Actual admitted-bundle exercise using the normal native Rust test harness.
//! No application, external telemetry, or OS credentials are involved.
use crate::{custody, refresh_service::Settings, synthetic_admission::{admit,Admission,PrivateState},
    synthetic_exchange::{exchange_bounded,ExchangeError}, synthetic_scheduler::{Scheduler,ResultKind,Schedule}};
use serde_json::{json, Value};
use std::{os::windows::process::CommandExt, path::{Path,PathBuf}, process::Command,
    sync::{atomic::{AtomicBool,Ordering},mpsc},time::{Duration,Instant}};

fn job(runtime:&Admission,home:&Path,request:Value,cancel:&AtomicBool)->Result<Value,ExchangeError>{
    let payload=serde_json::to_vec(&request).map_err(|_|ExchangeError::Unavailable)?;
    let pipeline=runtime.worker.with_file_name("synthetic-pipeline.mjs");
    let mut cmd=Command::new(&runtime.node);
    cmd.current_dir(home).env_clear().env("SystemRoot",custody::system_root().map_err(|_|ExchangeError::Unavailable)?)
        // SQLite may spill large sort/group operations; route its temporary
        // files to the same private fixture state, never ambient Windows temp.
        .env("TEMP",home).env("TMP",home)
        .creation_flags(0x0800_0000).args(["--permission","--no-warnings"]);
    for file in [home,&runtime.worker,&pipeline] {cmd.arg(format!("--allow-fs-read={}",file.display()));}
    cmd.arg(format!("--allow-fs-write={}",home.display()));
    cmd.arg(&runtime.worker).arg("--aiuh-pinned-worker-v1").arg(home).args(["2026-12-01","2026-12-07"]);
    exchange_bounded(cmd,&payload,4096,272*1024,||cancel.load(Ordering::Acquire),Instant::now()+Duration::from_secs(25),|b|{
        let v:Value=serde_json::from_slice(b).ok()?;
        // Full EOF-delimited object. Test assertions below check exact identity
        // and per-operation claims; native IPC must use typed response decoding.
        v.get("status")?.as_str()?;
        Some(v)
    })
}

#[test]
#[ignore = "requires a freshly staged immutable synthetic fixture and external expected digest"]
fn admitted_bundle_runs_as_a_single_scheduled_worker() {
    let root=PathBuf::from(std::env::var_os("HUB_RUNTIME_STAGE").unwrap());
    let pin=std::env::var("HUB_RUNTIME_EXPECTED_TEST_PIN").unwrap();
    let mut permit=admit(&root,&pin).expect("immutable stage admitted by held handles");
    let state=root.with_file_name("state");
    assert!(!state.exists(),"the test never reuses mutable state");
    let private=PrivateState::open(&state,&mut permit).expect("private state and verified copied seed");
    let home=private.home().to_owned();
    let target=home.join(".hermes/state.db");
    assert_eq!(target.metadata().unwrap().len(),permit.seed.metadata().unwrap().len());
    assert!(permit.copy_seed(&target).is_err(),"do not overwrite an existing seed");
    let not_cancelled=AtomicBool::new(false);
    assert_eq!(job(&permit,&home,json!({"op":"settings-get"}),&not_cancelled).unwrap(),
        json!({"status":"ok","settings":{"version":1,"refreshIntervalMinutes":5,"runInBackground":true}}));
    assert_eq!(job(&permit,&home,json!({"op":"settings-set","minutes":15,"background":false}),&not_cancelled).unwrap()["settings"]["runInBackground"],false);
    assert_eq!(job(&permit,&home,json!({"op":"settings-get"}),&not_cancelled).unwrap()["settings"]["refreshIntervalMinutes"],15);
    assert_eq!(job(&permit,&home,json!({"op":"snapshot-head","from":"2026-12-02","to":"2026-12-07"}),&not_cancelled).unwrap(),json!({"status":"refused"}));
    let account=job(&permit,&home,json!({"op":"account-create","provider":"openai","alias":"Synthetic fixture"}),&not_cancelled).unwrap();
    assert_eq!(account["account"]["credentialState"],"unavailable");
    let id=account["account"]["id"].as_str().unwrap();
    assert_eq!(job(&permit,&home,json!({"op":"account-set-enabled","id":id,"enabled":false}),&not_cancelled).unwrap()["account"]["enabled"],false);
    assert_eq!(job(&permit,&home,json!({"op":"account-set-enabled","id":id,"enabled":true}),&not_cancelled).unwrap()["account"]["enabled"],true);
    assert_eq!(job(&permit,&home,json!({"op":"accounts-list"}),&not_cancelled).unwrap()["accounts"],json!([account["account"]]));
    let (worker_entered,entered)=mpsc::sync_channel(1);
    let (release,released)=mpsc::sync_channel(1);
    let (completed,observed)=mpsc::sync_channel(1);
    let scheduler=Scheduler::start(Settings{background:false,local_authorized:true,on_launch:false,interval_ms:900_000},Box::new(move|_,cancel|{
        worker_entered.send(()).unwrap();
        if released.recv_timeout(Duration::from_secs(5)).is_err(){return ResultKind::Unresolved;}
        let refresh=job(&permit,&home,json!({"op":"refresh","from":"2026-12-01","to":"2026-12-07","expected":0,"trigger":"manual"}),cancel).unwrap();
        let page=job(&permit,&home,json!({"op":"snapshot-page","from":"2026-12-01","to":"2026-12-07","generation":1,"section":"localUsage.observations","page":0}),cancel).unwrap();
        let confirmed=refresh["status"]=="published"&&refresh["generation"]==1;
        completed.send((refresh,page)).unwrap();
        if confirmed {ResultKind::Published} else {ResultKind::Unresolved}
    }));
    assert_eq!(scheduler.manual(),Schedule::Started(1));
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(scheduler.manual(),Schedule::Joined(1));
    release.send(()).unwrap();
    let (refresh,page)=observed.recv_timeout(Duration::from_secs(35)).expect("actual worker job completed");
    assert_eq!(refresh["status"],"published");assert_eq!(refresh["generation"],1);
    assert_eq!(page["status"],"ok");assert_eq!(page["page"]["generation"],1);
    assert_eq!(page["page"]["section"],"localUsage.observations");
    assert!(!page["page"]["value"].as_array().unwrap().is_empty());
    assert!(scheduler.shutdown());
}
