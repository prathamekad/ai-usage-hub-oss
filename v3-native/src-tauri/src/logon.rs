//! Per-user Windows sign-in entry for the live binary. Default off.
//! The value is removed only when it is one this app wrote.
use std::path::{Path, PathBuf};
use std::process::Command;

const KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
const VALUE: &str = "AI Usage Hub";

pub fn startup_command(exe: &Path, profile: &Path) -> Option<String> {
    let exe = exe.to_str()?;
    let profile = profile.to_str()?;
    if exe.is_empty() || profile.is_empty() || [exe, profile].iter().any(|part| part.contains('"') || part.contains('\n') || part.contains('\r')) {
        return None;
    }
    Some(format!("\"{exe}\" --live \"{profile}\" --minimized"))
}

pub trait RunStore {
    fn get(&self, name: &str) -> Option<String>;
    fn set(&mut self, name: &str, value: &str) -> bool;
    fn delete(&mut self, name: &str) -> bool;
}

pub fn owns(value: &str) -> bool {
    value.contains(" --live \"") && value.ends_with(" --minimized") && value.starts_with('"')
}

pub fn reconcile(store: &mut impl RunStore, desired: bool, command: &str) -> &'static str {
    let current = store.get(VALUE);
    if !desired {
        return match current {
            Some(value) if owns(&value) && store.delete(VALUE) => "removed",
            Some(_) => "skipped",
            None => "unchanged",
        };
    }
    if current.as_deref() == Some(command) { return "unchanged"; }
    if store.set(VALUE, command) { "applied" } else { "skipped" }
}

fn reg_exe() -> PathBuf {
    std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows")).join(r"System32\reg.exe")
}

struct WindowsRun;

impl RunStore for WindowsRun {
    fn get(&self, name: &str) -> Option<String> {
        let output = Command::new(reg_exe()).args(["query", KEY, "/v", name]).output().ok()?;
        if !output.status.success() { return None; }
        let text = String::from_utf8_lossy(&output.stdout);
        for line in text.lines() {
            let line = line.trim();
            let rest = line.strip_prefix(name)?.trim_start();
            let value = rest.split_once("REG_SZ")?.1.trim();
            if !value.is_empty() { return Some(value.to_string()); }
        }
        None
    }
    fn set(&mut self, name: &str, value: &str) -> bool {
        Command::new(reg_exe()).args(["add", KEY, "/v", name, "/t", "REG_SZ", "/d", value, "/f"]).status().is_ok_and(|status| status.success())
    }
    fn delete(&mut self, name: &str) -> bool {
        Command::new(reg_exe()).args(["delete", KEY, "/v", name, "/f"]).status().is_ok_and(|status| status.success())
    }
}

/// Best-effort. A registry refusal must not fail startup or a settings save.
pub fn apply_saved(desired: bool, profile: &str) {
    let Ok(exe) = std::env::current_exe() else { return };
    let Some(command) = startup_command(&exe, Path::new(profile)) else { return };
    let _ = reconcile(&mut WindowsRun, desired, &command);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    struct Memory(BTreeMap<String, String>);
    impl RunStore for Memory {
        fn get(&self, name: &str) -> Option<String> { self.0.get(name).cloned() }
        fn set(&mut self, name: &str, value: &str) -> bool { self.0.insert(name.to_string(), value.to_string()); true }
        fn delete(&mut self, name: &str) -> bool { self.0.remove(name).is_some() }
    }

    #[test]
    fn command_points_at_the_live_binary_and_profile_minimized() {
        let command = startup_command(Path::new(r"C:\Apps\ai-usage-hub-v3-9.exe"), Path::new(r"C:\ai-usage-hub\live-profile")).unwrap();
        assert_eq!(command, r#""C:\Apps\ai-usage-hub-v3-9.exe" --live "C:\ai-usage-hub\live-profile" --minimized"#);
        assert!(startup_command(Path::new(r#"C:\bad"exe.exe"#), Path::new(r"C:\profile")).is_none());
        assert!(owns(&command));
    }

    #[test]
    fn reconcile_is_opt_in_and_does_not_remove_a_foreign_value() {
        let command = startup_command(Path::new(r"C:\Apps\ai-usage-hub-v3-9.exe"), Path::new(r"C:\profile")).unwrap();
        let mut store = Memory(BTreeMap::new());
        assert_eq!(reconcile(&mut store, false, &command), "unchanged");
        assert!(store.0.is_empty());
        assert_eq!(reconcile(&mut store, true, &command), "applied");
        assert_eq!(reconcile(&mut store, true, &command), "unchanged");
        assert_eq!(reconcile(&mut store, false, &command), "removed");
        store.set(VALUE, "foreign.exe");
        assert_eq!(reconcile(&mut store, false, &command), "skipped");
        assert_eq!(store.get(VALUE).as_deref(), Some("foreign.exe"));
    }
}
