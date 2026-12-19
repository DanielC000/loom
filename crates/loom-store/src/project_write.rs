//! The project row's writes: insert, the field patch, archive and restore, and what a repo change does to the pins and
//! the mainline baselines of the repos it touches.
//!
//! TS: `insertProject`, `updateProject`, `repoPathMaps`, `assertNoCommondirPinConflictsForRepoChange`,
//! `resetMainlineBaselinesForRepoChange`, `archiveProject`, `restoreProject` (db.ts 4271 to 4704, 5231 to 5240). The
//! project delete waits for the session cascade (`cascade.rs`, card 9fe8823e) and is not here yet.
//!
//! Every write that moves a repo is ONE transaction: the pin-conflict check, the row write, the pins and the baseline
//! reset see the same state, and a refusal writes nothing (decision 3a5c5d4a, rounds 5 and 6). The walk each pin needs is
//! supplied by the caller (see `commondir.rs`).

use std::convert::Infallible;

use loom_contract::project::Project;
use rusqlite::types::Value as Sql;
use rusqlite::{params_from_iter, Connection};
use serde_json::{json, Map, Value};

use crate::cascade::session_cascade;
use crate::commondir::{self, literal_repo_path_key, Walks};
use crate::config_read::ConfigReplace;
use crate::events::{append, NewEvent};
use crate::mainline::{self, scoped_key};
use crate::project_config_safe::{set_safe_within, SafeRefusal};
use crate::repo::{in_tx, query_all};
use crate::time::iso_now;
use crate::{meta, projects, Store, StoreError};

/// The outcome of a write that can be refused for a pin another project holds. A refusal wrote nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PinWrite {
    Done,
    PinConflict(String),
}

/// The fields an update may change. `None` leaves the stored value untouched. `vault_only` is only ever cleared by a
/// caller; it is write-once otherwise.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ProjectPatch {
    pub name: Option<String>,
    pub vault_path: Option<String>,
    pub repo_path: Option<String>,
    pub reference_repos: Option<Vec<String>>,
    pub no_gate_by_design: Option<bool>,
    pub deny_globs: Option<Vec<String>>,
    pub repos: Option<Vec<Value>>,
    pub vault_only: Option<bool>,
}

/// What an agent-facing edit changes about one project: the name, the vault path (never a repo, so no pin can move) and, when given, the whole
/// next config override.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ProjectEdit {
    pub name: Option<String>,
    pub vault_path: Option<String>,
    pub config: Option<Value>,
}

/// What [`Store::project_update_with_config`] did. `R` is the caller's own refusal.
#[derive(Debug, Clone, PartialEq)]
pub enum ProjectEdited<R> {
    NotFound,
    /// The config write is unacceptable (a masked read echoed back, a board left without a landing column): the text is the reply.
    Invalid(String),
    /// The stored config is not a JSON object; nothing was written.
    Corrupt,
    Refused(R),
    /// Written, as the row now reads.
    Written(Box<Project>),
}

type RepoMap = Vec<(String, String)>;

fn registry_entries(repos: &[Value]) -> impl Iterator<Item = (String, String)> + '_ {
    repos.iter().filter_map(|r| Some((r.get("key")?.as_str()?.to_string(), r.get("path")?.as_str()?.to_string())))
}

/// Insertion-ordered key to path; a repeated key replaces the value where it first appeared, as a JavaScript `Map` does.
fn repo_map(primary: &str, repos: &[Value]) -> RepoMap {
    let mut map: RepoMap = Vec::new();
    for (key, path) in std::iter::once(("primary".to_string(), primary.to_string())).chain(registry_entries(repos)) {
        match map.iter_mut().find(|(k, _)| *k == key) {
            Some(slot) => slot.1 = path,
            None => map.push((key, path)),
        }
    }
    map
}

fn lookup<'a>(map: &'a RepoMap, key: &str) -> Option<&'a str> {
    map.iter().find(|(k, _)| k == key).map(|(_, p)| p.as_str())
}

/// Whether `to` is a different place than `from`: comparing literal keys unless one of them has no text.
fn path_differs(from: &str, to: &str) -> bool {
    if from.is_empty() || to.is_empty() {
        from != to
    } else {
        literal_repo_path_key(from) != literal_repo_path_key(to)
    }
}

/// Whether the repo at `from` ends up somewhere else: removed (`to` is `None`) or at a different place.
fn moved(from: &str, to: Option<&str>) -> bool {
    to.is_none_or(|to| path_differs(from, to))
}

