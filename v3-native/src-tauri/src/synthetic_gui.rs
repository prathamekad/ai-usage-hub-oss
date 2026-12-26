// Graphical entry for an already-authorized synthetic home. This is not the
// sealed fixture shell: it does not load a release, and it does not add IPC
// command names. The sealed roster still owns every #[command] declaration.
use crate::native_host::NativeHost;
use crate::refresh_service::Trigger;
use serde_json::{json, Value};
use std::sync::Mutex;
use tauri::Manager;
static HOST: Mutex<Option<NativeHost>> = Mutex::new(None);
const REFUSED: &str = "Synthetic host refused";
const SECRET_KEYS: &[&str] = &["secret", "password", "token", "cookie", "authorization", "apiKey", "credential"];

pub fn install(host: NativeHost) {
    if let Ok(mut slot) = HOST.lock() { *slot = Some(host); }
}

pub fn shutdown() {
    if let Ok(mut slot) = HOST.lock() {
        if let Some(host) = slot.as_mut() { host.shutdown(); }
    }
}

fn banned_key(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.iter().any(|(key, child)| {
            let lower = key.to_ascii_lowercase();
            SECRET_KEYS.iter().any(|banned| lower.contains(banned)) || banned_key(child)
        }),
        Value::Array(items) => items.iter().any(banned_key),
        _ => false,
    }
}

pub(crate) fn ledger_request(action: &str, input: Option<&Value>) -> Result<(), &'static str> {
    if input.is_some_and(banned_key) { return Err(REFUSED); }
    match action {
        "read" | "accounts" | "valuation" if input.is_none() => Ok(()),
        "ui-ready" if input.is_none() => Ok(()),
        "account-create" => {
            let input = input.ok_or(REFUSED)?;
            let provider = input.get("provider").and_then(Value::as_str).ok_or(REFUSED)?;
            let alias = input.get("alias").and_then(Value::as_str).ok_or(REFUSED)?;
            if !matches!(provider, "openai" | "anthropic" | "xai" | "b-ai") { return Err(REFUSED); }
            if !(2..=56).contains(&alias.len()) { return Err(REFUSED); }
            if input.as_object().is_some_and(|map| map.keys().any(|key| !matches!(key.as_str(), "provider" | "alias" | "scopeId"))) {
                return Err(REFUSED);
            }
            Ok(())
        }
        "account-disable" | "credential-status" => {
            let id = input.and_then(|v| v.get("accountId")).and_then(Value::as_str).ok_or(REFUSED)?;
            if id.len() != 36 { return Err(REFUSED); }
            Ok(())
        }
        "settings-set" => {
            let input = input.ok_or(REFUSED)?;
            let minutes = input.get("minutes").and_then(Value::as_u64).ok_or(REFUSED)?;
            let background = input.get("background").and_then(Value::as_bool).ok_or(REFUSED)?;
            if !matches!(minutes, 5 | 15 | 30 | 60) { return Err(REFUSED); }
            let _ = background;
            Ok(())
        }
        _ => Err(REFUSED),
    }
}

fn with_host<T>(body: impl FnOnce(&mut NativeHost) -> Result<T, String>) -> Result<T, String> {
    let mut slot = HOST.lock().map_err(|_| REFUSED.to_string())?;
    let host = slot.as_mut().ok_or(REFUSED)?;
    body(host)
}

fn accounts_view(host: &mut NativeHost) -> Result<Value, String> {
    let reply = host.accounts()?;
    let Some(rows) = reply["accounts"].as_array() else { return Err(REFUSED.into()); };
    let accounts: Vec<Value> = rows.iter().filter_map(|row| {
        let id = row["id"].as_str()?;
        Some(json!({
            "id": id,
            "provider": row["provider"],
            "alias": row["alias"],
            "enabled": row["enabled"],
            "credentialPresent": host.credential_present(id),
        }))
    }).collect();
    if accounts.len() != rows.len() { return Err(REFUSED.into()); }
    Ok(json!(accounts))
}

pub fn dispatch(command: &str, payload: &Value) -> Result<Value, String> {
    if banned_key(payload) { return Err(REFUSED.into()); }
    match command {
        "release_identity" => with_host(|host| {
            let head = host.snapshot_head().unwrap_or_else(|_| json!({"status":"empty"}));
            let range = head.get("head").and_then(|item| item.get("range")).cloned()
                .filter(|item| item.get("from").and_then(Value::as_str).is_some())
                .unwrap_or_else(|| json!({"from":"2026-12-06","to":"2026-12-06"}));
            Ok(json!({"buildId":"authorized-synthetic-host","mode":"authorized-synthetic-home","range":range}))
        }),
        "shell_settings" => with_host(|host| host.settings()),
        "shell_refresh" => with_host(|host| host.refresh(Trigger::Manual)),
        "shell_refresh_pricing" | "shell_pricing" => Ok(json!({"status":"unavailable","reason":"paid provider refresh is not available offline"})),
        "shell_fx" => Ok(json!({"status":"unavailable","reason":"no synthetic FX observation"})),
        "shell_snapshot" => snapshot(payload),
        "shell_ledger" => ledger(payload),
        _ => Err(REFUSED.into()),
    }
}

