//! The edges between cards: `blocks` rows with their two independent bits, and the idempotent `related` and `discovered-from` rows
//! (TS `applyBlocksPatch`, `releaseDeferralEdges`, `insertRelation`, db.ts 10219 to 10328).
//!
//! The writers here run inside the caller's transaction, so a card write and its edge writes commit together; each `Store`
//! method wraps one in `in_tx`. The planner's cycle check and the write that follows it must run in ONE store job: read the
//! reachable rows with [`blocks_reachable_from`] and write with [`apply_blocks_patch`] in the same closure.

use std::collections::HashMap;

use loom_contract::edge_state::{edges_after_patch, EdgeBits, EdgePatch};
use loom_contract::task::{EdgeKind, RelationRow, TaskRelation};
use rusqlite::Connection;

use crate::migrate::new_id;
use crate::repo::{changed, flag, in_tx, query_all};
use crate::time::iso_now;
use crate::{Store, StoreError};

const ROW_COLUMNS: &str = "id, project_id, from_task_id, to_task_id, type, declared, gates_deferral, released, created_at";

fn relation_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Option<RelationRow>> {
    let bit = |i: usize| -> rusqlite::Result<bool> { Ok(r.get::<_, i64>(i)? == 1) };
    let Some(kind) = EdgeKind::parse(&r.get::<_, String>(4)?) else {
        return Ok(None);
    };
    Ok(Some(RelationRow {
        id: r.get(0)?,
        project_id: r.get(1)?,
        relation: TaskRelation { from: r.get(2)?, to: r.get(3)?, kind, declared: bit(5)?, gates_deferral: bit(6)?, released: bit(7)? },
        created_at: r.get(8)?,
    }))
}

fn relation_rows(conn: &Connection, sql: &str, params: impl rusqlite::Params) -> Result<Vec<RelationRow>, StoreError> {
    Ok(query_all(conn, sql, params, relation_row)?.into_iter().flatten().collect())
}

/// taskId to the ordered blocker ids of its deferral-alias edges, for one project.
pub(crate) fn deferral_ids_by_task(conn: &Connection, project_id: &str) -> Result<HashMap<String, Vec<String>>, StoreError> {
    let rows = query_all(
        conn,
        "SELECT from_task_id, to_task_id FROM task_relations WHERE project_id = ? AND type = 'blocks' AND gates_deferral = 1 ORDER BY created_at, rowid",
        [project_id],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
    )?;
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    for (from, to) in rows {
        out.entry(to).or_default().push(from);
    }
    Ok(out)
}

pub(crate) fn deferral_blocker_ids(conn: &Connection, task_id: &str) -> Result<Vec<String>, StoreError> {
    query_all(
        conn,
        "SELECT from_task_id FROM task_relations WHERE to_task_id = ? AND type = 'blocks' AND gates_deferral = 1 ORDER BY created_at, rowid",
        [task_id],
        |r| r.get(0),
    )
}

/// Replaces the `gates` bit of every blocks edge into `task_id` (the `deferredUntilTaskId` alias). Empty ids, the card itself and
/// repeats are dropped. An edge the user also declared outlives the alias; one nothing declared goes with it, leaving no history.
pub(crate) fn set_deferral_edges(conn: &Connection, task_id: &str, project_id: &str, blocker_ids: &[String]) -> Result<(), StoreError> {
    let mut want: Vec<String> = Vec::new();
    for id in blocker_ids.iter().filter(|id| !id.is_empty() && id.as_str() != task_id) {
        if !want.contains(id) {
            want.push(id.clone());
        }
    }
    apply_blocks_patch(conn, project_id, &EdgePatch { task_id: task_id.into(), deferral: Some(want), ..EdgePatch::default() })
}

/// Writes exactly the diff between the blocks edges touching `patch.task_id` and what [`edges_after_patch`] says they become.
/// `project_id` is the target card's project, the one a new edge is stamped with. Needs the caller's transaction.
pub(crate) fn apply_blocks_patch(conn: &Connection, project_id: &str, patch: &EdgePatch) -> Result<(), StoreError> {
    let before: Vec<EdgeBits> = query_all(
        conn,
        "SELECT from_task_id, to_task_id, declared, gates_deferral, released FROM task_relations
         WHERE type = 'blocks' AND (from_task_id = ?1 OR to_task_id = ?1) ORDER BY created_at, rowid",
        [&patch.task_id],
        |r| {
            Ok(EdgeBits {
                from: r.get(0)?,
                to: r.get(1)?,
                declared: r.get::<_, i64>(2)? == 1,
                gates: r.get::<_, i64>(3)? == 1,
                released: r.get::<_, i64>(4)? == 1,
            })
        },
    )?;
    let after = edges_after_patch(&before, patch);
    let key = |e: &EdgeBits| (e.from.clone(), e.to.clone());
    let kept: Vec<_> = after.iter().map(key).collect();
    let existing: Vec<_> = before.iter().map(key).collect();
    for gone in before.iter().filter(|e| !kept.contains(&key(e))) {
        conn.execute("DELETE FROM task_relations WHERE from_task_id = ? AND to_task_id = ? AND type = 'blocks'", [&gone.from, &gone.to])?;
    }
    let now = iso_now();
    for e in &after {
        if existing.contains(&key(e)) {
            conn.execute(
                "UPDATE task_relations SET declared = ?, gates_deferral = ?, released = ? WHERE from_task_id = ? AND to_task_id = ? AND type = 'blocks'",
                rusqlite::params![flag(e.declared), flag(e.gates), flag(e.released), e.from, e.to],
            )?;
        } else {
            conn.execute(
                "INSERT INTO task_relations (id, project_id, from_task_id, to_task_id, type, declared, gates_deferral, released, created_at)
                 VALUES (?, ?, ?, ?, 'blocks', ?, ?, ?, ?)",
                rusqlite::params![new_id(), project_id, e.from, e.to, flag(e.declared), flag(e.gates), flag(e.released), now],
            )?;
        }
    }
    Ok(())
}