/// The repos a new project binds: the primary one, then each registry entry.
fn bind_repos(project: &Project) -> Vec<(String, String)> {
    std::iter::once(("primary".to_string(), project.repo_path.clone())).chain(registry_entries(&project.repos)).collect()
}

/// `checkCommondirPinConflicts` for a project about to be inserted: the refusal text an insert of it would give, or `None`. Writes nothing.
pub(crate) fn pin_preflight(conn: &Connection, project: &Project, walks: &Walks) -> Result<Option<String>, StoreError> {
    commondir::first_conflict(conn, &project.id, &bind_repos(project), walks)
}

/// Inserts the project and pins each of its repos, refusing the whole insert when another project holds a pin on one.
pub(crate) fn insert(conn: &Connection, project: &Project, walks: &Walks) -> Result<PinWrite, StoreError> {
    in_tx(conn, |tx| insert_in_tx(tx, project, walks))
}

/// `insert` for a caller that already holds the write transaction.
pub(crate) fn insert_in_tx(tx: &Connection, project: &Project, walks: &Walks) -> Result<PinWrite, StoreError> {
    let repos = bind_repos(project);
    if let Some(error) = commondir::first_conflict(tx, &project.id, &repos, walks)? {
        return Ok(PinWrite::PinConflict(error));
    }
    projects::insert_row(tx, project)?;
    for (repo_key, path) in &repos {
        commondir::pin(tx, &project.id, repo_key, path, "bind", None, walks)?;
    }
    Ok(PinWrite::Done)
}

fn patch_columns(patch: &ProjectPatch) -> Result<Vec<(&'static str, Sql)>, StoreError> {
    let text = |v: &Option<String>| v.clone().map(Sql::Text);
    let json = |v: Option<String>| v.map(Sql::Text);
    let flag = |v: Option<bool>| v.map(|b| Sql::Integer(i64::from(b)));
    let columns = [
        ("name", text(&patch.name)),
        ("vault_path", text(&patch.vault_path)),
        ("repo_path", text(&patch.repo_path)),
        ("reference_repos", json(patch.reference_repos.as_ref().map(serde_json::to_string).transpose()?)),
        ("no_gate_by_design", flag(patch.no_gate_by_design)),
        ("deny_globs", json(patch.deny_globs.as_ref().map(serde_json::to_string).transpose()?)),
        ("repos", json(patch.repos.as_ref().map(serde_json::to_string).transpose()?)),
        ("vault_only", flag(patch.vault_only)),
    ];
    Ok(columns.into_iter().filter_map(|(name, value)| value.map(|v| (name, v))).collect())
}

/// Applies `patch`. A change to a repo path or the registry first refuses on a pin conflict, then (in the same
/// transaction as the row write) pins new and rebound repos, releases the pins of removed or moved ones and resets the
/// mainline baselines of every repo that moved.
pub(crate) fn update(conn: &Connection, id: &str, patch: &ProjectPatch, walks: &Walks) -> Result<PinWrite, StoreError> {
    if patch_columns(patch)?.is_empty() {
        return Ok(PinWrite::Done);
    }
    in_tx(conn, |tx| update_in_tx(tx, id, patch, walks))
}

/// `update` for a caller that already holds the write transaction.
pub(crate) fn update_in_tx(tx: &Connection, id: &str, patch: &ProjectPatch, walks: &Walks) -> Result<PinWrite, StoreError> {
    let columns = patch_columns(patch)?;
    if columns.is_empty() {
        return Ok(PinWrite::Done);
    }
    let moves_repos = patch.repo_path.is_some() || patch.repos.is_some();
    let before = if moves_repos { projects::get(tx, id)? } else { None };
    let maps = before.as_ref().map(|b| {
        (
            repo_map(&b.repo_path, &b.repos),
            repo_map(patch.repo_path.as_deref().unwrap_or(&b.repo_path), patch.repos.as_deref().unwrap_or(&b.repos)),
        )
    });
    if let Some((old, new)) = &maps {
        let candidates: RepoMap =
            new.iter().filter(|(key, to)| lookup(old, key).is_none_or(|from| path_differs(from, to))).cloned().collect();
        if let Some(error) = commondir::first_conflict(tx, id, &candidates, walks)? {
            return Ok(PinWrite::PinConflict(error));
        }
    }
    let sets = columns.iter().map(|(name, _)| format!("{name} = ?")).collect::<Vec<_>>().join(", ");
    let params = columns.iter().map(|(_, v)| v.clone()).chain(std::iter::once(Sql::Text(id.to_string())));
    tx.execute(&format!("UPDATE projects SET {sets} WHERE id = ?"), params_from_iter(params))?;
    if let Some((old, new)) = &maps {
        reset_baselines_for_repo_change(tx, id, old, new, walks)?;
    }
    Ok(PinWrite::Done)
}

