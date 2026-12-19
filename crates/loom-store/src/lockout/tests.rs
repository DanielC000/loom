use super::*;

const POLICY: LockoutPolicy = LockoutPolicy { max_attempts: 3, window_ms: 1000, lockout_ms: 5000 };

fn state(attempts: i64, window_start: i64, locked_until: Option<i64>) -> LockoutState {
    LockoutState { attempts, window_start, locked_until }
}

#[test]
fn an_absent_state_or_an_unset_lock_is_never_locked_and_a_lock_ends_exactly_at_its_instant() {
    assert!(!is_locked_out(None, 0));
    assert!(!is_locked_out(Some(&state(9, 0, None)), 0));
    let locked = state(3, 0, Some(100));
    assert!(is_locked_out(Some(&locked), 99));
    assert!(!is_locked_out(Some(&locked), 100));
    assert!(!is_locked_out(Some(&locked), 101));
}

#[test]
fn the_first_failure_starts_a_window_at_strike_one_and_does_not_lock() {
    assert_eq!(compute_failure_update(None, 50, &POLICY), state(1, 50, None));
}

#[test]
fn failures_inside_the_window_accumulate_and_the_window_start_is_kept() {
    let one = compute_failure_update(None, 0, &POLICY);
    let two = compute_failure_update(Some(&one), 400, &POLICY);
    assert_eq!(two, state(2, 0, None));
    let three = compute_failure_update(Some(&two), 1000, &POLICY);
    assert_eq!(three, state(3, 0, Some(6000)), "the window edge is inclusive, and the third strike locks");
}

#[test]
fn a_failure_after_the_window_restarts_at_strike_one() {
    let two = state(2, 0, None);
    assert_eq!(compute_failure_update(Some(&two), 1001, &POLICY), state(1, 1001, None));
}

#[test]
fn a_failure_after_an_expired_lock_restarts_and_one_during_the_lock_keeps_counting() {
    let locked = state(3, 0, Some(900));
    assert_eq!(compute_failure_update(Some(&locked), 900, &POLICY), state(1, 900, None));
    let during = compute_failure_update(Some(&locked), 800, &POLICY);
    assert_eq!(during, state(4, 0, Some(5800)));
}

#[test]
fn extreme_stored_values_saturate_instead_of_overflowing() {
    let policy = LockoutPolicy { max_attempts: 2, window_ms: i64::MAX, lockout_ms: i64::MAX };
    let worn = state(i64::MAX, i64::MIN, None);
    assert_eq!(compute_failure_update(Some(&worn), i64::MAX, &policy), state(i64::MAX, i64::MIN, Some(i64::MAX)));
    assert_eq!(compute_failure_update(None, i64::MAX, &policy), state(1, i64::MAX, None));
}

#[test]
fn a_single_strike_policy_locks_on_the_first_failure() {
    let strict = LockoutPolicy { max_attempts: 1, ..POLICY };
    assert_eq!(compute_failure_update(None, 10, &strict), state(1, 10, Some(5010)));
}
