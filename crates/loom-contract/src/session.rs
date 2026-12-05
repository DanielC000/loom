//! A session row, and the list item that adds its project and agent names (`GET /api/sessions`).

use serde::Serialize;
use serde_json::Value;

use crate::agent::CodexProvider;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    pub project_id: String,
    pub agent_id: String,
    pub engine_session_id: Option<String>,
    pub title: Option<String>,
    pub reached_ready_at: Option<String>,
    pub cwd: String,
    pub process_state: String,
    pub resumability: String,
    pub busy: bool,
    pub created_at: String,
    pub last_activity: String,
    pub last_error: Option<String>,
    pub role: Option<String>,
    pub browser_testing: bool,
    pub document_conversion: bool,
    pub restricted_tools: bool,
    pub no_commit: bool,
    pub skills: Option<Vec<String>>,
    pub connections: Vec<String>,
    pub vault_write: bool,
    pub companion_lead_mode: bool,
    pub scheduled_spawn: bool,
    pub capabilities: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codex_provider: Option<CodexProvider>,
    pub parent_session_id: Option<String>,
    pub task_id: Option<String>,
    pub worktree_path: Option<String>,
    pub branch: Option<String>,
    pub review_base_sha: Option<String>,
    pub cut_base_sha: Option<String>,
    pub review_of_task_id: Option<String>,
    pub repo_key: Option<String>,
    pub gen: i64,
    pub recycled_from: Option<String>,
    pub ctx_input_tokens: Option<i64>,
    pub ctx_turns: Option<i64>,
    pub turn_seq: i64,
    pub ctx_updated_at: Option<String>,
    pub model: Option<String>,
    pub rate_limited_until: Option<String>,
    pub rate_limit_deadline: Option<String>,
    pub rate_limit_bailed_at: Option<String>,
    pub context_exhausted_at: Option<String>,
    pub archived_at: Option<String>,
    pub forced_plain: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionListItem {
    #[serde(flatten)]
    pub session: Session,
    pub project_name: String,
    pub agent_name: String,
}
