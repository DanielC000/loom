//! The pure core of the usage-limit producer: what a StopFailure hook says, and what to do about it. Nothing here reads a clock, a file or the store.
//! TS: `detectUsageLimit`, `resolveResumeReset`, `stepLoopBreaker`, `decideRateLimitPark` (`orchestration/usage-limit.ts`, as primary 002172660 has them).
//!
//! A reset the platform could not hold as a date (beyond the ECMAScript range) is ignored where TS would throw out of `toISOString`.

use loom_contract::config::RateLimitConfig;
use loom_contract::iso_date::{iso_from_millis, parse_iso_ms};
use loom_engine::MAX_PLAUSIBLE_RESET_MS;
use serde_json::Value;

/// A weekly/account window overrides a hook's reset only when it is truly exhausted.
const FULLY_EXHAUSTED_THRESHOLD_PCT: f64 = 100.0;
/// The ECMAScript time range, in ms either side of the epoch.
const MAX_TIME_MS: f64 = 8.64e15;

/// What a hook says about the cap. A reset is unix seconds and may be fractional.
#[derive(Clone, Debug, PartialEq)]
pub struct UsageLimitDetection {
    pub limited: bool,
    pub resets_at_seconds: Option<f64>,
    /// A short enum-like token, never a message.
    pub kind: Option<String>,
}

impl UsageLimitDetection {
    const NOT_LIMITED: Self = Self { limited: false, resets_at_seconds: None, kind: None };
}

/// `RATE_LIMIT_ERROR_RE` (`/rate.?limit|too many requests|429|overloaded|usage.*limit|exceeded.*limit|out of extra usage/i`) over the error text.
fn rate_limit_error_text(error: &str) -> bool {
    let text = error.to_lowercase();
    let on_one_line = |first: &str, second: &str| {
        text.match_indices(first).any(|(at, _)| {
            let rest = &text[at + first.len()..];
            let line = rest.split(['\n', '\r', '\u{2028}', '\u{2029}']).next().unwrap_or_default();
            line.contains(second)
        })
    };
    let rate_then_limit = text.match_indices("rate").any(|(at, _)| {
        let rest = &text[at + 4..];
        rest.starts_with("limit")
            || rest
                .chars()
                .next()
                .is_some_and(|c| !matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}') && rest[c.len_utf8()..].starts_with("limit"))
    });
    rate_then_limit
        || text.contains("too many requests")
        || text.contains("429")
        || text.contains("overloaded")
        || on_one_line("usage", "limit")
        || on_one_line("exceeded", "limit")
        || text.contains("out of extra usage")
}

fn hook_reset_seconds(hook: &Value) -> Option<f64> {
    let details = hook.get("error_details");
    hook.get("resetsAt")
        .and_then(Value::as_f64)
        .or_else(|| details.and_then(Value::as_f64))
        .or_else(|| details.and_then(|d| d.get("resetsAt")).and_then(Value::as_f64))
}

/// `^[a-z_]{1,40}$`, case-insensitive: a type label can never carry free text.
fn type_label(hook: &Value) -> Option<String> {
    let details = hook.get("error_details")?;
    let candidate = details.as_str().or_else(|| details.get("type").and_then(Value::as_str))?;
    let bounded = (1..=40).contains(&candidate.len()) && candidate.bytes().all(|b| b.is_ascii_alphabetic() || b == b'_');
    bounded.then(|| candidate.to_owned())
}

/// Only a `StopFailure` can be a usage limit. `error == "rate_limit"` is the signal; the error text is a backstop, except `billing_error`.
pub fn detect_usage_limit(hook: &Value) -> UsageLimitDetection {
    if hook.get("hook_event_name").and_then(Value::as_str) != Some("StopFailure") {
        return UsageLimitDetection::NOT_LIMITED;
    }
    let limited = match hook.get("error").and_then(Value::as_str) {
        Some("rate_limit") => true,
        Some(error) => error != "billing_error" && rate_limit_error_text(error),
        None => false,
    };
    if !limited {
        return UsageLimitDetection::NOT_LIMITED;
    }
    UsageLimitDetection { limited, resets_at_seconds: hook_reset_seconds(hook), kind: type_label(hook) }
}

