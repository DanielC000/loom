//! The server-clock stamps a wake result carries beside its UTC instants. TS: `orchestration/time-echo.ts` (card 6cef30d5): `localTimeString`, `nowEcho`,
//! `withWakeTimeEcho`.
//!
//! The reference renders in the host's own zone through `toLocaleString(undefined, { timeZoneName: "short" })`. Nothing in the workspace knows the host's
//! zone, so this renders the same shape in UTC, which is the reference's own answer on a host whose zone is UTC.

use std::time::{SystemTime, UNIX_EPOCH};

use loom_store::iso_from_millis;
use serde_json::{json, Map, Value};

/// The server clock, in milliseconds since the epoch.
pub(crate) fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// `M/D/YYYY, h:mm:ss AM UTC`, the en-US form of the instant.
pub(crate) fn local_time_string(ms: i64) -> String {
    let iso = iso_from_millis(ms);
    let field = |from: usize, to: usize| iso.get(from..to).and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
    let (year, month, day) = (field(0, 4), field(5, 7), field(8, 10));
    let (hour, minute, second) = (field(11, 13), field(14, 16), field(17, 19));
    let (hour12, meridiem) = (if hour % 12 == 0 { 12 } else { hour % 12 }, if hour < 12 { "AM" } else { "PM" });
    format!("{month}/{day}/{year}, {hour12}:{minute:02}:{second:02} {meridiem} UTC")
}

/// `{now, nowLocal}`, appended to every wake result and refusal.
pub(crate) fn now_echo(now_ms: i64) -> Map<String, Value> {
    let Value::Object(echo) = json!({ "now": iso_from_millis(now_ms), "nowLocal": local_time_string(now_ms) }) else { return Map::new() };
    echo
}

/// `{wakeId, wakeAt}` with `wakeAtLocal` after it and the server-now stamp last.
pub(crate) fn with_wake_time_echo(wake_id: &str, wake_at_ms: i64, now_ms: i64) -> Value {
    let mut out = Map::new();
    out.insert("wakeId".into(), json!(wake_id));
    out.insert("wakeAt".into(), json!(iso_from_millis(wake_at_ms)));
    out.insert("wakeAtLocal".into(), json!(local_time_string(wake_at_ms)));
    out.extend(now_echo(now_ms));
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_local_form_is_the_en_us_twelve_hour_clock_with_no_padded_date() {
        assert_eq!(local_time_string(0), "1/1/1970, 12:00:00 AM UTC");
        assert_eq!(local_time_string(1_000_000_000_000), "9/9/2001, 1:46:40 AM UTC");
        assert_eq!(local_time_string(1_000_000_000_000 + 12 * 3_600_000), "9/9/2001, 1:46:40 PM UTC");
    }

    #[test]
    fn midnight_and_noon_read_as_twelve() {
        assert_eq!(local_time_string(12 * 3_600_000), "1/1/1970, 12:00:00 PM UTC");
    }

    #[test]
    fn a_wake_result_lists_its_keys_in_the_reference_order() {
        let out = with_wake_time_echo("w1", 1_000_000_000_000, 999_999_000_000);
        let keys: Vec<&String> = out.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["wakeId", "wakeAt", "wakeAtLocal", "now", "nowLocal"]);
        assert_eq!(out["wakeAt"], "2001-09-09T01:46:40.000Z");
    }
}
