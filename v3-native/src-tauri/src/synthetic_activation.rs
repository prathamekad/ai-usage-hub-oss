//! Distinct native fixture activation. Trust is compiled in, never supplied by launch arguments.
use std::{ffi::OsString, path::{Path, PathBuf}};
use crate::synthetic_admission::{self, Admission, PrivateState};

const HOST_RUNS: &str = r"C:\ai-usage-hub\fixture-runs";
const PIN: &str = include_str!("synthetic-runtime-v1.sha256");
const REFUSED: &str = "Native fixture activation unavailable";

pub(crate) fn run_root(args: &[OsString]) -> Option<PathBuf> {
    let [flag, root] = args else { return None };
    if flag != "--native-fixture" { return None }
    let root = root.to_str()?;
    let leaf = root.strip_prefix(HOST_RUNS)?.strip_prefix('\\')?;
    if !(1..=48).contains(&leaf.len()) || !leaf.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        || !crate::boundary::local_path(root) { return None }
    Some(PathBuf::from(root))
}

pub(crate) fn prepare(root: &Path) -> Result<(Admission, PrivateState), &'static str> {
    let mut permit = synthetic_admission::admit(&root.join("stage"), PIN.trim_end_matches(['\r', '\n']))?;
    let state = PrivateState::open(&root.join("state"), &mut permit).map_err(|_| REFUSED)?;
    Ok((permit, state))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn parse(args: &[&str]) -> Option<PathBuf> {
        run_root(&args.iter().map(OsString::from).collect::<Vec<_>>())
    }

    #[test]
    fn native_fixture_requires_one_exact_run_leaf_in_approved_host_container() {
        let good = format!(r"{HOST_RUNS}\qualification-01");
        assert_eq!(parse(&["--native-fixture", &good]), Some(PathBuf::from(&good)));
        for excluded in [r"C:\Projects\AI-Usage-Hub", r"C:\Users\example\AppData\Local\ai-usage-hub",
            r"C:\ai-usage-hub\fixture-runs-sibling\run", HOST_RUNS] {
            assert!(parse(&["--native-fixture", excluded]).is_none());
        }
        for leaf in ["..", "nested\\sub", "name/../other", "A.", "NUL", "foo:stream", ""] {
            assert!(parse(&["--native-fixture", &format!(r"{HOST_RUNS}\{leaf}")]).is_none());
        }
        assert!(parse(&["--native-fixture", &good, "pin"]).is_none());
        assert!(parse(&["--synthetic-gui", &good]).is_none());
    }
}
