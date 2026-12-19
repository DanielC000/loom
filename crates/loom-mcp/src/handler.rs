//! The rmcp adapter: stateless streamable HTTP, one handler per request, tools from the registry.

use std::future::Future;
use std::sync::Arc;

use loom_contract::error::{Classify, ErrorKind};
use loom_contract::task::IdMatch;
use loom_store::{Store, StoreError};
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, CompleteRequestParams, CompleteResult, ContentBlock, ErrorCode,
    Implementation, ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig,
};
use rmcp::service::RequestContext;
use rmcp::transport::streamable_http_server::session::never::NeverSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use rmcp::{ErrorData as McpError, RoleServer, ServerHandler};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use crate::auth::McpCaller;
use crate::output::ToolOutput;
use crate::registry::{Group, Registry, RegistryCtx, RoleSet};
use crate::tasks::{tasks_get, tasks_list, GetArgs, ListArgs};
use crate::wake_me::wake_me;

/// The reference daemon's own definitions of the served task tools.
const TASK_TOOL_DEFS: &str = include_str!("../assets/tools.json");

/// One MCP surface: the tools it registers, which sessions mount it, and what a call does.
pub trait Surface: Send + Sync + 'static {
    /// The server name the reference announces.
    const SERVER: &'static str;

    fn registry(&self) -> &Registry;

    /// Whether this session's role mounts the surface at all; a session that does not gets no `tools/list` and no call.
    fn mounts(&self, caller: &McpCaller) -> bool;

    /// The state conditionally registered tools read, built afresh for each request as the reference builds its server per request.
    fn context(&self, _: &McpCaller) -> impl Future<Output = RegistryCtx> + Send {
        std::future::ready(RegistryCtx::default())
    }

    fn call(
        &self,
        caller: &McpCaller,
        name: &str,
        args: Option<Map<String, Value>>,
    ) -> impl Future<Output = Result<ToolOutput, McpError>> + Send;
}

/// A surface served over rmcp.
pub struct Served<S: Surface>(Arc<S>);

pub(crate) fn service_of<S: Surface>(surface: S) -> StreamableHttpService<Served<S>, NeverSessionManager> {
    let surface = Arc::new(surface);
    StreamableHttpService::new(
        move || Ok(Served(surface.clone())),
        Arc::new(NeverSessionManager::default()),
        StreamableHttpServerConfig::default().with_legacy_session_mode(false).with_json_response(true),
    )
}

fn caller(ctx: &RequestContext<RoleServer>) -> Result<McpCaller, McpError> {
    ctx.extensions
        .get::<http::request::Parts>()
        .and_then(|p| p.extensions.get::<McpCaller>())
        .cloned()
        .ok_or_else(|| McpError::invalid_request("unauthorized", None))
}

pub(crate) fn args<T: DeserializeOwned>(raw: Option<Map<String, Value>>) -> Result<T, McpError> {
    serde_json::from_value(Value::Object(raw.unwrap_or_default())).map_err(|e| McpError::invalid_params(e.to_string(), None))
}

/// An optional field that is absent or a value, never `null`: the reference's `z.string().optional()` refuses a `null`.
pub(crate) fn not_null<'de, D: serde::Deserializer<'de>, T: serde::Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

pub(crate) fn store_error(e: &StoreError) -> McpError {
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

fn not_mounted() -> McpError {
    McpError::invalid_request("no surface for this session", None)
}

impl<S: Surface> ServerHandler for Served<S> {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build()).with_server_info(Implementation::new(S::SERVER, "0.1.0"))
    }

    /// The reference registers no completion handler, so its SDK answers -32601; rmcp's default would answer an empty success.
    async fn complete(&self, _: CompleteRequestParams, _: RequestContext<RoleServer>) -> Result<CompleteResult, McpError> {
        Err(McpError::new(ErrorCode::METHOD_NOT_FOUND, "Method not found", None))
    }

    async fn list_tools(&self, _: Option<PaginatedRequestParams>, ctx: RequestContext<RoleServer>) -> Result<ListToolsResult, McpError> {
        let who = caller(&ctx)?;
        if !self.0.mounts(&who) {
            return Err(not_mounted());
        }
        let tools = self.0.registry().list(who.role(), &self.0.context(&who).await);
        Ok(ListToolsResult::with_all_items(tools))
    }

    async fn call_tool(&self, req: CallToolRequestParams, ctx: RequestContext<RoleServer>) -> Result<CallToolResponse, McpError> {
        let who = caller(&ctx)?;
        if !self.0.mounts(&who) {
            return Err(not_mounted());
        }
        let name = req.name.as_ref();
        if !self.0.registry().admits(who.role(), &self.0.context(&who).await, name) {
            return Err(McpError::invalid_params(format!("tool '{name}' not found"), None));
        }
        Ok(result(self.0.call(&who, name, req.arguments).await?).into())
    }
}