/// Clears the alias bit of every edge into `task_id`. An edge the user also declared stays a live dependency; one nothing declared
/// stays as `released` history, which is never a live dependency. Returns the edges released.
pub(crate) fn release_deferral_edges(conn: &Connection, task_id: &str) -> Result<usize, StoreError> {
    Ok(conn.execute(
        "UPDATE task_relations SET released = CASE WHEN declared = 0 THEN 1 ELSE 0 END, gates_deferral = 0
         WHERE to_task_id = ? AND type = 'blocks' AND gates_deferral = 1",
        [task_id],
    )?)
}

pub(crate) fn list_relations(conn: &Connection, project_id: &str) -> Result<Vec<RelationRow>, StoreError> {
    relation_rows(conn, &format!("SELECT {ROW_COLUMNS} FROM task_relations WHERE project_id = ? ORDER BY created_at, rowid"), [project_id])
}

/// Every `blocks` row the cycle planner needs whatever its project: all rows reachable forward (blocker to blocked) from `seeds`,
/// plus every row touching `task_id`. A flagged edge keeps the dependent's project, so a chain can span projects after a relocate.
pub(crate) fn blocks_reachable_from(conn: &Connection, seeds: &[String], task_id: Option<&str>) -> Result<Vec<RelationRow>, StoreError> {
    let task = task_id.unwrap_or("");
    relation_rows(
        conn,
        &format!(
            "WITH RECURSIVE r(id) AS (
               SELECT value FROM json_each(?)
               UNION
               SELECT e.to_task_id FROM task_relations e JOIN r ON e.from_task_id = r.id WHERE e.type = 'blocks'
             )
             SELECT {ROW_COLUMNS} FROM task_relations
             WHERE type = 'blocks' AND (from_task_id IN (SELECT id FROM r) OR to_task_id = ? OR from_task_id = ?)
             ORDER BY created_at, rowid"
        ),
        rusqlite::params![serde_json::to_string(seeds)?, task, task],
    )
}

fn loose(kind: EdgeKind) -> Result<&'static str, StoreError> {
    match kind {
        EdgeKind::Blocks => Err(StoreError::Invariant("a blocks edge is written through apply_blocks_patch")),
        other => Ok(other.as_str()),
    }
}

/// One `related` or `discovered-from` edge, written once; true when this call wrote it.
pub(crate) fn insert_relation(conn: &Connection, project_id: &str, from: &str, to: &str, kind: EdgeKind) -> Result<bool, StoreError> {
    changed(
        conn,
        "INSERT OR IGNORE INTO task_relations (id, project_id, from_task_id, to_task_id, type, declared, gates_deferral, released, created_at)
         VALUES (?, ?, ?, ?, ?, 1, 0, 0, ?)",
        rusqlite::params![new_id(), project_id, from, to, loose(kind)?, iso_now()],
    )
}

/// True when this call removed the edge.
pub(crate) fn delete_relation(conn: &Connection, from: &str, to: &str, kind: EdgeKind) -> Result<bool, StoreError> {
    changed(
        conn,
        "DELETE FROM task_relations WHERE from_task_id = ? AND to_task_id = ? AND type = ?",
        rusqlite::params![from, to, loose(kind)?],
    )
}

/// A plain persist: a parent change is not a title or body edit, so it touches neither `updatedAt` nor `version`.
pub(crate) fn set_task_parent(conn: &Connection, task_id: &str, parent_id: Option<&str>) -> Result<(), StoreError> {
    conn.execute("UPDATE tasks SET parent_id = ? WHERE id = ?", rusqlite::params![parent_id, task_id])?;
    Ok(())
}

impl Store {
    pub async fn task_blocks_apply(&self, project_id: String, patch: EdgePatch) -> Result<(), StoreError> {
        self.call(move |conn| in_tx(conn, |tx| apply_blocks_patch(tx, &project_id, &patch))).await
    }

    pub async fn task_deferral_release(&self, task_id: String) -> Result<usize, StoreError> {
        self.call(move |conn| release_deferral_edges(conn, &task_id)).await
    }

    pub async fn task_relations_list(&self, project_id: String) -> Result<Vec<RelationRow>, StoreError> {
        self.call(move |conn| list_relations(conn, &project_id)).await
    }

    pub async fn task_blocks_reachable_from(&self, seeds: Vec<String>, task_id: Option<String>) -> Result<Vec<RelationRow>, StoreError> {
        self.call(move |conn| blocks_reachable_from(conn, &seeds, task_id.as_deref())).await
    }

    pub async fn task_relation_insert(&self, project_id: String, from: String, to: String, kind: EdgeKind) -> Result<bool, StoreError> {
        self.call(move |conn| insert_relation(conn, &project_id, &from, &to, kind)).await
    }

    pub async fn task_relation_delete(&self, from: String, to: String, kind: EdgeKind) -> Result<bool, StoreError> {
        self.call(move |conn| delete_relation(conn, &from, &to, kind)).await
    }

    pub async fn task_parent_set(&self, task_id: String, parent_id: Option<String>) -> Result<(), StoreError> {
        self.call(move |conn| set_task_parent(conn, &task_id, parent_id.as_deref())).await
    }
}

#[cfg(test)]
mod tests;
