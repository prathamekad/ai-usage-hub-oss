#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use rusqlite::{Connection, params};
use serde::Serialize;
mod analytics;
mod boundary;
mod live;
mod custody;
mod synthetic_activation;
mod synthetic_admission;
mod synthetic_scheduler;
mod synthetic_exchange;
mod synthetic_exit;
mod synthetic_native;
#[cfg(test)]
mod synthetic_runtime_integration;
mod worker;
mod smoke;
mod smoke_shutdown;

use tauri::{Manager, WebviewWindowBuilder, webview::NewWindowResponse};
mod shell;

#[path="refresh-service.rs"]
mod refresh_service;
mod fixture_refresh;
mod fixture_pages;
mod monitor;
#[cfg(windows)]
mod instance;
mod logon;

const QUERY: &str = include_str!("../../sql/summary.sql");
const FIXTURE: &str = include_str!("../../sql/fixture.sql");

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Group {
    source_id: String,
    model: String,
    measurement_kind: String,
    events: i64,
    tps_samples: i64,
    weighted_tps: Option<f64>,
    context_samples: i64,
    context_pct: Option<f64>,
    compactions: Option<i64>,
}

fn groups(db: &Connection, from: &str, to: &str) -> rusqlite::Result<Vec<Group>> {
    let mut stmt = db.prepare(QUERY)?;
    let rows = stmt.query_map(params![from, to], |r| Ok(Group {
        source_id: r.get(0)?, model: r.get(1)?, measurement_kind: r.get(2)?,
        events: r.get(3)?, tps_samples: r.get(4)?, weighted_tps: r.get(5)?,
        context_samples: r.get(6)?, context_pct: r.get(7)?, compactions: r.get(8)?,
    }))?;
    rows.collect()
}

// Deliberately fixture-only. No command accepts a file path or opens production data.
#[tauri::command]
async fn prototype_summary() -> Result<Vec<Group>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let db = Connection::open_in_memory().map_err(|_| "Fixture database unavailable")?;
        db.execute_batch(FIXTURE).map_err(|_| "Fixture initialization failed")?;
        db.pragma_update(None, "query_only", true).map_err(|_| "Read-only guard failed")?;
        groups(&db, "2026-11-30", "2026-12-01").map_err(|_| "Summary failed")
    }).await.map_err(|_| "Worker unavailable".to_string())?.map_err(str::to_string)
}

fn local_document(url: &tauri::Url, name: &str) -> bool {
    url.scheme() == "http" && url.host_str() == Some("tauri.localhost") && url.port().is_none()
        && url.username().is_empty() && url.password().is_none() && url.query().is_none()
        && match name { "main" => matches!(url.path(), "/" | "/index.html"), "monitor" => url.path() == "/monitor.html", _ => false }
}

fn guard<R: tauri::Runtime>(invoke: tauri::ipc::Invoke<R>, dispatch: impl FnOnce(tauri::ipc::Invoke<R>) -> bool) -> bool {
    let view = invoke.message.webview_ref();
    if !boundary::allowed(view.window().label(), view.label(), invoke.message.command())
        || (view.try_state::<synthetic_exit::DeferredExit>().is_some()
            && !view.url().is_ok_and(|url| local_document(&url, view.label()))) {
        invoke.resolver.reject("Command unavailable for this window");
        return true;
    }
    dispatch(invoke)
}

// Retain exactly the sealed fixture entrypoints; live dispatch is separate.
fn fixture_mode(args: &[std::ffi::OsString]) -> Option<(bool, bool)> {
    match args {
        [flag] if flag == "--fixture" => Some((false, false)),
        [flag] if flag == "--fixture-smoke" => Some((true, false)),
        [flag] if flag == "--fixture-shutdown-smoke" => Some((true, true)),
        _ => None,
    }
}

