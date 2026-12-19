//! The Requests (`questions`) read model and its reads. TS: `toQuestion` (db.ts:13916) and the `Db.get*`/`list*` questions reads (db.ts:11364-11411,
//! 11765-11820, 12060-12066, 12181-12222, 12281-12295).
//!
//! The row keeps JSON columns as stored text (the wire projection parses them) and never carries the credential ciphertext on a public field: see
//! [`QuestionRow::credential_byte_length`].
//! The reads that join other aggregates are in `question_inbox.rs`, and the attachment record in `question_attachments.rs`.

use std::fmt;

use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::repo::{marks, query_all};
use crate::{Store, StoreError};

/// The ssh-approval hold's action prefix: only the daemon files such a Request, and its answer never reaches `question_pull`.
pub(crate) const SSH_APPROVAL_ACTION_PREFIX: &str = "ssh_exec connection=";

/// The one definition of "an answered Request `question_pull` can deliver" (TS `pullableAnsweredWhere`, @decision 38ef3d5f): answered and not an
/// ssh-approval hold. Every pull, the answered-stuck scan and the restart peek use this fragment, so none re-spells the exclusion.
pub(crate) fn pullable_answered_where(alias: &str) -> String {
    let p = if alias.is_empty() { String::new() } else { format!("{alias}.") };
    format!(
        "{p}state = 'answered' AND ({p}permission_action IS NULL OR substr({p}permission_action, 1, {}) != '{SSH_APPROVAL_ACTION_PREFIX}')",
        SSH_APPROVAL_ACTION_PREFIX.len()
    )
}

/// A `questions` row. `secret_blob` is private and not in `Debug`; a reader that needs the stored size asks for it by name.
#[derive(Clone, PartialEq, Eq)]
pub struct QuestionRow {
    pub id: String,
    pub session_id: String,
    pub filed_by_session_id: Option<String>,
    pub project_id: String,
    /// `decision` when the column is NULL.
    pub kind: String,
    pub title: String,
    pub body: String,
    pub options_json: Option<String>,
    pub recommendation: Option<String>,
    pub task_id: Option<String>,
    pub permission_action: Option<String>,
    pub permission_scope: Option<String>,
    pub permission_expires_at: Option<String>,
    pub decided_scope: Option<String>,
    pub decided_expires_at: Option<String>,
    pub answered_via: Option<String>,
    pub credential_env_var: Option<String>,
    pub provision_target_json: Option<String>,
    pub fulfillment_target_json: Option<String>,
    pub provision_connection_id: Option<String>,
    /// `none` when the column is NULL.
    pub provision_binding_state: String,
    pub state: String,
    pub chosen_option: Option<String>,
    pub note: Option<String>,
    pub created_at: String,
    pub answered_at: Option<String>,
    pub consumed_at: Option<String>,
    pub cancelled_reason: Option<String>,
    pub cancelled_by: Option<String>,
    pub cancelled_at: Option<String>,
    pub escalated_at: Option<String>,
    pub acknowledged_until: Option<String>,
    pub read_at: Option<String>,
    pub dismissed_at: Option<String>,
    pub attachments_json: Option<String>,
    secret_blob: Option<String>,
}

impl QuestionRow {
    /// The stored size of a credential answer, for a reader that must not see it. `measure` reads the ciphertext's own structure (the store is below the
    /// crate that knows the envelope) and answers `None` for a malformed blob. TS: only a `credential` row with a non-empty blob has one; a provisioned
    /// row's blob is NULL, so it has none.
    pub fn credential_byte_length(&self, measure: impl FnOnce(&str) -> Option<usize>) -> Option<usize> {
        if self.kind != "credential" {
            return None;
        }
        self.secret_blob.as_deref().filter(|blob| !blob.is_empty()).and_then(measure)
    }
}

impl fmt::Debug for QuestionRow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("QuestionRow")
            .field("id", &self.id)
            .field("kind", &self.kind)
            .field("state", &self.state)
            .field("project_id", &self.project_id)
            .field("session_id", &self.session_id)
            .finish_non_exhaustive()
    }
}

