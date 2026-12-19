//! The write path of the tasks aggregate (TS `insertTask`, `updateTask`, `updateTaskChecked`, the deferred-item writers, the
//! no-touch stamp writer, `relocateTask`, `deleteTask`; db.ts 10025 to 10218) and the reads that go with it.
//!
//! Every read-then-write here is one closure: `update_task_checked` decides on the version and writes in one transaction, and a
//! deferred-item change reads the JSON array and writes it back in one. Split into two `Store` calls each would let a second writer
//! in between (the atomicity tests show it). Decisions: `d0978321` keeps `version` a content counter that only a title or body write
//! advances and only the checked update gates on; `e7dabf95` strips control bytes from title and body instead of refusing them;
//! `494332aa` makes `merged_stamp_source` the provenance of a merged stamp.

use std::collections::HashMap;

use loom_contract::control_chars::strip_control_chars;
use loom_contract::maybe::Maybe;
use loom_contract::number::JsNumber;
use loom_contract::task::Task;
use loom_contract::task_write::{
    BackfilledStamp, CheckedUpdate, DeferredItemStatus, ItemChange, MergedScan, StampOutcome, StampRewrite, StampScan, StampSource,
    TaskPatch,
};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::migrate::new_id;
use crate::repo::{changed, exists, flag, in_tx, json_column};
use crate::task_edges::{deferral_blocker_ids, deferral_ids_by_task, set_deferral_edges};
use crate::tasks::{insert, task};
use crate::time::iso_now;
use crate::{Store, StoreError};

pub(crate) fn get_task(conn: &Connection, id: &str) -> Result<Option<Task>, StoreError> {
    let blockers = deferral_blocker_ids(conn, id)?;
    let blockers = (!blockers.is_empty()).then_some(blockers);
    conn.query_row("SELECT * FROM tasks WHERE id = ?", [id], |r| Ok(task(r, blockers.as_ref()))).optional()?.transpose()
}

pub(crate) fn list_tasks(conn: &Connection, project_id: &str) -> Result<Vec<Task>, StoreError> {
    let blockers: HashMap<String, Vec<String>> = deferral_ids_by_task(conn, project_id)?;
    let mut stmt = conn.prepare("SELECT * FROM tasks WHERE project_id = ? ORDER BY column_key, position")?;
    let rows = stmt.query_map([project_id], |r| Ok(task(r, blockers.get(&r.get::<_, String>("id")?))))?;
    rows.map(|r| r?).collect()
}

pub(crate) fn count_tasks(conn: &Connection, project_id: &str) -> Result<i64, StoreError> {
    Ok(conn.query_row("SELECT COUNT(*) FROM tasks WHERE project_id = ?", [project_id], |r| r.get(0))?)
}

/// How many of the project's cards share each given lowercase 8-hex prefix; a prefix with no card is absent. Ids are lowercase hex,
/// so `[p, p + "g")` is exactly "starts with p" and each prefix is one range probe on the primary key.
pub(crate) fn count_task_id_prefixes(conn: &Connection, project_id: &str, prefixes: &[String]) -> Result<HashMap<String, i64>, StoreError> {
    let mut counts = HashMap::new();
    for p in prefixes {
        let n: i64 = conn.query_row(
            "SELECT COUNT(*) FROM tasks WHERE project_id = ? AND id >= ? AND id < ?",
            rusqlite::params![project_id, p, format!("{p}g")],
            |r| r.get(0),
        )?;
        if n > 0 {
            counts.insert(p.clone(), n);
        }
    }
    Ok(counts)
}

/// The blockers a stored alias value names: a bare id, or an array of them.
fn alias_ids(alias: &Option<Value>) -> Vec<String> {
    match alias {
        Some(Value::String(one)) => vec![one.clone()],
        Some(Value::Array(many)) => many.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect(),
        _ => Vec::new(),
    }
}

/// A new card and, when it names blockers in `deferred_until_task_id`, the alias edges that back them.
pub(crate) fn insert_task(conn: &Connection, t: &Task) -> Result<(), StoreError> {
    insert(conn, t)?;
    let blockers = alias_ids(&t.deferred_until_task_id);
    if blockers.is_empty() {
        return Ok(());
    }
    set_deferral_edges(conn, &t.id, &t.project_id, &blockers)
}

/// Whether a Request row names the card: the inbox row joins the card's lane and title, so only then does a change to either matter.
fn referenced_by_a_request(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    exists(conn, "SELECT 1 FROM questions WHERE task_id = ? LIMIT 1", [id])
}

