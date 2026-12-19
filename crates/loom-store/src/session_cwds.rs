//! The working directories of a project's still-resumable sessions of one role. TS: `listSessionCwdsForProjectRole` (db.ts:7809).
//!
//! The LOOM_HOME write deny reads it so a rebound Platform home still protects the cwd an in-flight Platform Lead keeps: a session's `cwd` is
//! pinned at spawn and a resume reuses it, so the project's current repo path alone does not name every root such a lineage reads (decision
//! 37310431). Read-only.

use loom_contract::project::Project;
use rusqlite::Connection;

use crate::projects::list_all;
use crate::repo::query_all;
use crate::reserved_home::live_platform_home;
use crate::{Store, StoreError};

/// DISTINCT `cwd` of every unarchived session of `role` in `project_id` that can still come back: any resumability but `dead`, so an exited
/// resumable row counts and a proven-dead one does not.
pub(crate) fn cwds_for_project_role(conn: &Connection, project_id: &str, role: &str) -> Result<Vec<String>, StoreError> {
    query_all(
        conn,
        "SELECT DISTINCT cwd FROM sessions WHERE project_id = ? AND role = ? AND archived_at IS NULL AND resumability != 'dead'",
        [project_id, role],
        |row| row.get(0),
    )
}

/// What a spawn's deny union reads, taken in ONE closure so a project created or a home rebound between two reads cannot be half seen.
#[derive(Debug, Clone, Default)]
pub struct SpawnWorldRows {
    /// Every live project, reserved homes included; empty unless asked for.
    pub live_projects: Vec<Project>,
    /// The live platform home and the cwds of its sessions that can still resume.
    pub platform_home: Option<(Project, Vec<String>)>,
}

impl Store {
    pub async fn spawn_world_rows(&self, with_live_projects: bool) -> Result<SpawnWorldRows, StoreError> {
        self.call(move |conn| {
            let live_projects = if with_live_projects { list_all(conn)? } else { Vec::new() };
            let platform_home = match live_platform_home(conn)? {
                Some(home) => {
                    let cwds = cwds_for_project_role(conn, &home.id, "platform")?;
                    Some((home, cwds))
                }
                None => None,
            };
            Ok(SpawnWorldRows { live_projects, platform_home })
        })
        .await
    }

    pub async fn session_cwds_for_project_role(&self, project_id: String, role: String) -> Result<Vec<String>, StoreError> {
        self.call(move |conn| cwds_for_project_role(conn, &project_id, &role)).await
    }
}

#[cfg(test)]
mod tests;
