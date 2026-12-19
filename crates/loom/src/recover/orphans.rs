//! Which of the sessions the last run left live are crash-orphaned, so a recovery may resume them. TS: `deriveCrashOrphanedWorkers` and
//! `deriveCrashOrphanedManagers` (orchestration/crash-orphaned-workers.ts:49, :278). Pure derivation: nothing is resumed here.
//! @decision 9fc41af5 — `recovered` MUST be the exact rows `session_recover_stale` returned, read BEFORE the archive backstop: a fresh query would
//! find every one of them already archived and recover nothing.

use std::collections::HashSet;
use std::sync::Arc;

use loom_contract::config::{column_key_for_role, default_kanban_columns, resolve_kanban_columns};
use loom_contract::session::Session;
use loom_contract::task::Task;
use loom_store::{Store, StoreError};

use super::{derive_awaiting_review, short, ReportedState};
use crate::resume::{row_refusal, transcript_present, Probes};

/// A worker identified as crash-orphaned, with the report state its manager's recovery notice reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CrashOrphanedWorker {
    pub worker_session_id: String,
    pub manager_session_id: String,
    pub reported_state: Option<ReportedState>,
    pub awaiting_review: bool,
}

fn has_text(value: &Option<String>) -> bool {
    value.as_deref().is_some_and(|text| !text.is_empty())
}

/// Whether `task` sits in its project's terminal lane. A task whose project is gone counts as landed: nothing is resumed for it.
pub(super) async fn in_terminal_lane(store: &Store, project_id: &str, task: &Task) -> Result<bool, StoreError> {
    let Some(project) = store.project_get(project_id.to_owned()).await? else { return Ok(true) };
    let columns = resolve_kanban_columns(project.config.get("kanbanColumns")).unwrap_or_else(|_| default_kanban_columns());
    Ok(column_key_for_role(&columns, "terminal") == Some(task.column_key.as_str()))
}

/// A worker is recovered iff it is a `worker` that was not parked, has an engine id (a cached `dead` stamp is re-verified, never trusted), was not
/// archived before the crash, has a task still short of the project's terminal column and no recycle successor, and is parented to a manager or
/// platform session that exists. A worker that reported `done` but has not landed IS recovered: its work is on disk, and recovery adds visibility.
pub async fn derive_crash_orphaned_workers(
    store: &Store,
    probes: &Arc<dyn Probes>,
    recovered: &[Session],
) -> Result<Vec<CrashOrphanedWorker>, StoreError> {
    let mut out = Vec::new();
    for w in recovered {
        if w.role.as_deref() != Some("worker") {
            continue;
        }
        // @decision e6277d9c — a PARKED worker is intentionally process-less: never auto-resumed by crash recovery.
        if store.session_is_worker_parked(w.id.clone()).await? {
            continue;
        }
        let Some(engine_id) = w.engine_session_id.as_deref().filter(|id| !id.is_empty()) else { continue };
        // @decision sha:19db49ed — a cached `dead` stamp is re-verified now: it may be stale from a watcher race on a transcript that is fine.
        // A row `resume` refuses (codex) is not re-verified with the claude probe: it keeps its stamp and stays derived, so the executor refuses it
        // by name instead of logging a transcript that was never looked for.
        if w.resumability == "dead" && row_refusal(w).is_ok() {
            if transcript_present(probes, engine_id).await {
                store.session_set_resumability(w.id.clone(), "resumable".to_owned()).await?;
            } else {
                tracing::info!("[crash-recovery] worker {} excluded from recovery: engine transcript missing (unresumable)", short(&w.id));
                continue;
            }
        }
        if has_text(&w.archived_at) {
            continue;
        }
        // A taskless worker is expected to be awaited by the manager that spawned it, not resumed: the terminal-lane check below needs a card.
        let (Some(manager_id), Some(task_id)) = (w.parent_session_id.as_ref(), w.task_id.as_ref()) else { continue };
        if store.session_has_successor(w.id.clone()).await? {
            continue;
        }
        let Some(manager) = store.session_get(manager_id.clone()).await? else { continue };
        if !matches!(manager.role.as_deref(), Some("manager" | "platform")) {
            continue;
        }
        let Some(task) = store.task_get(task_id.clone()).await? else { continue };
        if in_terminal_lane(store, &w.project_id, &task).await? {
            continue; // landed: genuinely finished, never resurrect
        }
        let events = store.events_for_worker(w.id.clone()).await?;
        let review = derive_awaiting_review(&events);
        out.push(CrashOrphanedWorker {
            worker_session_id: w.id.clone(),
            manager_session_id: manager_id.clone(),
            reported_state: review.reported_state,
            awaiting_review: review.awaiting_review,
        });
    }
    Ok(out)
}

/// Every manager or platform session in `recovered` that no orphaned worker already covers gets one independent attempt, if it could ever be
/// resumed at all: it has an engine id, was not archived before the crash, and no recycle successor owns its work (decision sha:19db49ed).
pub async fn derive_crash_orphaned_managers(
    store: &Store,
    recovered: &[Session],
    orphaned_workers: &[CrashOrphanedWorker],
) -> Result<Vec<String>, StoreError> {
    let covered: HashSet<&str> = orphaned_workers.iter().map(|c| c.manager_session_id.as_str()).collect();
    let mut out = Vec::new();
    for s in recovered {
        if !matches!(s.role.as_deref(), Some("manager" | "platform")) || covered.contains(s.id.as_str()) {
            continue;
        }
        if !has_text(&s.engine_session_id) || has_text(&s.archived_at) {
            continue;
        }
        if store.session_superseded_by_recycle(s.id.clone()).await? {
            continue;
        }
        out.push(s.id.clone());
    }
    Ok(out)
}