// Live activation is deliberately separate from compiled and sealed fixtures.
fn live_root(args: &[std::ffi::OsString]) -> Option<(std::path::PathBuf, bool)> {
    let default = std::path::PathBuf::from(r"C:\ai-usage-hub\live-profile");
    match args {
        [flag] if flag == "--live" => Some((default, false)),
        [flag, minimized] if flag == "--live" && minimized == "--minimized" => Some((default, true)),
        [flag, path] if flag == "--live" && path.to_str().is_some_and(boundary::local_path) => Some((path.into(), false)),
        [flag, path, minimized] if flag == "--live" && minimized == "--minimized" && path.to_str().is_some_and(boundary::local_path) => Some((path.into(), true)),
        _ => None,
    }
}

fn main() {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if let Some((smoke_mode, shutdown_smoke)) = fixture_mode(&args) {
        run_sealed(smoke_mode, shutdown_smoke);
    } else if let Some(root) = synthetic_activation::run_root(&args) {
        run_native(root);
    } else if let Some((root, minimized)) = live_root(&args) {
        run_live(root, minimized);
    } else {
        std::process::exit(64);
    }
}

fn run_live(root: std::path::PathBuf, minimized: bool) {
    let Ok(live) = live::Live::open(root) else { std::process::exit(65) };
    let Ok(profile) = live.webview() else { std::process::exit(65) };
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().to_ascii_uppercase().starts_with("WEBVIEW2_") { std::env::remove_var(name); }
    }
    let commands = ipc_commands();
    let result = tauri::Builder::default()
        .manage(live)
        .manage(synthetic_exit::DeferredExit::default())
        .manage(smoke::Smoke::default())
        .setup(move |app| {
            for config in &app.config().app.windows {
                let (doc, title) = match config.label.as_str() {
                    "main" => ("main", "AI Usage Hub | Live"),
                    "monitor" => ("monitor", "AI Usage Hub | Live Monitor"),
                    _ => return Err("Invalid live window".into()),
                };
                let window = WebviewWindowBuilder::from_config(app, config)?
                    .title(title)
                    .data_directory(profile.join(doc))
                    .devtools(false)
                    .on_navigation(move |url| local_document(url, doc))
                    .on_new_window(|_, _| NewWindowResponse::Deny)
                    .initialization_script("window.__AIUH_MODE__='live-local-v1';")
                    .build()?;
                if minimized && doc == "main" { let _ = window.hide(); }
            }
            monitor::setup(app)?;
            let live = app.state::<live::Live>().inner().clone();
            let saved = live.start()?;
            let body = saved.get("settings").unwrap_or(&saved);
            if let (Some(desired), Some(profile)) = (
                body.get("startAtLogin").and_then(|value| value.as_bool()),
                live.identity().get("dataDir").and_then(|value| value.as_str()),
            ) {
                logon::apply_saved(desired, profile);
            }
            Ok(())
        })
        .invoke_handler(move |invoke| guard(invoke, &commands))
        .build(tauri::generate_context!());
    match result {
        Ok(app) => app.run(|handle, event| {
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                let exit = handle.state::<synthetic_exit::DeferredExit>();
                if code == Some(0) && exit.ready() { return; }
                api.prevent_exit();
                monitor::shutdown();
                let live = handle.state::<live::Live>().inner().clone();
                let handle = handle.clone();
                exit.start(move || {
                    let workers = live.shutdown();
                    let monitor = monitor::drain();
                    workers && monitor
                }, move || handle.exit(0));
            }
        }),
        Err(_) => std::process::exit(66),
    }
}