pub(crate) fn question(r: &Row<'_>) -> rusqlite::Result<QuestionRow> {
    Ok(QuestionRow {
        id: r.get("id")?,
        session_id: r.get("session_id")?,
        filed_by_session_id: r.get("filed_by_session_id")?,
        project_id: r.get("project_id")?,
        kind: r.get::<_, Option<String>>("type")?.unwrap_or_else(|| "decision".to_owned()),
        title: r.get("title")?,
        body: r.get("body")?,
        options_json: r.get("options_json")?,
        recommendation: r.get("recommendation")?,
        task_id: r.get("task_id")?,
        permission_action: r.get("permission_action")?,
        permission_scope: r.get("permission_scope")?,
        permission_expires_at: r.get("permission_expires_at")?,
        decided_scope: r.get("decided_scope")?,
        decided_expires_at: r.get("decided_expires_at")?,
        answered_via: r.get("answered_via")?,
        credential_env_var: r.get("credential_env_var")?,
        provision_target_json: r.get("provision_target")?,
        fulfillment_target_json: r.get("fulfillment_target")?,
        provision_connection_id: r.get("provision_connection_id")?,
        provision_binding_state: r.get::<_, Option<String>>("provision_binding_state")?.unwrap_or_else(|| "none".to_owned()),
        state: r.get("state")?,
        chosen_option: r.get("chosen_option")?,
        note: r.get("note")?,
        created_at: r.get("created_at")?,
        answered_at: r.get("answered_at")?,
        consumed_at: r.get("consumed_at")?,
        cancelled_reason: r.get("cancelled_reason")?,
        cancelled_by: r.get("cancelled_by")?,
        cancelled_at: r.get("cancelled_at")?,
        escalated_at: r.get("escalated_at")?,
        acknowledged_until: r.get("acknowledged_until")?,
        read_at: r.get("read_at")?,
        dismissed_at: r.get("dismissed_at")?,
        attachments_json: r.get("attachments_json")?,
        secret_blob: r.get("secret_blob")?,
    })
}

pub(crate) fn get(conn: &Connection, id: &str) -> Result<Option<QuestionRow>, StoreError> {
    Ok(conn.query_row("SELECT * FROM questions WHERE id = ?", [id], question).optional()?)
}

fn rows(conn: &Connection, sql: &str, params: impl rusqlite::Params) -> Result<Vec<QuestionRow>, StoreError> {
    query_all(conn, sql, params, question)
}

/// Newest first, any state.
pub(crate) fn for_session(conn: &Connection, session_id: &str) -> Result<Vec<QuestionRow>, StoreError> {
    rows(conn, "SELECT * FROM questions WHERE session_id = ? ORDER BY created_at DESC", [session_id])
}

/// Every permission Request whose ask-time action is EXACTLY `action`, newest first: the action text is the `ssh_exec` hold's command binding.
pub(crate) fn permission_by_action(conn: &Connection, project_id: &str, action: &str) -> Result<Vec<QuestionRow>, StoreError> {
    rows(
        conn,
        "SELECT * FROM questions WHERE project_id = ? AND type = 'permission' AND permission_action = ? ORDER BY created_at DESC",
        [project_id, action],
    )
}

/// Pending permission Requests whose action starts with the literal `prefix` (a substring compare, so no LIKE wildcard), oldest first.
pub(crate) fn pending_permission_by_prefix(conn: &Connection, project_id: &str, prefix: &str) -> Result<Vec<QuestionRow>, StoreError> {
    rows(
        conn,
        "SELECT * FROM questions WHERE project_id = ? AND type = 'permission' AND state = 'pending' AND substr(permission_action, 1, ?) = ? ORDER BY created_at ASC",
        params![project_id, i64::try_from(prefix.chars().count()).unwrap_or(i64::MAX), prefix],
    )
}

/// Every Request linked to a card, oldest first, in this project only. A legacy link is an 8-char id prefix (@decision a3f1319f): the length guard keeps an
/// empty or short link from matching everything, and the trailing `-` lands the match on a UUID block boundary.
pub(crate) fn for_task(conn: &Connection, project_id: &str, task_id: &str) -> Result<Vec<QuestionRow>, StoreError> {
    rows(
        conn,
        "SELECT * FROM questions WHERE project_id = ? AND (task_id = ? OR (length(task_id) = 8 AND ? LIKE task_id || '-%')) ORDER BY created_at",
        [project_id, task_id, task_id],
    )
}

