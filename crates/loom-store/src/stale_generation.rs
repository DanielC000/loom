//! The stale-generation workers whose own `merge_request` boot reconcile could not attribute to a landed commit after a re-task reused their worktree
//! path. TS: `listStaleGenerationUnresolved`, `recordStaleGenerationUnresolved`, `markStaleGenerationEscalated`,
//! `recordStaleGenerationWatermarkUnresolved`, `markStaleGenerationWatermarkEscalated` (db.ts 6252 to 6362). One JSON array in `app_meta`; see
//! `meta_blob.rs`. Keyed on the session id.
//!
//! A row carries two independent trackers: the content check (flat fields) and the `watermark` sub-entry. Each has its own attempt count and its own
//! one-shot `escalated` flag, so one cause never inflates the other's count.
//!
//! @decision 05915fc7: a row with content fields and no `kind` reads as `definitive`, never dropped.
//! @decision 1fae1b98: never key the content tracker on mere row presence, and never mark it escalated before it has a first sighting.

use rusqlite::Connection;
use serde::Serialize;
use serde_json::Value;

use crate::meta_blob::{self, bool_field, count_field, str_field, BlobRow};
use crate::time::iso_now;
use crate::{Store, StoreError};

/// The boot's own classification of why attribution failed; the caller's escalation policy differs by it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StaleKind {
    Definitive,
    Transient,
}

impl StaleKind {
    fn parse(text: &str) -> Option<Self> {
        match text {
            "definitive" => Some(Self::Definitive),
            "transient" => Some(Self::Transient),
            _ => None,
        }
    }
}

/// The content-check tracker. Stored flat on the row.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentCheck {
    pub reason: String,
    pub kind: StaleKind,
    pub first_detected_at: String,
    pub last_attempt_at: String,
    pub attempts: u64,
    pub escalated: bool,
}

/// The watermark tracker, nested on the same row.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatermarkCheck {
    pub reason: String,
    pub first_detected_at: String,
    pub last_attempt_at: String,
    pub attempts: u64,
    pub escalated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StaleGenerationUnresolved {
    pub session_id: String,
    pub branch: Option<String>,
    pub task_id: Option<String>,
    pub project_id: String,
    #[serde(flatten)]
    pub content: Option<ContentCheck>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub watermark: Option<WatermarkCheck>,
}

/// What the caller knows of the session at the sighting. It replaces the stored copy on every record.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StaleContext {
    pub branch: Option<String>,
    pub task_id: Option<String>,
    pub project_id: String,
}

const CONTENT_KEYS: [&str; 6] = ["reason", "kind", "firstDetectedAt", "lastAttemptAt", "attempts", "escalated"];

fn parse_content(row: &Value) -> Option<Option<ContentCheck>> {
    if CONTENT_KEYS.iter().all(|k| row.get(k).is_none()) {
        return Some(None);
    }
    let kind = match row.get("kind") {
        None => StaleKind::Definitive,
        Some(kind) => StaleKind::parse(kind.as_str()?)?,
    };
    Some(Some(ContentCheck {
        reason: str_field(row, "reason")?,
        kind,
        first_detected_at: str_field(row, "firstDetectedAt")?,
        last_attempt_at: str_field(row, "lastAttemptAt")?,
        attempts: count_field(row, "attempts")?,
        escalated: bool_field(row, "escalated")?,
    }))
}

fn parse_watermark(row: &Value) -> Option<Option<WatermarkCheck>> {
    let Some(sub) = row.get("watermark") else { return Some(None) };
    Some(Some(WatermarkCheck {
        reason: str_field(sub, "reason")?,
        first_detected_at: str_field(sub, "firstDetectedAt")?,
        last_attempt_at: str_field(sub, "lastAttemptAt")?,
        attempts: count_field(sub, "attempts")?,
        escalated: bool_field(sub, "escalated")?,
    }))
}