fn run_sealed(smoke_mode: bool, shutdown_smoke: bool) {
    let Ok(release) = custody::Release::load() else { std::process::exit(65); };
    let (Ok(snapshot),Ok(settings))=(release.json("shell/snapshot.json"),release.json("shell/settings.json")) else {std::process::exit(65)};
    let Ok(refresh)=fixture_refresh::FixtureRefresh::new(snapshot,settings) else {std::process::exit(65)};
    let profile = release.state.join("webview");
    // A new profile per restored fixture home; no environment-selected WebView override.
    if std::fs::create_dir(&profile).is_err() { std::process::exit(65); }
    let Ok(_profile_locks) = custody::protect_tree(&profile) else { std::process::exit(65); };
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().to_ascii_uppercase().starts_with("WEBVIEW2_") { std::env::remove_var(name); }
    }
    #[cfg(windows)]
    let Some(_instance) = instance::Instance::acquire() else { std::process::exit(65); };
    let commands = ipc_commands();
    let result = tauri::Builder::default()
        .manage(release)
        .manage(refresh)
        .manage(if smoke_mode { smoke::Smoke::enabled(shutdown_smoke) } else { smoke::Smoke::default() })
        .setup(move |app| {
            for config in &app.config().app.windows {
                let doc = match config.label.as_str() { "main" => "main", "monitor" => "monitor", _ => return Err("Invalid fixture window".into()) };
                let builder = WebviewWindowBuilder::from_config(app, config)?
                    .data_directory(profile.join(doc))
                    .devtools(false)
                    .on_navigation(move |url| local_document(url, doc))
                    .on_new_window(|_, _| NewWindowResponse::Deny);
                let builder = if smoke_mode { builder.initialization_script(if doc == "main" { smoke::MAIN } else { smoke::MONITOR }) } else { builder };
                builder.build()?;
            }
            monitor::setup(app)
        })
        .invoke_handler(move |invoke| guard(invoke, &commands))
        .build(tauri::generate_context!());
    match result {
        Ok(app) => app.run(|handle,event|{
            if matches!(&event,tauri::RunEvent::ExitRequested{..}|tauri::RunEvent::Exit){
                use tauri::Manager;
                handle.state::<fixture_refresh::FixtureRefresh>().shutdown();
            }
            monitor::run_event(handle,event);
        }),
        Err(_) => std::process::exit(66),
    }
}

fn ipc_commands() -> fn(tauri::ipc::Invoke<tauri::Wry>) -> bool {
    macro_rules! register_ipc {
        ($($access:ident [$($module:ident)?] $name:ident;)*) => {{
            $(const _: () = assert!(boundary::ipc_roster::same_name(
                tauri::command_metadata!($($module::)? $name).name,
                stringify!($name),
            ), "Tauri wire name drift: the declaration must match the IPC roster");)*
            tauri::generate_handler![$($($module::)? $name),*]
        }};
    }
    boundary::ipc_roster::ipc_roster!(register_ipc)
}

