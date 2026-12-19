//! The merge-gate cadence a project config resolves to (TS `resolveMergeGateCadence`), read from the stored override. A human PATCH that
//! changes it clears the project's `gateOwed` flag.

use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cadence {
    /// The merge gate is on.
    Every,
    /// Off, with a valid interval of ungated landings between real gates.
    Interval,
    /// Off, with no valid interval.
    Never,
}

/// `{cadence, interval}`: `every` when `orchestration.mergeGate` is anything but `"off"`; else `interval` for a whole number of at least 1;
/// else `never`.
pub fn merge_gate_cadence(config: &Value) -> (Cadence, Option<i64>) {
    let orchestration = config.get("orchestration");
    if orchestration.and_then(|o| o.get("mergeGate")).and_then(Value::as_str) != Some("off") {
        return (Cadence::Every, None);
    }
    let interval = orchestration.and_then(|o| o.get("mergeGateInterval")).and_then(Value::as_f64);
    match interval {
        Some(n) if n.fract() == 0.0 && (1.0..9_007_199_254_740_992.0).contains(&n) => (Cadence::Interval, Some(n as i64)),
        _ => (Cadence::Never, None),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn the_cadence_is_every_unless_the_gate_is_off_and_then_interval_only_for_a_whole_number() {
        let of = |o: Value| merge_gate_cadence(&json!({"orchestration": o}));
        assert_eq!(merge_gate_cadence(&json!({})), (Cadence::Every, None));
        assert_eq!(of(json!({"mergeGate": "on", "mergeGateInterval": 5})), (Cadence::Every, None));
        assert_eq!(of(json!({"mergeGate": "off"})), (Cadence::Never, None));
        assert_eq!(of(json!({"mergeGate": "off", "mergeGateInterval": 5})), (Cadence::Interval, Some(5)));
        assert_eq!(of(json!({"mergeGate": "off", "mergeGateInterval": 2.5})), (Cadence::Never, None));
        assert_eq!(of(json!({"mergeGate": "off", "mergeGateInterval": 0})), (Cadence::Never, None));
    }
}