/// A blind patch: no version check, `updated_at` always moves, `version` only for a title or body write. `None` when the card does not
/// exist; otherwise whether the caller must signal the Request inbox (title or column changed AND a Request names the card).
/// Like every free function here it runs inside the caller's transaction (`Store` methods own `in_tx`), so a caller can compose it with
/// other writes in one.
pub(crate) fn update_task(conn: &Connection, id: &str, patch: &TaskPatch) -> Result<Option<bool>, StoreError> {
    let Some(cur) = get_task(conn, id)? else {
        return Ok(None);
    };
    let stripped = |new: &Option<String>, old: &String| new.as_deref().map_or_else(|| old.clone(), strip_control_chars);
    let title = stripped(&patch.title, &cur.title);
    let body = stripped(&patch.body, &cur.body);
    let column_key = patch.column_key.clone().unwrap_or_else(|| cur.column_key.clone());
    let event = patch.deferred_until_event.clone().apply(cur.deferred_until_event.clone());
    // a patch that names mergedSha at all is a real landing write and supersedes any read-time stamp
    let stamp_source = if patch.merged_sha.is_absent() { cur.merged_stamp_source.clone() } else { None };
    conn.execute(
        "UPDATE tasks SET title = ?, body = ?, column_key = ?, position = ?, priority = ?, held = ?, deferred = ?, held_by = ?, held_request_id = ?,
                updated_at = ?, repo_key = ?, merged_sha = ?, merged_repo_key = ?, merged_date = ?, merged_verification = ?, merged_stamp_source = ?,
                parent_id = ?, deferred_stuck = ?, deferred_at = ?, deferred_reason = ?, deferred_until_event = ?, version = ? WHERE id = ?",
        rusqlite::params![
            title,
            body,
            column_key,
            patch.position.unwrap_or(cur.position).0,
            patch.priority.clone().unwrap_or_else(|| cur.priority.clone()),
            flag(patch.held.unwrap_or(cur.held)),
            flag(patch.deferred.unwrap_or(cur.deferred)),
            patch.held_by.clone().apply(cur.held_by.clone()),
            patch.held_request_id.clone().apply(cur.held_request_id.clone()),
            iso_now(),
            patch.repo_key.clone().apply(cur.repo_key.clone()),
            patch.merged_sha.clone().apply(cur.merged_sha.clone()),
            patch.merged_repo_key.clone().apply(cur.merged_repo_key.clone()),
            patch.merged_date.clone().apply(cur.merged_date.clone()),
            patch.merged_verification.clone().apply(cur.merged_verification.clone()),
            stamp_source,
            patch.parent_id.clone().apply(cur.parent_id.clone()),
            flag(patch.deferred_stuck.unwrap_or(cur.deferred_stuck)),
            patch.deferred_at.clone().apply(cur.deferred_at.clone()),
            patch.deferred_reason.clone().apply(cur.deferred_reason.clone()),
            event.map(|v| v.to_string()),
            if patch.touches_content() { cur.version + 1 } else { cur.version },
            id,
        ],
    )?;
    match patch.deferred_until_task_id.clone() {
        Maybe::Absent => {}
        Maybe::Null => set_deferral_edges(conn, id, &cur.project_id, &[])?,
        Maybe::Value(ids) => set_deferral_edges(conn, id, &cur.project_id, &ids)?,
    }
    Ok(Some((title != cur.title || column_key != cur.column_key) && referenced_by_a_request(conn, id)?))
}

/// The version-guarded update: applies the patch only when `base_version` is the stored version. An omitted base is refused like a
/// stale one, since it cannot be told from a blind overwrite (d0978321).
pub(crate) fn update_task_checked(
    conn: &Connection,
    id: &str,
    patch: &TaskPatch,
    base_version: Option<i64>,
) -> Result<CheckedUpdate, StoreError> {
    let Some(existing) = get_task(conn, id)? else {
        return Ok(CheckedUpdate::NotFound);
    };
    if Some(existing.version) != base_version {
        return Ok(CheckedUpdate::Stale(Box::new(existing)));
    }
    let questions_signal = update_task(conn, id, patch)?.unwrap_or(false);
    let card = get_task(conn, id)?.ok_or(StoreError::Invariant("a card vanished inside its own update"))?;
    Ok(CheckedUpdate::Applied { task: Box::new(card), questions_signal })
}

