//! Archiving a session and bringing it back, the archive lists and the one-shot archive backfill.
//!
//! TS: `listArchivedSessions` to `backfillArchivedAtOnce` (db.ts 7808 to 7950).
//!
//! TS calls `notifySessionChanged` after each write here. The store has no event bus, so a write returns whether a row
//! changed (the archive backfill returns the ids it archived) and the caller emits.

use loom_contract::session::{Session, SessionListItem};
use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection};

use crate::repo::{changed, in_tx};
use crate::time::iso_now;
use crate::{cascade, meta, sessions, Store, StoreError};

/// The most rows one archived-sessions page returns, so a stray huge `limit` cannot return the whole archive.
const MAX_ARCHIVED_PAGE: i64 = 500;

pub(crate) const ARCHIVED_AT_BACKFILL_KEY: &str = "archived_at_backfill_done";

/// One page of archived sessions with the total before paging and the limit actually applied (after the clamp), so a
/// client can see the server cap.
#[derive(Debug, Clone)]
pub struct ArchivedPage {
    pub rows: Vec<SessionListItem>,
    pub total: i64,
    pub limit: i64,
}

/// Stamps `archived_at` and drops the session's board-read snapshots: a retired session's snapshots never outlive it
/// (decision 15bdb031). Run inside the caller's transaction when it belongs to a larger write. True when the row existed.
pub(crate) fn archive_row(conn: &Connection, id: &str, at: &str) -> Result<bool, StoreError> {
    let archived = changed(conn, "UPDATE sessions SET archived_at = ? WHERE id = ?", [at, id])?;
    cascade::purge_board_reads(conn, id)?;
    Ok(archived)
}

pub(crate) fn archive_session(conn: &Connection, id: &str, at: &str) -> Result<bool, StoreError> {
    in_tx(conn, |tx| archive_row(tx, id, at))
}

pub(crate) fn restore_session(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    changed(conn, "UPDATE sessions SET archived_at = NULL WHERE id = ?", [id])
}

/// A project's archived sessions, newest archived first.
pub(crate) fn list_archived(conn: &Connection, project_id: &str) -> Result<Vec<SessionListItem>, StoreError> {
    sessions::query_items(conn, "WHERE s.project_id = ? AND s.archived_at IS NOT NULL ORDER BY s.archived_at DESC", [project_id])
}

/// Archived sessions across every project, newest archived first.
pub(crate) fn list_all_archived(conn: &Connection) -> Result<Vec<SessionListItem>, StoreError> {
    sessions::query_items(conn, "WHERE s.archived_at IS NOT NULL ORDER BY s.archived_at DESC", [])
}

/// A case-insensitive substring pattern for `LIKE ... ESCAPE '\'`: a literal `%`, `_` or `\` in the text cannot widen it.
fn like_substring(q: &str) -> String {
    let escaped: String = q.chars().flat_map(|c| if matches!(c, '\\' | '%' | '_') { vec!['\\', c] } else { vec![c] }).collect();
    format!("%{escaped}%")
}