/// Pins new and rebound repos, then for every repo whose path moved or whose entry was removed: releases its old pin and
/// clears every mainline baseline kept for the old repo, with one event when a watermark or an alert existed.
fn reset_baselines_for_repo_change(conn: &Connection, id: &str, old: &RepoMap, new: &RepoMap, walks: &Walks) -> Result<(), StoreError> {
    for (repo_key, to) in new {
        match lookup(old, repo_key) {
            None => commondir::pin(conn, id, repo_key, to, "bind", None, walks)?,
            Some(from) if moved(from, Some(to)) => commondir::pin(conn, id, repo_key, to, "rebind", None, walks)?,
            Some(_) => false,
        };
    }
    for (repo_key, from) in old {
        let to = lookup(new, repo_key);
        if !moved(from, to) {
            continue;
        }
        commondir::unpin_if_owned(conn, id, repo_key, from, false)?;
        if to.is_none() {
            meta::delete(conn, &commondir::index_key(id, repo_key))?;
        }
        for table in ["mainline_landed_commits", "batch_landed_worker_tips"] {
            conn.execute(&format!("DELETE FROM {table} WHERE project_id = ? AND repo_key = ?"), [id, repo_key])?;
        }
        meta::delete(conn, &scoped_key(mainline::GONE_BOUNDARY_PREFIX, id, repo_key))?;
        meta::delete(conn, &scoped_key(mainline::FINALIZE_SKIP_PREFIX, id, repo_key))?;
        let found = mainline::read_state(conn, id, repo_key)?;
        if !found.had_anything {
            continue;
        }
        mainline::delete_state(conn, id, repo_key)?;
        mainline::delete_branch_trust(conn, id, repo_key)?;
        let what =
            if to.is_none() { "repo registry entry removed: mainline baseline reset" } else { "repo rebound: mainline baseline reset" };
        let unread = found.unread.as_ref();
        let mut detail = Map::new();
        detail.insert("projectId".into(), json!(id));
        detail.insert("repoKey".into(), json!(repo_key));
        detail.insert("source".into(), json!("rebind"));
        detail.insert("severity".into(), json!(if unread.is_some() { "high" } else { "low" }));
        detail.insert("reset".into(), json!(true));
        detail.insert("fromPath".into(), json!(from));
        detail.insert("toPath".into(), json!(to));
        detail.insert(
            "reason".into(),
            json!(if unread.is_some() {
                format!("{what}; an unread mainline alert for the old repo was discarded by the rebind")
            } else {
                what.to_string()
            }),
        );
        if let Some(alert) = unread {
            detail.insert("discardedAlert".into(), mainline::discarded_alert(alert));
        }
        append(
            conn,
            &NewEvent { manager_session_id: "", kind: "mainline_moved_outside_loom", detail: Value::Object(detail), ..Default::default() },
        )?;
    }
    Ok(())
}

/// What a project delete removed that the caller must act on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectDeleted {
    pub session_ids: Vec<String>,
    pub questions_changed: bool,
}