/// One plan-usage window: `utilization` on a 0-100 scale.
#[derive(Clone, Debug, PartialEq)]
pub struct StatusWindow {
    pub utilization: f64,
    pub resets_at: Option<String>,
}

/// The polled plan-usage status, when it is available.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct UsageStatus {
    pub five_hour: Option<StatusWindow>,
    pub seven_day: Option<StatusWindow>,
    pub seven_day_opus: Option<StatusWindow>,
    pub seven_day_sonnet: Option<StatusWindow>,
}

/// Where the producer reads the polled status. `None` is "unavailable".
pub trait UsageStatusSource: Send + Sync {
    fn status(&self) -> Option<UsageStatus>;
}

/// No poller is wired yet, so the status is always unavailable.
pub struct NoStatus;

impl UsageStatusSource for NoStatus {
    fn status(&self) -> Option<UsageStatus> {
        None
    }
}

/// The latest still-future reset among the exhausted windows (whole unix seconds); the weekly windows use `seven_day_threshold`.
fn reset_from_status(status: Option<&UsageStatus>, now_ms: f64, threshold: f64, seven_day_threshold: f64) -> Option<f64> {
    let status = status?;
    let windows = [
        (&status.five_hour, threshold),
        (&status.seven_day, seven_day_threshold),
        (&status.seven_day_opus, seven_day_threshold),
        (&status.seven_day_sonnet, seven_day_threshold),
    ];
    windows
        .into_iter()
        .filter_map(|(window, limit)| {
            let window = window.as_ref().filter(|w| w.utilization >= limit)?;
            let reset = parse_iso_ms(window.resets_at.as_deref().filter(|text| !text.is_empty())?)?;
            (reset > now_ms).then_some(reset)
        })
        .reduce(f64::max)
        .map(|ms| (ms / 1000.0).floor())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResetSource {
    Hook,
    Status,
    Default,
}

impl ResetSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Hook => "hook",
            Self::Status => "status",
            Self::Default => "default",
        }
    }
}

/// The later of the hook's and the status's reset, so a resume never lands back in a window still exhausted. A hook reset beyond the plausibility
/// ceiling is ignored first: dropping it after the max would leave a weekly-capped account on the short window.
pub fn resolve_resume_reset(
    hook_seconds: Option<f64>,
    status: Option<&UsageStatus>,
    now_ms: f64,
    exhausted_threshold_pct: f64,
) -> (Option<f64>, ResetSource) {
    let plausible =
        |seconds: &f64| *seconds <= now_ms / 1000.0 + MAX_PLAUSIBLE_RESET_MS / 1000.0 && (seconds * 1000.0).abs() <= MAX_TIME_MS;
    let hook = hook_seconds.filter(plausible);
    let seven_day = if hook.is_some() { FULLY_EXHAUSTED_THRESHOLD_PCT } else { exhausted_threshold_pct };
    let from_status = reset_from_status(status, now_ms, exhausted_threshold_pct, seven_day);
    match (hook, from_status) {
        (Some(hook), Some(status)) if hook >= status => (Some(hook), ResetSource::Hook),
        (Some(_), Some(status)) => (Some(status), ResetSource::Status),
        (Some(hook), None) => (Some(hook), ResetSource::Hook),
        (None, Some(status)) => (Some(status), ResetSource::Status),
        (None, None) => (None, ResetSource::Default),
    }
}

/// The ISO instant a parked session may resume: the reset plus the buffer, else now plus the default backoff.
pub fn rate_limited_until(resets_at_seconds: Option<f64>, now_ms: f64, cfg: &RateLimitConfig) -> f64 {
    match resets_at_seconds {
        Some(seconds) => seconds * 1000.0 + cfg.reset_buffer_ms.0,
        None => now_ms + cfg.default_backoff_ms.0,
    }
}

