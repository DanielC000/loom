//! The rmcp adapter: stateless streamable HTTP, one handler per request, tools from the recorded definitions.

use std::sync::Arc;

use loom_contract::error::{Classify, ErrorKind};
use loom_contract::task::IdMatch;
use loom_store::{Store, StoreError};
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation, ListToolsResult, PaginatedRequestParams,
    ServerCapabilities, ServerConfig, Tool,
};
use rmcp::service::RequestContext;
use rmcp::transport::streamable_http_server::session::never::NeverSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use rmcp::{ErrorData as McpError, RoleServer, ServerHandler};
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::auth::McpCaller;
use crate::tasks::{tasks_get, tasks_list, GetArgs, ListArgs, ToolOutput};

/// The reference daemon's own definitions of the served tools.
const TOOL_DEFS: &str = include_str!("../assets/tools.json");

pub struct TaskTools {
    store: Store,
    tools: Arc<Vec<Tool>>,
}

/// The recorded tool definitions, which must be exactly the two tools this router serves.
fn tool_defs() -> Result<Vec<Tool>, String> {
    let tools: Vec<Tool> = serde_json::from_str(TOOL_DEFS).map_err(|e| format!("assets/tools.json does not parse: {e}"))?;
    let mut names: Vec<&str> = tools.iter().map(|t| t.name.as_ref()).collect();
    names.sort_unstable();
    if names != ["tasks_get", "tasks_list"] {
        return Err(format!("assets/tools.json holds {names:?}, expected exactly tasks_get and tasks_list"));
    }
    Ok(tools)
}

/// The service to mount at `/mcp/:sessionId`, after the caller has been authorized. Answers plain JSON, one server per request.
pub fn task_service(store: Store) -> Result<StreamableHttpService<TaskTools, NeverSessionManager>, String> {
    let tools = Arc::new(tool_defs()?);
    Ok(StreamableHttpService::new(
        move || Ok(TaskTools { store: store.clone(), tools: tools.clone() }),
        Arc::new(NeverSessionManager::default()),
        StreamableHttpServerConfig::default().with_legacy_session_mode(false).with_json_response(true),
    ))
}

fn caller(ctx: &RequestContext<RoleServer>) -> Result<McpCaller, McpError> {
    ctx.extensions
        .get::<http::request::Parts>()
        .and_then(|p| p.extensions.get::<McpCaller>())
        .cloned()
        .ok_or_else(|| McpError::invalid_request("unauthorized", None))
}

fn args<T: DeserializeOwned>(raw: Option<serde_json::Map<String, Value>>) -> Result<T, McpError> {
    serde_json::from_value(Value::Object(raw.unwrap_or_default())).map_err(|e| McpError::invalid_params(e.to_string(), None))
}

fn store_error(e: &StoreError) -> McpError {
    match e.kind() {
        ErrorKind::Unsupported => McpError::invalid_request(e.to_string(), None),
        _ => {
            tracing::error!(error = %e, "tool call failed");
            McpError::internal_error("internal error", None)
        }
    }
}

/// A success carries no `isError` key, as the reference's results do.
fn result(out: ToolOutput) -> CallToolResult {
    let mut r = match out {
        ToolOutput::Text(t) => CallToolResult::success(vec![ContentBlock::text(t)]),
        ToolOutput::Error(t) => CallToolResult::error(vec![ContentBlock::text(t)]),
    };
    if r.is_error == Some(false) {
        r.is_error = None;
    }
    r.result_type = None;
    r
}

impl ServerHandler for TaskTools {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build()).with_server_info(Implementation::new("loom-tasks", "0.1.0"))
    }

    async fn list_tools(&self, _: Option<PaginatedRequestParams>, ctx: RequestContext<RoleServer>) -> Result<ListToolsResult, McpError> {
        caller(&ctx)?;
        Ok(ListToolsResult::with_all_items(self.tools.to_vec()))
    }

    async fn call_tool(&self, req: CallToolRequestParams, ctx: RequestContext<RoleServer>) -> Result<CallToolResponse, McpError> {
        let who = caller(&ctx)?;
        let snapshot = self.store.task_context(who.project_id().to_owned()).await.map_err(|e| store_error(&e))?;
        let Some(snapshot) = snapshot else {
            return Err(McpError::invalid_request("unknown or expired session", None));
        };
        let out = match req.name.as_ref() {
            "tasks_get" => {
                let a: GetArgs = args(req.arguments)?;
                let elsewhere = match a.reference().map(|r| (r, snapshot.graph.resolve(r))) {
                    Some((r, IdMatch::None)) => {
                        self.store.task_on_other_project(who.project_id().to_owned(), r.to_owned()).await.map_err(|e| store_error(&e))?
                    }
                    _ => false,
                };
                tasks_get(&snapshot, elsewhere, &a)
            }
            "tasks_list" => tasks_list(&snapshot, &args::<ListArgs>(req.arguments)?),
            other => return Err(McpError::invalid_params(format!("tool '{other}' not found"), None)),
        };
        Ok(result(out).into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_recorded_definitions_are_exactly_the_two_served_tools_with_their_descriptions_and_schemas() {
        let tools = tool_defs().unwrap();
        assert_eq!(tools.len(), 2);
        for t in &tools {
            assert!(t.description.as_deref().is_some_and(|d| d.len() > 200), "{} has no real description", t.name);
            assert_eq!(t.input_schema.get("additionalProperties"), Some(&Value::Bool(false)), "{} must reject unknown arguments", t.name);
        }
    }

    #[test]
    fn a_success_has_no_is_error_key_and_a_refusal_has_it_true() {
        let ok = serde_json::to_value(result(ToolOutput::Text("x".into()))).unwrap();
        assert!(ok.get("isError").is_none() && ok.get("resultType").is_none(), "{ok}");
        let refused = serde_json::to_value(result(ToolOutput::Error("no".into()))).unwrap();
        assert_eq!(refused["isError"], Value::Bool(true));
    }
}
