//! Cron schedules. TS: `Db.insertSchedule` .. `markDeferred` (db.ts 10853-10920), `toSchedule` (13802) and the name and prompt
//! normalisers (2545-2565).
//!
//! `claim_fire` is the one claim: a conditional write that only the pass that still sees the schedule enabled and on the slot it read can make, so a
//! schedule disabled, deleted or fired by another pass between the read and the claim is never started. `mark_deferred` is a plain write the tick orders
//! itself. The next-fire computation lives with the scheduler, not here.

use loom_contract::agent::Agent;
use loom_contract::cron::describe_cron;
use loom_contract::maybe::Maybe;
use loom_contract::number::js_trim;
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::repo::{flag, query_all, Sets};
use crate::{Store, StoreError};

/// A `schedules` row as the model reads it: a legacy row without a name reads the cron's own summary, and a legacy row without a kind reads
/// `manager`. `created_by` stays `None` for a legacy row, which every reader treats as `agent`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScheduleRow {
    pub id: String,
    pub name: String,
    pub agent_id: String,
    pub cron: String,
    pub enabled: bool,
    pub next_fire_at: String,
    pub last_fired_at: Option<String>,
    pub created_at: String,
    pub kind: String,
    pub prompt: Option<String>,
    pub last_deferred_at: Option<String>,
    pub last_deferred_reason: Option<String>,
    pub created_by: Option<String>,
}

/// A partial edit: only the fields set are written. `Maybe::Null` clears a nullable column, which is how the scheduler's reconcile ends a
/// deferral episode.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SchedulePatch {
    pub name: Option<String>,
    pub cron: Option<String>,
    pub enabled: Option<bool>,
    pub next_fire_at: Option<String>,
    pub last_fired_at: Maybe<String>,
    pub kind: Option<String>,
    pub prompt: Maybe<String>,
    pub last_deferred_at: Maybe<String>,
    pub last_deferred_reason: Maybe<String>,
    pub created_by: Option<String>,
}

/// A blank name is no name; anything else is stored trimmed.
fn normalized_name(name: Option<&str>) -> Option<String> {
    name.map(js_trim).filter(|trimmed| !trimmed.is_empty()).map(str::to_owned)
}

/// A blank prompt is no prompt; any other prompt is stored verbatim, not trimmed.
fn normalized_prompt(prompt: Maybe<String>) -> Maybe<String> {
    match prompt {
        Maybe::Value(text) if js_trim(&text).is_empty() => Maybe::Null,
        other => other,
    }
}

fn schedule(row: &Row<'_>) -> rusqlite::Result<ScheduleRow> {
    let cron: String = row.get("cron")?;
    let stored: Option<String> = row.get("name")?;
    let name = stored.as_deref().map(js_trim).filter(|trimmed| !trimmed.is_empty()).map_or_else(|| describe_cron(&cron), str::to_owned);
    let kind: Option<String> = row.get("kind")?;
    Ok(ScheduleRow {
        id: row.get("id")?,
        name,
        agent_id: row.get("agent_id")?,
        cron,
        enabled: row.get::<_, i64>("enabled")? == 1,
        next_fire_at: row.get("next_fire_at")?,
        last_fired_at: row.get("last_fired_at")?,
        created_at: row.get("created_at")?,
        kind: kind.unwrap_or_else(|| "manager".to_owned()),
        prompt: row.get("prompt")?,
        last_deferred_at: row.get("last_deferred_at")?,
        last_deferred_reason: row.get("last_deferred_reason")?,
        created_by: row.get("created_by")?,
    })
}

/// Stores the schedule. A blank name is replaced by the cron's own summary; the deferral columns are never written here.
pub(crate) fn insert(conn: &Connection, row: &ScheduleRow) -> Result<(), StoreError> {
    let name = normalized_name(Some(&row.name)).unwrap_or_else(|| describe_cron(&row.cron));
    let prompt = row.prompt.as_deref().filter(|text| !js_trim(text).is_empty());
    conn.execute(
        "INSERT INTO schedules (id, name, agent_id, cron, enabled, next_fire_at, last_fired_at, created_at, kind, prompt, created_by)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            row.id,
            name,
            row.agent_id,
            row.cron,
            flag(row.enabled),
            row.next_fire_at,
            row.last_fired_at,
            row.created_at,
            row.kind,
            prompt,
            row.created_by
        ],
    )?;
    Ok(())
}

pub(crate) fn list(conn: &Connection) -> Result<Vec<ScheduleRow>, StoreError> {
    query_all(conn, "SELECT * FROM schedules ORDER BY created_at", [], schedule)
}

pub(crate) fn get(conn: &Connection, id: &str) -> Result<Option<ScheduleRow>, StoreError> {
    Ok(conn.query_row("SELECT * FROM schedules WHERE id = ?1", [id], schedule).optional()?)
}

