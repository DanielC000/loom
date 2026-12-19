#![cfg(windows)]
#![allow(clippy::disallowed_methods, clippy::unwrap_used, clippy::expect_used)]
//! Alone in its own test binary: it counts console helpers parented to the test process, which parallel sessions would disturb.

mod support;

use std::time::Duration;

use loom_pty::{ConPty, KillMode};
use support::*;
use sysinfo::{ProcessesToUpdate, System};

/// The pseudoconsole's host process (`conhost.exe` or `OpenConsole.exe`) parented to this test process.
fn console_helpers() -> Vec<(u32, u64)> {
    let mut sys = System::new().unwrap();
    sys.refresh_processes(ProcessesToUpdate::All, true);
    let me = std::process::id();
    sys.processes()
        .iter()
        .filter(|(_, p)| p.parent().is_some_and(|pp| pp.as_u32() == me))
        .filter(|(_, p)| {
            let n = p.name().to_string_lossy().to_lowercase();
            n == "conhost.exe" || n == "openconsole.exe"
        })
        .map(|(pid, p)| (pid.as_u32(), p.start_time()))
        .collect()
}

#[test]
fn no_console_helper_outlives_its_session_after_a_graceful_or_hard_stop() {
    let before = console_helpers();
    for (mode, tag) in [(KillMode::Graceful, "helper-graceful"), (KillMode::Hard, "helper-hard")] {
        let marker = unique_marker(tag);
        let child = spawn_forker(&ConPty::new(), &marker, &[]);
        wait_for_tree(&marker);
        let during = console_helpers().len();
        let report = child.tree.kill(mode);
        assert_eq!(report.survivors, Some(0), "{report:?}");
        drop(child);
        let settled = wait_for(Duration::from_secs(10), || console_helpers() == before);
        println!("{tag}: helpers before={} during={during} after={:?} settled={settled}", before.len(), console_helpers());
        assert!(settled, "a console helper outlived its session: before={before:?} after={:?}", console_helpers());
    }
}
