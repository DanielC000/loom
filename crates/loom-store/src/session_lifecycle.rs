//! The session row's creation, deletion and lifecycle writes: insert, delete over the cascade, engine id, readiness,
//! process state, resumability, harness, the cut-base restamp and the recycle-successor retirement.
//!
//! TS: `insertSession`, `deleteSession`, `setEngineSessionId` to `archiveDeadRecycleSuccessor` (db.ts 8076 to 8248).
//!
//! TS calls `notifySessionChanged` after each of these, and `notifyQuestionsIfSessionHasOpen` after the three that
//! change a column the decision inbox joins (card 55de3b68). The store has no event bus, so a setter returns what
//! changed ([`LifecycleWrite`]) and the caller emits.

use loom_contract::session::Session;
use rusqlite::{named_params, Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::events::{append, NewEvent};
use crate::repo::{changed, flag, in_tx};
use crate::session_archive::archive_row;
use crate::time::iso_now;
use crate::{agents, cascade, profiles, Store, StoreError};

/// What a lifecycle setter changed. `row_found` is whether the session exists (the caller emits session-changed);
/// `inbox_changed` is whether the value moved, which is when a session with open questions must refresh the inbox.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LifecycleWrite {
    pub row_found: bool,
    pub inbox_changed: bool,
}

/// What a session delete removed. `questions_deleted` tells the caller to refresh the decision inbox.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionDeleted {
    pub deleted: bool,
    pub questions_deleted: bool,
}

/// The facts a cut-base restamp records beside the new sha.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CutBaseRestamp {
    pub task_id: Option<String>,
    pub project_id: String,
    pub repo_key: String,
    pub branch: String,
    pub old_cut_base_sha: Option<String>,
    pub branch_extra_count: i64,
}

/// The audit event of a retired recycle successor. `worker_session_id` is the successor: the resume refusal and the settle
/// idempotence find the marker by it (decisions 5a56bb0a, 91ac2b79).
#[derive(Debug, Clone, PartialEq)]
pub struct RetirementEvent {
    pub manager_session_id: String,
    pub worker_session_id: String,
    pub kind: String,
    pub detail: Value,
}

/// What retiring a recycle successor changed: whether the row existed, and whether the resumability moved (the caller
/// refreshes the decision inbox).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Retirement {
    pub archived: bool,
    pub inbox_changed: bool,
}

