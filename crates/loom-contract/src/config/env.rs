//! The `LOOM_*` values that sit between the platform default and an override, parsed once from whatever source the caller reads.

use super::types::{GateRetryOverride, WatcherOverride};
use crate::number::{js_trim, parse_js_number, JsNumber};

const WATCHER_FLOOR_MS: f64 = 5000.0;
const UPDATE_CHECK_MS: (f64, f64) = (3_600_000.0, 86_400_000.0);

#[derive(Debug, Clone, Default, PartialEq)]
pub struct EnvLayer {
    pub idle_nudge_minutes: Option<JsNumber>,
    pub backup_interval_minutes: Option<JsNumber>,
    pub gate_retry: GateRetryOverride,
    pub update_check_interval_ms: Option<JsNumber>,
    pub watchers: WatcherOverride,
}

fn finite(raw: Option<String>) -> Option<f64> {
    let raw = raw?;
    if js_trim(&raw).is_empty() {
        return None;
    }
    Some(parse_js_number(&raw)).filter(|n| n.is_finite())
}

impl EnvLayer {
    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Self {
        let num = |name: &str| finite(get(name));
        let watcher = |name: &str| num(name).map(|n| JsNumber(n.max(WATCHER_FLOOR_MS)));
        let gate_retry_enabled = get("LOOM_GATE_RETRY_ENABLED").filter(|r| !js_trim(r).is_empty()).map(|r| r != "0");
        Self {
            idle_nudge_minutes: num("LOOM_IDLE_NUDGE_MINUTES").map(|n| JsNumber(n.max(0.0))),
            backup_interval_minutes: num("LOOM_BACKUP_INTERVAL_MINUTES").map(JsNumber),
            gate_retry: GateRetryOverride { enabled: gate_retry_enabled, settle_ms: num("LOOM_GATE_RETRY_SETTLE_MS").map(JsNumber) },
            update_check_interval_ms: num("LOOM_UPDATE_CHECK_INTERVAL_MS")
                .filter(|n| *n > 0.0)
                .map(|n| JsNumber(n.clamp(UPDATE_CHECK_MS.0, UPDATE_CHECK_MS.1))),
            watchers: WatcherOverride {
                context_watch_ms: watcher("LOOM_CONTEXT_WATCH_INTERVAL_MS"),
                idle_watch_ms: watcher("LOOM_IDLE_WATCH_INTERVAL_MS"),
                rate_limit_watch_ms: watcher("LOOM_RATE_LIMIT_WATCH_INTERVAL_MS"),
                usage_poll_ms: watcher("LOOM_USAGE_POLL_INTERVAL_MS"),
                wake_ms: watcher("LOOM_WAKE_INTERVAL_MS"),
                scheduler_ms: watcher("LOOM_SCHEDULER_INTERVAL_MS"),
                reconcile_ms: watcher("LOOM_RECONCILE_INTERVAL_MS"),
                snapshot_ms: watcher("LOOM_SNAPSHOT_INTERVAL_MS"),
                crash_recovery_watch_ms: watcher("LOOM_CRASH_RECOVERY_WATCH_INTERVAL_MS"),
                poll_ms: watcher("LOOM_POLL_INTERVAL_MS"),
            },
        }
    }
}
