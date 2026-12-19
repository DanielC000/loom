//! The MCP routers: the tool registry (tools as data, with the roles that see them and the condition they are registered under), the surfaces built on it, and the only crate that depends on `rmcp`.

#![cfg_attr(test, allow(clippy::disallowed_methods, reason = "unit tests make and read their own temp files and spawn their own helpers"))]

mod auth;
mod handler;
mod orchestration;
mod orchestration_surface;
mod output;
mod question_ask;
mod recycle_me;
mod recycle_reattempt;
mod registry;
mod setup;
mod setup_tools;
mod spill;
mod supersession;
mod tasks;
mod time_echo;
mod views;
mod wake_me;

pub use auth::{
    authorize, bearer_token, AlwaysReachable, Denied, McpCaller, McpSeen, NoMcpSeen, SessionLiveness, StaticTokens, TokenCheck, MCP_ROUTER,
};
pub use handler::{task_service, Served, Surface, TaskTools};
pub use orchestration::orchestration_registry;
pub use orchestration_surface::{orchestration_service, OrchestrationParts, ORCHESTRATION_ROLES};
pub use output::{ToolOutput, STORE_FAULT};
pub use recycle_me::{ManagerRecycler, NoRecycler, ReattemptFuture, Reattempted, RecycleFuture, RecycleRefusal, RecycledManager};
pub use registry::{Condition, Group, Registry, RegistryCtx, RoleSet, ToolDef};
pub use setup::{
    setup_locked_role_error, setup_may_touch_agent_error, setup_may_touch_project_error, setup_role_error, spawnable_role_error,
};
pub use setup_tools::{setup_service, DirUsage, HomeGuard, ProjectHost, SessionSpawner, SetupParts, SetupTools, SpawnRole, WorkDirUsage};
pub use spill::scratch_root;
