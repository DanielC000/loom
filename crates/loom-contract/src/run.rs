//! An agent run and a run-scoped audit event, as the store reads and writes them (TS `AgentRun`, `RunEvent`, shared/types.ts).
//! `Value::Null` stands for an absent JSON member: the TS rows store NULL for both, and read both back as `null`.

use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRun {
    pub id: String,
    pub project_id: String,
    pub agent_id: String,
    pub session_id: Option<String>,
    pub key_id: Option<String>,
    pub status: String,
    pub input: Value,
    pub schema: Value,
    pub result: Value,
    pub usage: Value,
    pub transcript_ref: Option<String>,
    pub error: Option<String>,
    pub webhook_url: Option<String>,
    pub idempotency_key: Option<String>,
    pub created_at: String,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunEvent {
    pub id: String,
    pub project_id: String,
    pub key_id: Option<String>,
    pub run_id: Option<String>,
    pub kind: String,
    pub detail: Value,
    pub created_at: String,
}