impl BlobRow for StaleGenerationUnresolved {
    const KEY: &'static str = "stale_generation_merge_unresolved";

    fn parse(row: &Value) -> Option<Self> {
        Some(Self {
            session_id: str_field(row, "sessionId")?,
            branch: str_field(row, "branch"),
            task_id: str_field(row, "taskId"),
            project_id: str_field(row, "projectId")?,
            content: parse_content(row)?,
            watermark: parse_watermark(row)?,
        })
    }
}

fn without_session(rows: Vec<StaleGenerationUnresolved>, session_id: &str) -> Vec<StaleGenerationUnresolved> {
    rows.into_iter().filter(|e| e.session_id != session_id).collect()
}

fn find(rows: &[StaleGenerationUnresolved], session_id: &str) -> Option<StaleGenerationUnresolved> {
    rows.iter().find(|e| e.session_id == session_id).cloned()
}

/// `existing` carried through with the caller's context over it, or a fresh row. A row always moves to the end of the list.
fn with_row(rows: Vec<StaleGenerationUnresolved>, row: StaleGenerationUnresolved) -> Vec<StaleGenerationUnresolved> {
    let mut next = without_session(rows, &row.session_id);
    next.push(row);
    next
}

fn row_of(existing: Option<StaleGenerationUnresolved>, session_id: &str, ctx: &StaleContext) -> StaleGenerationUnresolved {
    StaleGenerationUnresolved {
        session_id: session_id.to_owned(),
        branch: ctx.branch.clone(),
        task_id: ctx.task_id.clone(),
        project_id: ctx.project_id.clone(),
        content: existing.as_ref().and_then(|e| e.content.clone()),
        watermark: existing.and_then(|e| e.watermark),
    }
}

/// One more content-check sighting: a first one is `attempts: 1`, not escalated; a repeat bumps the count and keeps `first_detected_at` and the sticky
/// `escalated`. `kind` and `reason` are the current boot's. The watermark tracker is carried through untouched.
pub(crate) fn with_content_sighting(
    rows: Vec<StaleGenerationUnresolved>,
    session_id: &str,
    ctx: &StaleContext,
    reason: &str,
    kind: StaleKind,
    now: &str,
) -> (Vec<StaleGenerationUnresolved>, StaleGenerationUnresolved) {
    let mut row = row_of(find(&rows, session_id), session_id, ctx);
    let (first_detected_at, attempts, escalated) = match &row.content {
        Some(prior) => (prior.first_detected_at.clone(), prior.attempts + 1, prior.escalated),
        None => (now.to_owned(), 1, false),
    };
    row.content =
        Some(ContentCheck { reason: reason.to_owned(), kind, first_detected_at, last_attempt_at: now.to_owned(), attempts, escalated });
    (with_row(rows, row.clone()), row)
}

/// One more watermark sighting: the same upsert for the nested tracker. The content tracker is carried through untouched.
pub(crate) fn with_watermark_sighting(
    rows: Vec<StaleGenerationUnresolved>,
    session_id: &str,
    ctx: &StaleContext,
    reason: &str,
    now: &str,
) -> (Vec<StaleGenerationUnresolved>, StaleGenerationUnresolved) {
    let mut row = row_of(find(&rows, session_id), session_id, ctx);
    let (first_detected_at, attempts, escalated) = match &row.watermark {
        Some(prior) => (prior.first_detected_at.clone(), prior.attempts + 1, prior.escalated),
        None => (now.to_owned(), 1, false),
    };
    row.watermark =
        Some(WatermarkCheck { reason: reason.to_owned(), first_detected_at, last_attempt_at: now.to_owned(), attempts, escalated });
    (with_row(rows, row.clone()), row)
}

/// No list when the session is not tracked, has no content sighting yet (see the verdict above), or is already escalated.
pub(crate) fn with_content_escalated(rows: Vec<StaleGenerationUnresolved>, session_id: &str) -> Option<Vec<StaleGenerationUnresolved>> {
    let mut row = find(&rows, session_id)?;
    let content = row.content.as_mut().filter(|c| !c.escalated)?;
    content.escalated = true;
    Some(with_row(rows, row))
}

