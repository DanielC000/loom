use std::panic::AssertUnwindSafe;

use super::*;
use crate::testing::Tmp;
use fake::{Fake, LOCK, START};

mod fake;
mod race;
mod real;

fn lock(fake: &Fake, acquire_ms: u64) -> TrustLock<&Fake> {
    TrustLock::new(fake, acquire_ms, 12)
}

const ALIVE: &str = r#"{"pid":9,"acquiredAt":5}"#;
const DEAD: &str = r#"{"pid":77,"acquiredAt":5}"#;

#[test]
fn a_lock_that_can_never_be_statted_waits_out_the_deadline_then_degrades() {
    let fake = Fake::new();
    fake.ghost.set(true);
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), false, || "ran");
    assert_eq!((run.value, run.held), (Some("ran"), false), "the closure still runs, unlocked");
    assert!(run.reason.is_some_and(|r| r.contains("could not be inspected for 200ms") && r.contains("possible clobber")));
    assert_eq!(fake.sleeps(), [1, 2, 4, 8, 16, 32, 50, 50, 50], "a backoff of 1, 2, 4.. 50 ms up to the deadline, never a bare retry");
}

#[test]
fn an_unstattable_lock_under_require_lock_skips_the_closure() {
    let fake = Fake::new();
    fake.ghost.set(true);
    let mut ran = false;
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), true, || ran = true);
    assert!(!ran && run.value.is_none() && !run.held);
    assert!(run.reason.is_some_and(|r| r.contains("could not be inspected") && r.contains("SKIPPING the write")));
}

#[test]
fn the_stat_failure_backoff_restarts_at_one_millisecond_after_a_stat_that_succeeds() {
    let fake = Fake::new().on(|fake, op| {
        if op != "sleep" {
            return;
        }
        match fake.count("sleep") {
            2 => {
                fake.put_ino(10, 1, ALIVE);
            }
            3 => fake.take(),
            _ => {}
        }
    });
    fake.ghost.set(true);
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), false, || ());
    assert!(!run.held);
    assert_eq!(fake.sleeps()[..4], [1, 2, 50, 1], "two failed stats, one good stat and its poll, then the backoff starts over at 1 ms");
}

#[test]
fn a_lock_that_vanishes_between_the_create_and_the_stat_is_retried_after_about_a_millisecond() {
    let fake = Fake::new().held(10, 1, ALIVE).on(|fake, op| {
        if op == "stat" && fake.count("stat") == 1 {
            fake.take();
        }
    });
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), false, || ());
    assert!(run.held, "{:?}", run.reason);
    assert_eq!(fake.sleeps(), [1]);
}

#[test]
fn a_dead_holders_lock_that_cannot_be_removed_waits_out_the_deadline_then_degrades() {
    let fake = Fake::new().held(10, 1, DEAD).dead(77);
    fake.rename_fails.set(Some(io::ErrorKind::PermissionDenied));
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), false, || ());
    assert!(!run.held && run.reason.is_some_and(|r| r.contains("busy after 200ms") && r.contains("could not be removed")));
    assert_eq!(fake.sleeps(), [50, 50, 50, 50]);
    assert!(fake.count("rename") >= 4, "it kept trying to break the lock while it waited");
    assert_eq!(fake.count("remove"), 0);
    assert!(fake.lock_file().is_some(), "a lock whose move-aside was refused is untouched");
}

#[test]
fn a_free_lock_is_taken_the_closure_runs_under_it_and_it_is_released() {
    let fake = Fake::new();
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), false, || {
        assert_eq!((fake.count("create"), fake.count("rename"), fake.count("remove")), (1, 0, 0), "taken, not yet released");
        let held = fake.lock_file().unwrap();
        assert!(parse_holder(&held.content).is_some_and(|h| h.pid == 4242));
        7
    });
    assert_eq!((run.value, run.held, run.reason), (Some(7), true, None));
    assert!(fake.files.borrow().is_empty(), "the lock is gone and no aside file is left");
    assert_eq!((fake.count("rename"), fake.count("remove")), (1, 1), "released by move-aside, then delete");
}

#[test]
fn a_lock_another_process_releases_in_time_is_taken_after_one_poll() {
    let fake = Fake::new().held(10, 1, ALIVE).on(|fake, op| {
        if op == "sleep" {
            fake.take();
        }
    });
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), false, || ());
    assert!(run.held && run.reason.is_none());
    assert_eq!(fake.sleeps(), [50]);
}

