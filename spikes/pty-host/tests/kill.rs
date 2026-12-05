//! Hermetic kill checks against a fake process tree (no claude, no subscription spend).
use pty_spike::host::{self, kill_procs, survivors, Session, SpawnOpts};
use std::path::PathBuf;
use std::time::Duration;

// On POSIX a plain background child dies with the session's SIGHUP, so one child escapes into its own session.
fn tree_opts() -> SpawnOpts {
    let (bin, args): (&str, Vec<&str>) = if cfg!(windows) {
        ("cmd.exe", vec!["/c", "ping -n 300 127.0.0.1 > nul"])
    } else {
        ("sh", vec!["-c", "setsid sleep 300 & sleep 300; wait"])
    };
    SpawnOpts {
        bin: PathBuf::from(bin),
        args: args.into_iter().map(String::from).collect(),
        cwd: std::env::temp_dir(),
        env: std::env::vars().collect(),
    }
}

fn spawn_with_descendants() -> Session {
    let s = Session::spawn(&tree_opts()).expect("spawn");
    let pid = s.pid();
    assert!(
        host::wait_until(Duration::from_secs(10), || !host::descendants_of(pid)
            .is_empty()),
        "fake tree never grew a descendant"
    );
    s
}

#[test]
fn root_only_kill_leaves_descendants_so_the_check_can_fail() {
    let mut s = spawn_with_descendants();
    let report = s.kill_root_only();
    let leaked = !report.survivors.is_empty();
    kill_procs(&report.survivors);
    s.finish();
    assert!(
        leaked,
        "negative control: a root-only kill must leave a descendant for the check to detect"
    );
}

#[test]
fn hard_kill_leaves_zero_descendants() {
    let mut s = spawn_with_descendants();
    let report = s.kill_hard();
    assert!(!report.descendants_before.is_empty());
    assert!(report.exited);
    assert!(
        report.survivors.is_empty(),
        "survivors: {:?}",
        report.survivors
    );
    assert!(survivors(&report.descendants_before).is_empty());
    s.finish();
}

#[test]
fn graceful_stop_escalates_and_leaves_zero_descendants() {
    let mut s = spawn_with_descendants();
    let report = s.stop_graceful(Duration::from_millis(1500));
    assert!(report.exited);
    assert!(
        report.survivors.is_empty(),
        "survivors: {:?}",
        report.survivors
    );
    s.finish();
}
