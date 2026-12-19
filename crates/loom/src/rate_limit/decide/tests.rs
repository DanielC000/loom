//! The producer's decisions over an injected instant. Ported from primary's `usage-limit-hold-window-merge.mjs` (C5, H1-H4) and the loop-breaker cases.

use loom_contract::config::RateLimitConfig;
use serde_json::json;

use super::*;

/// 2030-01-01T00:00:00Z.
const T0: f64 = 1_893_456_000_000.0;
const H: f64 = 3_600_000.0;
const D: f64 = 24.0 * H;

fn at(ms: f64) -> f64 {
    T0 + ms
}

fn sec(ms: f64) -> f64 {
    (ms / 1000.0).floor()
}

fn cfg() -> RateLimitConfig {
    RateLimitConfig::default()
}

fn decide(hook: Option<f64>, status: Option<&UsageStatus>, recaps: i64, resumed: Option<&str>) -> ParkDecision {
    decide_rate_limit_park(hook, None, status, recaps, resumed, T0, &cfg())
}

fn weekly_status(resets_at_ms: f64, utilization: f64) -> UsageStatus {
    UsageStatus {
        seven_day: Some(StatusWindow { utilization, resets_at: Some(iso_from_millis(resets_at_ms as i64)) }),
        ..UsageStatus::default()
    }
}

fn stop_failure(error: &str) -> serde_json::Value {
    json!({ "hook_event_name": "StopFailure", "error": error })
}

#[test]
fn only_a_stop_failure_can_be_a_usage_limit() {
    assert!(detect_usage_limit(&stop_failure("rate_limit")).limited);
    assert!(!detect_usage_limit(&json!({ "hook_event_name": "Stop", "error": "rate_limit" })).limited);
    assert!(!detect_usage_limit(&json!({ "error": "rate_limit" })).limited);
    assert!(!detect_usage_limit(&json!({ "hook_event_name": "StopFailure" })).limited);
}

#[test]
fn a_billing_error_is_never_a_rate_limit_and_the_error_text_is_a_backstop() {
    assert!(!detect_usage_limit(&stop_failure("billing_error")).limited);
    assert!(!detect_usage_limit(&stop_failure("authentication_failed")).limited);
    for text in [
        "Too Many Requests",
        "HTTP 429",
        "overloaded_error",
        "Usage limit reached",
        "exceeded your limit",
        "out of extra usage",
        "ratelimit",
        "rate-limit",
        "rate limit",
    ] {
        assert!(detect_usage_limit(&stop_failure(text)).limited, "{text}");
    }
    for text in ["rate\nlimit", "usage\nlimit", "exceeded\nthe limit", "rat limit", "rate  limit"] {
        assert!(!detect_usage_limit(&stop_failure(text)).limited, "{text:?}");
    }
}

#[test]
fn a_reset_is_read_from_the_three_places_a_hook_may_carry_it() {
    let reset = |hook: serde_json::Value| detect_usage_limit(&hook).resets_at_seconds;
    let base = |extra: serde_json::Value| {
        let mut hook = stop_failure("rate_limit");
        hook.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        hook
    };
    assert_eq!(reset(base(json!({ "resetsAt": 1.5 }))), Some(1.5));
    assert_eq!(reset(base(json!({ "error_details": 7 }))), Some(7.0));
    assert_eq!(reset(base(json!({ "error_details": { "resetsAt": 9 } }))), Some(9.0));
    assert_eq!(reset(base(json!({ "error_details": "9" }))), None);
    assert_eq!(reset(base(json!({}))), None);
}

#[test]
fn a_type_label_is_a_short_token_and_never_free_text() {
    let kind = |details: serde_json::Value| {
        let mut hook = stop_failure("rate_limit");
        hook["error_details"] = details;
        detect_usage_limit(&hook).kind
    };
    assert_eq!(kind(json!("cooldown")), Some("cooldown".into()));
    assert_eq!(kind(json!({ "type": "blocked_five_hour" })), Some("blocked_five_hour".into()));
    assert_eq!(kind(json!("has a space")), None);
    assert_eq!(kind(json!("")), None);
    assert_eq!(kind(json!("a".repeat(40))), Some("a".repeat(40)));
    assert_eq!(kind(json!("a".repeat(41))), None);
}

