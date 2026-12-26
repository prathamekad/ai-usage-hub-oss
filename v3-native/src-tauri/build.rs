#[allow(dead_code)]
#[path = "src/boundary.rs"]
mod boundary;
use boundary::ipc_roster;
#[path = "src/ipc_roster_checks.rs"]
mod ipc_roster_checks;

fn main() {
    for directory in ["src", "capabilities", "permissions", "../frontend-dist"] {
        if std::path::Path::new(directory).exists() {
            println!("cargo:rerun-if-changed={directory}");
        }
    }
    for variable in ["HUB_M0_BUILD_ID", "HUB_M0_ACTIVATION_SHA256", "HUB_M0_TEST_NODE", "TAURI_CONFIG", "REMOVE_UNUSED_COMMANDS"] {
        println!("cargo:rerun-if-env-changed={variable}");
    }
    ipc_roster_checks::validate(std::path::Path::new(".")).expect("M0 IPC roster validation failed");
    // The pinned build does not accept caller-selected capability/registry overrides.
    assert!(std::env::var_os("TAURI_CONFIG").is_none(), "External TAURI_CONFIG is unavailable for the fixture");
    assert!(std::env::var_os("REMOVE_UNUSED_COMMANDS").is_none(), "External handler pruning is unavailable for the fixture");
    let selection = ipc_roster_checks::capability_selection();
    std::env::set_var("TAURI_CONFIG", &selection);
    println!("cargo:rustc-env=TAURI_CONFIG={selection}");

    macro_rules! acl_commands {
        ($($access:ident [$($module:ident)?] $name:ident;)*) => {
            &[ $(stringify!($name)),* ]
        };
    }
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(ipc_roster::ipc_roster!(acl_commands)),
    )).unwrap();
}