/// Deletes the project and everything under it in ONE transaction: its sessions with their children and events, its
/// agents' standing configs, runs, keys, tasks, ledgers, every mainline key family and its commondir pins (a pin it owned
/// goes to another project still registered at the path, else is deleted). A row that still references the project
/// fails the foreign key and rolls everything back. Rows only; the caller stops the fleet first and drops the
/// sessions' transcript snapshots.
pub(crate) fn delete(conn: &Connection, id: &str) -> Result<ProjectDeleted, StoreError> {
    in_tx(conn, |tx| {
        let ids = |sql: &str| query_all(tx, sql, [id], |r| r.get::<_, String>(0));
        let (session_ids, agent_ids) =
            (ids("SELECT id FROM sessions WHERE project_id = ?")?, ids("SELECT id FROM agents WHERE project_id = ?")?);
        let mut questions_changed = false;
        for sid in &session_ids {
            questions_changed |= session_cascade(tx, sid)?;
            tx.execute("DELETE FROM orchestration_events WHERE manager_session_id = ?1 OR worker_session_id = ?1", [sid])?;
        }
        for aid in &agent_ids {
            for sql in [
                "DELETE FROM schedules WHERE agent_id = ?",
                "DELETE FROM webhook_deliveries WHERE endpoint_id IN (SELECT id FROM webhook_endpoints WHERE agent_id = ?)",
                "DELETE FROM webhook_endpoints WHERE agent_id = ?",
                "DELETE FROM poll_jobs WHERE agent_id = ?",
                "DELETE FROM event_triggers WHERE agent_id = ?",
            ] {
                tx.execute(sql, [aid])?;
            }
        }
        for sql in [
            "DELETE FROM event_triggers WHERE project_id = ?1",
            "DELETE FROM connections WHERE project_id = ?1 AND id NOT IN (SELECT connection_id FROM poll_jobs)",
            "DELETE FROM project_config_history WHERE project_id = ?1",
            "DELETE FROM project_memory_history WHERE project_id = ?1",
            "DELETE FROM project_memory WHERE project_id = ?1",
            "DELETE FROM project_links WHERE project_a_id = ?1 OR project_b_id = ?1",
        ] {
            tx.execute(sql, [id])?;
        }
        questions_changed |= tx.execute("DELETE FROM questions WHERE project_id = ?", [id])? > 0;
        for sql in [
            "DELETE FROM card_policy_matches WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?1)",
            "DELETE FROM card_policy_waivers WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?1)",
            "DELETE FROM card_policy_matches_v2 WHERE project_id = ?1",
            "DELETE FROM card_policy_waivers_v2 WHERE project_id = ?1",
            "DELETE FROM session_usage_samples WHERE project_id = ?1",
            "DELETE FROM companion_capability_grants WHERE project_id = ?1",
            "DELETE FROM run_events WHERE project_id = ?1",
            "DELETE FROM runs WHERE project_id = ?1",
            "DELETE FROM api_keys WHERE project_id = ?1",
            "DELETE FROM tasks WHERE project_id = ?1",
            "DELETE FROM task_relations WHERE project_id = ?1",
            "DELETE FROM pending_gate_ops WHERE project_id = ?1",
            "DELETE FROM project_merge_gate_state WHERE project_id = ?1",
            "DELETE FROM mainline_landed_commits WHERE project_id = ?1",
            "DELETE FROM batch_landed_worker_tips WHERE project_id = ?1",
        ] {
            tx.execute(sql, [id])?;
        }
        for prefix in mainline::KEY_FAMILIES {
            meta::delete_prefix(tx, &format!("{prefix}{id}:"))?;
        }
        let index_prefix = commondir::index_key(id, "");
        for (key, path) in meta::list_by_prefix(tx, &index_prefix)? {
            commondir::unpin_if_owned(tx, id, &key[index_prefix.len()..], &path, true)?;
            meta::delete(tx, &key)?;
        }
        for sql in [
            "DELETE FROM delivered_credentials WHERE project_id = ?1",
            "DELETE FROM sessions WHERE project_id = ?1",
            "DELETE FROM agents WHERE project_id = ?1",
            "DELETE FROM projects WHERE id = ?1",
        ] {
            tx.execute(sql, [id])?;
        }
        Ok(ProjectDeleted { session_ids, questions_changed })
    })
}

pub(crate) fn set_archived(conn: &Connection, id: &str, archived: bool) -> Result<(), StoreError> {
    let at = archived.then(iso_now);
    conn.execute("UPDATE projects SET archived_at = ? WHERE id = ?", rusqlite::params![at, id])?;
    Ok(())
}

impl Store {
    /// Inserts the project and pins its repos from `walks`. A pin another project holds refuses the whole insert.
    pub async fn project_insert(&self, project: Project, walks: Walks) -> Result<PinWrite, StoreError> {
        self.call(move |conn| insert(conn, &project, &walks)).await
    }

    /// Whether inserting `project` would be refused on a commondir pin, and why; the check runs before anything is created on disk, and
    /// `project_insert` repeats it as the backstop against a pin that appears in between.
    pub async fn project_pin_preflight(&self, project: Project, walks: Walks) -> Result<Option<String>, StoreError> {
        self.call(move |conn| pin_preflight(conn, &project, &walks)).await
    }

    pub async fn project_update(&self, id: String, patch: ProjectPatch, walks: Walks) -> Result<PinWrite, StoreError> {
        self.call(move |conn| update(conn, &id, &patch, &walks)).await
    }

