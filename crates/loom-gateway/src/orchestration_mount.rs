//! The `/mcp-orch/{session_id}` mount: the orchestration surface behind the manager and worker role gate.

use crate::guard::RoleGate;
use crate::tier::TieredRouter;
use crate::AppState;

const PATTERN: &str = "/mcp-orch/{session_id}";

fn gate() -> RoleGate {
    RoleGate { roles: loom_mcp::ORCHESTRATION_ROLES.to_vec(), label: "orchestration" }
}

/// Mounts the orchestration surface on `routes`; a session of any other role gets the reference's 404.
pub(crate) fn mount(routes: TieredRouter, state: &AppState) -> Result<TieredRouter, String> {
    let service = loom_mcp::orchestration_service(loom_mcp::OrchestrationParts {
        store: state.store.clone(),
        env: state.config.layer.clone(),
        supervised: state.supervised,
        recycler: std::sync::Arc::clone(&state.recycler),
    })?;
    Ok(routes.gated_service(PATTERN, gate(), service))
}

#[cfg(test)]
mod tests;
