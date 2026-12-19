//! The archive, delete and purge of a project, each behind the refusals a human route answers, and the purge preview.
//!
//! TS: `permanentRefusal`, `purgeRefusal` and the archive checks in `gateway/server.ts` (5978 to 6083) and `projectPurgePreview`
//! (db.ts 5412). The routes check, take a snapshot, then check again and delete with no await between. Here the second
//! check and the write are ONE store call, so nothing can land between them; `project_guard` is the read-only first check.
//! The refusal order is the TS order: unknown, reserved, not archived (purge only), live sessions, a running gate
//! (delete and purge), the confirmation name (purge only).

use loom_contract::project::Project;
use rusqlite::Connection;

use crate::project_write::{delete, set_archived, ProjectDeleted};
use crate::projects::{get, live_session_count};
use crate::{Store, StoreError};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProjectAction {
    Archive,
    Delete,
    Purge,
}

/// What the caller supplies for a purge: the name the human typed (`None`: not a string), or nothing to compare.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Confirm {
    NotAsked,
    Name(Option<String>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Guard {
    pub action: ProjectAction,
    /// Whether a gate is running or queued for the project; the store has no gate registry, so the caller reads it.
    pub gate_busy: bool,
    pub confirm: Confirm,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    NotFound,
    Reserved,
    NotArchived,
    Live(i64),
    GateBusy,
    NameMismatch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Acted {
    Refused(Refusal),
    Archived,
    Deleted(ProjectDeleted),
}

fn check(conn: &Connection, id: &str, guard: &Guard) -> Result<Result<Project, Refusal>, StoreError> {
    let Some(project) = get(conn, id)? else { return Ok(Err(Refusal::NotFound)) };
    if project.reserved {
        return Ok(Err(Refusal::Reserved));
    }
    if guard.action == ProjectAction::Purge && project.archived_at.is_none() {
        return Ok(Err(Refusal::NotArchived));
    }
    let live = live_session_count(conn, id)?;
    if live > 0 {
        return Ok(Err(Refusal::Live(live)));
    }
    if guard.action != ProjectAction::Archive && guard.gate_busy {
        return Ok(Err(Refusal::GateBusy));
    }
    if let Confirm::Name(given) = &guard.confirm {
        if given.as_deref() != Some(project.name.as_str()) {
            return Ok(Err(Refusal::NameMismatch));
        }
    }
    Ok(Ok(project))
}

/// What a purge would remove, as ordered (kind, count) pairs: the same keys `delete` removes by.
pub(crate) fn purge_preview(conn: &Connection, id: &str) -> Result<Vec<(&'static str, i64)>, StoreError> {
    const AGENTS: &str = "(SELECT id FROM agents WHERE project_id = ?1)";
    const SESSIONS: &str = "(SELECT id FROM sessions WHERE project_id = ?1)";
    let counts: [(&str, String); 15] = [
        ("agents", "SELECT COUNT(*) FROM agents WHERE project_id = ?1".into()),
        ("sessions", "SELECT COUNT(*) FROM sessions WHERE project_id = ?1".into()),
        ("worktree rows", "SELECT COUNT(*) FROM sessions WHERE project_id = ?1 AND worktree_path IS NOT NULL".into()),
        ("tasks", "SELECT COUNT(*) FROM tasks WHERE project_id = ?1".into()),
        (
            "orchestration events",
            format!("SELECT COUNT(*) FROM orchestration_events WHERE manager_session_id IN {SESSIONS} OR worker_session_id IN {SESSIONS}"),
        ),
        ("schedules", format!("SELECT COUNT(*) FROM schedules WHERE agent_id IN {AGENTS}")),
        ("runs", "SELECT COUNT(*) FROM runs WHERE project_id = ?1".into()),
        ("api keys", "SELECT COUNT(*) FROM api_keys WHERE project_id = ?1".into()),
        ("memory notes", "SELECT COUNT(*) FROM project_memory WHERE project_id = ?1".into()),
        ("event triggers", format!("SELECT COUNT(*) FROM event_triggers WHERE project_id = ?1 OR agent_id IN {AGENTS}")),
        ("webhook endpoints", format!("SELECT COUNT(*) FROM webhook_endpoints WHERE agent_id IN {AGENTS}")),
        ("poll jobs", format!("SELECT COUNT(*) FROM poll_jobs WHERE agent_id IN {AGENTS}")),
        ("questions", "SELECT COUNT(*) FROM questions WHERE project_id = ?1".into()),
        (
            "connections",
            format!(
                "SELECT COUNT(*) FROM connections WHERE project_id = ?1 AND id NOT IN \
                 (SELECT connection_id FROM poll_jobs WHERE agent_id IS NULL OR agent_id NOT IN {AGENTS})"
            ),
        ),
        ("project links", "SELECT COUNT(*) FROM project_links WHERE project_a_id = ?1 OR project_b_id = ?1".into()),
    ];
    counts.iter().map(|(kind, sql)| Ok((*kind, conn.query_row(sql, [id], |r| r.get::<_, i64>(0))?))).collect()
}

impl Store {
    /// The refusal the action would meet now, or the project. Writes nothing.
    pub async fn project_guard(&self, id: String, guard: Guard) -> Result<Result<Project, Refusal>, StoreError> {
        self.call(move |conn| check(conn, &id, &guard)).await
    }

    /// Checks again and, if nothing refuses, archives or deletes in the same call.
    pub async fn project_act(&self, id: String, guard: Guard) -> Result<Acted, StoreError> {
        self.call(move |conn| match check(conn, &id, &guard)? {
            Err(refusal) => Ok(Acted::Refused(refusal)),
            Ok(_) if guard.action == ProjectAction::Archive => set_archived(conn, &id, true).map(|()| Acted::Archived),
            Ok(_) => delete(conn, &id).map(Acted::Deleted),
        })
        .await
    }

    pub async fn project_purge_preview(&self, id: String) -> Result<Vec<(&'static str, i64)>, StoreError> {
        self.call(move |conn| purge_preview(conn, &id)).await
    }
}

#[cfg(test)]
mod tests;
