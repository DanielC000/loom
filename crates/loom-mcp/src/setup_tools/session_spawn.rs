//! The setup surface's `session_spawn`. TS: `mcp/setup.ts` 1071-1099 over `SessionService.spawnSessionAsPlatform` (`sessions/service.ts` 20944-20952).
//!
//! The role gate runs first and refuses everything but manager and plain (`spawnable_role_error`); then the project and the agent are resolved, and
//! the agent must belong to the project. The start itself is the daemon's: it is asked as an agent-driven spawn, so the role-grant carryover check
//! runs (decision acd3c688).
//! @decision e6a756ea — a project or agent given as an id prefix resolves through `resolve_id_prefix`, and the agent-belongs-to-project check stays: the exact-id path ignores the project's scope.

use loom_contract::agent::Agent;
use loom_contract::session::Session;
use rmcp::ErrorData as McpError;
use serde_json::Value;

use super::{SessionSpawn, SetupTools, SpawnRole};
use crate::handler::store_error;
use crate::output::{data, refusal, ToolOutput};
use crate::setup::spawnable_role_error;
use crate::views::resolve_id_prefix;

/// The keys the reference's in-memory `Session` carries on a fresh spawn (`startNew` / `startManager`, `sessions/service.ts` — the `const session: Session = {…}` literals at 4545-4570 and 4705-4729, returned at 4680 and 4798;
/// not the ~45-column row): an agent-facing result answers exactly these. `role`, `harness` and `forcedPlain` appear only when set;
/// a manager adds `scheduledSpawn`, a plain start adds `forcedPlain`.
const SPAWNED_SESSION_KEYS: [&str; 20] = [
    "id",
    "projectId",
    "agentId",
    "engineSessionId",
    "title",
    "cwd",
    "processState",
    "resumability",
    "busy",
    "createdAt",
    "lastActivity",
    "lastError",
    "browserTesting",
    "documentConversion",
    "capabilities",
    "restrictedTools",
    "noCommit",
    "skills",
    "connections",
    "vaultWrite",
];

fn spawned_session(session: &Session, role: SpawnRole) -> Result<Value, McpError> {
    let Value::Object(row) = serde_json::to_value(session).map_err(|_| McpError::internal_error("internal error", None))? else {
        return Err(McpError::internal_error("internal error", None));
    };
    let manager = role == SpawnRole::Manager;
    let kept = row
        .into_iter()
        .filter(|(key, value)| match key.as_str() {
            "role" | "harness" => !value.is_null(),
            "forcedPlain" => !manager && !value.is_null(),
            "scheduledSpawn" => manager,
            key => SPAWNED_SESSION_KEYS.contains(&key),
        })
        .collect();
    Ok(Value::Object(kept))
}

impl SetupTools {
    pub(super) async fn session_spawn(&self, a: SessionSpawn) -> Result<ToolOutput, McpError> {
        if let Some(refused) = spawnable_role_error(&a.role) {
            return Ok(refusal(refused));
        }
        let role = if a.role == "manager" { SpawnRole::Manager } else { SpawnRole::Plain };
        let project = match self.project_by_ref(&a.project_id).await? {
            Ok(project) => project,
            Err(error) => return Ok(refusal(error)),
        };
        let agent = match self.project_agent_by_ref(&project.id, &a.agent_id).await? {
            Ok(agent) => agent,
            Err(error) => return Ok(refusal(error)),
        };
        if agent.project_id != project.id {
            return Ok(refusal("agent does not belong to the given project"));
        }
        Ok(match self.spawner.spawn(&agent.id, role).await {
            Ok(session) => data(&spawned_session(&session, role)?),
            Err(error) => refusal(error),
        })
    }

    /// An agent by full id (of any project) or an unambiguous id prefix among the project's own agents (`getByIdPrefix(getAgent, listAgents(project))`).
    async fn project_agent_by_ref(&self, project_id: &str, reference: &str) -> Result<Result<Agent, String>, McpError> {
        if let Some(exact) = self.store.agent_get(reference.to_owned()).await.map_err(|e| store_error(&e))? {
            return Ok(Ok(exact));
        }
        let own = self.store.agents_list(project_id.to_owned()).await.map_err(|e| store_error(&e))?;
        Ok(resolve_id_prefix(&own, |a| a.id.as_str(), reference, "agent"))
    }
}