fn run_native(root: std::path::PathBuf) {
    let Ok((permit, state)) = synthetic_activation::prepare(&root) else { std::process::exit(65) };
    let home = state.path().to_owned();
    let profile = home.join("webview");
    let mut profile_locks = Vec::new();
    for dir in [profile.clone(), profile.join("main"), profile.join("monitor")] {
        match std::fs::create_dir(&dir) {
            Ok(()) => {},
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {},
            Err(_) => std::process::exit(65),
        }
        let Ok(locks) = custody::protect_tree(&dir) else { std::process::exit(65) };
        profile_locks.extend(locks);
    }
    // Scrub documented WebView overrides by name before any threads are started.
    // Do not inspect values of unrelated variables from the operator environment.
    for variable in ["WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", "WEBVIEW2_USER_DATA_FOLDER",
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "WEBVIEW2_RELEASE_CHANNEL_PREFERENCE",
        "WEBVIEW2_CHANNEL_SEARCH_KIND", "WEBVIEW2_RELEASE_CHANNELS",
        "WEBVIEW2_TARGET_COMPATIBLE_BROWSER_VERSION", "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER",
        "WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER"] {
        std::env::remove_var(variable);
    }
    let Ok(native) = synthetic_native::Native::new(permit, home) else { std::process::exit(65) };
    let commands = ipc_commands();
    let result = tauri::Builder::default()
        .manage(native)
        .manage(state)
        .manage(synthetic_exit::DeferredExit::default())
        .manage(smoke::Smoke::default())
        .setup(move |app| {
            for config in &app.config().app.windows {
                let (doc, title) = match config.label.as_str() {
                    "main" => ("main", "AI Usage Hub | Native Fixture"),
                    "monitor" => ("monitor", "AI Usage Hub | Native Fixture Monitor"),
                    _ => return Err("Invalid fixture window".into()),
                };
                WebviewWindowBuilder::from_config(app, config)?
                    .title(title)
                    .data_directory(profile.join(doc))
                    .devtools(false)
                    .on_navigation(move |url| local_document(url, doc))
                    .on_new_window(|_, _| NewWindowResponse::Deny)
                    .initialization_script("window.__AIUH_MODE__='native-pinned-fixture-v1';")
                    .build()?;
            }
            monitor::setup(app)
        })
        .invoke_handler(move |invoke| guard(invoke, &commands))
        .build(tauri::generate_context!());
    match result {
        Ok(app) => app.run(|handle, event| match event {
            tauri::RunEvent::ExitRequested { api, code, .. } => {
                let exit = handle.state::<synthetic_exit::DeferredExit>();
                if code == Some(0) && exit.ready() { return; }
                api.prevent_exit();
                monitor::shutdown();
                let drain_handle = handle.clone();
                let handle = handle.clone();
                exit.start(move || {
                    let native = drain_handle.state::<synthetic_native::Native>();
                    native.record("exit-deferred");
                    let worker_drained = native.shutdown();
                    let monitor_drained = monitor::drain();
                    if monitor_drained { native.record("monitor-drained"); }
                    worker_drained && monitor_drained
                }, move || handle.exit(0));
            }
            tauri::RunEvent::Exit => { let _ = handle.state::<synthetic_native::Native>().record("app-exit"); }
            _ => {}
        }),
        Err(_) => std::process::exit(66),
    }
    drop(profile_locks);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn executable_refuses_non_fixture_modes_before_dispatch() {
        let parse = |args: &[&str]| fixture_mode(&args.iter().copied().map(std::ffi::OsString::from).collect::<Vec<_>>());
        assert_eq!(parse(&["--fixture"]), Some((false, false)));
        assert_eq!(parse(&["--fixture-smoke"]), Some((true, false)));
        assert_eq!(parse(&["--fixture-shutdown-smoke"]), Some((true, true)));
        for args in [vec![], vec!["--credential-helper"], vec!["--synthetic-home", "ignored"],
                     vec!["--synthetic-gui", "ignored"], vec!["--fixture", "ignored"], vec!["--FIXTURE"]] {
            assert_eq!(parse(&args), None);
        }
    }
    #[test]
    fn live_requires_explicit_flag_and_keeps_fixture_arguments_separate() {
        let parse = |args: &[&str]| live_root(&args.iter().copied().map(std::ffi::OsString::from).collect::<Vec<_>>());
        assert_eq!(parse(&["--live"]), Some((std::path::PathBuf::from(r"C:\ai-usage-hub\live-profile"), false)));
        assert_eq!(parse(&["--live", "--minimized"]), Some((std::path::PathBuf::from(r"C:\ai-usage-hub\live-profile"), true)));
        assert_eq!(parse(&["--live", r"C:\ai-usage-hub\live-profile-2"]), Some((std::path::PathBuf::from(r"C:\ai-usage-hub\live-profile-2"), false)));
        assert_eq!(parse(&["--live", r"C:\ai-usage-hub\live-profile-2", "--minimized"]), Some((std::path::PathBuf::from(r"C:\ai-usage-hub\live-profile-2"), true)));
        for args in [vec![], vec!["--live", "--fixture"], vec!["--live", "x", "y"], vec!["--native-fixture", "x"], vec!["--fixture"]] {
            assert_eq!(parse(&args), None);
        }
    }
    #[test]
    fn fixture_preserves_nulls_and_separates_timing_kinds() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(FIXTURE).unwrap();
        let rows = groups(&db, "2026-11-30", "2026-12-01").unwrap();
        assert_eq!(rows.len(), 3);
        let a = &rows[0];
        assert_eq!(a.events, 3);
        assert_eq!(a.tps_samples, 2);
        assert!((a.weighted_tps.unwrap() - 400.0 / 3.0).abs() < 0.000001);
        assert_eq!(a.context_pct, Some(60.0));
        assert_eq!(a.compactions, Some(2));
        assert!(rows[1].weighted_tps.is_none());
        assert!(rows[2].weighted_tps.is_none());
        assert!(rows[2].context_pct.is_none());
    }
}