fn stored_items(conn: &Connection, task_id: &str) -> Result<Option<Vec<Value>>, StoreError> {
    let raw: Option<Option<String>> =
        conn.query_row("SELECT deferred_items FROM tasks WHERE id = ?", [task_id], |r| r.get(0)).optional()?;
    Ok(raw.map(|raw| json_column(raw, Vec::new)))
}

fn store_items(conn: &Connection, task_id: &str, items: &[Value], now: &str) -> Result<(), StoreError> {
    conn.execute(
        "UPDATE tasks SET deferred_items = ?, updated_at = ? WHERE id = ?",
        rusqlite::params![serde_json::to_string(items)?, now, task_id],
    )?;
    Ok(())
}

/// Appends one open item to the card's `deferredItems`. It bumps `updated_at` but not `version`: a field-only change must never
/// invalidate someone else's in-flight title or body edit. `None` when the card does not exist.
pub(crate) fn append_deferred_item(conn: &Connection, task_id: &str, text: &str, to_task_id: &str) -> Result<Option<Value>, StoreError> {
    let Some(mut items) = stored_items(conn, task_id)? else {
        return Ok(None);
    };
    let now = iso_now();
    let item = json!({ "id": new_id(), "text": text, "toTaskId": to_task_id, "status": "open", "createdAt": now, "updatedAt": now });
    items.push(item.clone());
    store_items(conn, task_id, &items, &now)?;
    Ok(Some(item))
}

/// Flips one item's status, addressed by its own id (an index would shift under a concurrent append).
pub(crate) fn set_deferred_item_status(
    conn: &Connection,
    task_id: &str,
    item_id: &str,
    status: DeferredItemStatus,
) -> Result<ItemChange, StoreError> {
    let Some(mut items) = stored_items(conn, task_id)? else {
        return Ok(ItemChange::NoTask);
    };
    let Some(item) = items.iter_mut().find(|i| i["id"] == json!(item_id)) else {
        return Ok(ItemChange::NoSuchItem(format!("no deferred item \"{item_id}\" on task {task_id}")));
    };
    let now = iso_now();
    item["status"] = json!(status.as_str());
    item["updatedAt"] = json!(now);
    let updated = item.clone();
    store_items(conn, task_id, &items, &now)?;
    Ok(ItemChange::Updated(updated))
}

/// The BLIND stamp writer (TS `setTaskMergedInfoNoTouch`): it writes whatever it is given, with no look at what is stored. It is
/// crate-internal on purpose: a caller that decides from an earlier read would clobber a real landing made in between (record
/// 494332aa), so the public surface is [`apply_stamp_scan`] and [`fill_blocker_stamp`], which check and write in one job. It never
/// touches `updated_at` or `version`, so opening an old card cannot reorder the done lane. Only a backfilled value takes a marker.
pub(crate) fn rewrite_merged_stamp_blind(conn: &Connection, id: &str, rewrite: &StampRewrite) -> Result<bool, StoreError> {
    let (sha, repo_key, date, verification, source) = match rewrite {
        StampRewrite::Backfilled(b) => {
            (b.merged_sha.clone(), b.merged_repo_key.clone(), b.merged_date.clone(), b.merged_verification.clone(), Some(b.source.as_str()))
        }
        StampRewrite::Dropped => (None, None, None, None, None),
        StampRewrite::TierDropped { merged_sha, merged_repo_key, merged_date } => {
            (Some(merged_sha.clone()), merged_repo_key.clone(), merged_date.clone(), None, None)
        }
    };
    let n = conn.execute(
        "UPDATE tasks SET merged_sha = ?, merged_repo_key = ?, merged_date = ?, merged_verification = ?, merged_stamp_source = ? WHERE id = ?",
        rusqlite::params![sha, repo_key, date, verification, source, id],
    )?;
    Ok(n > 0)
}