/// The task tools every session but a run session mounts.
pub struct TaskTools {
    store: Store,
    registry: Registry,
}

/// The recorded definitions, which must be exactly the three tools this surface serves.
fn task_registry() -> Result<Registry, String> {
    let group = Group::recorded(RoleSet::Any, TASK_TOOL_DEFS)?;
    let registry = Registry::new(vec![group])?;
    let mut names = registry.names();
    names.sort_unstable();
    if names != ["tasks_get", "tasks_list", "wake_me"] {
        return Err(format!("assets/tools.json holds {names:?}, expected exactly tasks_get, tasks_list and wake_me"));
    }
    Ok(registry)
}

/// The service to mount at `/mcp/:sessionId`, after the caller has been authorized. Answers plain JSON, one server per request.
pub fn task_service(store: Store) -> Result<StreamableHttpService<Served<TaskTools>, NeverSessionManager>, String> {
    Ok(service_of(TaskTools { store, registry: task_registry()? }))
}

impl Surface for TaskTools {
    const SERVER: &'static str = "loom-tasks";

    fn registry(&self) -> &Registry {
        &self.registry
    }

    fn mounts(&self, _: &McpCaller) -> bool {
        true
    }

    async fn call(&self, who: &McpCaller, name: &str, raw: Option<Map<String, Value>>) -> Result<ToolOutput, McpError> {
        if name == "wake_me" {
            return wake_me(&self.store, who, raw).await;
        }
        let snapshot = self.store.task_context(who.project_id().to_owned()).await.map_err(|e| store_error(&e))?;
        let Some(snapshot) = snapshot else {
            return Err(McpError::invalid_request("unknown or expired session", None));
        };
        match name {
            "tasks_get" => {
                let a: GetArgs = args(raw)?;
                let elsewhere = match a.reference().map(|r| (r, snapshot.graph.resolve(r))) {
                    Some((r, IdMatch::None)) => {
                        self.store.task_on_other_project(who.project_id().to_owned(), r.to_owned()).await.map_err(|e| store_error(&e))?
                    }
                    _ => false,
                };
                Ok(tasks_get(&snapshot, elsewhere, &a))
            }
            "tasks_list" => Ok(tasks_list(&snapshot, &args::<ListArgs>(raw)?)),
            other => Err(McpError::invalid_params(format!("tool '{other}' not found"), None)),
        }
    }
}

#[cfg(test)]
mod tests {
    use loom_contract::enums::SessionRole;

    use super::*;

    #[test]
    fn the_recorded_definitions_are_exactly_the_three_served_tools_with_their_descriptions_and_schemas() {
        let registry = task_registry().unwrap();
        let tools = registry.list(None, &RegistryCtx::default());
        assert_eq!(tools.len(), 3);
        for t in &tools {
            assert!(t.description.as_deref().is_some_and(|d| d.len() > 200), "{} has no real description", t.name);
            assert_eq!(t.input_schema.get("additionalProperties"), Some(&Value::Bool(false)), "{} must reject unknown arguments", t.name);
        }
    }

    #[test]
    fn every_role_with_a_task_mount_lists_all_three_task_tools() {
        let registry = task_registry().unwrap();
        for role in [None, Some(SessionRole::Manager), Some(SessionRole::Worker), Some(SessionRole::Setup), Some(SessionRole::Assistant)] {
            assert_eq!(registry.list(role.as_ref(), &RegistryCtx::default()).len(), 3, "{role:?}");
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
