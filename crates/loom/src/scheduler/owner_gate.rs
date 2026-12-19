//! The owner-request spawn gate. TS: `isProjectGatedOnPendingOwnerRequest` (orchestration/pending-request-gate.ts).
//!
//! A project is gated only when an owner Request is actually pending AND no card is left that a fresh manager could act on. Zero actionable cards alone
//! never gates: a board can be idle for reasons that have nothing to do with the owner, and only a fresh seat re-checks those.
//! @decision 0ad1ca68 — suppression needs a pending owner Request; never suppress on a 0-actionable board alone, and a read fault never suppresses.

use std::collections::HashSet;

use loom_contract::config::{column_key_for_role, resolve_kanban_columns};
use loom_contract::number::js_length;
use loom_store::{Store, StoreError};
use serde_json::Value;

/// Whether starting a manager for `project_id` would only re-derive a predecessor's "waiting on the owner" conclusion. A read that fails answers `false`.
pub(super) async fn gated_on_pending_owner_request(store: &Store, project_id: &str) -> bool {
    match gated(store, project_id).await {
        Ok(gated) => gated,
        Err(error) => {
            tracing::warn!(%error, project = project_id, "[scheduler] the owner-request gate could not be read; the schedule is not held");
            false
        }
    }
}

async fn gated(store: &Store, project_id: &str) -> Result<bool, StoreError> {
    if !store.question_has_pending_for_project(project_id.to_owned()).await? {
        return Ok(false);
    }
    let Some(project) = store.project_get(project_id.to_owned()).await? else {
        return Ok(false);
    };
    let Ok(columns) = resolve_kanban_columns(project.config.get("kanbanColumns")) else {
        return Ok(false);
    };
    let terminal = column_key_for_role(&columns, "terminal");
    let review = column_key_for_role(&columns, "review");
    let excluded: HashSet<&str> = columns
        .iter()
        .filter(|column| column.get("excludeFromIdleWatchdog") == Some(&Value::Bool(true)))
        .filter_map(|column| column.get("key").and_then(Value::as_str))
        .collect();
    let tasks = store.tasks_list(project_id.to_owned()).await?;
    let open: Vec<_> = tasks.iter().filter(|task| Some(task.column_key.as_str()) != terminal).collect();
    if open.iter().any(|task| Some(task.column_key.as_str()) == review) {
        return Ok(false);
    }
    let pending = store.questions_pending_task_ids(project_id.to_owned()).await?;
    let legacy_prefixes: Vec<&String> = pending.iter().filter(|id| js_length(id) == 8).collect();
    let has_pending_request = |task_id: &str| {
        pending.iter().any(|id| id == task_id) || legacy_prefixes.iter().any(|prefix| task_id.starts_with(&format!("{prefix}-")))
    };
    let actionable = open.iter().any(|task| {
        !task.held
            && (!task.deferred || task.deferred_stuck)
            && Some(task.column_key.as_str()) != review
            && !excluded.contains(task.column_key.as_str())
            && !has_pending_request(&task.id)
    });
    Ok(!actionable)
}

#[cfg(test)]
mod tests;