#[test]
fn a_lock_whose_holder_is_confirmed_dead_is_broken_on_the_first_look_with_no_wait() {
    let fake = Fake::new().held(10, 1, DEAD).dead(77);
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), false, || ());
    assert!(run.held, "{:?}", run.reason);
    assert!(fake.sleeps().is_empty());
    assert_eq!((fake.count("rename"), fake.count("remove")), (2, 2), "the dead holder's lock, then ours");
    assert!(fake.files.borrow().is_empty());
}

#[test]
fn a_lock_whose_holder_is_alive_is_never_broken_and_the_caller_degrades_after_its_deadline() {
    let fake = Fake::new().held(10, 1, ALIVE);
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), false, || "ran");
    assert_eq!(run.value, Some("ran"), "the closure still runs, unlocked");
    assert!(!run.held);
    let reason = run.reason.unwrap();
    assert!(reason.contains("busy after 200ms") && reason.contains("possible clobber"), "{reason}");
    assert_eq!(fake.sleeps(), [50, 50, 50, 50]);
    assert_eq!(fake.count("rename"), 0, "somebody else's lock is not ours to remove");
}

#[test]
fn require_lock_skips_the_closure_when_the_lock_cannot_be_had() {
    let fake = Fake::new().held(10, 1, ALIVE);
    let mut ran = false;
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), true, || ran = true);
    assert!(run.value.is_none() && !ran && !run.held);
    assert!(run.reason.unwrap().contains("SKIPPING the write"));
}

#[test]
fn a_dead_pid_verdict_is_not_trusted_when_the_lock_file_is_not_the_same_incarnation_on_the_second_look() {
    let fake = Fake::new().held(10, 1, DEAD).dead(77).on(|fake, op| {
        if op == "stat" && fake.count("stat") == 2 {
            fake.take();
            fake.put_ino(10, 2, DEAD);
        }
    });
    let run = lock(&fake, 0).with_lock(Path::new(LOCK), false, || ());
    assert!(!run.held);
    assert_eq!(fake.count("rename"), 0);
}

#[test]
fn a_dead_pid_verdict_is_not_trusted_when_the_holder_content_changed_between_the_two_reads() {
    let fake = Fake::new().held(10, 1, DEAD).dead(77).on(|fake, op| {
        if op == "read" && fake.count("read") == 2 {
            fake.put_ino(10, 1, r#"{"pid":77,"acquiredAt":6}"#);
        }
    });
    let run = lock(&fake, 0).with_lock(Path::new(LOCK), false, || ());
    assert!(!run.held);
    assert_eq!(fake.count("rename"), 0);
}

#[test]
fn a_lock_older_than_the_ceiling_is_broken_whatever_its_content_says_and_one_exactly_at_it_is_not() {
    let old = Fake::new().held(60_001, 1, "garbage");
    let run = lock(&old, 200).with_lock(Path::new(LOCK), false, || ());
    assert!(run.held);
    assert_eq!(old.count("rename"), 2);
    let at_ceiling = Fake::new().held(60_000, 1, ALIVE);
    let run = lock(&at_ceiling, 0).with_lock(Path::new(LOCK), false, || ());
    assert!(!run.held);
    assert_eq!(at_ceiling.count("rename"), 0);
}

#[test]
fn the_ceiling_is_ten_times_the_acquire_deadline_once_that_is_above_a_minute() {
    let fake = Fake::new().held(70_000, 1, ALIVE);
    let run = lock(&fake, 10_000).with_lock(Path::new(LOCK), false, || ());
    assert!(!run.held, "a ceiling of 100 s does not break a 70 s lock");
    assert_eq!(fake.count("rename"), 0);
}

#[test]
fn an_unparseable_or_unreadable_holder_is_never_broken_by_a_pid_check() {
    for content in ["", "{", "[]", r#"{"pid":"9","acquiredAt":5}"#, r#"{"pid":9}"#] {
        let fake = Fake::new().held(10, 1, content).dead(9);
        let run = lock(&fake, 0).with_lock(Path::new(LOCK), false, || ());
        assert!(!run.held && fake.count("rename") == 0, "{content:?}");
    }
}

#[test]
fn a_stuck_lock_is_waited_out_once_and_then_degraded_at_once_until_it_changes_incarnation() {
    let fake = Fake::new().held(10, 1, ALIVE);
    let trust = lock(&fake, 200);
    assert!(!trust.with_lock(Path::new(LOCK), false, || ()).held);
    assert_eq!(fake.sleeps().len(), 4, "the first caller waited the whole deadline");
    let again = trust.with_lock(Path::new(LOCK), false, || ());
    assert!(again.reason.unwrap().contains("previously-observed stuck incarnation"));
    assert_eq!(fake.sleeps().len(), 4, "the second caller did not wait");
    fake.take();
    fake.put_ino(10, 2, ALIVE);
    assert!(!trust.with_lock(Path::new(LOCK), false, || ()).held);
    assert_eq!(fake.sleeps().len(), 8, "a different incarnation gets its own wait");
}

#[test]
fn a_transient_create_failure_is_retried_with_the_shared_backoff_before_the_lock_is_taken() {
    let fake = Fake::new();
    fake.create_errors.borrow_mut().extend([io::ErrorKind::PermissionDenied; 3]);
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), false, || ());
    assert!(run.held);
    assert_eq!(fake.sleeps(), [1, 2, 4]);
}

