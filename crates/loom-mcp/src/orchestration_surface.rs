//! The `loom-orchestration` surface at `/mcp-orch/{session_id}`: which sessions mount it and the state its conditionally registered tools read.
//! Only the tools ported so far are served (`question_ask`); a call to any other answers as the reference does for a tool it does not know, and each
//! arrives with the card that ports it.

use std::future::Future;
use std::sync::Arc;

use loom_contract::config::{resolve_config, EnvLayer};
use loom_contract::enums::SessionRole;
use loom_store::Store;
use rmcp::transport::streamable_http_server::session::never::NeverSessionManager;
use rmcp::transport::streamable_http_server::StreamableHttpService;
use rmcp::ErrorData as McpError;
use serde_json::{Map, Value};

use crate::auth::McpCaller;
use crate::handler::{service_of, Served, Surface};
use crate::orchestration::orchestration_registry;
use crate::output::ToolOutput;
use crate::question_ask::question_ask;
use crate::recycle_me::{recycle_me, ManagerRecycler};
use crate::recycle_reattempt::recycle_reattempt;
use crate::registry::{Registry, RegistryCtx};

/// The roles that mount the surface; the gateway's role gate and `mounts` both read it.
pub const ORCHESTRATION_ROLES: [SessionRole; 2] = [SessionRole::Manager, SessionRole::Worker];

/// What the surface reads beyond the store.
pub struct OrchestrationParts {
    pub store: Store,
    /// The env layer the resolved config reads.
    pub env: EnvLayer,
    /// `LOOM_SUPERVISED` was `"1"` when the daemon started; the environment of a running process does not change.
    pub supervised: bool,
    /// What `recycle_me` asks of the session layer.
    pub recycler: Arc<dyn ManagerRecycler>,
}

pub struct OrchestrationTools {
    store: Store,
    env: EnvLayer,
    supervised: bool,
    recycler: Arc<dyn ManagerRecycler>,
    registry: Registry,
}

/// The service to mount at `/mcp-orch/{session_id}`, after the caller has been authorized.
pub fn orchestration_service(
    parts: OrchestrationParts,
) -> Result<StreamableHttpService<Served<OrchestrationTools>, NeverSessionManager>, String> {
    Ok(service_of(OrchestrationTools {
        store: parts.store,
        env: parts.env,
        supervised: parts.supervised,
        recycler: parts.recycler,
        registry: orchestration_registry()?,
    }))
}

impl OrchestrationTools {
    /// The project's resolved `orchestration.deployCommand` is set. A project that is gone, or a read that fails, is not.
    async fn deploy_command_configured(&self, project_id: &str) -> bool {
        let Ok(Some(project)) = self.store.project_config_override(project_id.to_owned()).await else { return false };
        let Ok(platform) = self.store.platform_config_override().await else { return false };
        !resolve_config(Some(&project.typed), Some(&platform.typed), &self.env).orchestration.deploy_command.is_empty()
    }

    /// Any link has the project on either side. A read that fails is false.
    async fn has_peer_links(&self, project_id: &str) -> bool {
        let Ok(links) = self.store.project_links_list().await else { return false };
        links.iter().any(|l| l.project_a_id == project_id || l.project_b_id == project_id)
    }
}

impl Surface for OrchestrationTools {
    const SERVER: &'static str = "loom-orchestration";

    fn registry(&self) -> &Registry {
        &self.registry
    }

    fn mounts(&self, caller: &McpCaller) -> bool {
        caller.role().is_some_and(|role| ORCHESTRATION_ROLES.contains(role))
    }

    fn context(&self, caller: &McpCaller) -> impl Future<Output = RegistryCtx> + Send {
        let project_id = caller.project_id().to_owned();
        async move {
            RegistryCtx {
                supervised: self.supervised,
                deploy_command: self.deploy_command_configured(&project_id).await,
                peer_links: self.has_peer_links(&project_id).await,
            }
        }
    }

    async fn call(&self, who: &McpCaller, name: &str, raw: Option<Map<String, Value>>) -> Result<ToolOutput, McpError> {
        match name {
            "question_ask" => question_ask(&self.store, &self.env, who, raw).await,
            "recycle_me" => recycle_me(self.recycler.as_ref(), who, raw).await,
            "recycle_reattempt" => recycle_reattempt(self.recycler.as_ref(), who, raw).await,
            _ => Err(McpError::invalid_params(format!("tool '{name}' not found"), None)),
        }
    }
}
