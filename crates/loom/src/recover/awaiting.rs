//! Whether a manager is still genuinely waiting on a worker's last `done` or `blocked` report. TS: `deriveAwaitingReview` and
//! `REPORT_RESOLVED_EVENT_KINDS` (orchestration/report-resolution.ts:67, :96). The one predicate `worker_list` and the crash recovery both read.
//! @decision 959a5fb7 — `blocked` counts like `done`, and a bare `merge_rejected` never resolves a report (decision db05e657).

use loom_contract::event::OrchestrationEvent;

/// The kinds that resolve a report: the manager merged it, answered it, recycled the worker or stopped it. An allowlist, so a kind not listed
/// leaves a consumed report reading as awaiting, which for the crash recovery both mis-announces it and withholds its continue-nudge.
const RESOLVING_KINDS: [&str; 5] = ["merge_done", "message_worker", "redirect_worker", "recycle_begin", "stop_worker"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReportedState {
    Done,
    Blocked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AwaitingReview {
    /// The latest report's status, only while it is still awaiting review: `None` whenever `awaiting_review` is false.
    pub reported_state: Option<ReportedState>,
    pub awaiting_review: bool,
}

const NOT_AWAITING: AwaitingReview = AwaitingReview { reported_state: None, awaiting_review: false };

/// `events` is one worker's events, oldest first.
pub fn derive_awaiting_review(events: &[OrchestrationEvent]) -> AwaitingReview {
    let Some(at) = events.iter().rposition(|e| e.kind == "worker_report") else { return NOT_AWAITING };
    let status = events[at].detail.as_ref().and_then(|d| d.get("status")).and_then(serde_json::Value::as_str);
    let state = match status {
        Some("done") => ReportedState::Done,
        Some("blocked") => ReportedState::Blocked,
        _ => return NOT_AWAITING,
    };
    if events[at + 1..].iter().any(|e| RESOLVING_KINDS.contains(&e.kind.as_str())) {
        return NOT_AWAITING;
    }
    AwaitingReview { reported_state: Some(state), awaiting_review: true }
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;

    fn event(kind: &str, detail: Value) -> OrchestrationEvent {
        OrchestrationEvent {
            id: kind.to_owned(),
            ts: "2026-01-01T00:00:00.000Z".to_owned(),
            manager_session_id: "m".to_owned(),
            worker_session_id: Some("w".to_owned()),
            task_id: None,
            kind: kind.to_owned(),
            detail: Some(detail),
        }
    }

    fn report(status: &str) -> OrchestrationEvent {
        event("worker_report", json!({ "status": status }))
    }

    fn state(events: &[OrchestrationEvent]) -> (Option<ReportedState>, bool) {
        let r = derive_awaiting_review(events);
        (r.reported_state, r.awaiting_review)
    }

    #[test]
    fn no_events_or_no_report_is_not_awaiting() {
        assert_eq!(state(&[]), (None, false));
        assert_eq!(state(&[event("message_worker", json!({}))]), (None, false));
    }

    #[test]
    fn the_latest_done_or_blocked_report_awaits_review() {
        assert_eq!(state(&[report("done")]), (Some(ReportedState::Done), true));
        assert_eq!(state(&[report("blocked")]), (Some(ReportedState::Blocked), true), "blocked counts like done");
        assert_eq!(state(&[report("done"), report("blocked")]), (Some(ReportedState::Blocked), true), "the latest report decides");
    }

    #[test]
    fn a_progress_report_or_one_with_no_status_is_not_awaiting_even_after_a_done() {
        assert_eq!(state(&[report("done"), report("progress")]), (None, false));
        assert_eq!(state(&[report("done"), event("worker_report", json!({}))]), (None, false));
        assert_eq!(state(&[event("worker_report", json!({ "status": 1 }))]), (None, false), "a status that is not text");
    }

    #[test]
    fn each_resolving_kind_after_the_report_consumes_it() {
        for kind in RESOLVING_KINDS {
            assert_eq!(state(&[report("done"), event(kind, json!({}))]), (None, false), "{kind}");
        }
    }

    #[test]
    fn a_resolving_kind_before_the_report_or_a_merge_rejected_after_it_does_not() {
        assert_eq!(state(&[event("message_worker", json!({})), report("done")]), (Some(ReportedState::Done), true));
        assert_eq!(state(&[report("done"), event("merge_rejected", json!({}))]), (Some(ReportedState::Done), true));
    }

    #[test]
    fn a_new_report_after_a_resolved_one_awaits_again() {
        assert_eq!(state(&[report("done"), event("merge_done", json!({})), report("blocked")]), (Some(ReportedState::Blocked), true));
    }
}