    /// Reads the project, lets `decide` judge the row it read and build the edit, then writes the config (through the safe writer) and the name and
    /// vault fields in ONE transaction: either both land or neither does, and `decide` sees exactly the row it changes. `decide` must not call back
    /// into the `Store`.
    pub async fn project_update_with_config<R: Send + 'static>(
        &self,
        id: String,
        actor: String,
        decide: impl FnOnce(&Project) -> Result<ProjectEdit, R> + Send + 'static,
    ) -> Result<ProjectEdited<R>, StoreError> {
        self.call(move |conn| {
            in_tx(conn, |tx| {
                let Some(fresh) = projects::get(tx, &id)? else { return Ok(ProjectEdited::NotFound) };
                let edit = match decide(&fresh) {
                    Ok(edit) => edit,
                    Err(refusal) => return Ok(ProjectEdited::Refused(refusal)),
                };
                let patch = ProjectPatch { name: edit.name, vault_path: edit.vault_path, ..ProjectPatch::default() };
                if let Some(next) = edit.config {
                    let written = set_safe_within(
                        tx,
                        &id,
                        &actor,
                        move |_, _| Ok::<_, Infallible>((next, ())),
                        |tx, _, _, ()| update_in_tx(tx, &id, &patch, &Walks::new()).map(drop),
                    )?;
                    match written {
                        ConfigReplace::Replaced { .. } => {}
                        ConfigReplace::NotFound => return Ok(ProjectEdited::NotFound),
                        ConfigReplace::Corrupt => return Ok(ProjectEdited::Corrupt),
                        ConfigReplace::Refused(SafeRefusal::Invalid(text)) => return Ok(ProjectEdited::Invalid(text)),
                        ConfigReplace::Refused(SafeRefusal::Caller(never)) => match never {},
                    }
                } else {
                    update_in_tx(tx, &id, &patch, &Walks::new())?;
                }
                Ok(projects::get(tx, &id)?.map_or(ProjectEdited::NotFound, |row| ProjectEdited::Written(Box::new(row))))
            })
        })
        .await
    }

    /// Whether the project owns any question row: a rename then changes what the inbox shows.
    pub async fn project_has_questions(&self, id: String) -> Result<bool, StoreError> {
        self.call(move |conn| {
            Ok(conn.query_row("SELECT EXISTS(SELECT 1 FROM questions WHERE project_id = ?)", [&id], |r| r.get::<_, bool>(0))?)
        })
        .await
    }

    pub async fn project_delete(&self, id: String) -> Result<ProjectDeleted, StoreError> {
        self.call(move |conn| delete(conn, &id)).await
    }

    pub async fn project_archive(&self, id: String) -> Result<(), StoreError> {
        self.call(move |conn| set_archived(conn, &id, true)).await
    }

    pub async fn project_restore(&self, id: String) -> Result<(), StoreError> {
        self.call(move |conn| set_archived(conn, &id, false)).await
    }

    /// The first pin conflict among `candidates` ((repoKey, path) pairs), as its refusal text. For a caller that has a
    /// host-mutating step to run before its write and must refuse before it.
    pub async fn commondir_pin_conflict(
        &self,
        project_id: String,
        candidates: Vec<(String, String)>,
        walks: Walks,
    ) -> Result<Option<String>, StoreError> {
        self.call(move |conn| commondir::first_conflict(conn, &project_id, &candidates, &walks)).await
    }

    pub async fn commondir_pin(&self, path: String) -> Result<Option<commondir::CommondirPin>, StoreError> {
        self.call(move |conn| commondir::get_pin(conn, &path)).await
    }

    pub async fn commondir_repin(
        &self,
        project_id: String,
        repo_key: String,
        path: String,
        expected_toplevel: String,
        walks: Walks,
    ) -> Result<commondir::Repin, StoreError> {
        self.call(move |conn| commondir::repin(conn, &project_id, &repo_key, &path, &expected_toplevel, &walks)).await
    }

    pub async fn commondir_backfill(&self, walks: Walks) -> Result<Vec<commondir::BackfilledPin>, StoreError> {
        self.call(move |conn| commondir::backfill(conn, &walks)).await
    }

    pub async fn registered_repo_paths(&self) -> Result<Vec<String>, StoreError> {
        self.call(commondir::registered_repo_paths).await
    }
}

#[cfg(test)]
mod tests;