/// The raw `task_id` of every card with a pending Request (a full id or a legacy prefix).
pub(crate) fn pending_task_ids(conn: &Connection, project_id: &str) -> Result<Vec<String>, StoreError> {
    query_all(
        conn,
        "SELECT DISTINCT task_id FROM questions WHERE project_id = ? AND state = 'pending' AND task_id IS NOT NULL",
        [project_id],
        |r| r.get(0),
    )
}

/// Whether the project has any pending Request, linked to a card or not (`listQuestionsForAudit({projectId, state: "pending"})` is non-empty).
pub(crate) fn has_pending_for_project(conn: &Connection, project_id: &str) -> Result<bool, StoreError> {
    crate::repo::exists(conn, "SELECT 1 FROM questions WHERE project_id = ? AND state = 'pending' LIMIT 1", [project_id])
}

/// Which pending Request holds which card, so an answer can name what it releases.
pub(crate) fn pending_with_task_id(conn: &Connection, project_id: &str) -> Result<Vec<(String, String)>, StoreError> {
    query_all(
        conn,
        "SELECT id, task_id FROM questions WHERE project_id = ? AND state = 'pending' AND task_id IS NOT NULL",
        [project_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
}

pub(crate) fn has_pending_for_session(conn: &Connection, session_id: &str) -> Result<bool, StoreError> {
    crate::repo::exists(conn, "SELECT 1 FROM questions WHERE session_id = ? AND state = 'pending' LIMIT 1", [session_id])
}

/// Answered Requests the asker has not pulled, answered at or before `before`, oldest first (the answered-stuck watchdog's work set).
pub(crate) fn answered_stuck(conn: &Connection, before: &str) -> Result<Vec<QuestionRow>, StoreError> {
    rows(
        conn,
        &format!("SELECT * FROM questions WHERE {} AND answered_at <= ? ORDER BY answered_at", pullable_answered_where("")),
        [before],
    )
}

/// Pending, not yet escalated Requests created at or before `before`, oldest first (the stale-Request watchdog's work set).
pub(crate) fn stale_pending(conn: &Connection, before: &str) -> Result<Vec<QuestionRow>, StoreError> {
    rows(conn, "SELECT * FROM questions WHERE state = 'pending' AND escalated_at IS NULL AND created_at <= ? ORDER BY created_at", [before])
}

/// Ids of Requests with stored attachments whose terminal transition happened at or before `cutoff`. A pending or answered Request, and a notice not yet
/// dismissed, has no terminal stamp and never matches (@decision 6f27469b).
pub(crate) fn attachment_gc_candidate_ids(conn: &Connection, cutoff: &str) -> Result<Vec<String>, StoreError> {
    query_all(
        conn,
        "SELECT id FROM questions
         WHERE attachments_json IS NOT NULL
           AND ((state = 'consumed' AND consumed_at IS NOT NULL AND consumed_at <= ?1)
             OR (state = 'cancelled' AND cancelled_at IS NOT NULL AND cancelled_at <= ?1)
             OR (state = 'notice' AND dismissed_at IS NOT NULL AND dismissed_at <= ?1))
         ORDER BY id",
        [cutoff],
        |r| r.get(0),
    )
}

/// The last-surfaced signature of each id that has one; an id never surfaced, or unknown, is absent.
pub(crate) fn surfaced_signatures(conn: &Connection, ids: &[String]) -> Result<Vec<(String, String)>, StoreError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    query_all(
        conn,
        &format!("SELECT id, last_surfaced_state FROM questions WHERE id IN ({}) AND last_surfaced_state IS NOT NULL", marks(ids.len())),
        rusqlite::params_from_iter(ids),
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
}

/// Bookkeeping only: it touches no lifecycle column, and a vanished id writes nothing.
pub(crate) fn mark_surfaced(conn: &Connection, id: &str, signature: &str, at: &str) -> Result<(), StoreError> {
    conn.execute("UPDATE questions SET last_surfaced_state = ?, last_surfaced_at = ? WHERE id = ?", [signature, at, id])?;
    Ok(())
}

pub(crate) fn last_surfaced_at(conn: &Connection, id: &str) -> Result<Option<String>, StoreError> {
    Ok(conn.query_row("SELECT last_surfaced_at FROM questions WHERE id = ?", [id], |r| r.get(0)).optional()?.flatten())
}

impl Store {
    pub async fn question_get(&self, id: String) -> Result<Option<QuestionRow>, StoreError> {
        self.call(move |conn| get(conn, &id)).await
    }

    pub async fn questions_for_session(&self, session_id: String) -> Result<Vec<QuestionRow>, StoreError> {
        self.call(move |conn| for_session(conn, &session_id)).await
    }

    pub async fn questions_permission_by_action(&self, project_id: String, action: String) -> Result<Vec<QuestionRow>, StoreError> {
        self.call(move |conn| permission_by_action(conn, &project_id, &action)).await
    }

    pub async fn questions_pending_permission_by_prefix(&self, project_id: String, prefix: String) -> Result<Vec<QuestionRow>, StoreError> {
        self.call(move |conn| pending_permission_by_prefix(conn, &project_id, &prefix)).await
    }

    pub async fn questions_for_task(&self, project_id: String, task_id: String) -> Result<Vec<QuestionRow>, StoreError> {
        self.call(move |conn| for_task(conn, &project_id, &task_id)).await
    }

    pub async fn questions_pending_task_ids(&self, project_id: String) -> Result<Vec<String>, StoreError> {
        self.call(move |conn| pending_task_ids(conn, &project_id)).await
    }

    pub async fn questions_pending_with_task_id(&self, project_id: String) -> Result<Vec<(String, String)>, StoreError> {
        self.call(move |conn| pending_with_task_id(conn, &project_id)).await
    }

    pub async fn question_has_pending_for_project(&self, project_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| has_pending_for_project(conn, &project_id)).await
    }

    pub async fn question_has_pending_for_session(&self, session_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| has_pending_for_session(conn, &session_id)).await
    }

    pub async fn questions_answered_stuck(&self, before: String) -> Result<Vec<QuestionRow>, StoreError> {
        self.call(move |conn| answered_stuck(conn, &before)).await
    }

    pub async fn questions_stale_pending(&self, before: String) -> Result<Vec<QuestionRow>, StoreError> {
        self.call(move |conn| stale_pending(conn, &before)).await
    }

    pub async fn question_attachment_gc_candidate_ids(&self, cutoff: String) -> Result<Vec<String>, StoreError> {
        self.call(move |conn| attachment_gc_candidate_ids(conn, &cutoff)).await
    }

    pub async fn question_surfaced_signatures(&self, ids: Vec<String>) -> Result<Vec<(String, String)>, StoreError> {
        self.call(move |conn| surfaced_signatures(conn, &ids)).await
    }

    pub async fn question_mark_surfaced(&self, id: String, signature: String, at: String) -> Result<(), StoreError> {
        self.call(move |conn| mark_surfaced(conn, &id, &signature, &at)).await
    }

    pub async fn question_last_surfaced_at(&self, id: String) -> Result<Option<String>, StoreError> {
        self.call(move |conn| last_surfaced_at(conn, &id)).await
    }
}