#[test]
fn h1_a_bogus_hook_reset_is_ignored_and_the_status_weekly_reset_wins() {
    let weekly = at(6.0 * D);
    let status = weekly_status(weekly, 100.0);
    let (reset, source) = resolve_resume_reset(Some(sec(at(30.0 * D))), Some(&status), T0, 95.0);
    assert_eq!((reset, source), (Some(sec(weekly)), ResetSource::Status));
}

#[test]
fn h2_a_bogus_hook_reset_with_no_status_is_no_reset() {
    assert_eq!(resolve_resume_reset(Some(sec(at(30.0 * D))), None, T0, 95.0), (None, ResetSource::Default));
}

#[test]
fn h3_a_plausible_weekly_hook_reset_still_wins_the_max() {
    let status = weekly_status(at(6.0 * D), 100.0);
    let (reset, source) = resolve_resume_reset(Some(sec(at(7.0 * D))), Some(&status), T0, 95.0);
    assert_eq!((reset, source), (Some(sec(at(7.0 * D))), ResetSource::Hook));
}

#[test]
fn h4_the_global_reset_and_the_park_follow_the_weekly_status_reset() {
    let weekly = at(6.0 * D);
    let status = weekly_status(weekly, 100.0);
    let decision = decide(Some(sec(at(30.0 * D))), Some(&status), 0, None);
    assert_eq!(decision.global_resets_at_seconds, Some(sec(weekly)));
    assert!(!decision.bail);
    assert_eq!(decision.until.as_deref(), Some(iso_from_millis(sec(weekly) as i64 * 1000 + 10_000).as_str()));
}

#[test]
fn a_near_exhausted_weekly_window_does_not_override_a_hook_reset_but_does_without_one() {
    let status = weekly_status(at(6.0 * D), 97.0);
    let hook = sec(at(2.0 * H));
    assert_eq!(resolve_resume_reset(Some(hook), Some(&status), T0, 95.0), (Some(hook), ResetSource::Hook));
    assert_eq!(resolve_resume_reset(None, Some(&status), T0, 95.0), (Some(sec(at(6.0 * D))), ResetSource::Status));
}

#[test]
fn a_status_window_with_a_passed_or_missing_reset_is_not_a_reset() {
    let passed = weekly_status(at(-H), 100.0);
    assert_eq!(resolve_resume_reset(None, Some(&passed), T0, 95.0), (None, ResetSource::Default));
    let mut missing = weekly_status(at(H), 100.0);
    missing.seven_day.as_mut().unwrap().resets_at = Some(String::new());
    assert_eq!(resolve_resume_reset(None, Some(&missing), T0, 95.0), (None, ResetSource::Default));
}

#[test]
fn c5_a_nine_day_reset_arms_no_global_reset_and_a_seven_day_one_does() {
    assert_eq!(decide(Some(sec(at(9.0 * D))), None, 0, None).global_resets_at_seconds, None);
    assert_eq!(decide(Some(sec(at(7.0 * D))), None, 0, None).global_resets_at_seconds, Some(sec(at(7.0 * D))));
}

#[test]
fn the_global_reset_is_armed_only_inside_the_window_floor_and_the_ceiling() {
    let window = cfg().recency_window_ms.0;
    assert_eq!(decide(Some(sec(at(window - 1000.0))), None, 0, None).global_resets_at_seconds, None);
    assert_eq!(decide(Some(sec(at(window))), None, 0, None).global_resets_at_seconds, Some(sec(at(window))));
    assert_eq!(
        decide(Some(sec(at(MAX_PLAUSIBLE_RESET_MS))), None, 0, None).global_resets_at_seconds,
        Some(sec(at(MAX_PLAUSIBLE_RESET_MS)))
    );
    assert_eq!(decide(Some(sec(at(MAX_PLAUSIBLE_RESET_MS + 1000.0))), None, 0, None).global_resets_at_seconds, None);
}

