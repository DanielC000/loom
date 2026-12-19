//! The durable merge-gate interval state of one (project, repo) and its pure transitions (TS `orchestration/merge-gate-interval.ts`).
//! Ring rows stay `Value`s so a field this port does not model round-trips untouched.

use serde_json::{json, Value};

/// The ring keeps the last six outcomes (TS `MERGE_GATE_RECENT_MAX`).
pub const RECENT_MAX: usize = 6;

#[derive(Debug, Clone, PartialEq, Default)]
pub struct MergeGateState {
    pub ungated_since_last_pass: i64,
    pub gate_owed: bool,
    pub last_pass_at: Option<String>,
    pub last_pass_sha: Option<String>,
    pub recent: Vec<Value>,
    pub last_failure: Option<Value>,
}

/// TS `applyCadenceCleared`: a human cadence change clears `gate_owed` and appends one `cleared` ring row. The ungated counter, the last
/// pass and the last failure are deliberately untouched. `None` when nothing was owed (TS returns the same object, so nothing is written).
pub fn apply_cadence_cleared(state: &MergeGateState, at: &str) -> Option<MergeGateState> {
    if !state.gate_owed {
        return None;
    }
    let row = json!({"at": at, "result": "cleared", "opId": null, "fromSha": null, "toSha": null, "reason": "cadence-changed"});
    let mut recent = state.recent.clone();
    recent.push(row);
    recent.drain(..recent.len().saturating_sub(RECENT_MAX));
    Some(MergeGateState { gate_owed: false, recent, ..state.clone() })
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-12-05T10:00:00.000Z";

    fn owed() -> MergeGateState {
        MergeGateState {
            ungated_since_last_pass: 4,
            gate_owed: true,
            last_pass_at: Some("2026-12-01T00:00:00.000Z".into()),
            last_pass_sha: Some("abc".into()),
            recent: vec![json!({"at": "x", "result": "fail", "opId": "op1", "fromSha": "abc", "toSha": "def", "future": 1})],
            last_failure: Some(json!({"result": "fail"})),
        }
    }

    #[test]
    fn an_owed_state_is_cleared_with_one_ring_row_and_everything_else_is_kept() {
        let next = apply_cadence_cleared(&owed(), AT).unwrap();
        let mut want = owed();
        want.gate_owed = false;
        want.recent.push(json!({"at": AT, "result": "cleared", "opId": null, "fromSha": null, "toSha": null, "reason": "cadence-changed"}));
        assert_eq!(next, want, "the ungated counter, last pass, last failure and the legacy ring row's extra field are untouched");
        assert_eq!(next.ungated_since_last_pass, 4);
    }

    #[test]
    fn a_state_that_owes_nothing_is_unchanged_and_gets_no_row() {
        let mut state = owed();
        state.gate_owed = false;
        assert_eq!(apply_cadence_cleared(&state, AT), None);
        assert_eq!(apply_cadence_cleared(&MergeGateState::default(), AT), None);
    }

    #[test]
    fn the_ring_keeps_only_the_last_six_rows() {
        let mut state = owed();
        state.recent = (0..RECENT_MAX).map(|i| json!({"n": i})).collect();
        let next = apply_cadence_cleared(&state, AT).unwrap();
        assert_eq!(next.recent.len(), RECENT_MAX);
        assert_eq!(next.recent[0], json!({"n": 1}), "the oldest row dropped");
        assert_eq!(next.recent[RECENT_MAX - 1]["result"], "cleared");
    }
}