#[test]
fn a_transient_failure_that_outlasts_the_budget_degrades_to_an_unlocked_run_without_breaking_anything() {
    let fake = Fake::new();
    fake.create_errors.borrow_mut().extend([io::ErrorKind::PermissionDenied; 40]);
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), false, || "ran");
    assert_eq!((run.value, run.held), (Some("ran"), false));
    assert_eq!(fake.sleeps(), [1, 2, 4, 8, 16, 32, 50, 50, 50, 50, 50, 50]);
    assert!(run.reason.unwrap().contains("unexpected error"));
    assert_eq!(fake.count("rename"), 0);
}

#[test]
fn an_error_that_is_neither_transient_nor_a_held_lock_degrades_at_once() {
    let fake = Fake::new();
    fake.create_errors.borrow_mut().push_back(io::ErrorKind::NotFound);
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), false, || ());
    assert!(!run.held && run.reason.is_some());
    assert!(fake.sleeps().is_empty());
}

#[test]
fn a_panicking_closure_still_releases_the_lock() {
    let fake = Fake::new();
    let trust = lock(&fake, 200);
    let outcome = std::panic::catch_unwind(AssertUnwindSafe(|| trust.with_lock(Path::new(LOCK), false, || panic!("boom"))));
    assert!(outcome.is_err());
    assert!(fake.files.borrow().is_empty());
}