pub(crate) fn update(conn: &Connection, id: &str, patch: SchedulePatch) -> Result<(), StoreError> {
    let mut sets = Sets::default();
    sets.set_opt("name", normalized_name(patch.name.as_deref()))
        .set_opt("cron", patch.cron)
        .set_opt("enabled", patch.enabled.map(flag))
        .set_opt("next_fire_at", patch.next_fire_at)
        .set_maybe("last_fired_at", patch.last_fired_at)
        .set_opt("kind", patch.kind)
        .set_maybe("prompt", normalized_prompt(patch.prompt))
        .set_opt("created_by", patch.created_by)
        .set_maybe("last_deferred_at", patch.last_deferred_at)
        .set_maybe("last_deferred_reason", patch.last_deferred_reason);
    sets.run(conn, "schedules", id)?;
    Ok(())
}

pub(crate) fn delete(conn: &Connection, id: &str) -> Result<(), StoreError> {
    conn.execute("DELETE FROM schedules WHERE id = ?1", [id])?;
    Ok(())
}

/// Enabled schedules due at `now_iso` (inclusive), soonest first.
pub(crate) fn list_due(conn: &Connection, now_iso: &str) -> Result<Vec<ScheduleRow>, StoreError> {
    query_all(conn, "SELECT * FROM schedules WHERE enabled = 1 AND next_fire_at <= ?1 ORDER BY next_fire_at", [now_iso], schedule)
}

/// Claims the slot `due_iso` of an enabled schedule: records the fire, moves the slot to `next_iso` and ends any deferral episode. `true` only when this
/// call made the claim; a schedule that was disabled, deleted or already moved on (another pass, an edit) since it was read is left alone and answers `false`.
pub(crate) fn claim_fire(conn: &Connection, id: &str, due_iso: &str, last_iso: &str, next_iso: &str) -> Result<bool, StoreError> {
    let changed = conn.execute(
        "UPDATE schedules SET last_fired_at = ?1, next_fire_at = ?2, last_deferred_at = NULL, last_deferred_reason = NULL
         WHERE id = ?3 AND enabled = 1 AND next_fire_at = ?4",
        params![last_iso, next_iso, id, due_iso],
    )?;
    Ok(changed == 1)
}

/// Records the start of a deferral episode, or a change of its reason. The caller writes it on a transition only, never once per tick.
pub(crate) fn mark_deferred(conn: &Connection, id: &str, at_iso: &str, reason: &str) -> Result<(), StoreError> {
    conn.execute("UPDATE schedules SET last_deferred_at = ?1, last_deferred_reason = ?2 WHERE id = ?3", params![at_iso, reason, id])?;
    Ok(())
}

impl Store {
    pub async fn schedule_insert(&self, row: ScheduleRow) -> Result<(), StoreError> {
        self.call(move |conn| insert(conn, &row)).await
    }

    pub async fn schedule_list(&self) -> Result<Vec<ScheduleRow>, StoreError> {
        self.call(list).await
    }

    pub async fn schedule_get(&self, id: String) -> Result<Option<ScheduleRow>, StoreError> {
        self.call(move |conn| get(conn, &id)).await
    }

    /// The agent and, when `schedule_id` names a schedule of that very agent, the schedule's `created_by`, read in ONE job so a rebind or a
    /// provenance reset cannot fall between the two reads. A schedule that is gone or belongs to another agent yields `None`.
    pub async fn agent_with_schedule_creator(
        &self,
        agent_id: String,
        schedule_id: String,
    ) -> Result<(Option<Agent>, Option<String>), StoreError> {
        self.call(move |conn| {
            let agent = crate::agents::get(conn, &agent_id)?;
            let creator = get(conn, &schedule_id)?.filter(|row| row.agent_id == agent_id).and_then(|row| row.created_by);
            Ok((agent, creator))
        })
        .await
    }

    pub async fn schedule_update(&self, id: String, patch: SchedulePatch) -> Result<(), StoreError> {
        self.call(move |conn| update(conn, &id, patch)).await
    }

    pub async fn schedule_delete(&self, id: String) -> Result<(), StoreError> {
        self.call(move |conn| delete(conn, &id)).await
    }

    pub async fn schedule_list_due(&self, now_iso: String) -> Result<Vec<ScheduleRow>, StoreError> {
        self.call(move |conn| list_due(conn, &now_iso)).await
    }

    pub async fn schedule_claim_fire(&self, id: String, due_iso: String, last_iso: String, next_iso: String) -> Result<bool, StoreError> {
        self.call(move |conn| claim_fire(conn, &id, &due_iso, &last_iso, &next_iso)).await
    }

    pub async fn schedule_mark_deferred(&self, id: String, at_iso: String, reason: String) -> Result<(), StoreError> {
        self.call(move |conn| mark_deferred(conn, &id, &at_iso, &reason)).await
    }
}

#[cfg(test)]
mod tests;
