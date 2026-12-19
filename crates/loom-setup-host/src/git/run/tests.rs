use std::io::Write;
use std::process::Command;
use std::time::{Duration, Instant};

use super::*;

const MODE_VAR: &str = "LOOM_RUN_FIXTURE";
const STREAM_BYTES: usize = 300_000;
const HOLD: Duration = Duration::from_secs(6);

/// The test executable itself as the child: the one fixture that behaves the same on every platform. It does nothing unless `MODE_VAR` names a mode.
fn fixture(mode: &str) -> Command {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command.args(["--exact", "git::run::tests::fixture_child", "--nocapture", "--test-threads=1"]).env(MODE_VAR, mode);
    command
}

fn write_all(mut sink: impl Write, bytes: usize) {
    let line = "x".repeat(99) + "\n";
    for _ in 0..bytes / line.len() {
        sink.write_all(line.as_bytes()).unwrap();
    }
    sink.flush().unwrap();
}

#[test]
fn fixture_child() {
    let Ok(mode) = std::env::var(MODE_VAR) else { return };
    match mode.as_str() {
        "big" => {
            write_all(std::io::stderr(), STREAM_BYTES);
            write_all(std::io::stdout(), STREAM_BYTES);
            std::process::exit(3);
        }
        "stderr" => {
            write_all(std::io::stderr(), STREAM_BYTES);
            std::process::exit(0);
        }
        "exit7" => std::process::exit(7),
        "hold" => std::thread::sleep(HOLD),
        "grandchild" => {
            fixture("hold").spawn().unwrap();
            std::process::exit(0);
        }
        other => unreachable!("no fixture mode {other}"),
    }
}

#[test]
fn output_past_a_pipe_buffer_on_both_streams_is_drained_while_the_child_runs() {
    let started = Instant::now();
    let out = run_bounded(fixture("big"), Duration::from_secs(30)).unwrap();
    assert!(started.elapsed() < Duration::from_secs(25), "the child was not left blocked on a full pipe: {:?}", started.elapsed());
    assert_eq!(out.code, Some(3));
    assert!(out.stdout.len() >= STREAM_BYTES, "stdout kept whole: {}", out.stdout.len());
    assert!(out.stderr.len() >= STREAM_BYTES, "stderr kept whole: {}", out.stderr.len());
}

#[test]
fn a_stream_past_the_cap_fails_the_call_and_one_of_exactly_the_cap_does_not() {
    let exact = run_capped(fixture("stderr"), Duration::from_secs(30), STREAM_BYTES).unwrap();
    assert_eq!(exact.stderr.len(), STREAM_BYTES, "a stream of exactly the cap is whole");
    let over = run_capped(fixture("stderr"), Duration::from_secs(30), STREAM_BYTES - 1);
    assert_eq!(over.unwrap_err(), RunError::OutputTooLarge, "one byte past the cap is a failure, never a truncated success");
}

#[test]
fn a_drain_thread_that_died_is_its_own_error_not_a_timeout() {
    let (send, recv) = mpsc::channel::<Vec<u8>>();
    drop(send);
    assert_eq!(collect(&recv, Duration::from_secs(5), 10).unwrap_err(), RunError::DrainFailed);
    let (_held, recv) = mpsc::channel::<Vec<u8>>();
    assert_eq!(collect(&recv, Duration::from_millis(10), 10).unwrap_err(), RunError::Timeout);
}

#[test]
fn a_child_that_outlives_its_bound_is_killed_and_reported_not_waited_for() {
    let started = Instant::now();
    let result = run_bounded(fixture("hold"), Duration::from_millis(300));
    assert_eq!(result.unwrap_err(), RunError::Timeout);
    assert!(
        started.elapsed() < HOLD / 2,
        "the call returned at its bound with the child killed, not at the child's end: {:?}",
        started.elapsed()
    );
}

#[test]
fn a_descendant_that_keeps_a_pipe_open_after_the_child_exits_cannot_hold_the_call_past_its_bound() {
    let bound = Duration::from_millis(500);
    let started = Instant::now();
    let result = run_bounded(fixture("grandchild"), bound);
    assert_eq!(result.unwrap_err(), RunError::Timeout);
    assert!(
        started.elapsed() < HOLD / 2,
        "returned at the bound plus a small grace, not when the descendant ended: {:?}",
        started.elapsed()
    );
}

#[test]
fn a_missing_program_is_a_spawn_error_not_a_panic() {
    let result = run_bounded(Command::new("loom-no-such-program-here"), Duration::from_secs(5));
    assert!(matches!(result, Err(RunError::Spawn(_))), "{result:?}");
}

#[test]
fn any_exit_is_an_ok_that_carries_its_code() {
    let out = run_bounded(fixture("exit7"), Duration::from_secs(30)).unwrap();
    assert_eq!(out.code, Some(7));
}

#[cfg(unix)]
#[test]
fn a_child_killed_by_a_signal_has_no_code_and_is_never_a_success() {
    let mut command = Command::new("sh");
    command.args(["-c", "kill -9 $$"]);
    let out = run_bounded(command, Duration::from_secs(10)).unwrap();
    assert_eq!(out.code, None);
    assert!(out.into_stdout().is_err());
}

#[test]
fn the_exit_status_decides_success_and_a_whitespace_only_stderr_is_still_a_message() {
    let ran = |code: Option<i32>, stderr: &str| GitOutput { code, stdout: "out".to_owned(), stderr: stderr.to_owned() };
    assert_eq!(ran(Some(0), "warning").into_stdout(), Ok("out".to_owned()));
    assert_eq!(ran(Some(1), "").into_stdout(), Ok("out".to_owned()), "a quiet non-zero exit is the reference's success");
    assert_eq!(ran(Some(128), "").into_stdout(), Ok("out".to_owned()), "a quiet exit is a success whatever its code");
    assert_eq!(ran(Some(2), "").into_stdout(), Ok("out".to_owned()));
    assert!(ran(Some(1), "\n").into_stdout().is_err(), "the reference tests stderr's raw length, not its trimmed text");
    assert!(ran(None, "").into_stdout().is_err(), "a child with no exit code (a signal) is never a success");
    assert_eq!(ran(Some(128), "fatal: x\nmore").into_stdout(), Err("fatal: x".to_owned()), "the message is stderr's first line");
}
