// Harness-only witness over actual WebViews and the unmodified Tauri ACL resolver.
use serde_json::{Value, json};
use std::{sync::mpsc, time::{Duration, Instant, SystemTime, UNIX_EPOCH}};
use tauri::{AppHandle, Manager, ipc::{CallbackFn, InvokeResponse}, webview::InvokeRequest};
#[path = "smoke_lifecycle.rs"]
mod smoke_lifecycle;

fn invoke(app: &AppHandle, role: &'static str, command: &'static str, args: Value)
    -> Result<InvokeResponse, &'static str>
{
    let handle = app.clone();
    let (tx, rx) = mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let Some(view) = handle.get_webview_window(role) else { return; };
        let Ok(url) = view.url() else { return; };
        if !crate::local_document(&url, role) { return; }
        view.on_message(InvokeRequest {
            cmd: command.to_owned(), url, body: args.into(), callback: CallbackFn(0), error: CallbackFn(1),
            headers: Default::default(), invoke_key: handle.invoke_key().to_owned(),
        }, Box::new(move |actual, name, response, _, _| {
            let witness = if actual.window().label() == role && actual.label() == role && name == command {
                Ok(response)
            } else { Err("native resolver returned wrong identity") };
            let _ = tx.send(witness);
        }));
    }).map_err(|_| "native dispatch unavailable")?;
    rx.recv_timeout(Duration::from_secs(10)).map_err(|_| "native resolver produced no witness")?
}

fn classify(group: &str, command: &str, outcome: InvokeResponse) -> (&'static str, Option<String>) {
    match outcome {
        InvokeResponse::Ok(body) => {
            let Ok(v) = body.deserialize::<Value>() else { return ("invalid_response", None); };
            let good = match group {
                "settings" => v["offline"] == true,
                "snapshot" => v["metadata"]["range"]["from"] == "2026-11-30" && v["metadata"]["range"]["to"] == "2026-12-01",
                "ledger-read" => v.is_object(),
                "collection-refresh" => v.is_null(),
                "monitor-sample" => v["sources"].as_array().is_some_and(|xs| xs.iter().any(|s|
                    s["id"] == "hermes" && s["stream"].as_array().is_some_and(|rs| rs.len() == 8))),
                "monitor-theme" => matches!(v["theme"].as_str(), Some("light" | "dark" | "system")),
                _ => false,
            };
            (if good { "allow" } else { "invalid_response" }, None)
        }
        InvokeResponse::Err(error) => {
            let acl = format!("Command {command} not allowed by ACL");
            match error.0.as_str() {
                Some(s) if s == acl => ("acl_denied", Some(acl)),
                Some(s @ "Unavailable in the offline fixture release") => ("fixture_offline", Some(s.to_owned())),
                _ => ("unclassified_rejection", None),
            }
        }
    }
}

pub(super) fn observe(app: &AppHandle) -> Result<Value, String> {
    // Controls use the same fixed, schema-valid arguments as their opposite-role probes.
    let cases = [
        ("settings", "shell_settings", "main", "allow", json!({})),
        ("snapshot", "shell_snapshot", "main", "allow", json!({"from":"2026-11-30","to":"2026-12-01"})),
        ("ledger-read", "shell_ledger", "main", "allow", json!({"action":"read","input":null})),
        ("ledger-write", "shell_ledger", "main", "fixture_offline", json!({"action":"profile","input":{}})),
        ("pricing-refresh", "shell_refresh_pricing", "main", "fixture_offline", json!({})),
        ("collection-refresh", "shell_refresh", "main", "allow", json!({})),
        ("monitor-sample", "monitor_sample", "monitor", "allow", json!({})),
        ("monitor-theme", "monitor_theme", "monitor", "allow", json!({})),
    ];
    let start = Instant::now();
    let mut records = Vec::new();
    for (group, command, authorized, control, args) in cases {
        for role in ["main", "monitor"] {
            let expected = if role == authorized { control } else { "acl_denied" };
            let (observed, error) = loop {
                let outcome = invoke(app, role, command, args.clone()).map_err(|msg| format!("{group}/{role}: {msg}"))?;
                let result = classify(group, command, outcome);
                if result.0 != "invalid_response" || group != "monitor-sample" || role != authorized || start.elapsed() >= Duration::from_secs(12) {
                    break result;
                }
                std::thread::sleep(Duration::from_millis(125));
            };
            if observed != expected { return Err(format!("{group}/{role}: expected {expected}, observed {observed}")); }
            let tick = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| "timestamp unavailable")?.as_millis() as u64;
            records.push(json!({"id":format!("{group}/{role}"),"command":command,"expectedCaller":role,"window":role,"webview":role,
                "expected":expected,"observed":observed,"backendError":error,"timestampMs":tick,"buildId":crate::custody::ID,"witness":"tauri-native-resolver"}));
        }
    }
    let lifecycle = smoke_lifecycle::observe(app)?;
    Ok(json!({"schema":1,"pass":true,"pid":std::process::id(),"buildId":crate::custody::ID,"renderers":["main","monitor"],"probes":records,"lifecycle":lifecycle}))
}
