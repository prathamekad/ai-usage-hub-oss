// Deterministic, fixture-only WebView IPC smoke. Enabled only by --fixture-smoke.
use std::{fs::OpenOptions, io::Write, sync::Mutex};
use tauri::{Manager, State, WebviewWindow};
#[path = "smoke_witness.rs"]
mod smoke_witness;

#[derive(Default)]
pub struct Smoke {
    pub enabled: bool,
    pub shutdown_mode: bool,
    ready: Mutex<std::collections::BTreeSet<String>>,
}
impl Smoke { pub fn enabled(shutdown_mode: bool) -> Self { Self{enabled:true,shutdown_mode,..Self::default()} } }

#[tauri::command]
pub fn smoke_observe(window: WebviewWindow, smoke: State<'_,Smoke>) -> Result<(),String> {
    let error = "Fixture smoke readiness refused";
    if !smoke.enabled || !matches!(window.label(), "main" | "monitor") { return Err(error.into()); }
    let mut ready = smoke.ready.lock().map_err(|_| error)?;
    if !ready.insert(window.label().to_owned()) { return Err(error.into()); }
    if ready.len() == 2 {
        let app = window.app_handle().clone();
        let shutdown_mode=smoke.shutdown_mode;
        tauri::async_runtime::spawn_blocking(move || {
            if shutdown_mode { crate::smoke_shutdown::run(&app); return; }
            let (name, data) = match smoke_witness::observe(&app) {
                Ok(value) => ("native-smoke.json", value),
                Err(reason) => ("native-smoke-failed.json", serde_json::json!({"pass":false,"stage":"native-authorization","reason":reason})),
            };
            let state = app.state::<crate::custody::Release>();
            let write = (|| -> std::io::Result<()> {
                let tmp = state.state.join(format!("{name}.in-progress"));
                let mut file = OpenOptions::new().create_new(true).write(true).open(&tmp)?;
                file.write_all(data.to_string().as_bytes())?;
                file.sync_all()?;
                drop(file);
                std::fs::rename(tmp, state.state.join(name))
            })();
            if write.is_err() || name != "native-smoke.json" { app.exit(67); }
        });
    }
    Ok(())
}

pub const MAIN: &str = r#"
window.addEventListener('DOMContentLoaded', () => setTimeout(async () => {
 const invoke=window.__TAURI__.core.invoke;
 const id=await invoke('release_identity');
 const data=await invoke('shell_snapshot',id.range);
 const settings=await invoke('shell_settings');
 if(id.mode!=='sealed-offline-fixture'||data.metadata.range.from!==id.range.from||settings.offline!==true||!document.querySelector('#root')?.childElementCount) return;
 await invoke('smoke_observe');
 await invoke('open_live_monitor');
}, 1800), {once:true});
"#;

pub const MONITOR: &str = r#"
window.addEventListener('DOMContentLoaded', () => {
 const invoke=window.__TAURI__.core.invoke;
 const timer=setInterval(async () => {
  if(document.visibilityState!=='visible'||!document.querySelector('#root > main[data-monitor-ready="true"]')) return;
  clearInterval(timer);
  for(let i=0;i<12;i++) {
   const sample=await invoke('monitor_sample');
   if(sample?.sources?.some(s=>s.id==='hermes'&&s.stream?.length===8)===true) {
    await invoke('smoke_observe');
    return;
   }
   await new Promise(r=>setTimeout(r,250));
  }
 },250);
}, {once:true});
"#;