fn has_open_questions(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    Ok(conn
        .query_row(
            "SELECT 1 FROM questions WHERE session_id = ? AND (state IN ('pending','answered') OR (state = 'notice' AND dismissed_at IS NULL)) LIMIT 1",
            [id],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

/// A session's endpoint pin: the explicit one wins; a codex session otherwise takes its agent's current profile
/// endpoint; a non-codex session never pins one. Any lookup failure pins nothing.
fn codex_pin(conn: &Connection, s: &Session) -> Option<String> {
    let provider = s.codex_provider.clone().or_else(|| {
        if s.harness.as_deref() != Some("codex") {
            return None;
        }
        let profile_id = agents::get(conn, &s.agent_id).ok().flatten()?.profile_id?;
        profiles::get(conn, &profile_id).ok().flatten()?.codex_provider
    })?;
    serde_json::to_string(&provider).ok()
}

/// An empty skill list is stored as NULL ("no subset, deliver all") so a read never special-cases `[]`.
fn skills_column(skills: Option<&Vec<String>>) -> Result<Option<String>, StoreError> {
    skills.filter(|s| !s.is_empty()).map(serde_json::to_string).transpose().map_err(Into::into)
}

pub(crate) fn insert_session(conn: &Connection, s: &Session) -> Result<(), StoreError> {
    conn.execute(
        "INSERT INTO sessions (
           id, project_id, agent_id, engine_session_id, title, cwd, process_state, resumability, busy,
           created_at, last_activity, last_error,
           role, browser_testing, document_conversion, vault_write, restricted_tools, no_commit, skills, connections,
           capabilities, harness, codex_provider, parent_session_id, task_id, worktree_path, branch, review_base_sha,
           cut_base_sha, review_of_task_id, repo_key, gen, recycled_from,
           ctx_input_tokens, ctx_turns, ctx_updated_at, model, rate_limited_until, rate_limit_deadline, scheduled_spawn,
           forced_plain)
         VALUES (
           @id, @project_id, @agent_id, @engine_session_id, @title, @cwd, @process_state, @resumability, @busy,
           @created_at, @last_activity, @last_error,
           @role, @browser_testing, @document_conversion, @vault_write, @restricted_tools, @no_commit, @skills,
           @connections, @capabilities, @harness, @codex_provider, @parent_session_id, @task_id, @worktree_path,
           @branch, @review_base_sha, @cut_base_sha, @review_of_task_id, @repo_key, @gen, @recycled_from,
           @ctx_input_tokens, @ctx_turns, @ctx_updated_at, @model, @rate_limited_until, @rate_limit_deadline,
           @scheduled_spawn, @forced_plain)",
        named_params! {
            "@id": s.id, "@project_id": s.project_id, "@agent_id": s.agent_id,
            "@engine_session_id": s.engine_session_id, "@title": s.title, "@cwd": s.cwd,
            "@process_state": s.process_state, "@resumability": s.resumability, "@busy": flag(s.busy),
            "@created_at": s.created_at, "@last_activity": s.last_activity, "@last_error": s.last_error,
            "@role": s.role, "@browser_testing": flag(s.browser_testing),
            "@document_conversion": flag(s.document_conversion), "@vault_write": flag(s.vault_write),
            "@restricted_tools": flag(s.restricted_tools), "@no_commit": flag(s.no_commit),
            "@skills": skills_column(s.skills.as_ref())?,
            "@connections": serde_json::to_string(&s.connections)?,
            "@capabilities": serde_json::to_string(&s.capabilities)?,
            "@harness": s.harness, "@codex_provider": codex_pin(conn, s),
            "@parent_session_id": s.parent_session_id, "@task_id": s.task_id, "@worktree_path": s.worktree_path,
            "@branch": s.branch, "@review_base_sha": s.review_base_sha, "@cut_base_sha": s.cut_base_sha,
            "@review_of_task_id": s.review_of_task_id, "@repo_key": s.repo_key, "@gen": s.gen,
            "@recycled_from": s.recycled_from, "@ctx_input_tokens": s.ctx_input_tokens, "@ctx_turns": s.ctx_turns,
            "@ctx_updated_at": s.ctx_updated_at, "@model": s.model, "@rate_limited_until": s.rate_limited_until,
            "@rate_limit_deadline": s.rate_limit_deadline, "@scheduled_spawn": flag(s.scheduled_spawn),
            "@forced_plain": s.forced_plain.map(flag),
        },
    )?;
    Ok(())
}

/// Deletes the session and everything that hangs off it in one transaction, so a failure leaves all of it.
pub(crate) fn delete_session(conn: &Connection, id: &str) -> Result<SessionDeleted, StoreError> {
    in_tx(conn, |tx| {
        let questions_deleted = cascade::session_cascade(tx, id)?;
        let deleted = tx.execute("DELETE FROM sessions WHERE id = ?", [id])? > 0;
        Ok(SessionDeleted { deleted, questions_deleted })
    })
}

/// Writes one inbox-joined column and compares it with the value read just before, in one closure so no other write sits
/// between the two. `column` and `update` are compile-time literals.
pub(crate) fn write_inbox_column(
    conn: &Connection,
    id: &str,
    column: &'static str,
    new_value: &str,
    update: &str,
    params: &[&dyn rusqlite::ToSql],
) -> Result<LifecycleWrite, StoreError> {
    let prior: Option<String> = conn.query_row(&format!("SELECT {column} FROM sessions WHERE id = ?"), [id], |r| r.get(0)).optional()?;
    let row_found = conn.execute(update, params)? > 0;
    Ok(LifecycleWrite { row_found, inbox_changed: row_found && prior.as_deref() != Some(new_value) })
}

/// Records the engine's own id and marks the session resumable. A session already resumable does not change the inbox.
pub(crate) fn set_engine_session_id(conn: &Connection, id: &str, engine_id: &str) -> Result<LifecycleWrite, StoreError> {
    in_tx(conn, |tx| write_engine_session_id(tx, id, engine_id))
}

/// The write itself, for a caller already inside a transaction.
fn write_engine_session_id(conn: &Connection, id: &str, engine_id: &str) -> Result<LifecycleWrite, StoreError> {
    write_inbox_column(
        conn,
        id,
        "resumability",
        "resumable",
        "UPDATE sessions SET engine_session_id = ?1, resumability = 'resumable', last_activity = ?2 WHERE id = ?3",
        &[&engine_id, &iso_now(), &id],
    )
}

/// What a `SessionStart`'s engine id changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineIdCapture {
    /// The row already held this id: nothing was written and nothing changed.
    pub unchanged: bool,
    /// The id the row held before (empty counts as none); a non-empty one that differs from the new id is a rotation and files its event.
    pub previous: Option<String>,
    pub write: LifecycleWrite,
}

/// A `SessionStart` reported `engine_id`: when the row holds another id, [`set_engine_session_id`] and, if there was a previous one, the
/// `engine_session_rotated` event (durable only, no nudge: decision 932f13d4), in one transaction. TS decides this against the live engine id
/// (host.ts:10300-10313, which a spawn seeds from the resume id and the db write keeps in step), here read from the row in the same transaction.
pub(crate) fn capture_engine_session_id(conn: &Connection, id: &str, engine_id: &str) -> Result<EngineIdCapture, StoreError> {
    in_tx(conn, |tx| {
        let row: Option<(Option<String>, Option<String>, Option<String>)> = tx
            .query_row("SELECT engine_session_id, parent_session_id, task_id FROM sessions WHERE id = ?", [id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .optional()?;
        let Some((held, parent, task)) = row else {
            return Ok(EngineIdCapture {
                unchanged: false,
                previous: None,
                write: LifecycleWrite { row_found: false, inbox_changed: false },
            });
        };
        let previous = held.filter(|held| !held.is_empty());
        if previous.as_deref() == Some(engine_id) {
            return Ok(EngineIdCapture { unchanged: true, previous, write: LifecycleWrite { row_found: true, inbox_changed: false } });
        }
        let write = write_engine_session_id(tx, id, engine_id)?;
        if let Some(previous) = &previous {
            append(
                tx,
                &NewEvent {
                    manager_session_id: parent.as_deref().unwrap_or(id),
                    kind: "engine_session_rotated",
                    detail: json!({ "previousEngineSessionId": previous, "newEngineSessionId": engine_id }),
                    worker_session_id: Some(id),
                    task_id: task.as_deref(),
                },
            )?;
        }
        Ok(EngineIdCapture { unchanged: false, previous, write })
    })
}

/// Detaches the row from its engine transcript (a companion recycle onto a fresh engine session).
pub(crate) fn clear_engine_session_id(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    changed(
        conn,
        "UPDATE sessions SET engine_session_id = NULL, resumability = 'unknown', last_activity = ? WHERE id = ?",
        [iso_now(), id.to_owned()],
    )
}

/// Stamps the first time the session's TUI was ready; later calls change nothing (decision 08c81809). True for the
/// call that stamped it.
pub(crate) fn set_reached_ready(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    changed(conn, "UPDATE sessions SET reached_ready_at = ? WHERE id = ? AND reached_ready_at IS NULL", [iso_now(), id.to_owned()])
}

pub(crate) fn set_process_state(conn: &Connection, id: &str, state: &str) -> Result<LifecycleWrite, StoreError> {
    in_tx(conn, |tx| {
        write_inbox_column(
            tx,
            id,
            "process_state",
            state,
            "UPDATE sessions SET process_state = ?1, last_activity = ?2 WHERE id = ?3",
            &[&state, &iso_now(), &id],
        )
    })
}

/// Flips the row live, clears the park's bail marker and the busy a crash left behind. Busy is cleared HERE, before the start adopts an actor,
/// because the actor's first rising edge is queued on the writer the moment it can run: a clear written after the start can land behind it and
/// read the whole turn as idle (`@decision b96529d1`).
pub(crate) fn flip_fresh_live(conn: &Connection, id: &str) -> Result<LifecycleWrite, StoreError> {
    in_tx(conn, |tx| {
        let write = write_inbox_column(
            tx,
            id,
            "process_state",
            "live",
            "UPDATE sessions SET process_state = ?1, last_activity = ?2 WHERE id = ?3",
            &[&"live", &iso_now(), &id],
        )?;
        crate::session_limits::set_rate_limit_bailed_at(tx, id, None)?;
        crate::session_write::set_busy(tx, id, false)?;
        Ok(write)
    })
}

pub(crate) fn write_resumability(conn: &Connection, id: &str, resumability: &str) -> Result<LifecycleWrite, StoreError> {
    write_inbox_column(conn, id, "resumability", resumability, "UPDATE sessions SET resumability = ?1 WHERE id = ?2", &[&resumability, &id])
}

pub(crate) fn set_resumability(conn: &Connection, id: &str, resumability: &str) -> Result<LifecycleWrite, StoreError> {
    in_tx(conn, |tx| write_resumability(tx, id, resumability))
}

/// The one write of `harness` after insert: a forced-fresh-claude resume, and only after its spawn succeeded (decision
/// aa82caed). The engine id belonged to the old harness, so it goes too.
pub(crate) fn set_session_harness(conn: &Connection, id: &str, harness: Option<&str>) -> Result<bool, StoreError> {
    changed(conn, "UPDATE sessions SET harness = ?, engine_session_id = NULL WHERE id = ?", [harness, Some(id)])
}

/// The one writer of `cut_base_sha` besides worktree creation, and it writes the audit event in the same transaction
/// (decision cc788ae4). No row, no event: an audit line for a write that did not happen would lie.
pub(crate) fn set_session_cut_base_sha(
    conn: &Connection,
    id: &str,
    new_sha: &str,
    actor_session_id: &str,
    detail: &CutBaseRestamp,
) -> Result<bool, StoreError> {
    in_tx(conn, |tx| {
        if !changed(tx, "UPDATE sessions SET cut_base_sha = ? WHERE id = ?", [new_sha, id])? {
            return Ok(false);
        }
        let event = json!({
            "sessionId": id, "newCutBaseSha": new_sha, "taskId": detail.task_id, "projectId": detail.project_id,
            "repoKey": detail.repo_key, "branch": detail.branch, "oldCutBaseSha": detail.old_cut_base_sha,
            "branchExtraCount": detail.branch_extra_count,
        });
        append(
            tx,
            &NewEvent { manager_session_id: actor_session_id, kind: "worker_cut_base_restamped", detail: event, ..Default::default() },
        )?;
        Ok(true)
    })
}

/// Archives a recycle successor, marks it dead and records why, in one transaction: a hard kill between the three can
/// never leave a dead, archived row with no marker (decision 5a56bb0a). True when the row existed.
pub(crate) fn archive_dead_recycle_successor(conn: &Connection, id: &str, event: &RetirementEvent) -> Result<Retirement, StoreError> {
    in_tx(conn, |tx| retire_recycle_successor(tx, id, event))
}

/// The retirement's three writes inside a transaction the caller already holds (a guarded claim retires in the same job as its guard).
pub(crate) fn retire_recycle_successor(tx: &Connection, id: &str, event: &RetirementEvent) -> Result<Retirement, StoreError> {
    // A retired successor never auto-resumes, so a park it inherited must not stay on the archived row (@decision be7cda6f).
    crate::session_limits::clear_rate_limit(tx, id)?;
    crate::session_limits::clear_loop_breaker_state(tx, id)?;
    let archived = archive_row(tx, id, &iso_now())?;
    let resumability = write_resumability(tx, id, "dead")?;
    append(
        tx,
        &NewEvent {
            manager_session_id: &event.manager_session_id,
            worker_session_id: Some(&event.worker_session_id),
            kind: &event.kind,
            detail: event.detail.clone(),
            ..Default::default()
        },
    )?;
    Ok(Retirement { archived, inbox_changed: resumability.inbox_changed })
}

impl Store {
    pub async fn session_insert(&self, session: Session) -> Result<(), StoreError> {
        self.call(move |conn| insert_session(conn, &session)).await
    }

    pub async fn session_delete(&self, id: String) -> Result<SessionDeleted, StoreError> {
        self.call(move |conn| delete_session(conn, &id)).await
    }

    pub async fn session_set_engine_session_id(&self, id: String, engine_id: String) -> Result<LifecycleWrite, StoreError> {
        self.call(move |conn| set_engine_session_id(conn, &id, &engine_id)).await
    }

    pub async fn session_capture_engine_session_id(&self, id: String, engine_id: String) -> Result<EngineIdCapture, StoreError> {
        self.call(move |conn| capture_engine_session_id(conn, &id, &engine_id)).await
    }

    pub async fn session_clear_engine_session_id(&self, id: String) -> Result<bool, StoreError> {
        self.call(move |conn| clear_engine_session_id(conn, &id)).await
    }

    /// True for the call that stamped the first-ready time.
    pub async fn session_set_reached_ready(&self, id: String) -> Result<bool, StoreError> {
        self.call(move |conn| set_reached_ready(conn, &id)).await
    }

    pub async fn session_set_process_state(&self, id: String, state: String) -> Result<LifecycleWrite, StoreError> {
        self.call(move |conn| set_process_state(conn, &id, &state)).await
    }

    /// The flip of a session that is about to get a fresh process (a start, a resume, a recycle): live, and the durable "needs a human" bail marker
    /// of its last episode cleared in the same write (TS `onFreshLive`). A daemon restart means the predecessor's exit never ran its own clear.
    pub async fn session_flip_fresh_live(&self, id: String) -> Result<LifecycleWrite, StoreError> {
        self.call(move |conn| flip_fresh_live(conn, &id)).await
    }

    /// A state correction after confirmed liveness (a recycle predecessor whose pty never died), never a flip before a
    /// spawn.
    pub async fn session_restore_live_after_confirmed_alive(&self, id: String) -> Result<LifecycleWrite, StoreError> {
        self.session_set_process_state(id, "live".to_owned()).await
    }

    pub async fn session_set_resumability(&self, id: String, resumability: String) -> Result<LifecycleWrite, StoreError> {
        self.call(move |conn| set_resumability(conn, &id, &resumability)).await
    }

    pub async fn session_set_harness(&self, id: String, harness: Option<String>) -> Result<bool, StoreError> {
        self.call(move |conn| set_session_harness(conn, &id, harness.as_deref())).await
    }

    pub async fn session_set_cut_base_sha(
        &self,
        id: String,
        new_sha: String,
        actor_session_id: String,
        detail: CutBaseRestamp,
    ) -> Result<bool, StoreError> {
        self.call(move |conn| set_session_cut_base_sha(conn, &id, &new_sha, &actor_session_id, &detail)).await
    }

    /// Whether the session has a question the default decision inbox shows (TS `notifyQuestionsIfSessionHasOpen`'s predicate, db.ts 3298-3304):
    /// pending or answered, or a notice not yet dismissed. Read-only; the caller emits the inbox frame only when this is true.
    pub async fn session_has_open_questions(&self, id: String) -> Result<bool, StoreError> {
        self.call(move |conn| has_open_questions(conn, &id)).await
    }

    pub async fn session_archive_dead_recycle_successor(&self, id: String, event: RetirementEvent) -> Result<Retirement, StoreError> {
        self.call(move |conn| archive_dead_recycle_successor(conn, &id, &event)).await
    }
}

#[cfg(test)]
mod tests;
