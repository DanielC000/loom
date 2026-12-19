//! The worker sessions whose boot-reconcile merge settlement can never resolve: their stamped repo key names no entry of the project's repo registry.
//! A retry cannot clear it, so each boot counts it and a caller escalates once. TS: `listMergeReconcileWedges`, `getMergeReconcileWedge`,
//! `recordMergeReconcileWedgeAttempt`, `markMergeReconcileEscalated`, `clearMergeReconcileWedge` (db.ts 6139 to 6196). One JSON array in `app_meta`;
//! see `meta_blob.rs`. Keyed on the session id, which is stable across boots where a worktree path may be gone.

use rusqlite::Connection;
use serde::Serialize;
use serde_json::Value;

use crate::meta_blob::{self, bool_field, count_field, str_field, BlobRow};
use crate::time::iso_now;
use crate::{Store, StoreError};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeReconcileWedge {
    pub session_id: String,
    pub branch: Option<String>,
    pub task_id: Option<String>,
    pub project_id: String,
    pub repo_key: Option<String>,
    /// When this daemon's tracking of the wedge began, not when the record first wedged: a record can have been stuck for long before tracking existed.
    pub first_wedged_at: String,
    pub last_attempt_at: String,
    pub attempts: u64,
    pub reason: String,
    /// True once the escalation nudge fired, so it fires once and not on every later boot.
    pub escalated: bool,
}

/// What the caller knows of the session at the sighting. It replaces the stored copy on every repeat.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReconcileContext {
    pub branch: Option<String>,
    pub task_id: Option<String>,
    pub project_id: String,
    pub repo_key: Option<String>,
}

impl BlobRow for MergeReconcileWedge {
    const KEY: &'static str = "merge_reconcile_wedged";

    fn parse(row: &Value) -> Option<Self> {
        Some(Self {
            session_id: str_field(row, "sessionId")?,
            branch: str_field(row, "branch"),
            task_id: str_field(row, "taskId"),
            project_id: str_field(row, "projectId")?,
            repo_key: str_field(row, "repoKey"),
            first_wedged_at: str_field(row, "firstWedgedAt")?,
            last_attempt_at: str_field(row, "lastAttemptAt")?,
            attempts: count_field(row, "attempts")?,
            reason: str_field(row, "reason")?,
            escalated: bool_field(row, "escalated")?,
        })
    }
}

fn without_session(rows: Vec<MergeReconcileWedge>, session_id: &str) -> Vec<MergeReconcileWedge> {
    rows.into_iter().filter(|e| e.session_id != session_id).collect()
}

/// A first sighting is `attempts: 1`, not escalated; a repeat bumps the attempt count and keeps `first_wedged_at`. The entry moves to the end of the list.
pub(crate) fn with_attempt(
    rows: Vec<MergeReconcileWedge>,
    session_id: &str,
    ctx: &ReconcileContext,
    reason: &str,
    now: &str,
) -> (Vec<MergeReconcileWedge>, MergeReconcileWedge) {
    let existing = rows.iter().find(|e| e.session_id == session_id).cloned();
    let (branch, task_id, project_id, repo_key) = (ctx.branch.clone(), ctx.task_id.clone(), ctx.project_id.clone(), ctx.repo_key.clone());
    let updated = match existing {
        Some(existing) => MergeReconcileWedge {
            branch,
            task_id,
            project_id,
            repo_key,
            last_attempt_at: now.to_owned(),
            attempts: existing.attempts + 1,
            reason: reason.to_owned(),
            ..existing
        },
        None => MergeReconcileWedge {
            session_id: session_id.to_owned(),
            branch,
            task_id,
            project_id,
            repo_key,
            first_wedged_at: now.to_owned(),
            last_attempt_at: now.to_owned(),
            attempts: 1,
            reason: reason.to_owned(),
            escalated: false,
        },
    };
    let mut next = without_session(rows, session_id);
    next.push(updated.clone());
    (next, updated)
}

/// No list when the session is not tracked or already escalated: the nudge is one-shot.
pub(crate) fn with_escalated(rows: Vec<MergeReconcileWedge>, session_id: &str) -> Option<Vec<MergeReconcileWedge>> {
    let entry = rows.iter().find(|e| e.session_id == session_id).filter(|e| !e.escalated).cloned()?;
    let mut next = without_session(rows, session_id);
    next.push(MergeReconcileWedge { escalated: true, ..entry });
    Some(next)
}

/// No list when the session was not tracked.
pub(crate) fn without_wedge(rows: Vec<MergeReconcileWedge>, session_id: &str) -> Option<Vec<MergeReconcileWedge>> {
    let before = rows.len();
    let next = without_session(rows, session_id);
    (next.len() != before).then_some(next)
}

pub(crate) fn list(conn: &Connection) -> Result<Vec<MergeReconcileWedge>, StoreError> {
    meta_blob::load(conn)
}

pub(crate) fn record_attempt(
    conn: &Connection,
    session_id: &str,
    ctx: &ReconcileContext,
    reason: &str,
) -> Result<MergeReconcileWedge, StoreError> {
    meta_blob::update(conn, |rows| {
        let (next, entry) = with_attempt(rows, session_id, ctx, reason, &iso_now());
        (Some(next), entry)
    })
}

pub(crate) fn mark_escalated(conn: &Connection, session_id: &str) -> Result<bool, StoreError> {
    meta_blob::update(conn, |rows| {
        let next = with_escalated(rows, session_id);
        let flipped = next.is_some();
        (next, flipped)
    })
}

pub(crate) fn clear(conn: &Connection, session_id: &str) -> Result<(), StoreError> {
    meta_blob::update::<MergeReconcileWedge, _>(conn, |rows| (without_wedge(rows, session_id), ()))
}

impl Store {
    pub async fn merge_reconcile_wedges(&self) -> Result<Vec<MergeReconcileWedge>, StoreError> {
        self.call(list).await
    }

    pub async fn merge_reconcile_wedge(&self, session_id: String) -> Result<Option<MergeReconcileWedge>, StoreError> {
        self.call(move |conn| Ok(list(conn)?.into_iter().find(|e| e.session_id == session_id))).await
    }

    /// One more boot's failed repo-key resolution for `session_id`: creates the entry or bumps its attempts. Returns the entry as stored.
    pub async fn merge_reconcile_wedge_record_attempt(
        &self,
        session_id: String,
        ctx: ReconcileContext,
        reason: String,
    ) -> Result<MergeReconcileWedge, StoreError> {
        self.call(move |conn| record_attempt(conn, &session_id, &ctx, &reason)).await
    }

    /// Marks the entry escalated. True only for the one call that flipped it, so exactly one caller sends the nudge. False when the session is not
    /// tracked or already escalated. (The reference returns nothing and relies on its single thread.)
    pub async fn merge_reconcile_wedge_mark_escalated(&self, session_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| mark_escalated(conn, &session_id)).await
    }

    pub async fn merge_reconcile_wedge_clear(&self, session_id: String) -> Result<(), StoreError> {
        self.call(move |conn| clear(conn, &session_id)).await
    }
}

#[cfg(test)]
mod tests;