/// The search text after trimming as JS `trim` does (it strips the byte-order mark and not U+0085); empty is no search.
fn search_text(q: Option<&str>) -> Option<&str> {
    q.map(|q| q.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')).filter(|q| !q.is_empty())
}

/// One archived-sessions page. The filters (project or role, then the search) apply before the limit and the offset
/// (decisions b9161ad2, 9f010283). The search matches the session id, role, task id and branch, the agent name, and on
/// the cross-project page the project name too. Only the search path joins agents for the COUNT, so the plain count
/// is the one-table query, as in TS.
fn archived_page(
    conn: &Connection,
    project_id: Option<&str>,
    role: Option<&str>,
    q: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<ArchivedPage, StoreError> {
    let limit = limit.clamp(1, MAX_ARCHIVED_PAGE);
    let mut filter = String::from("s.archived_at IS NOT NULL");
    let mut params: Vec<Value> = Vec::new();
    if let Some(p) = project_id {
        filter.push_str(" AND s.project_id = ?");
        params.push(p.to_owned().into());
    }
    if let Some(r) = role.filter(|r| !r.is_empty()) {
        filter.push_str(" AND s.role = ?");
        params.push(r.to_owned().into());
    }
    let search = search_text(q);
    if let Some(text) = search {
        let columns = if project_id.is_some() {
            "s.id, a.name, s.role, s.task_id, s.branch"
        } else {
            "s.id, a.name, p.name, s.role, s.task_id, s.branch"
        };
        let likes: Vec<String> = columns.split(", ").map(|c| format!("{c} LIKE ? ESCAPE '\\'")).collect();
        filter.push_str(&format!(" AND ({})", likes.join(" OR ")));
        params.extend(std::iter::repeat_n(Value::from(like_substring(text)), likes.len()));
    }
    let count_from = if search.is_some() {
        "sessions s JOIN projects p ON s.project_id = p.id JOIN agents a ON s.agent_id = a.id"
    } else {
        "sessions s"
    };
    let total: i64 =
        conn.query_row(&format!("SELECT COUNT(*) FROM {count_from} WHERE {filter}"), params_from_iter(&params), |r| r.get(0))?;
    params.push(limit.into());
    params.push(offset.into());
    let rows =
        sessions::query_items(conn, &format!("WHERE {filter} ORDER BY s.archived_at DESC LIMIT ? OFFSET ?"), params_from_iter(&params))?;
    Ok(ArchivedPage { rows, total, limit })
}

/// One archived session by id across projects (a deep link does not know its project). `None` when it does not exist
/// or is not archived.
pub(crate) fn get_archived(conn: &Connection, id: &str) -> Result<Option<SessionListItem>, StoreError> {
    Ok(sessions::query_items(conn, "WHERE s.id = ? AND s.archived_at IS NOT NULL", [id])?.into_iter().next())
}

/// An archived manager's archived workers, for cascade restore and delete.
pub(crate) fn list_archived_workers(conn: &Connection, manager_session_id: &str) -> Result<Vec<Session>, StoreError> {
    sessions::query(conn, "parent_session_id = ? AND archived_at IS NOT NULL ORDER BY created_at", [manager_session_id])
}

/// The dangling-worker candidate pool: the newest `limit` archived workers with a branch, accepting a real coverage loss
/// on an older dangling branch (decision ba41b402).
pub(crate) fn list_archived_workers_in_project(conn: &Connection, project_id: &str, limit: i64) -> Result<Vec<Session>, StoreError> {
    sessions::query(
        conn,
        "project_id = ? AND role = 'worker' AND archived_at IS NOT NULL AND branch IS NOT NULL ORDER BY created_at DESC LIMIT ?",
        params![project_id, limit],
    )
}

/// One-time backfill of `archived_at` for rows from before auto-archive: every exited session that is not a run session
/// is stamped with its real end time, never now (decision b37750a4). The update and the marker are one transaction, so a
/// failure leaves no marker and the next boot retries; once the marker is set a call does nothing. Returns the ids it
/// archived, for the caller to announce.
pub(crate) fn backfill_archived_at_once(conn: &Connection) -> Result<Vec<String>, StoreError> {
    in_tx(conn, |tx| {
        if meta::get(tx, ARCHIVED_AT_BACKFILL_KEY)?.is_some() {
            return Ok(Vec::new());
        }
        let ids = crate::repo::query_all(
            tx,
            "SELECT id FROM sessions WHERE archived_at IS NULL AND process_state = 'exited' AND (role IS NULL OR role <> 'run')",
            [],
            |r| r.get::<_, String>(0),
        )?;
        tx.execute(
            "UPDATE sessions SET archived_at = COALESCE(last_activity, created_at)
             WHERE archived_at IS NULL AND process_state = 'exited' AND (role IS NULL OR role <> 'run')",
            [],
        )?;
        meta::set(tx, ARCHIVED_AT_BACKFILL_KEY, &iso_now())?;
        Ok(ids)
    })
}

impl Store {
    /// Archives at `at`, or now. True when the session existed.
    pub async fn session_archive(&self, id: String, at: Option<String>) -> Result<bool, StoreError> {
        self.call(move |conn| archive_session(conn, &id, &at.unwrap_or_else(iso_now))).await
    }

    pub async fn session_restore(&self, id: String) -> Result<bool, StoreError> {
        self.call(move |conn| restore_session(conn, &id)).await
    }

    pub async fn session_list_archived(&self, project_id: String) -> Result<Vec<SessionListItem>, StoreError> {
        self.call(move |conn| list_archived(conn, &project_id)).await
    }

    pub async fn session_list_all_archived(&self) -> Result<Vec<SessionListItem>, StoreError> {
        self.call(list_all_archived).await
    }

    pub async fn session_archived_page(
        &self,
        project_id: String,
        limit: i64,
        offset: i64,
        q: Option<String>,
    ) -> Result<ArchivedPage, StoreError> {
        self.call(move |conn| archived_page(conn, Some(&project_id), None, q.as_deref(), limit, offset)).await
    }

    pub async fn session_all_archived_page(
        &self,
        limit: i64,
        offset: i64,
        role: Option<String>,
        q: Option<String>,
    ) -> Result<ArchivedPage, StoreError> {
        self.call(move |conn| archived_page(conn, None, role.as_deref(), q.as_deref(), limit, offset)).await
    }

    pub async fn session_get_archived(&self, id: String) -> Result<Option<SessionListItem>, StoreError> {
        self.call(move |conn| get_archived(conn, &id)).await
    }

    pub async fn session_list_archived_workers(&self, manager_session_id: String) -> Result<Vec<Session>, StoreError> {
        self.call(move |conn| list_archived_workers(conn, &manager_session_id)).await
    }

    pub async fn session_list_archived_workers_in_project(&self, project_id: String, limit: i64) -> Result<Vec<Session>, StoreError> {
        self.call(move |conn| list_archived_workers_in_project(conn, &project_id, limit)).await
    }

    /// The ids the one-shot backfill archived; empty once it has run.
    pub async fn session_backfill_archived_at_once(&self) -> Result<Vec<String>, StoreError> {
        self.call(backfill_archived_at_once).await
    }
}

#[cfg(test)]
mod tests;
