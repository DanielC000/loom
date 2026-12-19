//! What the spawn's deny union reads from the database. The prepare step runs on a blocking thread and the store is async, so the async caller
//! reads this for each spawn (never at boot, never cached: a project created or a platform home rebound a moment ago reaches the next spawn) and
//! hands it in as plain data. TS: `getOtherProjects` (index.ts:812) and `getPlatformHomePaths` (platform/seed.ts:270).
//!
//! A store error here means the deny union cannot be built, so the caller MUST refuse the spawn (the reference's reads throw out of `createPty`);
//! a world read as empty on error would silently drop the other projects' transcript rules and the home's roots.

use std::path::PathBuf;

use loom_contract::enums::SessionRole;
use loom_engine::PlatformHomePaths;
use loom_store::{SpawnWorldRows, Store, StoreError};

/// Another live project, named by its id and the directory its transcripts are filed under.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OtherProject {
    pub id: String,
    pub repo_path: PathBuf,
}

/// Read only by `read_spawn_world`: a default world would pass the closure's role and project guards for a spawn it was not read for, so only a test
/// may build one.
#[derive(Debug, Clone)]
#[cfg_attr(test, derive(Default))]
pub struct SpawnWorld {
    /// The role this world was read for. The closure refuses an input of another role, so a world read for one spawn cannot serve another.
    pub role: Option<SessionRole>,
    /// The project this world was read for, `None` for a spawn bound to none (an empty id is none). The closure refuses an input of another
    /// project: a worker's other-projects list leaves out ITS project, so one read for project A would deny A's own transcripts to a worker of B.
    pub project_id: Option<String>,
    /// Every OTHER live project, reserved homes included, for a worker's transcript deny. Empty for any other role.
    pub other_projects: Vec<OtherProject>,
    pub platform_home: PlatformHomePaths,
}

/// A worker spawn bound to a project reads every other live project; any other spawn reads none (the deny rules ignore them). One store
/// closure reads it all.
pub async fn read_spawn_world(store: &Store, role: Option<&SessionRole>, project_id: Option<&str>) -> Result<SpawnWorld, StoreError> {
    let project_id = project_id.filter(|id| !id.is_empty());
    let worker_project = match (role, project_id) {
        (Some(SessionRole::Worker), Some(id)) => Some(id),
        _ => None,
    };
    let rows = store.spawn_world_rows(worker_project.is_some()).await?;
    let other_projects = rows
        .live_projects
        .iter()
        .filter(|project| Some(project.id.as_str()) != worker_project)
        .map(|project| OtherProject { id: project.id.clone(), repo_path: PathBuf::from(&project.repo_path) })
        .collect();
    Ok(SpawnWorld {
        role: role.cloned(),
        project_id: project_id.map(str::to_owned),
        other_projects,
        platform_home: platform_home_paths(rows),
    })
}

/// The platform home's current bound roots. `repo_paths` is a SET: the project's repo path, then the cwd of every platform session that can
/// still resume, because a lead keeps the cwd it was spawned with after the project is rebound (decision 37310431). No platform home, no paths.
fn platform_home_paths(rows: SpawnWorldRows) -> PlatformHomePaths {
    let Some((home, cwds)) = rows.platform_home else { return PlatformHomePaths::default() };
    let vault_path = Some(PathBuf::from(home.vault_path));
    let mut repo_paths: Vec<PathBuf> = Vec::new();
    for path in std::iter::once(home.repo_path).chain(cwds).map(PathBuf::from) {
        if !repo_paths.contains(&path) {
            repo_paths.push(path);
        }
    }
    PlatformHomePaths { repo_paths, vault_path }
}