fn snapshot(payload: &Value) -> Result<Value, String> {
    let from = payload.get("from").and_then(Value::as_str).unwrap_or("");
    let to = payload.get("to").and_then(Value::as_str).unwrap_or("");
    if from.len() != 10 || to.len() != 10 || from > to { return Err("Invalid date range".into()); }
    with_host(|host| match payload.get("mode").and_then(Value::as_str) {
        Some("page") => {
            let generation = payload.get("generation").and_then(Value::as_u64).ok_or(REFUSED)?;
            let section = payload.get("section").and_then(Value::as_str).ok_or(REFUSED)?;
            let page = payload.get("page").and_then(Value::as_u64).ok_or(REFUSED)?;
            let reply = host.snapshot_page(generation, section, page)?;
            reply.get("page").cloned().ok_or_else(|| REFUSED.to_string())
        }
        _ => host.snapshot_head().and_then(|reply| reply.get("head").cloned().ok_or_else(|| REFUSED.to_string())),
    })
}

fn ledger(payload: &Value) -> Result<Value, String> {
    let action = payload.get("action").and_then(Value::as_str).unwrap_or("");
    let input = payload.get("input").filter(|value| !value.is_null());
    ledger_request(action, input)?;
    with_host(|host| match action {
        "read" | "valuation" => host.valuation(),
        "ui-ready" => host.ui_ready(),
        "accounts" => accounts_view(host),
        "account-create" => {
            let provider = input.and_then(|value| value.get("provider")).and_then(Value::as_str).ok_or(REFUSED)?;
            let alias = input.and_then(|value| value.get("alias")).and_then(Value::as_str).ok_or(REFUSED)?;
            host.create_account(provider, alias)
        }
        "account-disable" => host.disconnect(input.and_then(|value| value.get("accountId")).and_then(Value::as_str).ok_or(REFUSED)?),
        "credential-status" => {
            let id = input.and_then(|value| value.get("accountId")).and_then(Value::as_str).ok_or(REFUSED)?;
            Ok(json!({"accountId":id,"credentialPresent":host.credential_present(id)}))
        }
        "settings-set" => host.set_settings(
            input.and_then(|value| value.get("minutes")).and_then(Value::as_u64).ok_or(REFUSED)?,
            input.and_then(|value| value.get("background")).and_then(Value::as_bool).ok_or(REFUSED)?,
        ),
        _ => Err(REFUSED.into()),
    })
}

pub fn handle(invoke: tauri::ipc::Invoke<tauri::Wry>) -> bool {
    let view = invoke.message.webview_ref();
    let command = invoke.message.command().to_owned();
    if !crate::boundary::allowed(view.window().label(), view.label(), &command) {
        invoke.resolver.reject("Command unavailable for this window");
        return true;
    }
    let payload = match invoke.message.payload() {
        tauri::ipc::InvokeBody::Json(value) => value.clone(),
        tauri::ipc::InvokeBody::Raw(_) => { invoke.resolver.reject(REFUSED); return true; }
    };
    match command.as_str() {
        "open_live_monitor" | "close_live_monitor" | "open_hub" => {
            let app = view.app_handle().clone();
            let name = command.clone();
            tauri::async_runtime::spawn(async move {
                let result = match name.as_str() {
                    "open_live_monitor" => crate::monitor::open_live_monitor(app).await,
                    "close_live_monitor" => crate::monitor::close_live_monitor(app).await,
                    _ => crate::monitor::open_hub(app).await,
                };
                match result {
                    Ok(()) => invoke.resolver.resolve(()),
                    Err(message) => invoke.resolver.reject(message),
                }
            });
            true
        }
        "monitor_theme" => { invoke.resolver.resolve(json!({"theme":"system"})); true }
        "monitor_sample" => {
            let sample = with_host(|host| {
                let valuation = host.valuation().unwrap_or(json!({"status":"unavailable"}));
                Ok(json!({"checkedAt":"synthetic","sources":[],"quota":valuation.get("view").cloned().unwrap_or(Value::Null)}))
            });
            match sample {
                Ok(value) => invoke.resolver.resolve(value),
                Err(message) => invoke.resolver.reject(message),
            }
            true
        }
        _ => match dispatch(&command, &payload) {
            Ok(value) => { invoke.resolver.resolve(value); true }
            Err(message) => { invoke.resolver.reject(message); true }
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ledger_admission_refuses_secrets_and_unknown_actions() {
        assert!(ledger_request("profile", Some(&json!({"name":"x"}))).is_err());
        assert!(ledger_request("account-create", Some(&json!({"provider":"openai","alias":"desk","secret":"no"}))).is_err());
        assert!(ledger_request("account-create", Some(&json!({"provider":"openai","alias":"desk"}))).is_ok());
        assert!(ledger_request("settings-set", Some(&json!({"minutes":1,"background":true}))).is_err());
        assert!(ledger_request("settings-set", Some(&json!({"minutes":15,"background":false}))).is_ok());
        assert!(ledger_request("accounts", None).is_ok());
        assert!(ledger_request("credential-status", Some(&json!({"accountId":"not-a-uuid"}))).is_err());
    }
}
