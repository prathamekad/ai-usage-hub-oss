// Role and path contracts shared by native UI and the fixture-only launcher.
#[path = "ipc_roster.rs"]
pub(crate) mod ipc_roster;
#[cfg(test)]
#[path = "ipc_roster_checks.rs"]
mod ipc_roster_checks;
use ipc_roster::{Role, COMMANDS};

pub fn allowed(window: &str, webview: &str, command: &str) -> bool {
    if window != webview {
        return false;
    }
    Role::ALL.into_iter().find(|role| role.label() == window).is_some_and(|role| {
        COMMANDS.iter().any(|entry| entry.name == command && entry.access.grants(role))
    })
}

pub fn local_path(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() < 4 || !bytes[0].is_ascii_alphabetic() || &bytes[1..3] != b":\\" { return false; }
    s[3..].split('\\').all(|name| {
        let stem = name.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
        let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
            || ["COM", "LPT"].iter().any(|p| stem.strip_prefix(p).is_some_and(|n| n.len() == 1 && n.as_bytes()[0].is_ascii_digit()));
        !name.is_empty() && !name.ends_with([' ', '.']) && !reserved && name.bytes().all(|b|
            b.is_ascii_alphanumeric() || matches!(b, b' ' | b'_' | b'-' | b'.' | b'(' | b')'))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn monitor_cannot_dispatch_main_actions() {
        assert!(allowed("monitor", "monitor", "monitor_sample"));
        for command in ["shell_ledger", "shell_settings", "shell_refresh", "shell_refresh_pricing", "shell_snapshot", "analytics_summary", "open_live_monitor", "connect_account"] {
            assert!(!allowed("monitor", "monitor", command), "{command}");
        }
    }
    #[test]
    fn main_and_unknown_callers_cannot_sample_monitor() {
        assert!(allowed("main", "main", "shell_snapshot"));
        assert!(!allowed("main", "main", "monitor_sample"));
        assert!(!allowed("main", "monitor", "shell_snapshot"));
        assert!(!allowed("credential", "credential", "shell_ledger"));
        assert!(!allowed("hidden", "hidden", "prototype_summary"));
        assert!(!allowed("main", "main", "plugin:shell|execute"));
    }
    #[test]
    fn sender_matrix_preserves_both_roles_and_smoke_only_overlap() {
        let main_only = [
            "prototype_summary", "analytics_summary", "shell_snapshot", "shell_settings",
            "shell_pricing", "shell_refresh_pricing", "shell_ledger", "shell_fx",
            "shell_refresh", "open_live_monitor", "release_identity",
        ];
        let monitor_only = ["monitor_sample", "monitor_theme", "close_live_monitor", "open_hub"];
        let expected = main_only.into_iter().chain(monitor_only).chain(["smoke_observe"])
            .collect::<std::collections::BTreeSet<_>>();
        assert_eq!(COMMANDS.len(), expected.len());
        assert_eq!(COMMANDS.iter().map(|entry| entry.name).collect::<std::collections::BTreeSet<_>>(), expected);
        for command in expected {
            let shared = command == "smoke_observe";
            assert_eq!(allowed("main", "main", command), shared || main_only.contains(&command), "main/{command}");
            assert_eq!(allowed("monitor", "monitor", command), shared || monitor_only.contains(&command), "monitor/{command}");
            for (window, webview) in [("main", "monitor"), ("monitor", "main"), ("credential", "credential"), ("other", "monitor"), ("Main", "Main"), ("", "")] {
                assert!(!allowed(window, webview, command), "{window}/{webview}/{command}");
            }
        }
        for command in ["connect_account", "schedule_refresh", "run_command", "plugin:shell|execute", "SMOKE_OBSERVE"] {
            for role in ["main", "monitor"] {
                assert!(!allowed(role, role, command), "{role}/{command}");
            }
        }
    }
    #[test]
    fn refuses_nonlocal_paths_and_permission_globs() {
        assert!(local_path(r"C:\M0\release"));
        for path in [r"\server\share", r"\\?\C:\M0", r"C:\M0\..\release", r"C:\M0\.", r"C:relative", r"\M0\release", r"C:\M0\foo:bar", r"C:\M0\*.json", r"C:\M0\node,other", r"C:\M0\NUL", r"C:\M0\aux.js", r"C:\M0\agent.", r"C:\M0\file "] {
            assert!(!local_path(path), "{path}");
        }
    }
}
