use tauri::{AppHandle, Manager, WebviewWindow, PhysicalPosition, WindowEvent};
use tauri::tray::{TrayIconBuilder, TrayIconEvent, MouseButton, MouseButtonState};
use tauri::menu::{Menu, MenuItem};
use std::sync::Mutex;

use crate::worker::{self,lifecycle::Lifecycle};
static RUNS: Lifecycle = Lifecycle::new();
pub(crate) fn shutdown(){RUNS.shutdown();}
pub(crate) fn request_exit(app:&AppHandle){
    if app.try_state::<crate::synthetic_exit::DeferredExit>().is_some() {
        // An exit request is preventable. Only the drain owner can request 0.
        app.exit(70);
    } else {
        shutdown();
        app.exit(0);
    }
}
// Native-only: the deferred exit owner calls this off the event-loop thread.
pub(crate) fn drain() -> bool {
    let (done, receiver) = std::sync::mpsc::channel();
    !RUNS.defer_exit(Box::new(move || { let _ = done.send(()); }))
        || receiver.recv_timeout(std::time::Duration::from_secs(30)).is_ok()
}
// Integration hook for App::run; an orderly exit must not orphan the worker.
pub(crate) fn run_event(app:&AppHandle,event:tauri::RunEvent){
 match event {
    tauri::RunEvent::ExitRequested{api,code,..}=>{
       let app=app.clone();
       let witness=app.clone();
       if RUNS.defer_exit(Box::new(move||{
           let status=code.unwrap_or(0);
           app.exit(crate::smoke_shutdown::on_drained(&app,status));
       })){
           api.prevent_exit();
           crate::smoke_shutdown::on_deferred(&witness);
       }
    },
    tauri::RunEvent::Exit=>shutdown(),
    _=>{}
 }
}
fn hide_monitor(window:&WebviewWindow){RUNS.visibility(false); let _=window.hide();}
static LAST_AUTO_HIDE:Mutex<Option<std::time::Instant>> = Mutex::new(None);
fn auto_hide(window:&WebviewWindow){
 if window.is_visible().unwrap_or(false) && !window.is_focused().unwrap_or(true){
  if let Ok(mut last)=LAST_AUTO_HIDE.lock(){*last=Some(std::time::Instant::now());}
  hide_monitor(window);
 }
}
fn hide_popup(app:&AppHandle){if let Some(w)=app.get_webview_window("monitor"){hide_monitor(&w);}}
fn show_main(app:&AppHandle){hide_popup(app);if let Some(w)=app.get_webview_window("main"){let _=w.unminimize();let _=w.show();let _=w.set_focus();}}
fn show_popup(app:&AppHandle,anchor:Option<(f64,f64)>,toggle:bool){
 if let Some(w)=app.get_webview_window("monitor"){
  if toggle&&w.is_visible().unwrap_or(false){hide_monitor(&w);return;}
  // A tray click can first steal focus, which hides the flyout before mouse-up.
  // Swallow that same click instead of immediately reopening it.
  if toggle && LAST_AUTO_HIDE.lock().ok().and_then(|v|*v).is_some_and(|t|t.elapsed()<std::time::Duration::from_millis(300)){return;}
  RUNS.visibility(false);
  let _=w.set_zoom(1.0);
  let monitor=anchor.and_then(|(x,y)|w.monitor_from_point(x,y).ok().flatten()).or_else(||w.primary_monitor().ok().flatten());
  if let Some(m)=monitor{
   let area=m.work_area();let p=&area.position;let s=&area.size;let scale=m.scale_factor();
   let gap=(10.0*scale) as i32;
   let size=tauri::PhysicalSize::new(((350.0*scale).round() as u32).min(s.width.saturating_sub((2*gap) as u32)),((360.0*scale).round() as u32).min(s.height.saturating_sub((2*gap) as u32)));
   let (x,y)=anchor.unwrap_or(((p.x+s.width as i32-gap) as f64,(p.y+s.height as i32-(48.0*scale)as i32)as f64));
   let right=p.x+s.width as i32;let bottom=p.y+s.height as i32;
   let px=(x as i32-size.width as i32/2).clamp(p.x+gap,(right-size.width as i32-gap).max(p.x+gap));
   let py=if y as i32-p.y>size.height as i32+gap{y as i32-size.height as i32-gap}else{y as i32+gap};
   let py=py.clamp(p.y+gap,(bottom-size.height as i32-gap).max(p.y+gap));
   let _=w.set_position(PhysicalPosition::new(px,py));
   let _=w.set_size(size);
   let _=w.set_position(PhysicalPosition::new(px,py));
  }
  if w.show().is_ok(){RUNS.visibility(true);let _=w.set_focus();}
 }
}
pub fn setup(app:&mut tauri::App)->Result<(),Box<dyn std::error::Error>>{
 let open=MenuItem::with_id(app,"open-hub","Open AI Usage Hub",true,None::<&str>)?;
 let live=MenuItem::with_id(app,"live-monitor","Live performance",true,None::<&str>)?;
 let quit=MenuItem::with_id(app,"quit-hub","Exit AI Usage Hub",true,None::<&str>)?;
 let menu=Menu::with_items(app,&[&open,&live,&quit])?;
 let icon=app.default_window_icon().ok_or("Hub icon missing")?.clone();
 let tooltip=if app.try_state::<crate::live::Live>().is_some() {
  "AI Usage Hub Live · Click for live performance"
 } else if app.try_state::<crate::synthetic_exit::DeferredExit>().is_some() {
  "AI Usage Hub Native Fixture · Click for live performance"
 } else {"AI Usage Hub · Click for live performance"};
 TrayIconBuilder::with_id("hub-tray").icon(icon).tooltip(tooltip).menu(&menu).show_menu_on_left_click(false)
  .on_menu_event(|app,event|match event.id.as_ref(){"open-hub"=>show_main(app),"live-monitor"=>show_popup(app,None,false),"quit-hub"=>request_exit(app),_=>{}})
  .on_tray_icon_event(|tray,event|{if let TrayIconEvent::Click{button:MouseButton::Left,button_state:MouseButtonState::Up,position,..}=event{show_popup(tray.app_handle(),Some((position.x,position.y)),true);}})
  .build(app)?;
 if let Some(w)=app.get_webview_window("main"){
  let target=w.clone();
  w.on_window_event(move|event| if let WindowEvent::CloseRequested{api,..}=event {
   api.prevent_close();
   if target.try_state::<crate::live::Live>().is_some_and(|live| !live.background()) {
    request_exit(target.app_handle());
   } else { let _=target.hide(); }
  });
 }
 if let Some(w)=app.get_webview_window("monitor"){
  let target=w.clone();
  w.on_window_event(move|event|match event{
   WindowEvent::CloseRequested{api,..}=>{api.prevent_close();hide_monitor(&target);},
   WindowEvent::Destroyed=>shutdown(),
   WindowEvent::Focused(false)=>auto_hide(&target),
   _=>{}
  });
 }
 Ok(())
}
#[tauri::command]
pub async fn open_live_monitor(app:AppHandle)->Result<(),String>{
 let handle=app.clone();app.run_on_main_thread(move||show_popup(&handle,None,false)).map_err(|_|"Fixture window operation refused".into())
}
#[tauri::command]
pub async fn close_live_monitor(app:AppHandle)->Result<(),String>{
 let handle=app.clone();app.run_on_main_thread(move||hide_popup(&handle)).map_err(|_|"Fixture window operation refused".into())
}
#[tauri::command]
pub async fn open_hub(app:AppHandle)->Result<(),String>{
 let handle=app.clone();app.run_on_main_thread(move||show_main(&handle)).map_err(|_|"Fixture window operation refused".into())
}
#[tauri::command]
pub async fn monitor_theme(app: AppHandle) -> Result<serde_json::Value, String> {
 if let Some(live)=app.try_state::<crate::live::Live>().map(|s|s.inner().clone()) {
  return tauri::async_runtime::spawn_blocking(move || {
   let settings=live.call(serde_json::json!({"op":"settings"}))?;
   let settings=settings.get("settings").unwrap_or(&settings);
   let theme=match settings["theme"].as_str(){Some("dark")=>"dark",Some("light")=>"light",_=>"system"};
   Ok(serde_json::json!({"theme":theme}))
  }).await.map_err(|_|"Live settings unavailable".to_string())?;
 }
 if app.try_state::<crate::synthetic_exit::DeferredExit>().is_some() {
  return Ok(serde_json::json!({"theme":"system"}));
 }
 let release=app.try_state::<crate::custody::Release>().ok_or("Fixture unavailable")?;
 let settings=release.json("shell/settings.json")?;
 let theme=match settings["theme"].as_str(){Some("dark")=>"dark",Some("light")=>"light",_=>"system"};
 Ok(serde_json::json!({"theme":theme}))
}
// Keep custody of the run until Tauri constructs the actual IPC response body.
// Transport delivery after this native publication point is not a second sample.
pub struct SampleReply(Option<(worker::lifecycle::Ticket<'static>,serde_json::Value)>);
impl tauri::ipc::IpcResponse for SampleReply {
 fn body(self)->tauri::Result<tauri::ipc::InvokeResponseBody> {
    let Some((ticket,value))=self.0 else {return Ok("null".to_owned().into())};
    let body=tauri::ipc::IpcResponse::body(value)?;
    ticket.publish(body).map_err(|err|std::io::Error::other(err).into())
 }
}
#[tauri::command]
pub async fn monitor_sample(window:WebviewWindow)->Result<SampleReply,String>{
 sample_with_observer(window, |_| {}).await
}

// Hold hooks are supplied only by the native fixture witness, never by IPC.
pub(crate) async fn sample_with_observer(window: WebviewWindow, checkpoint: impl Fn(&str) + Send + 'static) -> Result<SampleReply,String> {
 let deadline=std::time::Instant::now()+worker::TIMEOUT;
 if window.label()!="monitor" { return Ok(SampleReply(None)); }
 let Some(ticket)=RUNS.begin(deadline) else {return Ok(SampleReply(None))};
 if !window.is_visible().unwrap_or(false) {return Ok(SampleReply(None))}
 // Move the ticket with the blocking work: a dropped IPC future cannot free the
 // busy slot before its child and pipe threads finish cleaning up.
 let (ticket,result)=tauri::async_runtime::spawn_blocking(move||{
    let result=if let Some(live)=window.try_state::<crate::live::Live>() {
        live.call_checked(serde_json::json!({"op":"monitor"}), deadline, &|phase| ticket.run.check(phase))
            .map_err(|_| "Live performance unavailable")
    } else if window.try_state::<crate::synthetic_exit::DeferredExit>().is_some() {
        // The four-leaf assembly has aggregate historical usage only. It is
        // not a stream or a quota source; never fabricate a live measurement.
        worker::unavailable_monitor(&ticket.run)
    } else {
        let release=window.state::<crate::custody::Release>();
        worker::monitor(&release,&ticket.run,checkpoint)
    };
    crate::smoke_shutdown::worker_finished(&result);
    (ticket,result)
 }).await.map_err(|_|"Performance worker unavailable".to_string())?;
 let result=ticket.publish(result?)?;
 Ok(SampleReply(Some((ticket,result))))
}
#[cfg(test)]
mod tests {
 use super::*; use tauri::ipc::IpcResponse;
 #[test] fn r3_queued_ipc_body_refuses_after_visibility_cycle(){
    static LIFE:Lifecycle=Lifecycle::new();
    LIFE.visibility(true); let ticket=LIFE.begin(std::time::Instant::now()+worker::TIMEOUT).unwrap();
    let value=ticket.publish(serde_json::json!({"fixture":1})).unwrap(); let reply=SampleReply(Some((ticket,value)));
    LIFE.visibility(false); LIFE.visibility(true); assert!(reply.body().is_err());
 }
}
