//! A sliding-window failed-attempt lockout, pure and free of the database: the caller loads the state, asks, and stores the
//! next state. Times are epoch milliseconds.
//!
//! TS: `security/lockout.ts`. Its only caller here is the pairing redemption; the gateway-auth lockout it once served was
//! replaced by an in-memory throttle.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct LockoutState {
    pub attempts: i64,
    pub window_start: i64,
    pub locked_until: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LockoutPolicy {
    /// Failures within `window_ms` that trigger a lockout.
    pub max_attempts: i64,
    pub window_ms: i64,
    pub lockout_ms: i64,
}

/// An absent state is never locked.
pub(crate) fn is_locked_out(state: Option<&LockoutState>, now_ms: i64) -> bool {
    state.and_then(|s| s.locked_until).is_some_and(|until| now_ms < until)
}

/// The state after one more failure. An elapsed window or an expired lock restarts at strike one; otherwise the count
/// carries forward. The lock is set once the count reaches `max_attempts`.
pub(crate) fn compute_failure_update(existing: Option<&LockoutState>, now_ms: i64, policy: &LockoutPolicy) -> LockoutState {
    let carried = existing
        .filter(|s| !s.locked_until.is_some_and(|until| now_ms >= until) && now_ms.saturating_sub(s.window_start) <= policy.window_ms);
    let (attempts, window_start) = carried.map_or((1, now_ms), |s| (s.attempts.saturating_add(1), s.window_start));
    let locked_until = (attempts >= policy.max_attempts).then(|| now_ms.saturating_add(policy.lockout_ms));
    LockoutState { attempts, window_start, locked_until }
}

#[cfg(test)]
mod tests;
