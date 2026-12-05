//! The guards before a write that could strand a live worktree: `checkLiveWorktreeSessions` and `checkRepoRebind` (projects/rebind.ts 43,
//! 139) with the manager-barred predicate they call (`managerSessionBarredFrom`, agents/clone-core.ts 14, decisions d25e4ea7, 4b2e0146).

use loom_contract::project::Project;
use loom_contract::session::Session;
use serde_json::{json, Value};

use super::paths::resolve;
use super::{PathProbe, WINDOWS};

/// A live session that holds a worktree, as a refusal names it.
#[derive(Debug, Clone, PartialEq)]
pub struct LiveSession {
    pub session_id: String,
    pub branch: Option<String>,
    pub worktree_path: Option<String>,
}

impl LiveSession {
    /// A session that holds a worktree, named with its branch.
    pub fn worktree(s: &Session) -> Self {
        Self { session_id: s.id.clone(), branch: s.branch.clone(), worktree_path: s.worktree_path.clone() }
    }

    /// A live manager, named without a branch.
    pub fn manager(s: &Session) -> Self {
        Self { branch: None, ..Self::worktree(s) }
    }

    pub fn to_json(&self) -> Value {
        json!({ "sessionId": self.session_id, "branch": self.branch, "worktreePath": self.worktree_path })
    }
}

/// A refusal's text and, for a live-session block, the sessions it names.
#[derive(Debug, Clone, PartialEq)]
pub struct Refusal {
    pub error: String,
    pub live_sessions: Option<Vec<LiveSession>>,
}

impl Refusal {
    fn text(error: impl Into<String>) -> Self {
        Self { error: error.into(), live_sessions: None }
    }
}

fn named(sessions: &[LiveSession]) -> String {
    sessions.iter().map(|s| s.session_id.as_str()).collect::<Vec<_>>().join(", ")
}

/// Any live session that occupies a worktree blocks the write, project-wide.
pub fn check_live_worktree_sessions(live: &[LiveSession]) -> Result<(), Refusal> {
    if live.is_empty() {
        return Ok(());
    }
    Err(Refusal {
        error: format!(
            "cannot make this change while {} live worktree session(s) exist for this project — stop them first ({})",
            live.len(),
            named(live)
        ),
        live_sessions: Some(live.to_vec()),
    })
}

/// `normLoomPath`: resolved, forward slashes, no trailing slash, lower-cased on Windows.
fn norm_loom_path(p: &str) -> String {
    let resolved = resolve(p).replace('\\', "/");
    let trimmed = resolved.trim_end_matches('/');
    if WINDOWS {
        trimmed.to_lowercase()
    } else {
        trimmed.to_owned()
    }
}

fn real_or_resolved(probe: &dyn PathProbe, p: &str) -> String {
    probe.realpath(p).unwrap_or_else(|| resolve(p))
}

/// `isLoomHomeOrAncestor`: the directory is the daemon home, or contains the home or the worktrees directory.
pub fn is_loom_home_or_ancestor(probe: &dyn PathProbe, dir: &str, loom_home: &str, worktrees_dir: &str) -> bool {
    if norm_loom_path(dir) == norm_loom_path(loom_home) {
        return true;
    }
    let real_dir = norm_loom_path(&real_or_resolved(probe, dir));
    [loom_home, worktrees_dir].iter().any(|home| {
        let real_home = norm_loom_path(&real_or_resolved(probe, home));
        real_home == real_dir || real_home.starts_with(&format!("{real_dir}/"))
    })
}

/// The daemon's own directories a repo path must not be or contain.
#[derive(Debug, Clone, Copy)]
pub struct OperationalDirs<'a> {
    pub loom_home: &'a str,
    pub worktrees_dir: &'a str,
}

/// `managerSessionBarredFrom`: a reserved project, or one whose repoPath is the daemon home or an ancestor of it.
pub fn manager_session_barred_from(probe: &dyn PathProbe, reserved: bool, repo_path: &str, dirs: OperationalDirs<'_>) -> bool {
    reserved || is_loom_home_or_ancestor(probe, repo_path, dirs.loom_home, dirs.worktrees_dir)
}

/// What `check_repo_rebind` reads: the stored project and the sessions the store holds for it.
pub struct RebindInput<'a> {
    pub project: Option<&'a Project>,
    pub human_authorized: bool,
    pub live_managers: &'a [LiveSession],
    pub live_worktrees: &'a [LiveSession],
    pub dirs: OperationalDirs<'a>,
}

/// `checkRepoRebind`, every gate fail-closed: a reserved project needs a human, the target must be a git repository, a target a manager
/// may never start in is refused while a manager lives, and no live worktree session may exist.
pub fn check_repo_rebind(probe: &dyn PathProbe, repo_path: &str, input: &RebindInput<'_>) -> Result<(), Refusal> {
    if input.project.is_some_and(|p| p.reserved) && !input.human_authorized {
        return Err(Refusal::text("cannot rebind repoPath for a reserved/system project (the workspace home) — only a human may do this"));
    }
    if !probe.is_git_repo(repo_path) {
        return Err(Refusal::text(format!("repoPath is not an existing git repository: {repo_path}")));
    }
    if let Some(project) = input.project {
        if manager_session_barred_from(probe, project.reserved, repo_path, input.dirs) && !input.live_managers.is_empty() {
            let live = input.live_managers;
            return Err(Refusal {
                error: format!(
                    "cannot rebind repoPath to a reserved/system home (or an ancestor of it) while {} live manager session(s) exist for this project — stop them first ({})",
                    live.len(),
                    named(live)
                ),
                live_sessions: Some(live.to_vec()),
            });
        }
    }
    check_live_worktree_sessions(input.live_worktrees).map_err(|r| {
        let live = r.live_sessions.unwrap_or_default();
        Refusal {
            error: format!(
                "cannot rebind repoPath while {} live worktree session(s) exist for this project — stop them first ({})",
                live.len(),
                named(&live)
            ),
            live_sessions: Some(live),
        }
    })
}

#[cfg(test)]
mod tests;
