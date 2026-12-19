use serde_json::json;

use super::*;

fn at(kind: &str, detail: Value) -> OrchestrationEvent {
    OrchestrationEvent {
        id: "e".to_owned(),
        ts: "2026-01-01T00:00:00.000Z".to_owned(),
        manager_session_id: "pred".to_owned(),
        worker_session_id: None,
        task_id: None,
        kind: kind.to_owned(),
        detail: Some(detail),
    }
}

fn refusal(fresh: &str) -> OrchestrationEvent {
    at(OWED_REFUSED, json!({ "owedSuccessorId": fresh }))
}

fn marker(fresh: &str) -> OrchestrationEvent {
    at(OWED_REFUSED, json!({ "owedSuccessorId": fresh, "proceeded": true }))
}

fn alert(fresh: &str) -> OrchestrationEvent {
    at(UNRESOLVED, json!({ "deadSuccessorId": fresh, "reason": STRANDED }))
}

#[test]
fn refusals_are_counted_per_pair_and_only_since_the_pairs_latest_marker() {
    let events = [refusal("f"), refusal("g"), refusal("f"), refusal("f"), marker("f"), refusal("f"), refusal("g")];
    assert_eq!(episode(&events, "f"), Episode { refusals: 1, alert_open: false }, "the three before the marker are another episode");
    assert_eq!(episode(&events, "g"), Episode { refusals: 2, alert_open: false }, "another pair's marker never resets this one");
    assert_eq!(episode(&events[..4], "f"), Episode { refusals: 3, alert_open: false });
}

/// The alert is filed once per pair and stands through every later episode, so it can never bound one.
#[test]
fn an_alert_is_not_an_episode_boundary_and_a_marker_is_even_with_the_alert_standing() {
    let events = [refusal("f"), refusal("f"), alert("f"), refusal("f"), refusal("f")];
    assert_eq!(episode(&events, "f"), Episode { refusals: 4, alert_open: true }, "an alert resets nothing");
    let later = [refusal("f"), refusal("f"), refusal("f"), alert("f"), marker("f"), refusal("f"), marker("f"), refusal("f"), refusal("f")];
    assert_eq!(episode(&later, "f"), Episode { refusals: 2, alert_open: true }, "the third episode counts from the second marker");
}

#[test]
fn an_alert_of_another_reason_or_for_another_pair_neither_resets_the_count_nor_stands_for_it() {
    let other_reason = at(UNRESOLVED, json!({ "deadSuccessorId": "f", "reason": "successor-died" }));
    let events = [refusal("f"), other_reason, alert("g"), refusal("f")];
    assert_eq!(episode(&events, "f"), Episode { refusals: 2, alert_open: false });
}

#[test]
fn a_recovery_closes_the_alert() {
    let recovered = at("recycle_fleet_recovered", json!({ "deadSuccessorId": "f" }));
    assert!(!episode(&[alert("f"), recovered], "f").alert_open);
}
