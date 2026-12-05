//! The session lists the watchers and the recycle paths read: a manager's workers and the live sets by role.
//!
//! TS: `listWorkers`, `listLiveManagers`, `listLiveManagersInProject`, `listLivePlatformSessions`, `listLiveAssistants`,
//! `getLiveSessionForAgent` (db.ts 8841 to 8912). `listLiveWorkers`, `listLiveSessions` and `listNonLiveManagersForAgent`
//! are not ported: no caller yet.

use loom_contract::session::Session;
use rusqlite::Connection;

use crate::{sessions, Store, StoreError};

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
}

#[cfg(test)]
mod tests;