/// No list when the session is not tracked, has no watermark tracker, or it is already escalated. Never touches the content tracker's flag.
pub(crate) fn with_watermark_escalated(rows: Vec<StaleGenerationUnresolved>, session_id: &str) -> Option<Vec<StaleGenerationUnresolved>> {
    let mut row = find(&rows, session_id)?;
    let watermark = row.watermark.as_mut().filter(|w| !w.escalated)?;
    watermark.escalated = true;
    Some(with_row(rows, row))
}

pub(crate) fn list(conn: &Connection) -> Result<Vec<StaleGenerationUnresolved>, StoreError> {
    meta_blob::load(conn)
}

pub(crate) fn record_content(
    conn: &Connection,
    session_id: &str,
    ctx: &StaleContext,
    reason: &str,
    kind: StaleKind,
) -> Result<StaleGenerationUnresolved, StoreError> {
    meta_blob::update(conn, |rows| {
        let (next, row) = with_content_sighting(rows, session_id, ctx, reason, kind, &iso_now());
        (Some(next), row)
    })
}

pub(crate) fn record_watermark(
    conn: &Connection,
    session_id: &str,
    ctx: &StaleContext,
    reason: &str,
) -> Result<StaleGenerationUnresolved, StoreError> {
    meta_blob::update(conn, |rows| {
        let (next, row) = with_watermark_sighting(rows, session_id, ctx, reason, &iso_now());
        (Some(next), row)
    })
}

pub(crate) fn mark_content_escalated(conn: &Connection, session_id: &str) -> Result<bool, StoreError> {
    meta_blob::update(conn, |rows| {
        let next = with_content_escalated(rows, session_id);
        let flipped = next.is_some();
        (next, flipped)
    })
}

pub(crate) fn mark_watermark_escalated(conn: &Connection, session_id: &str) -> Result<bool, StoreError> {
    meta_blob::update(conn, |rows| {
        let next = with_watermark_escalated(rows, session_id);
        let flipped = next.is_some();
        (next, flipped)
    })
}

impl Store {
    /// Every tracked row. A row with content fields but no `kind` reads as `definitive`.
    pub async fn stale_generation_unresolved(&self) -> Result<Vec<StaleGenerationUnresolved>, StoreError> {
        self.call(list).await
    }

    /// One more content-check sighting of `session_id`'s own unresolved merge request. Returns the row as stored, its `content` set.
    pub async fn stale_generation_record_unresolved(
        &self,
        session_id: String,
        ctx: StaleContext,
        reason: String,
        kind: StaleKind,
    ) -> Result<StaleGenerationUnresolved, StoreError> {
        self.call(move |conn| record_content(conn, &session_id, &ctx, &reason, kind)).await
    }

    /// One more watermark sighting. Returns the row as stored, its `watermark` set.
    pub async fn stale_generation_record_watermark_unresolved(
        &self,
        session_id: String,
        ctx: StaleContext,
        reason: String,
    ) -> Result<StaleGenerationUnresolved, StoreError> {
        self.call(move |conn| record_watermark(conn, &session_id, &ctx, &reason)).await
    }

    /// Marks the content check escalated. True only for the one call that flipped it, so exactly one caller sends the nudge. False when the session
    /// is not tracked, has no content sighting yet, or is already escalated. (The reference returns nothing and relies on its single thread.)
    pub async fn stale_generation_mark_escalated(&self, session_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| mark_content_escalated(conn, &session_id)).await
    }

    /// The same for the watermark tracker.
    pub async fn stale_generation_mark_watermark_escalated(&self, session_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| mark_watermark_escalated(conn, &session_id)).await
    }
}

#[cfg(test)]
mod tests;
