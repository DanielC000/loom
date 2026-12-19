//! The session lists the watchers and the recycle paths read: a manager's workers and the live sets by role.
//!
//! TS: `listWorkers`, `listLiveManagers`, `listLiveManagersInProject`, `listLivePlatformSessions`, `listLiveAssistants`,
//! `getLiveSessionForAgent` (db.ts 8841 to 8912). `listLiveWorkers`, `listLiveSessions` and `listNonLiveManagersForAgent`
//! are not ported: no caller yet.

use loom_contract::session::Session;
use rusqlite::Connection;

use crate::{sessions, Store, StoreError};

/// The `listAllSessions` row set (unarchived, project and agent both existing, most recently active first) narrowed by `condition` over the
/// `s` alias: the one source of the two lists below, which the reference answers by filtering that same set.
const MANAGERS_LIVE_OR_STARTING: &str = "s.role = 'manager' AND s.process_state IN ('live', 'starting')";
const PLATFORM: &str = "s.role = 'platform'";
const WORKERS: &str = "s.role = 'worker'";

fn listed(conn: &Connection, condition: &str) -> Result<Vec<Session>, StoreError> {
    let tail = format!("WHERE s.archived_at IS NULL AND {condition} ORDER BY s.last_activity DESC");
    Ok(sessions::query_items(conn, &tail, [])?.into_iter().map(|item| item.session).collect())
}

pub(crate) fn get(conn: &Connection, id: &str) -> Result<Option<Session>, StoreError> {
    Ok(sessions::query(conn, "id = ?1", [id])?.into_iter().next())
}

/// The workers a manager spawned, archived ones excluded (the rail feed).
pub(crate) fn workers(conn: &Connection, manager_session_id: &str) -> Result<Vec<Session>, StoreError> {
    sessions::query(conn, "parent_session_id = ? AND archived_at IS NULL ORDER BY created_at", [manager_session_id])
}

/// Live sessions of one role, daemon-wide. Each role has its own caller and its own list, so widening one never pulls
/// another role into that caller's work set.
pub(crate) fn live_of_role(conn: &Connection, role: &str) -> Result<Vec<Session>, StoreError> {
    sessions::query(conn, "role = ? AND process_state = 'live'", [role])
}

pub(crate) fn live_managers_in_project(conn: &Connection, project_id: &str) -> Result<Vec<Session>, StoreError> {
    sessions::query(conn, "project_id = ? AND role = 'manager' AND process_state = 'live'", [project_id])
}

/// The live session of an agent lineage: whoever is orchestrating it now, a recycle successor or a fresh respawn. The most
/// recently created wins when several are live.
pub(crate) fn live_for_agent(conn: &Connection, agent_id: &str) -> Result<Option<Session>, StoreError> {
    Ok(sessions::query(conn, "agent_id = ? AND process_state = 'live' ORDER BY created_at DESC LIMIT 1", [agent_id])?.into_iter().next())
}

/// Every direct child, archived ones included: the audit-log wave needs the whole tree, not the rail feed.
pub(crate) fn children(conn: &Connection, parent_session_id: &str) -> Result<Vec<Session>, StoreError> {
    sessions::query(conn, "parent_session_id = ? ORDER BY created_at", [parent_session_id])
}

impl Store {
    pub async fn session_children(&self, parent_session_id: String) -> Result<Vec<Session>, StoreError> {
        self.call(move |conn| children(conn, &parent_session_id)).await
    }

    pub async fn session_workers(&self, manager_session_id: String) -> Result<Vec<Session>, StoreError> {
        self.call(move |conn| workers(conn, &manager_session_id)).await
    }

    pub async fn session_live_managers(&self) -> Result<Vec<Session>, StoreError> {
        self.call(|conn| live_of_role(conn, "manager")).await
    }

    /// The manager rows whose state is `live` or `starting`: the rows `findLiveManagerForAgent` (service.ts:4408-4411) tests the registry on.
    /// `listAllSessions` (db.ts:7846-7851) is its source, newest activity first like the reference's `.find`.
    pub async fn session_managers_live_or_starting(&self) -> Result<Vec<Session>, StoreError> {
        self.call(|conn| listed(conn, MANAGERS_LIVE_OR_STARTING)).await
    }

    /// Every platform row, whatever its state, from the same `listAllSessions` set: `liveOtherPlatformLead` (projects/live-lead-home.ts:106-112)
    /// filters on the registry, not the row.
    pub async fn session_platform_all(&self) -> Result<Vec<Session>, StoreError> {
        self.call(|conn| listed(conn, PLATFORM)).await
    }

    /// Every worker row, whatever its state and manager, from the same `listAllSessions` set: the kill-all (service.ts:12968-12974) filters it by
    /// `processState` and the park epoch.
    pub async fn session_workers_all(&self) -> Result<Vec<Session>, StoreError> {
        self.call(|conn| listed(conn, WORKERS)).await
    }

    pub async fn session_live_managers_in_project(&self, project_id: String) -> Result<Vec<Session>, StoreError> {
        self.call(move |conn| live_managers_in_project(conn, &project_id)).await
    }

    pub async fn session_live_platform(&self) -> Result<Vec<Session>, StoreError> {
        self.call(|conn| live_of_role(conn, "platform")).await
    }

    pub async fn session_live_assistants(&self) -> Result<Vec<Session>, StoreError> {
        self.call(|conn| live_of_role(conn, "assistant")).await
    }

    pub async fn session_live_for_agent(&self, agent_id: String) -> Result<Option<Session>, StoreError> {
        self.call(move |conn| live_for_agent(conn, &agent_id)).await
    }

    /// One session by id, archived or not (TS `getSession`).
    pub async fn session_get(&self, id: String) -> Result<Option<Session>, StoreError> {
        self.call(move |conn| get(conn, &id)).await
    }
}

#[cfg(test)]
mod tests;