/// The hook's own reset is held to the ceiling before the max, so only the polled status can carry a reset past it: it parks the session there, but
/// the account record is never armed that far out.
#[test]
fn a_status_reset_beyond_the_ceiling_parks_the_session_but_is_never_armed_on_the_account() {
    let far = at(30.0 * D);
    let status = weekly_status(far, 100.0);
    let decision = decide(None, Some(&status), 0, None);
    assert_eq!(decision.resolved_resets_at_seconds, Some(sec(far)));
    assert_eq!(decision.global_resets_at_seconds, None);
    assert_eq!(decision.until.as_deref(), Some(iso_from_millis(sec(far) as i64 * 1000 + 10_000).as_str()));
}

#[test]
fn a_known_reset_parks_to_the_reset_plus_the_buffer_with_a_grace_deadline_and_none_to_the_default_backoff() {
    let known = decide(Some(sec(at(2.0 * H))), None, 0, None);
    assert_eq!(known.until.as_deref(), Some(iso_from_millis(at(2.0 * H + 10_000.0) as i64).as_str()));
    assert_eq!(known.deadline.as_deref(), Some(iso_from_millis(at(2.0 * H + 1_800_000.0) as i64).as_str()));
    let none = decide(None, None, 0, None);
    assert_eq!(none.until.as_deref(), Some(iso_from_millis(at(5.0 * H) as i64).as_str()));
    assert_eq!(none.deadline.as_deref(), Some(iso_from_millis(at(6.0 * H) as i64).as_str()));
    assert_eq!(none.last_cap_at, iso_from_millis(T0 as i64));
    assert_eq!(none.type_label, "none");
}

fn resumed_ago(ms: f64) -> String {
    iso_from_millis((T0 - ms) as i64)
}

#[test]
fn the_first_cap_and_a_slow_re_cap_reset_the_streak() {
    assert_eq!(decide(None, None, 2, None).recap_count, 0);
    assert_eq!(decide(None, None, 2, Some(&resumed_ago(3.0 * 60_000.0 + 1.0))).recap_count, 0);
    assert_eq!(decide(None, None, 2, Some("not a date")).recap_count, 0);
}

#[test]
fn consecutive_quick_re_caps_escalate_the_backoff_and_the_third_bails() {
    let recent = resumed_ago(60_000.0);
    let first = decide(None, None, 0, Some(&recent));
    assert_eq!((first.recap_count, first.backoff_ms, first.bail), (1, Some(1_800_000.0), false));
    assert_eq!(first.until.as_deref(), Some(iso_from_millis(at(1_800_000.0) as i64).as_str()));
    let second = decide(None, None, 1, Some(&recent));
    assert_eq!((second.recap_count, second.backoff_ms, second.bail), (2, Some(3_600_000.0), false));
    let third = decide(None, None, 2, Some(&recent));
    assert!(third.bail);
    assert_eq!((third.until, third.deadline, third.backoff_ms), (None, None, None));
    assert_eq!(third.recap_count, 3);
}

#[test]
fn the_quick_gap_is_inclusive() {
    assert_eq!(decide(None, None, 0, Some(&resumed_ago(180_000.0))).recap_count, 1);
}

#[test]
fn the_backoff_is_capped_at_the_ceiling() {
    let mut config = cfg();
    config.loop_breaker_max_recaps.0 = 10.0;
    let decision = decide_rate_limit_park(None, None, None, 8, Some(&resumed_ago(1000.0)), T0, &config);
    assert_eq!(decision.backoff_ms, Some(config.loop_breaker_backoff_ceiling_ms.0));
}

#[test]
fn a_tripped_backoff_never_shortens_a_known_reset() {
    let recent = resumed_ago(60_000.0);
    let far = decide(Some(sec(at(10.0 * H))), None, 0, Some(&recent));
    assert_eq!(far.until.as_deref(), Some(iso_from_millis(at(10.0 * H + 10_000.0) as i64).as_str()));
    let near = decide(Some(sec(at(600_000.0))), None, 0, Some(&recent));
    assert_eq!(near.until.as_deref(), Some(iso_from_millis(at(1_800_000.0) as i64).as_str()));
}

#[test]
fn a_bailed_cap_still_arms_the_global_reset() {
    let decision = decide(Some(sec(at(7.0 * D))), None, 2, Some(&resumed_ago(1000.0)));
    assert!(decision.bail);
    assert_eq!(decision.global_resets_at_seconds, Some(sec(at(7.0 * D))));
    assert_eq!(decision.resolved_resets_at_seconds, Some(sec(at(7.0 * D))));
}
