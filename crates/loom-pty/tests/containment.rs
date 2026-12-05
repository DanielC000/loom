#![allow(clippy::disallowed_methods, clippy::unwrap_used, clippy::expect_used)]

mod support;

use std::time::Duration;

use loom_pty::{KillMode, PtyBackend, PtyChild, SpawnSpec, StopTimings, KILLED_EXIT_CODE};
use support::*;

fn native_spawn(spec: SpawnSpec) -> PtyChild {
    native().spawn(spec).unwrap()
}

fn fast_stop(spec: &mut SpawnSpec) {
    spec.stop = StopTimings {
        ctrl_c_gap: Duration::from_millis(100),
        retry_after: Duration::from_millis(700),
        kill_after: Duration::from_millis(4000),
    };
}

#[test]
fn a_session_delivers_output_and_reports_its_exit() {
    let marker = unique_marker("io");
    let mut child = spawn_forker(&native(), &marker, &[]);
    wait_for_banner(&mut child);
    let report = child.tree.kill(KillMode::Hard);
    assert!(report.exited && report.survivors == Some(0), "{report:?}");
    assert_eq!(exit_code(&mut child), KILLED_EXIT_CODE);
    assert_none_left(&marker);
}

#[test]
fn a_hard_kill_leaves_no_descendant() {
    let marker = unique_marker("hard");
    let mut child = spawn_forker(&native(), &marker, &[]);
    let seen = wait_for_tree(&marker);
    let report = child.tree.kill(KillMode::Hard);
    println!("hard: seen={seen} {report:?} containment={}", child.tree.containment());
    assert!(report.exited);
    assert_eq!((report.survivors, report.reaped), (Some(0), 0), "the containment alone must take the tree: {report:?}");
    assert_eq!(exit_code(&mut child), KILLED_EXIT_CODE, "the root sleeps an hour, so only a kill ends it");
    assert_none_left(&marker);
}

#[test]
fn a_graceful_stop_leaves_no_descendant() {
    let marker = unique_marker("graceful");
    let mut child = spawn_forker(&native(), &marker, &[]);
    wait_for_tree(&marker);
    let report = child.tree.kill(KillMode::Graceful);
    println!("graceful: {report:?}");
    assert!(report.exited);
    assert_eq!(report.survivors, Some(0), "{report:?}");
    assert!(!report.escalated, "the forker handles Ctrl-C, so a delivered Ctrl-C must end it without the kill: {report:?}");
    let code = exit_code(&mut child);
    assert_eq!(report.escalated, code == KILLED_EXIT_CODE, "the report must say how the root really ended: {report:?} code={code}");
    assert_none_left(&marker);
}

#[test]
fn a_graceful_stop_escalates_when_the_tree_ignores_ctrl_c() {
    let marker = unique_marker("ignore");
    let mut spec = forker_spec(&marker, &["--ignore-ctrl-c"]);
    spec.stop = StopTimings {
        ctrl_c_gap: Duration::from_millis(200),
        retry_after: Duration::from_millis(500),
        kill_after: Duration::from_millis(1500),
    };
    let mut child = native_spawn(spec);
    wait_for_tree(&marker);
    let report = child.tree.kill(KillMode::Graceful);
    println!("graceful-ignored: {report:?}");
    assert!(report.escalated, "Ctrl-C was ignored, so the stop must have escalated: {report:?}");
    assert!(report.exited);
    assert_eq!((report.survivors, report.reaped), (Some(0), 0), "the containment alone must take the tree: {report:?}");
    assert_eq!(exit_code(&mut child), KILLED_EXIT_CODE);
    assert_none_left(&marker);
}

#[test]
fn a_busy_root_that_exits_only_on_the_retry_pair_is_not_killed() {
    let marker = unique_marker("retry");
    let mut spec = forker_spec(&marker, &["--exit-after-ctrl-c", "3"]);
    fast_stop(&mut spec);
    let mut child = native_spawn(spec);
    wait_for_banner(&mut child);
    wait_for_tree(&marker);
    let report = child.tree.kill(KillMode::Graceful);
    println!("retry: {report:?}");
    assert!(!report.escalated, "the second Ctrl-C pair must have been sent before the kill: {report:?}");
    assert_eq!(exit_code(&mut child), 0, "the root exits itself on its third Ctrl-C");
    assert!(report.exit_ms >= 700, "it cannot have exited before the retry pair: {report:?}");
    assert_eq!(report.survivors, Some(0), "{report:?}");
    assert_none_left(&marker);
}

#[test]
fn a_root_that_exits_on_its_own_takes_its_remaining_tree_down() {
    let marker = unique_marker("natural");
    let mut child = spawn_forker(&native(), &marker, &["--exit-after-ms", "4000", "--ignore-hangup"]);
    wait_for_tree(&marker);
    assert_eq!(exit_code(&mut child), 0, "the root left on its own");
    assert!(!child.tree.is_alive());
    assert_none_left(&marker);
}

#[test]
fn dropping_a_live_session_takes_its_whole_tree() {
    let marker = unique_marker("drop");
    let child = spawn_forker(&native(), &marker, &[]);
    wait_for_tree(&marker);
    drop(child);
    assert_none_left(&marker);
}

#[test]
fn a_nul_in_the_spec_is_refused_before_anything_starts() {
    let mut with_arg = forker_spec("x", &[]);
    with_arg.args.push("a\0b".into());
    let mut with_env = forker_spec("x", &[]);
    with_env.env.push(("K\0".into(), "v".into()));
    let mut with_equals = forker_spec("x", &[]);
    with_equals.env.push(("A=B".into(), "v".into()));
    for spec in [with_arg, with_env, with_equals] {
        let err = native().spawn(spec).err().expect("must be refused");
        assert!(matches!(err, loom_pty::PtyError::Spawn(_)), "{err:?}");
    }
}

#[cfg(unix)]
#[test]
fn posix_contains_with_a_process_group() {
    let marker = unique_marker("pg");
    let child = spawn_forker(&native(), &marker, &[]);
    assert_eq!(child.tree.containment(), "process-group");
    child.tree.kill(KillMode::Hard);
}

/// The state letter of a pid from `/proc`, or `None` once the pid is gone.
#[cfg(target_os = "linux")]
fn proc_state(pid: u32) -> Option<char> {
    let line = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    line.rsplit_once(')')?.1.trim_start().chars().next()
}

#[cfg(target_os = "linux")]
#[test]
fn the_root_stays_a_zombie_holding_its_pid_until_the_session_is_dropped() {
    let marker = unique_marker("zombie");
    let mut child = spawn_forker(&native(), &marker, &["--exit-after-ms", "1500"]);
    let pid = child.tree.root_pid();
    assert_eq!(exit_code(&mut child), 0);
    assert_eq!(proc_state(pid), Some('Z'), "the pid must stay reserved while the session lives");
    drop(child);
    assert!(wait_for(WAIT, || proc_state(pid).is_none()), "the root was never reaped");
}
