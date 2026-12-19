#![cfg(windows)]
#![allow(clippy::disallowed_methods, clippy::unwrap_used, clippy::expect_used)]

mod support;

use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};
use std::time::Duration;

use loom_pty::{ConPty, KillMode, KILLED_EXIT_CODE};
use support::*;
use sysinfo::{ProcessesToUpdate, System};

#[test]
fn the_session_is_held_by_a_job_object() {
    let marker = unique_marker("job");
    let mut child = spawn_forker(&ConPty::new(), &marker, &[]);
    assert_eq!(child.tree.containment(), "job-object");
    let seen = wait_for_tree(&marker);
    let report = child.tree.kill(KillMode::Hard);
    println!("job: seen={seen} {report:?}");
    assert_eq!((report.survivors, report.reaped), (Some(0), 0), "the job alone must take the tree: {report:?}");
    assert_eq!(exit_code(&mut child), KILLED_EXIT_CODE, "the root sleeps an hour, so only TerminateJobObject ends it");
    assert_none_left(&marker);
}

#[test]
fn a_hard_kill_takes_grandchildren_that_have_no_console() {
    let marker = unique_marker("detached");
    let mut child = spawn_forker(&ConPty::new(), &marker, &["--detached"]);
    let seen = wait_for_tree(&marker);
    let members = child.tree.members().unwrap();
    assert!(members.len() >= TREE_SIZE - 1, "the job must list the detached tree, saw {}", members.len());
    let report = child.tree.kill(KillMode::Hard);
    println!("detached: seen={seen} members={} {report:?}", members.len());
    assert_eq!((report.survivors, report.reaped), (Some(0), 0), "{report:?}");
    assert_eq!(exit_code(&mut child), KILLED_EXIT_CODE);
    assert_none_left(&marker);
}

/// Claude's shape: raw-mode input, exits on reading ETX, and leaves console-less grandchildren that only the job can reach.
#[test]
fn a_graceful_stop_that_needs_no_escalation_still_takes_the_grandchildren() {
    let marker = unique_marker("etx");
    let mut child = spawn_forker(&ConPty::new(), &marker, &["--exit-on-etx", "--detached"]);
    wait_for_banner(&mut child);
    wait_for_tree(&marker);
    let report = child.tree.kill(KillMode::Graceful);
    println!("etx: {report:?}");
    assert!(!report.escalated, "the root reads ETX and leaves by itself: {report:?}");
    assert_eq!(exit_code(&mut child), 0, "a natural exit, not the job's termination code");
    assert!(report.reaped >= 1, "console-less grandchildren outlive the root and the teardown must take them: {report:?}");
    assert_eq!(report.survivors, Some(0), "{report:?}");
    assert_none_left(&marker);
}

/// Grandchildren are console-less on purpose: the pseudoconsole closing would kill console clients and mask a missing KILL_ON_JOB_CLOSE.
#[test]
fn a_crashed_owner_takes_every_descendant_with_it() {
    let marker = unique_marker("crash");
    let mut owner = Command::new(example("session_owner"))
        .args([marker.as_str(), "--detached"])
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(owner.stdout.take().unwrap()).read_line(&mut line).unwrap();
    assert!(line.starts_with("READY "), "the owner never became ready: {line:?}");
    let seen = wait_for_tree(&marker);
    // The owner is the only thing that holds the job; killing it by its own handle is the crash.
    owner.kill().unwrap();
    owner.wait().unwrap();
    let gone = wait_for(Duration::from_secs(10), || marker_pids(&marker).is_empty());
    let left = marker_pids(&marker);
    println!("crash: seen={seen} left_after_owner_death={}", left.len());
    support_cleanup(&left);
    assert!(gone, "{} descendants outlived their owner: {left:?}", left.len());
}

/// Only reached when the assertion above is about to fail: kill our own marked stragglers so a red run leaves nothing behind.
fn support_cleanup(pids: &[u32]) {
    let mut sys = System::new().unwrap();
    sys.refresh_processes(ProcessesToUpdate::All, true);
    for pid in pids {
        if let Some(p) = sys.process(sysinfo::Pid::from_u32(*pid)) {
            p.kill();
        }
    }
}
