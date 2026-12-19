//! The `/mcp-setup/{session_id}` mount: the setup surface built from the gateway's own state.
//!
//! Nothing here is injected: the home guard, the work-directory measurement, the probe and the workspace base are all built from `AppState`, with
//! the same probe the REST routes use, so the mount has no constructor argument through which a guard that answers false could be passed.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use loom_contract::enums::SessionRole;
use loom_mcp::{DirUsage, HomeGuard, ProjectHost, WorkDirUsage};
use loom_setup_host::RealGit;

use crate::guard::RoleGate;
use crate::project_dirs::{measure_work_dir, ProjectDirs};
use crate::project_validate::rebind::is_loom_home_or_ancestor;
use crate::project_validate::PathProbe;
use crate::project_write_routes::operational;
use crate::tier::TieredRouter;
use crate::AppState;

mod spawner;
use spawner::ControlSpawner;

const PATTERN: &str = "/mcp-setup/{session_id}";

fn gate() -> RoleGate {
    RoleGate { roles: vec![SessionRole::Setup], label: "setup" }
}

/// Runs on the single database thread inside a store closure: it must never call the `Store` (that deadlocks every store call) and must stay quick,
/// so it only walks real paths through the probe.
struct RealHomeGuard {
    probe: Arc<dyn PathProbe>,
    home: String,
    worktrees: String,
}

impl HomeGuard for RealHomeGuard {
    fn is_loom_home_or_ancestor(&self, repo_path: &str) -> bool {
        is_loom_home_or_ancestor(self.probe.as_ref(), repo_path, &self.home, &self.worktrees)
    }
}

/// The REST archive route's own measurement, so the two surfaces report one answer.
struct WorkDirs {
    dirs: ProjectDirs,
}

impl WorkDirUsage for WorkDirs {
    fn usage(&self, project_id: &str) -> Pin<Box<dyn Future<Output = DirUsage> + Send + '_>> {
        let project_id = project_id.to_owned();
        Box::pin(async move {
            let measured = measure_work_dir(&self.dirs, &project_id).await;
            DirUsage { bytes: measured.bytes, truncated: measured.truncated }
        })
    }
}

/// Mounts the setup surface on `routes`, behind the setup-role gate.
pub(crate) fn mount(routes: TieredRouter, state: &AppState) -> Result<TieredRouter, String> {
    let dirs = &state.projects.dirs;
    let (home, worktrees) = operational(state);
    let host = ProjectHost { probe: state.projects.probe.clone(), git: Arc::new(RealGit::new()), workspaces: dirs.workspaces.clone() };
    let service = loom_mcp::setup_service(loom_mcp::SetupParts {
        store: state.store.clone(),
        work_dirs: Box::new(WorkDirs { dirs: dirs.clone() }),
        home: Box::new(RealHomeGuard { probe: state.projects.probe.clone(), home, worktrees }),
        host,
        validator_env: state.config.validator_env.clone(),
        skills: state.skills.store.clone(),
        scratch_root: loom_mcp::scratch_root(&dirs.home),
        spawner: Arc::new(ControlSpawner(state.sessions.clone())),
    })?;
    Ok(routes.gated_service(PATTERN, gate(), service))
}

#[cfg(test)]
mod tests;