/// The guarded route write of a read-time scan (server.ts 5217 to 5261, records 5933734e and 494332aa): re-reads the card and writes
/// in one job, so a real landing made since the caller's own read is never clobbered.
/// - A found landing may FILL a card with no sha, or REFRESH a `backfill` stamp. A different landing's stamp (null marker) is never
///   overwritten; if the same sha is stored it may only fill or refresh the verification tier, as `backfill-verification`.
/// - A definitive negative drops a `backfill` stamp whole and a `backfill-verification` stamp's tier only; a stamp with a null marker
///   (a real landing) is never dropped.
pub(crate) fn apply_stamp_scan(conn: &Connection, id: &str, scan: &StampScan) -> Result<StampOutcome, StoreError> {
    let Some(fresh) = get_task(conn, id)? else {
        return Ok(StampOutcome::NoTask);
    };
    let marker = fresh.merged_stamp_source.as_deref();
    let no_sha = fresh.merged_sha.as_deref().is_none_or(str::is_empty);
    let rewrite = match scan {
        StampScan::Found(found) if no_sha || marker == Some("backfill") => {
            let same = fresh.merged_sha.as_deref() == Some(found.sha.as_str())
                && fresh.merged_verification == found.verification
                && fresh.merged_date.as_deref() == Some(found.date.as_str())
                && fresh.merged_repo_key == found.repo_key;
            (!same).then(|| {
                StampRewrite::Backfilled(BackfilledStamp {
                    merged_sha: Some(found.sha.clone()),
                    merged_repo_key: found.repo_key.clone(),
                    merged_date: Some(found.date.clone()),
                    merged_verification: found.verification.clone(),
                    source: StampSource::Backfill,
                })
            })
        }
        StampScan::Found(found)
            if fresh.merged_sha.as_deref() == Some(found.sha.as_str())
                && found.verification.is_some()
                && (fresh.merged_verification.is_none()
                    || (marker == Some("backfill-verification") && fresh.merged_verification != found.verification)) =>
        {
            Some(StampRewrite::Backfilled(BackfilledStamp {
                merged_sha: fresh.merged_sha.clone(),
                merged_repo_key: fresh.merged_repo_key.clone(),
                merged_date: fresh.merged_date.clone(),
                merged_verification: found.verification.clone(),
                source: StampSource::BackfillVerification,
            }))
        }
        StampScan::DefinitiveNegative if !no_sha && marker == Some("backfill") => Some(StampRewrite::Dropped),
        StampScan::DefinitiveNegative if !no_sha && marker == Some("backfill-verification") => fresh.merged_sha.clone().map(|merged_sha| {
            StampRewrite::TierDropped { merged_sha, merged_repo_key: fresh.merged_repo_key.clone(), merged_date: fresh.merged_date.clone() }
        }),
        _ => None,
    };
    match rewrite {
        Some(rewrite) => {
            rewrite_merged_stamp_blind(conn, id, &rewrite)?;
            Ok(StampOutcome::Written)
        }
        None => Ok(StampOutcome::Unchanged),
    }
}

/// The guarded blocker fill of a deferral auto-clear (mcp/tasks.ts 370 to 372): stamps a merged blocker as a `backfill` only while it
/// has no sha, in ONE statement, so a landing or an earlier fill is never overwritten. True when this call wrote it.
pub(crate) fn fill_blocker_stamp(conn: &Connection, id: &str, scan: &MergedScan) -> Result<bool, StoreError> {
    changed(
        conn,
        "UPDATE tasks SET merged_sha = ?, merged_repo_key = ?, merged_date = ?, merged_verification = ?, merged_stamp_source = 'backfill'
         WHERE id = ? AND (merged_sha IS NULL OR merged_sha = '')",
        rusqlite::params![scan.sha, scan.repo_key, scan.date, scan.verification, id],
    )
}

/// Moves a card to another project's board: its column and position, its Requests, its children and its relation edges follow or
/// detach together (card 3df86c87, e7591ed2), so the caller runs it in one transaction. Returns whether any Request moved with it (the
/// caller signals the inbox). Resets `repo_key`: a registry key is scoped to one project's repos.
pub(crate) fn relocate_task(
    conn: &Connection,
    id: &str,
    project_id: &str,
    column_key: &str,
    position: JsNumber,
) -> Result<bool, StoreError> {
    conn.execute(
        "UPDATE tasks SET project_id = ?, column_key = ?, position = ?, updated_at = ?, repo_key = NULL, parent_id = NULL WHERE id = ?",
        rusqlite::params![project_id, column_key, position.0, iso_now(), id],
    )?;
    conn.execute("UPDATE tasks SET parent_id = NULL WHERE parent_id = ?", [id])?;
    // a cross-project edge can only be an alias edge, so the alias edges stay (declared cleared) and every other edge is detached
    conn.execute("UPDATE task_relations SET declared = 0 WHERE (from_task_id = ?1 OR to_task_id = ?1) AND gates_deferral = 1", [id])?;
    conn.execute("DELETE FROM task_relations WHERE (from_task_id = ?1 OR to_task_id = ?1) AND gates_deferral = 0", [id])?;
    // an alias edge's project is its target card's: the moved card's own deferral edges follow it, edges where it is only the blocker stay
    conn.execute(
        "UPDATE task_relations SET project_id = ? WHERE to_task_id = ? AND type = 'blocks' AND gates_deferral = 1",
        [project_id, id],
    )?;
    let moved = conn.execute(
        "UPDATE questions SET project_id = ?1 WHERE task_id = ?2 OR (length(task_id) = 8 AND ?2 LIKE task_id || '-%')",
        [project_id, id],
    )?;
    Ok(moved > 0)
}

