//! An orchestration event row, as the daemon and the tail-poll watchers read it.

use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationEvent {
    pub id: String,
    pub ts: String,
    pub manager_session_id: String,
    pub worker_session_id: Option<String>,
    pub task_id: Option<String>,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
}

/// An event with its tail-poll cursor, the never-reused `seq`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SequencedEvent {
    #[serde(flatten)]
    pub event: OrchestrationEvent,
    pub seq: i64,
}
