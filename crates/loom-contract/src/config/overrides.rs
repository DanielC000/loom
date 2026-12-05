//! The stored override shapes: every key optional, `null` read as unset, unknown keys ignored.

use serde::Deserialize;
use serde_json::Value;

use super::types::{
    BackupOverride, ConnectionsGuardOverride, GateRetryOverride, HarnessOverride, MemoryOverride, ObsidianOverride, OrchestrationOverride,
    PermissionOverride, PtyOverride, PythonOverride, RateLimitOverride, RemoteAccessOverride, SessionEnv, TimeoutOverride, WatcherOverride,
};
use crate::number::JsNumber;

/// A project's own config (TS `ProjectConfigOverride`).
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectConfigOverride {
    pub kanban_columns: Option<Vec<Value>>,
    pub permission: Option<PermissionOverride>,
    pub pty: Option<PtyOverride>,
    pub session_env: Option<SessionEnv>,
    pub orchestration: Option<OrchestrationOverride>,
    pub doc_lint: Option<bool>,
    pub obsidian: Option<ObsidianOverride>,
    pub python: Option<PythonOverride>,
    pub memory: Option<MemoryOverride>,
    pub harness: Option<HarnessOverride>,
}

/// The daemon-global override blob (TS `PlatformConfigOverride`).
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PlatformConfigOverride {
    pub rate_limit: Option<RateLimitOverride>,
    pub watchers: Option<WatcherOverride>,
    pub timeouts: Option<TimeoutOverride>,
    pub backup: Option<BackupOverride>,
    pub gate_retry: Option<GateRetryOverride>,
    pub connections: Option<ConnectionsGuardOverride>,
    pub coalesce_agent_messages: Option<bool>,
    pub companion_voice_enabled: Option<bool>,
    pub muted_browser_notifications: Option<Vec<String>>,
    pub shared_vault_roots: Option<Vec<String>>,
    pub attachment_retention_days: Option<JsNumber>,
    pub remote_access: Option<RemoteAccessOverride>,
    pub harness: Option<HarnessOverride>,
    pub scheduler_enabled: Option<bool>,
    pub max_concurrent_gates: Option<JsNumber>,
    pub max_concurrent_managers: Option<JsNumber>,
    pub max_concurrent_auditors: Option<JsNumber>,
    pub usage_sample_interval_ms: Option<JsNumber>,
    pub usage_sample_retention_days: Option<JsNumber>,
    pub update_check_interval_ms: Option<JsNumber>,
}