#[test]
fn the_holder_content_is_the_pid_the_acquire_time_and_a_nonce_and_only_pid_and_acquired_at_are_required_to_parse() {
    assert_eq!(parse_holder(r#"{"pid":4242,"acquiredAt":1000001}"#), Some(Holder { pid: 4242, acquired_at: 1_000_001.0 }));
    assert_eq!(parse_holder(r#"{"pid":5.0,"acquiredAt":1}"#).map(|h| h.pid), Some(5), "5.0 is the integer 5 in JSON");
    for bad in [
        r#"{"pid":0,"acquiredAt":1}"#,
        r#"{"pid":-3,"acquiredAt":1}"#,
        r#"{"pid":5.5,"acquiredAt":1}"#,
        r#"{"pid":99999999999,"acquiredAt":1}"#,
        r#"{"pid":"5","acquiredAt":1}"#,
        r#"{"pid":5,"acquiredAt":"1"}"#,
        r#"{"pid":5}"#,
        "",
        "null",
    ] {
        assert_eq!(parse_holder(bad), None, "{bad}");
    }
    let fake = Fake::new();
    let trust = lock(&fake, 1);
    assert_eq!(trust.holder_content(), format!("{{\"pid\":4242,\"acquiredAt\":{START},\"nonce\":\"n1\"}}"));
    assert_ne!(trust.holder_content(), trust.holder_content(), "every acquire carries its own nonce");
}

const DIRECTORY_REASON: &str = "is a directory, not a lock file";

/// A directory at the lock path is nobody's lock: it degrades at once, and is never judged, moved aside, removed or remembered as stuck.
fn assert_directory_left_alone(fake: &Fake, trust: &TrustLock<&Fake>) {
    let run = trust.with_lock(Path::new(LOCK), false, || "ran");
    assert_eq!((run.value, run.held), (Some("ran"), false), "the closure still runs, unlocked");
    let reason = run.reason.expect("a lock that is not held says why");
    assert!(reason.contains(DIRECTORY_REASON) && reason.contains("possible clobber"), "{reason}");
    assert!(fake.sleeps().is_empty(), "no wait for a deadline: {:?}", fake.sleeps());
    assert_eq!(fake.count("before_break"), 0, "a directory is never judged for a break");
    assert_eq!(fake.count("rename"), 0, "a directory is never moved aside");
    assert_eq!(fake.count("remove"), 0, "a directory is never removed");
    assert!(fake.lock_file().is_some_and(|f| f.dir), "the directory is still at the lock path");
    assert!(fake.aside_files().is_empty(), "no stray sibling");
}

#[test]
fn a_young_directory_at_the_lock_path_degrades_at_once_and_is_left_alone() {
    let fake = Fake::new().directory(10);
    let trust = lock(&fake, 200);
    assert_directory_left_alone(&fake, &trust);
    assert_directory_left_alone(&fake, &trust);
    assert!(fake.warns().is_empty());
}

#[test]
fn an_old_directory_at_the_lock_path_is_not_renamed_aside_or_leaked() {
    let fake = Fake::new().directory(120_000);
    assert_directory_left_alone(&fake, &lock(&fake, 200));
}

/// On Windows a create over a directory is refused with access denied, not "exists": that must not be mistaken for a held file (which the
/// transient retry would wait on) and must reach the same directory degrade.
#[test]
fn a_directory_whose_create_is_access_denied_degrades_at_once_with_no_retry_spent() {
    for age_ms in [10, 120_000] {
        let fake = Fake::new().directory(age_ms).windows_create_errors();
        let trust = lock(&fake, 200);
        assert_directory_left_alone(&fake, &trust);
        assert_directory_left_alone(&fake, &trust);
        assert_eq!(fake.count("create"), 2, "one create per call, never a retry (age {age_ms})");
        assert!(trust.known_stuck.lock().unwrap().is_empty());
    }
}

#[test]
fn an_access_denied_create_over_a_directory_under_require_lock_skips_the_closure() {
    let fake = Fake::new().directory(10).windows_create_errors();
    let mut ran = false;
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), true, || ran = true);
    assert!(run.value.is_none() && !ran && !run.held);
    let reason = run.reason.unwrap();
    assert!(reason.contains(DIRECTORY_REASON) && reason.contains("SKIPPING the write"), "{reason}");
    assert_eq!((fake.count("create"), fake.sleeps()), (1, vec![]));
}

#[test]
fn an_access_denied_create_over_a_file_still_spends_the_transient_budget() {
    let fake = Fake::new().held(10, 1, ALIVE).windows_create_errors();
    fake.create_errors.borrow_mut().extend([io::ErrorKind::PermissionDenied; 3]);
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), false, || ());
    assert!(!run.held);
    assert_eq!(&fake.sleeps()[..3], [1, 2, 4], "a refused create over a plain file is retried with the shared backoff");
}

/// A directory that turns up while a stale lock is being broken (the live holder's lock could not be put back, because somebody took the path)
/// is met at the re-stat: it degrades as a directory instead of being remembered as a stuck incarnation at the deadline.
#[test]
fn a_directory_met_at_the_re_stat_after_a_mismatch_is_not_remembered_as_stuck() {
    let fake = Fake::new().held(120_000, 1, ALIVE).on(|fake, op| match op {
        "before_break" => {
            fake.take();
            fake.put_ino(10, 9, ALIVE);
        }
        "link" => {
            fake.take();
            fake.put_dir(10);
        }
        _ => {}
    });
    let trust = lock(&fake, 0);
    let run = trust.with_lock(Path::new(LOCK), false, || ());
    let reason = run.reason.expect("not held");
    assert!(!run.held && reason.contains(DIRECTORY_REASON), "{reason}");
    assert!(trust.known_stuck.lock().unwrap().is_empty(), "a directory is never remembered as a stuck lock");
}

#[test]
fn a_directory_at_the_lock_path_under_require_lock_skips_the_closure() {
    let fake = Fake::new().directory(10);
    let mut ran = false;
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), true, || ran = true);
    assert!(run.value.is_none() && !ran && !run.held);
    let reason = run.reason.unwrap();
    assert!(reason.contains(DIRECTORY_REASON) && reason.contains("SKIPPING the write"), "{reason}");
    assert!(fake.sleeps().is_empty());
}
