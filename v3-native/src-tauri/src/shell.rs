use crate::{custody::Release, fixture_refresh::FixtureRefresh, synthetic_native::{day, Native}};
use crate::live::Live;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
type Result<T> = std::result::Result<T, String>;
const OFFLINE: &str = "Unavailable in the offline fixture release";
// The roster and sender checks remain in main/boundary. Only managed startup
// state selects the backend; no IPC field can select native privilege.
fn native(app: &AppHandle) -> Option<Native> {
    app.try_state::<Native>().map(|n| n.inner().clone())
}
fn local(app: &AppHandle) -> Option<Live> {
    app.try_state::<Live>().map(|n| n.inner().clone())
}
async fn off_ui<T: Send + 'static>(run: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(run).await.map_err(|_| "Fixture worker unavailable".to_string())?
}

#[tauri::command]
pub async fn shell_snapshot(app: AppHandle, from: Option<String>, to: Option<String>, mode: Option<String>, generation: Option<u64>, section: Option<String>, page: Option<usize>, rolling24h: Option<bool>, bootstrap: Option<bool>) -> Result<Value> {
    if let Some(live) = local(&app) {
        if bootstrap == Some(true) {
            return off_ui(move || live.call(json!({"op":"bootstrap","from":from,"to":to,"mode":mode,"generation":generation,"section":section,"page":page,"rolling24h":rolling24h}))).await;
        }
        return off_ui(move || live.call(json!({"op":"snapshot","from":from,"to":to,"mode":mode,"generation":generation,"section":section,"page":page,"rolling24h":rolling24h}))).await;
    }
    let (Some(from),Some(to),None)=(from,to,rolling24h) else {return Err("Invalid date range".into());};
    if !day(&from) || !day(&to) || from > to { return Err("Invalid date range".into()); }
    if let Some(native) = native(&app) {
        return off_ui(move || native.snapshot(&from, &to, mode.as_deref(), generation, section.as_deref(), page)).await;
    }
    app.try_state::<FixtureRefresh>().ok_or(OFFLINE)?.read(&from,&to,mode.as_deref(),generation,section.as_deref(),page)
}
#[tauri::command]
pub async fn shell_settings(app: AppHandle, input: Option<Value>) -> Result<Value> {
    if let Some(live) = local(&app) {
        let desired = input.as_ref().and_then(|value| value.get("startAtLogin")).and_then(|value| value.as_bool());
        let profile = live.identity().get("dataDir").and_then(|value| value.as_str()).map(str::to_string);
        let request = input.map_or_else(|| json!({"op":"settings"}), |input| json!({"op":"settings","input":input}));
        let saved = off_ui(move || live.call(request)).await?;
        if let (Some(desired), Some(profile)) = (desired, profile) {
            crate::logon::apply_saved(desired, &profile);
        }
        return Ok(saved);
    }
    if let Some(native) = native(&app) { return off_ui(move || native.settings()).await; }
    Ok(app.try_state::<Release>().ok_or(OFFLINE)?.json("shell/settings.json")?)
}
#[tauri::command]
pub async fn shell_pricing(app: AppHandle) -> Result<Value> {
    if let Some(live) = local(&app) { return off_ui(move || live.call(json!({"op":"pricing"}))).await; }
    Ok(app.try_state::<Release>().ok_or(OFFLINE)?.json("shell/pricing.json")?)
}
#[tauri::command]
pub async fn shell_fx(app: AppHandle, refresh: Option<bool>) -> Result<Value> {
    if let Some(live) = local(&app) {
        return off_ui(move || live.call(json!({"op":"fx","refresh":refresh.unwrap_or(false)}))).await;
    }
    Ok(app.try_state::<Release>().ok_or(OFFLINE)?.json("shell/fx.json")?)
}
#[tauri::command]
pub async fn shell_refresh_pricing(app: AppHandle, input: Option<Value>) -> Result<Value> {
    let live = local(&app).ok_or(OFFLINE)?;
    let request = input.map_or_else(|| json!({"op":"refresh-pricing"}), |input| json!({"op":"refresh-pricing","input":input}));
    off_ui(move || live.call(request)).await
}
#[tauri::command]
pub async fn shell_ledger(app: AppHandle, action: String, input: Option<Value>) -> Result<Value> {
    if let Some(live) = local(&app) {
        let request = input.map_or_else(|| json!({"op":"ledger","action":action}), |input| json!({"op":"ledger","action":action,"input":input}));
        return off_ui(move || live.call(request)).await;
    }
    if let Some(native) = native(&app) { return off_ui(move || native.ledger(&action, input)).await; }
    if action != "read" || input.is_some() { return Err(OFFLINE.into()); }
    Ok(app.try_state::<Release>().ok_or(OFFLINE)?.json("shell/ledger.json")?)
}
#[tauri::command]
pub async fn shell_refresh(app: AppHandle) -> Result<()> {
    if let Some(live) = local(&app) { return off_ui(move || live.refresh().map(|_| ())).await; }
    if let Some(native) = native(&app) { return off_ui(move || native.refresh()).await; }
    app.try_state::<FixtureRefresh>().ok_or(OFFLINE)?.manual()
}
#[tauri::command]
pub fn release_identity(app: AppHandle) -> Result<Value> {
    if let Some(live) = local(&app) { return Ok(live.identity()); }
    if let Some(native) = native(&app) { return Ok(native.identity()); }
    let snap = app.try_state::<Release>().ok_or(OFFLINE)?.json("shell/snapshot.json")?;
    Ok(json!({"buildId": crate::custody::ID, "mode":"sealed-offline-fixture", "range":snap["metadata"]["range"]}))
}
#[cfg(test)]
mod tests{
 use super::*;
 #[test] fn path_inputs_restricted(){
 assert!(day("2026-12-01"));assert!(!day("../a/b.json"));assert!(!day("2026/12/01"));assert!(!day("2026-12-01/"));
 assert!(day("2024-02-29"));assert!(!day("2026-02-29"));assert!(!day("2026-04-31"));assert!(!day("2026-13-01"));
 }
}