/// A `questions` row of session `s` in project `p` with the given columns set (the session and project are made on first use).
#[cfg(test)]
pub(crate) fn seed(conn: &Connection, id: &str, set: &[(&str, &str)]) {
    if crate::testing::count(conn, "SELECT count(*) FROM sessions WHERE id = 's'") == 0 {
        crate::testing::seed_session(conn, "s", &[]);
    }
    let mut columns =
        vec![("id", id), ("session_id", "s"), ("project_id", "p"), ("state", "pending"), ("created_at", "2026-01-01T00:00:00.000Z")];
    columns.retain(|(name, _)| !set.iter().any(|(s, _)| s == name));
    columns.extend_from_slice(set);
    crate::testing::insert_row(conn, "questions", &columns);
}

/// `seed` on a booted store, in one DB job.
#[cfg(test)]
pub(crate) async fn seed_store(store: &Store, id: &str, set: &[(&str, &str)]) {
    let (id, set) = (id.to_owned(), set.iter().map(|(c, v)| ((*c).to_owned(), (*v).to_owned())).collect::<Vec<_>>());
    store
        .call(move |conn| {
            let set: Vec<(&str, &str)> = set.iter().map(|(c, v)| (c.as_str(), v.as_str())).collect();
            seed(conn, &id, &set);
            Ok(())
        })
        .await
        .unwrap();
}

#[cfg(test)]
mod tests;
