//! The fixture's app-command roster. Tauri registration, its app manifest, and the
//! Rust sender decision are projections of these rows, not independent lists.

macro_rules! ipc_roster {
    ($project:ident) => {
        $project! {
            SensitiveMain [] prototype_summary;
            SensitiveMain [analytics] analytics_summary;
            SensitiveMain [shell] shell_snapshot;
            SensitiveMain [shell] shell_settings;
            SensitiveMain [shell] shell_pricing;
            SensitiveMain [shell] shell_refresh_pricing;
            SensitiveMain [shell] shell_ledger;
            SensitiveMain [shell] shell_fx;
            SensitiveMain [shell] shell_refresh;
            SensitiveMain [monitor] open_live_monitor;
            SensitiveMain [shell] release_identity;
            MonitorOnly [monitor] monitor_sample;
            MonitorOnly [monitor] monitor_theme;
            MonitorOnly [monitor] close_live_monitor;
            MonitorOnly [monitor] open_hub;
            SharedSmoke [smoke] smoke_observe;
        }
    };
}
#[allow(unused_imports)] // build.rs and the standalone sender tests do not register Tauri handlers.
pub(crate) use ipc_roster;

#[derive(Clone, Copy)]
pub(crate) enum Role {
    Main,
    Monitor,
}

impl Role {
    pub(crate) const ALL: [Self; 2] = [Self::Main, Self::Monitor];

    pub(crate) const fn label(self) -> &'static str {
        match self {
            Self::Main => "main",
            Self::Monitor => "monitor",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Access {
    // Main-only surface: neither fixture data nor main actions belong to the monitor.
    SensitiveMain,
    MonitorOnly,
    // The smoke command body separately enforces fixture-smoke mode.
    SharedSmoke,
}

impl Access {
    pub(crate) fn grants(self, role: Role) -> bool {
        matches!(
            (self, role),
            (Self::SensitiveMain, Role::Main)
                | (Self::MonitorOnly, Role::Monitor)
                | (Self::SharedSmoke, _)
        )
    }
}

pub(crate) struct Command {
    pub(crate) name: &'static str,
    pub(crate) access: Access,
    #[allow(dead_code)] // Used by build-time declaration census.
    pub(crate) source: &'static str,
}

macro_rules! command_source {
    () => { "main.rs" };
    ($module:ident) => { concat!(stringify!($module), ".rs") };
}

macro_rules! command_metadata {
    ($($access:ident [$($module:ident)?] $name:ident;)*) => {
        pub(crate) const COMMANDS: &[Command] = &[
            $(Command {
                name: stringify!($name),
                access: Access::$access,
                source: command_source!($($module)?),
            },)*
        ];
    };
}
ipc_roster!(command_metadata);

// Called in a const assertion against Tauri's declaration metadata. `str` equality
// is not const on all supported toolchains, so compare exact wire-name bytes.
#[allow(dead_code)] // Only the real application projects the command declarations.
pub(crate) const fn same_name(declared: &str, roster: &str) -> bool {
    let declared = declared.as_bytes();
    let roster = roster.as_bytes();
    if declared.len() != roster.len() {
        return false;
    }
    let mut index = 0;
    while index < roster.len() {
        if declared[index] != roster[index] {
            return false;
        }
        index += 1;
    }
    true
}
