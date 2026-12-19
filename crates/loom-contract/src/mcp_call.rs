//! One recorded MCP call, as the human REST read returns it (`GET .../mcp-calls`). Identity and shape only: the row has
//! no column that could hold arguments, results or error text.

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCall {
    pub id: i64,
    pub router: String,
    pub tool: String,
    pub started_at: i64,
    pub duration_ms: i64,
    pub outcome: String,
    pub err_class: Option<String>,
    pub attribution: Option<String>,
    pub agent_id: Option<String>,
    pub agent_type: Option<String>,
}