/// Permanently deletes a card: its children become top-level and its edges go with it, except an alias edge whose blocker is this
/// card, which stays dangling so the deferred card still reads stuck (record 793ac76d). The caller runs it in one transaction.
/// Returns whether a Request names the card (its joined lane and title go null, so the caller signals the inbox).
pub(crate) fn delete_task(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    conn.execute("UPDATE tasks SET parent_id = NULL WHERE parent_id = ?", [id])?;
    conn.execute("UPDATE task_relations SET declared = 0 WHERE from_task_id = ? AND gates_deferral = 1", [id])?;
    conn.execute("DELETE FROM task_relations WHERE to_task_id = ?1 OR (from_task_id = ?1 AND gates_deferral = 0)", [id])?;
    conn.execute("DELETE FROM tasks WHERE id = ?", [id])?;
    referenced_by_a_request(conn, id)
}

impl Store {
    pub async fn task_get(&self, id: String) -> Result<Option<Task>, StoreError> {
        self.call(move |conn| get_task(conn, &id)).await
    }

    pub async fn tasks_list(&self, project_id: String) -> Result<Vec<Task>, StoreError> {
        self.call(move |conn| list_tasks(conn, &project_id)).await
    }

    pub async fn tasks_count(&self, project_id: String) -> Result<i64, StoreError> {
        self.call(move |conn| count_tasks(conn, &project_id)).await
    }

    pub async fn task_id_prefix_counts(&self, project_id: String, prefixes: Vec<String>) -> Result<HashMap<String, i64>, StoreError> {
        self.call(move |conn| count_task_id_prefixes(conn, &project_id, &prefixes)).await
    }

    pub async fn task_insert(&self, task: Task) -> Result<(), StoreError> {
        self.call(move |conn| in_tx(conn, |tx| insert_task(tx, &task))).await
    }

    pub async fn task_update(&self, id: String, patch: TaskPatch) -> Result<Option<bool>, StoreError> {
        self.call(move |conn| in_tx(conn, |tx| update_task(tx, &id, &patch))).await
    }

    pub async fn task_update_checked(&self, id: String, patch: TaskPatch, base_version: Option<i64>) -> Result<CheckedUpdate, StoreError> {
        self.call(move |conn| in_tx(conn, |tx| update_task_checked(tx, &id, &patch, base_version))).await
    }

    pub async fn task_deferred_item_append(&self, task_id: String, text: String, to_task_id: String) -> Result<Option<Value>, StoreError> {
        self.call(move |conn| in_tx(conn, |tx| append_deferred_item(tx, &task_id, &text, &to_task_id))).await
    }

    pub async fn task_deferred_item_status(
        &self,
        task_id: String,
        item_id: String,
        status: DeferredItemStatus,
    ) -> Result<ItemChange, StoreError> {
        self.call(move |conn| in_tx(conn, |tx| set_deferred_item_status(tx, &task_id, &item_id, status))).await
    }

    /// The route's guarded scan write; see [`apply_stamp_scan`].
    pub async fn task_stamp_scan(&self, id: String, scan: StampScan) -> Result<StampOutcome, StoreError> {
        self.call(move |conn| in_tx(conn, |tx| apply_stamp_scan(tx, &id, &scan))).await
    }

    /// The deferral auto-clear's guarded blocker fill; see [`fill_blocker_stamp`].
    pub async fn task_blocker_stamp_fill(&self, id: String, scan: MergedScan) -> Result<bool, StoreError> {
        self.call(move |conn| fill_blocker_stamp(conn, &id, &scan)).await
    }

    pub async fn task_relocate(&self, id: String, project_id: String, column_key: String, position: JsNumber) -> Result<bool, StoreError> {
        self.call(move |conn| in_tx(conn, |tx| relocate_task(tx, &id, &project_id, &column_key, position))).await
    }

    pub async fn task_delete(&self, id: String) -> Result<bool, StoreError> {
        self.call(move |conn| in_tx(conn, |tx| delete_task(tx, &id))).await
    }
}

#[cfg(test)]
mod tests;