/// The give-up deadline: the reset plus the grace, else now plus the no-reset horizon.
pub fn rate_limit_deadline(resets_at_seconds: Option<f64>, now_ms: f64, cfg: &RateLimitConfig) -> f64 {
    match resets_at_seconds {
        Some(seconds) => seconds * 1000.0 + cfg.deadline_after_reset_ms.0,
        None => now_ms + cfg.deadline_no_reset_ms.0,
    }
}

/// `toISOString` of a computed instant, truncated to whole milliseconds as `new Date(x)` does.
fn iso(ms: f64) -> String {
    iso_from_millis(ms as i64)
}

/// What one cap decided. `until` and `deadline` are present exactly when the episode is not bailed.
#[derive(Clone, Debug, PartialEq)]
pub struct ParkDecision {
    pub bail: bool,
    pub until: Option<String>,
    pub deadline: Option<String>,
    pub backoff_ms: Option<f64>,
    pub last_cap_at: String,
    pub recap_count: i64,
    pub resolved_resets_at_seconds: Option<f64>,
    pub source: ResetSource,
    pub type_label: String,
    /// What the account-wide record arms on this cap: present on every cap, bail included, and only inside `[now + window, now + ceiling]`.
    pub global_resets_at_seconds: Option<f64>,
}

/// The loop breaker's streak after one cap: a cap counts only when it lands within the quick gap of the session's own last resume.
fn step_loop_breaker(prev_recap_count: i64, last_resumed_at: Option<&str>, now_ms: f64, cfg: &RateLimitConfig) -> (i64, Option<f64>, bool) {
    let quick = last_resumed_at.and_then(parse_iso_ms).is_some_and(|resumed| now_ms - resumed <= cfg.loop_breaker_quick_gap_ms.0);
    let recaps = if quick { prev_recap_count + 1 } else { 0 };
    if recaps == 0 {
        return (0, None, false);
    }
    if recaps as f64 >= cfg.loop_breaker_max_recaps.0 {
        return (recaps, None, true);
    }
    let backoff = (cfg.loop_breaker_backoff_base_ms.0 * 2f64.powi(i32::try_from(recaps - 1).unwrap_or(i32::MAX)))
        .min(cfg.loop_breaker_backoff_ceiling_ms.0);
    (recaps, Some(backoff), false)
}

/// The decision for one cap. `now_ms` is read once by the caller and threaded everywhere: the account record and the session's own cap instant
/// must come from the same instant.
pub fn decide_rate_limit_park(
    hook_resets_at_seconds: Option<f64>,
    kind: Option<&str>,
    status: Option<&UsageStatus>,
    prev_recap_count: i64,
    last_resumed_at: Option<&str>,
    now_ms: f64,
    cfg: &RateLimitConfig,
) -> ParkDecision {
    let (resolved, source) = resolve_resume_reset(hook_resets_at_seconds, status, now_ms, cfg.exhausted_threshold_pct.0);
    let (recap_count, backoff_ms, bail) = step_loop_breaker(prev_recap_count, last_resumed_at, now_ms, cfg);
    let floor_seconds = now_ms / 1000.0 + cfg.recency_window_ms.0 / 1000.0;
    let ceiling_seconds = now_ms / 1000.0 + MAX_PLAUSIBLE_RESET_MS / 1000.0;
    let global = resolved.filter(|seconds| *seconds >= floor_seconds && *seconds <= ceiling_seconds);
    let mut decision = ParkDecision {
        bail,
        until: None,
        deadline: None,
        backoff_ms,
        last_cap_at: iso(now_ms),
        recap_count,
        resolved_resets_at_seconds: resolved,
        source,
        type_label: kind.unwrap_or("none").to_owned(),
        global_resets_at_seconds: global,
    };
    if bail {
        return decision;
    }
    let by_reset = rate_limited_until(resolved, now_ms, cfg);
    let until = match backoff_ms {
        Some(backoff) if resolved.is_some() => by_reset.max(now_ms + backoff),
        Some(backoff) => now_ms + backoff,
        None => by_reset,
    };
    decision.until = Some(iso(until));
    decision.deadline = Some(iso(rate_limit_deadline(resolved, now_ms, cfg)));
    decision
}

#[cfg(test)]
mod tests;
