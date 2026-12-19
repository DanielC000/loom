//! The project row: the reads, the reserved-home lookups and the config replace.
//!
//! TS: `listProjects`, `listAllProjects`, `listArchivedProjects`, `getProject`, the reserved-project lookups, `setProjectConfig` and
//! `setProjectConfigSafe`'s write-and-record sequence (db.ts 4152 to 4270, 5041; tasks/columns.ts 373 to 412). The writes
//! that move a repo (insert, update, archive, restore) are in `project_write.rs`; the pins are in `commondir.rs`.
//!
//! `Project::config` is the stored blob, parsed leniently (an unparseable one reads as `{}`) and meant for DISPLAY. A
//! writer starts from `project_config_override(id).raw` and `project_config_replace` refuses a corrupt row, so a bad
//! blob can never be silently reset by a write that built on the empty read.

use loom_contract::config::ProjectConfigOverride;
use loom_contract::project::{Project, DEFAULT_DENY_GLOBS};
use rusqlite::{Connection, OptionalExtension, Row, Transaction};
use serde_json::Value;

use crate::config_history::Scope;
use crate::config_read::{read_config, replace_within, Before, ConfigRead, ConfigReplace, Slot};
use crate::repo::{json_column, query_all};
use crate::{Store, StoreError};

fn project(r: &Row<'_>) -> rusqlite::Result<Project> {
    let flag = |col: &str| -> rusqlite::Result<bool> { Ok(r.get::<_, i64>(col)? == 1) };
    Ok(Project {
        id: r.get("id")?,
        name: r.get("name")?,
        repo_path: r.get("repo_path")?,
        vault_path: r.get("vault_path")?,
        config: Some(json_column::<Value>(r.get("config_json")?, || Value::Null))
            .filter(Value::is_object)
            .unwrap_or_else(|| Value::Object(Default::default())),
        created_at: r.get("created_at")?,
        archived_at: r.get("archived_at")?,
        reserved: flag("reserved")?,
        reference_repos: json_column(r.get("reference_repos")?, Vec::new),
        no_gate_by_design: flag("no_gate_by_design")?,
        deny_globs: json_column(r.get("deny_globs")?, || DEFAULT_DENY_GLOBS.map(String::from).to_vec()),
        repos: json_column(r.get("repos")?, Vec::new),
        vault_only: flag("vault_only")?,
    })
}

fn list(conn: &Connection, filter: &str, order: &str) -> Result<Vec<Project>, StoreError> {
    query_all(conn, &format!("SELECT * FROM projects WHERE {filter} ORDER BY {order}"), [], project)
}

/// The project picker: live and not reserved.
pub(crate) fn list_picker(conn: &Connection) -> Result<Vec<Project>, StoreError> {
    list(conn, "archived_at IS NULL AND reserved = 0", "name")
}

/// Every live project, reserved ones included, for admin surfaces.
pub(crate) fn list_all(conn: &Connection) -> Result<Vec<Project>, StoreError> {
    list(conn, "archived_at IS NULL", "name")
}

/// Every project, archived and reserved included (decision c1161989: `getProject` never excluded either, so the bulk form
/// boot reconcile uses in its place must not).
pub(crate) fn list_including_archived(conn: &Connection) -> Result<Vec<Project>, StoreError> {
    list(conn, "1 = 1", "name")
}

/// Soft-archived projects, newest archived first; never a reserved one.
pub(crate) fn list_archived(conn: &Connection) -> Result<Vec<Project>, StoreError> {
    list(conn, "archived_at IS NOT NULL AND reserved = 0", "archived_at DESC")
}

/// The project row as `project_get` reads it, for a closure that already holds the connection or transaction.
pub fn get(conn: &Connection, id: &str) -> Result<Option<Project>, StoreError> {
    Ok(conn.query_row("SELECT * FROM projects WHERE id = ?", [id], project).optional()?)
}

/// A reserved (system) project of this exact name that is not archived.
pub(crate) fn reserved_by_name(conn: &Connection, name: &str) -> Result<Option<Project>, StoreError> {
    Ok(conn.query_row("SELECT * FROM projects WHERE reserved = 1 AND name = ? AND archived_at IS NULL", [name], project).optional()?)
}

/// The archive-agnostic twin of [`reserved_by_name`], preferring a live row over an archived one.
pub(crate) fn reserved_by_name_including_archived(conn: &Connection, name: &str) -> Result<Option<Project>, StoreError> {
    Ok(conn
        .query_row(
            "SELECT * FROM projects WHERE reserved = 1 AND name = ? ORDER BY (archived_at IS NULL) DESC, created_at DESC LIMIT 1",
            [name],
            project,
        )
        .optional()?)
}

/// Whether any reserved project exists, live or archived, whatever its name.
pub(crate) fn has_reserved(conn: &Connection, name: Option<&str>) -> Result<bool, StoreError> {
    let found = match name {
        Some(name) => conn.query_row("SELECT 1 FROM projects WHERE reserved = 1 AND name = ? LIMIT 1", [name], |_| Ok(())).optional()?,
        None => conn.query_row("SELECT 1 FROM projects WHERE reserved = 1 LIMIT 1", [], |_| Ok(())).optional()?,
    };
    Ok(found.is_some())
}

/// Sessions that are running or starting: the guard the archive, delete and purge routes check ("stop the fleet first", 0368c784).
pub(crate) fn live_session_count(conn: &Connection, id: &str) -> Result<i64, StoreError> {
    Ok(conn.query_row("SELECT COUNT(*) FROM sessions WHERE project_id = ? AND process_state IN ('live', 'starting')", [id], |r| r.get(0))?)
}

pub(crate) fn insert_row(conn: &Connection, p: &Project) -> Result<(), StoreError> {
    conn.execute(
        "INSERT INTO projects (id, name, repo_path, vault_path, config_json, created_at, archived_at, reserved, reference_repos, no_gate_by_design, deny_globs, repos, vault_only)
         VALUES (@id, @name, @repo_path, @vault_path, @config, @created_at, @archived_at, @reserved, @reference_repos, @no_gate, @deny_globs, @repos, @vault_only)",
        rusqlite::named_params! {
            "@id": p.id, "@name": p.name, "@repo_path": p.repo_path, "@vault_path": p.vault_path,
            "@config": serde_json::to_string(&p.config)?, "@created_at": p.created_at, "@archived_at": p.archived_at,
            "@reserved": p.reserved, "@reference_repos": serde_json::to_string(&p.reference_repos)?,
            "@no_gate": p.no_gate_by_design, "@deny_globs": serde_json::to_string(&p.deny_globs)?,
            "@repos": serde_json::to_string(&p.repos)?, "@vault_only": p.vault_only,
        },
    )?;
    Ok(())
}

/// A bare name change of one row, with none of the pin or config work of the route's update (`db.updateProject(id, { name })`).
pub(crate) fn rename_row(conn: &Connection, id: &str, name: &str) -> Result<(), StoreError> {
    conn.execute("UPDATE projects SET name = ? WHERE id = ?", [name, id])?;
    Ok(())
}

#[cfg(test)]
pub(crate) fn replace_config<R, P, Q>(
    conn: &Connection,
    id: &str,
    actor: &str,
    f: impl FnOnce(&Transaction<'_>, &Before) -> Result<(Value, P), R>,
    post: impl FnOnce(&Transaction<'_>, &Before, &Value, P) -> Result<Q, StoreError>,
) -> Result<ConfigReplace<R, Q>, StoreError> {
    crate::repo::in_tx(conn, |tx| replace_config_within(tx, id, actor, f, post))
}

/// `replace_config` for a caller that already holds the write transaction.
pub(crate) fn replace_config_within<R, P, Q>(
    tx: &Transaction<'_>,
    id: &str,
    actor: &str,
    f: impl FnOnce(&Transaction<'_>, &Before) -> Result<(Value, P), R>,
    post: impl FnOnce(&Transaction<'_>, &Before, &Value, P) -> Result<Q, StoreError>,
) -> Result<ConfigReplace<R, Q>, StoreError> {
    let slot = Slot {
        scope: Scope::Project(id),
        load: &|tx| Ok(tx.query_row("SELECT config_json FROM projects WHERE id = ?", [id], |r| r.get::<_, String>(0)).optional()?),
        store: &|tx, json| {
            tx.execute("UPDATE projects SET config_json = ? WHERE id = ?", [json, id])?;
            Ok(())
        },
        absent_is_empty: false,
        strip: |blob| blob,
    };
    replace_within(tx, &slot, actor, f, post)
}

pub(crate) fn config_override(conn: &Connection, id: &str) -> Result<Option<ConfigRead<ProjectConfigOverride>>, StoreError> {
    let stored = conn.query_row("SELECT config_json FROM projects WHERE id = ?", [id], |r| r.get::<_, String>(0)).optional()?;
    Ok(stored.map(|text| read_config(Some(text), &format!("project {id}"))))
}

impl Store {
    pub async fn projects_list(&self) -> Result<Vec<Project>, StoreError> {
        self.call(list_picker).await
    }

    pub async fn projects_list_including_archived(&self) -> Result<Vec<Project>, StoreError> {
        self.call(list_including_archived).await
    }

    pub async fn projects_list_all(&self) -> Result<Vec<Project>, StoreError> {
        self.call(list_all).await
    }

    pub async fn projects_list_archived(&self) -> Result<Vec<Project>, StoreError> {
        self.call(list_archived).await
    }

    /// Live projects by name, then archived ones newest first, read in ONE closure so a restore between the two reads cannot drop a
    /// project from both (the order `db.ts` `listForeignRepoPaths` iterates).
    pub async fn projects_list_live_then_archived(&self) -> Result<Vec<Project>, StoreError> {
        self.call(|conn| Ok(list_all(conn)?.into_iter().chain(list_archived(conn)?).collect())).await
    }

    pub async fn project_reserved_by_name(&self, name: String) -> Result<Option<Project>, StoreError> {
        self.call(move |conn| reserved_by_name(conn, &name)).await
    }

    pub async fn project_reserved_by_name_including_archived(&self, name: String) -> Result<Option<Project>, StoreError> {
        self.call(move |conn| reserved_by_name_including_archived(conn, &name)).await
    }

    /// Whether any reserved project exists (any name when `name` is `None`), live or archived.
    pub async fn project_has_reserved(&self, name: Option<String>) -> Result<bool, StoreError> {
        self.call(move |conn| has_reserved(conn, name.as_deref())).await
    }

    pub async fn project_live_session_count(&self, id: String) -> Result<i64, StoreError> {
        self.call(move |conn| live_session_count(conn, &id)).await
    }

    pub async fn project_get(&self, id: String) -> Result<Option<Project>, StoreError> {
        self.call(move |conn| get(conn, &id)).await
    }

    /// Replaces the stored override with what `f` returns and records the change, as ONE transaction: `f` runs inside it,
    /// on the stored config as it is at that moment (`Before::config`, untyped, so a field this build cannot type
    /// survives a merge), with the transaction for its own reads. A corrupt stored blob is refused, not reset; `f`'s
    /// `Err` is returned as `ConfigReplace::Refused` with nothing written. `f` must not call back into the `Store`: the
    /// one DB thread is the one running it.
    #[cfg(test)]
    pub(crate) async fn project_config_replace<R: Send + 'static>(
        &self,
        id: String,
        actor: String,
        f: impl FnOnce(&Transaction<'_>, &Before) -> Result<Value, R> + Send + 'static,
    ) -> Result<ConfigReplace<R>, StoreError> {
        self.project_config_replace_then(id, actor, move |tx, before| f(tx, before).map(|next| (next, ())), |_, _, _, ()| Ok(())).await
    }

    /// As `project_config_replace`, plus `post` runs in the same transaction right after the write and before the config
    /// is re-read for the history row (so what it changes in the config is recorded as the after). It sees the old
    /// config and the payload `f` computed: the board-layout re-key TS runs needs the old and new column keys.
    #[cfg(test)]
    pub(crate) async fn project_config_replace_then<R: Send + 'static, P: Send + 'static, Q: Send + 'static>(
        &self,
        id: String,
        actor: String,
        f: impl FnOnce(&Transaction<'_>, &Before) -> Result<(Value, P), R> + Send + 'static,
        post: impl FnOnce(&Transaction<'_>, &Before, &Value, P) -> Result<Q, StoreError> + Send + 'static,
    ) -> Result<ConfigReplace<R, Q>, StoreError> {
        self.call(move |conn| replace_config(conn, &id, &actor, f, post)).await
    }

    /// The project's stored override read field by field, as `platform_config_override` does; `None` for an unknown project.
    pub async fn project_config_override(&self, id: String) -> Result<Option<ConfigRead<ProjectConfigOverride>>, StoreError> {
        self.call(move |conn| config_override(conn, &id)).await
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::testing::{booted, mem};
    use crate::Walks;

    fn sample(id: &str, name: &str) -> Project {
        Project {
            id: id.into(),
            name: name.into(),
            repo_path: "/r".into(),
            vault_path: "/v".into(),
            config: json!({"pty": {"cols": 99}}),
            created_at: "2026-01-01T00:00:00.000Z".into(),
            archived_at: None,
            reserved: false,
            reference_repos: vec!["/ref".into()],
            no_gate_by_design: true,
            deny_globs: vec!["a/**".into()],
            repos: vec![json!({"key": "web", "path": "/w"})],
            vault_only: false,
        }
    }

    #[test]
    fn an_inserted_project_reads_back_whole() {
        let conn = mem();
        insert_row(&conn, &sample("p1", "one")).unwrap();
        assert_eq!(get(&conn, "p1").unwrap(), Some(sample("p1", "one")));
        assert_eq!(get(&conn, "nope").unwrap(), None);
    }

    #[test]
    fn the_lists_split_picker_admin_and_archived() {
        let conn = mem();
        insert_row(&conn, &sample("p-b", "b")).unwrap();
        insert_row(&conn, &sample("p-a", "a")).unwrap();
        insert_row(&conn, &Project { reserved: true, ..sample("home", "Platform") }).unwrap();
        insert_row(&conn, &Project { archived_at: Some("2026-02-01T00:00:00.000Z".into()), ..sample("old", "old") }).unwrap();
        insert_row(&conn, &Project { archived_at: Some("2026-03-01T00:00:00.000Z".into()), ..sample("older", "older") }).unwrap();
        let ids = |v: Vec<Project>| v.into_iter().map(|p| p.id).collect::<Vec<_>>();
        assert_eq!(ids(list_picker(&conn).unwrap()), ["p-a", "p-b"]);
        assert_eq!(ids(list_all(&conn).unwrap()), ["home", "p-a", "p-b"]);
        assert_eq!(ids(list_archived(&conn).unwrap()), ["older", "old"]);
        assert_eq!(
            ids(list_including_archived(&conn).unwrap()),
            ["home", "p-a", "p-b", "old", "older"],
            "every project, archived and reserved too, by name"
        );
    }

    #[test]
    fn malformed_json_columns_degrade_to_their_defaults() {
        let conn = mem();
        insert_row(&conn, &sample("p1", "one")).unwrap();
        conn.execute("UPDATE projects SET config_json = 'not json', reference_repos = '{', deny_globs = '', repos = 'x'", []).unwrap();
        let p = get(&conn, "p1").unwrap().unwrap();
        assert_eq!((p.config, p.reference_repos, p.deny_globs, p.repos), (json!({}), vec![], vec!["mockups/**".to_owned()], vec![]));
    }

    fn replace(conn: &Connection, id: &str, next: Value) -> ConfigReplace<()> {
        replace_config(conn, id, "human", |_, _| Ok((next, ())), |_, _, _, ()| Ok(())).unwrap()
    }

    #[test]
    fn a_replace_writes_and_records_what_changed_in_one_step() {
        let conn = mem();
        insert_row(&conn, &Project { config: json!({"docLint": true, "pty": {"cols": 90}}), ..sample("p1", "one") }).unwrap();
        let out = replace(&conn, "p1", json!({"docLint": false, "pty": {"cols": 90}}));
        assert_eq!(
            out,
            ConfigReplace::Replaced {
                before: json!({"docLint": true, "pty": {"cols": 90}}),
                after: json!({"docLint": false, "pty": {"cols": 90}}),
                out: ()
            }
        );
        assert_eq!(get(&conn, "p1").unwrap().unwrap().config, json!({"docLint": false, "pty": {"cols": 90}}));
        let history = crate::config_history::list(&conn, Scope::Project("p1"), 10).unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!((history[0].changed_keys.clone(), history[0].actor.as_str()), (vec!["docLint".to_owned()], "human"));
        replace(&conn, "p1", json!({"docLint": false, "pty": {"cols": 90}}));
        assert_eq!(crate::config_history::list(&conn, Scope::Project("p1"), 10).unwrap().len(), 1);
        assert_eq!(replace(&conn, "nope", json!({})), ConfigReplace::NotFound);
    }

    /// Review M2: a corrupt stored blob reads as empty for display, and a replace over it is refused rather than
    /// silently resetting every field.
    #[test]
    fn a_replace_over_a_corrupt_blob_is_refused_and_writes_nothing() {
        let conn = mem();
        insert_row(&conn, &sample("p1", "one")).unwrap();
        for corrupt in ["not json", "[1]", "\"x\"", "null"] {
            conn.execute("UPDATE projects SET config_json = ?", [corrupt]).unwrap();
            assert_eq!(replace(&conn, "p1", json!({"docLint": true})), ConfigReplace::Corrupt, "{corrupt}");
            let stored: String = conn.query_row("SELECT config_json FROM projects", [], |r| r.get(0)).unwrap();
            assert_eq!(stored, corrupt);
        }
        assert!(crate::config_history::list(&conn, Scope::Project("p1"), 10).unwrap().is_empty());
        assert_eq!(get(&conn, "p1").unwrap().unwrap().config, json!({}));
    }

    /// Review M2, write-back: replacing one field from the stored raw blob keeps a wrong-typed field this build cannot read.
    #[test]
    fn a_starting_session_counts_as_live_and_an_exited_one_does_not() {
        let conn = mem();
        crate::testing::insert_project(&conn, "p");
        crate::testing::insert_agent_row(&conn, "p", "a");
        for (id, state) in [("s1", "live"), ("s2", "starting"), ("s3", "exited")] {
            crate::testing::insert_session_row(&conn, "p", "a", id);
            conn.execute("UPDATE sessions SET process_state = ? WHERE id = ?", [state, id]).unwrap();
        }
        assert_eq!(live_session_count(&conn, "p").unwrap(), 2);
        assert_eq!(live_session_count(&conn, "other").unwrap(), 0);
    }

    #[tokio::test]
    async fn replacing_one_field_keeps_a_wrong_typed_field_it_cannot_read() {
        let (store, _home) = booted("project-writeback").await;
        store
            .project_insert(Project { config: json!({"pty": {"cols": "80"}, "docLint": true}), ..sample("p1", "one") }, Walks::new())
            .await
            .unwrap();
        let read = store.project_config_override("p1".into()).await.unwrap().unwrap();
        assert_eq!(read.bad_keys, ["pty.cols"]);
        store
            .project_config_replace("p1".into(), "human".into(), |_, before| {
                let mut next = before.config.clone();
                next["docLint"] = json!(false);
                Ok::<_, ()>(next)
            })
            .await
            .unwrap();
        let after = store.project_get("p1".into()).await.unwrap().unwrap();
        assert_eq!(after.config, json!({"pty": {"cols": "80"}, "docLint": false}));
        let history = store.project_config_history("p1".into(), 10).await.unwrap();
        assert_eq!(history[0].changed_keys, ["docLint"]);
    }

    /// A failing `post` (the board re-key's orphan assertion) takes the config write and its history row with it.
    #[tokio::test]
    async fn an_error_from_post_rolls_back_the_config_write_and_the_history_row() {
        let (store, _home) = booted("project-post-rollback").await;
        store.project_insert(sample("p1", "one"), Walks::new()).await.unwrap();
        let failed = store
            .project_config_replace_then(
                "p1".into(),
                "human".into(),
                |_, _| Ok::<_, ()>((json!({"docLint": true}), ())),
                |tx, _, _, ()| {
                    let written: String = tx.query_row("SELECT config_json FROM projects WHERE id = 'p1'", [], |r| r.get(0))?;
                    assert_eq!(written, r#"{"docLint":true}"#, "the write is in place before post runs");
                    Err::<(), _>(StoreError::Invariant("post refused"))
                },
            )
            .await;
        assert!(matches!(failed, Err(StoreError::Invariant("post refused"))));
        assert_eq!(store.project_get("p1".into()).await.unwrap().unwrap().config, json!({"pty": {"cols": 99}}));
        assert!(store.project_config_history("p1".into(), 10).await.unwrap().is_empty());
    }

    /// Review M1, atomicity: concurrent replaces each record the value the previous one left, never a stale before.
    #[tokio::test]
    async fn concurrent_replaces_record_a_consistent_chain() {
        let (store, _home) = booted("project-replace-race").await;
        store.project_insert(sample("p1", "one"), Walks::new()).await.unwrap();
        store.project_config_replace("p1".into(), "setup".into(), |_, _| Ok::<_, ()>(json!({"n": -1}))).await.unwrap();
        let outcomes = crate::testing::race(12, |i| {
            let s = store.clone();
            async move { s.project_config_replace("p1".into(), format!("a{i}"), move |_, _| Ok::<_, ()>(json!({"n": i}))).await.unwrap() }
        })
        .await;
        assert!(outcomes.iter().all(|o| matches!(o, ConfigReplace::Replaced { .. })));
        let mut history = store.project_config_history("p1".into(), 100).await.unwrap();
        history.reverse();
        assert_eq!(history.len(), 13);
        for pair in history.windows(2) {
            assert_eq!(pair[1].prior, pair[0].next, "a record built on a stale before");
        }
        let last = history.last().map(|h| h.next.clone()).unwrap();
        assert_eq!(store.project_get("p1".into()).await.unwrap().unwrap().config["n"], last["n"]);
    }

    /// Triage note on card 50d631bd: a wrong-typed stored field neither breaks the read nor resets the others, and the
    /// raw blob a writer starts from still carries it.
    #[tokio::test]
    async fn a_wrong_typed_stored_config_field_is_named_and_survives_a_round_trip() {
        let (store, _home) = booted("project-lenient").await;
        store
            .project_insert(
                Project { config: json!({"pty": {"cols": "80", "rows": 30}, "docLint": 1, "memory": {"topK": 2}}), ..sample("p1", "one") },
                Walks::new(),
            )
            .await
            .unwrap();
        let r = store.project_config_override("p1".into()).await.unwrap().unwrap();
        let mut bad = r.bad_keys.clone();
        bad.sort();
        assert_eq!(bad, ["docLint", "pty.cols"]);
        assert_eq!(r.typed.pty.and_then(|p| p.rows).map(|n| n.0), Some(30.0));
        assert_eq!(r.typed.memory.and_then(|m| m.top_k).map(|n| n.0), Some(2.0));
        let project = store.project_get("p1".into()).await.unwrap().unwrap();
        assert_eq!(project.config["pty"]["cols"], "80");
        assert!(store.project_config_override("nope".into()).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn a_duplicate_insert_has_exactly_one_winner() {
        let (store, _home) = booted("project-dup").await;
        let results = crate::testing::race(8, |i| {
            let s = store.clone();
            async move { s.project_insert(sample("same", &format!("n{i}")), Walks::new()).await.is_ok() }
        })
        .await;
        assert_eq!(results.iter().filter(|ok| **ok).count(), 1);
    }

    /// Review M1: two callers each merge one key. Merged inside the closure both survive; merged from a read made before
    /// the transaction (the split shape) one is lost and the history records a reversion.
    #[tokio::test]
    async fn two_concurrent_merges_both_survive_and_a_split_read_loses_one() {
        let (store, _home) = booted("project-lost-update").await;
        store.project_insert(Project { config: json!({"memory": {"topK": 1}}), ..sample("p1", "one") }, Walks::new()).await.unwrap();
        let merge = |key: &'static str, value: Value| {
            let s = store.clone();
            async move {
                s.project_config_replace("p1".into(), key.into(), move |_, before| {
                    let mut next = before.config.clone();
                    next[key] = value;
                    Ok::<_, ()>(next)
                })
                .await
                .unwrap()
            }
        };
        crate::testing::race(2, |i| if i == 0 { merge("docLint", json!(true)) } else { merge("pty", json!({"cols": 90})) }).await;
        let config = store.project_get("p1".into()).await.unwrap().unwrap().config;
        assert_eq!(config, json!({"memory": {"topK": 1}, "docLint": true, "pty": {"cols": 90}}));

        // The split shape as two explicit phases (both reads, then both writes) so the interleave never depends on scheduling.
        let read =
            || async { serde_json::from_str::<Value>(&store.project_config_override("p1".into()).await.unwrap().unwrap().raw).unwrap() };
        let (mut a, mut b) = (read().await, read().await);
        a["a"] = json!(1);
        b["b"] = json!(2);
        for next in [a, b] {
            store.project_config_replace("p1".into(), "split".into(), move |_, _| Ok::<_, ()>(next)).await.unwrap();
        }
        let config = store.project_get("p1".into()).await.unwrap().unwrap().config;
        assert!(config.get("a").is_none() != config.get("b").is_none(), "the split shape must lose exactly one update: {config}");
    }

    #[test]
    fn the_closure_sees_the_stored_config_and_a_refusal_writes_nothing() {
        let conn = mem();
        insert_row(&conn, &Project { config: json!({"docLint": true}), ..sample("p1", "one") }).unwrap();
        let out = replace_config::<&str, (), ()>(
            &conn,
            "p1",
            "human",
            |_, before| {
                assert_eq!(before.config, json!({"docLint": true}));
                Err("refused")
            },
            |_, _, _, ()| Ok(()),
        )
        .unwrap();
        assert_eq!(out, ConfigReplace::Refused("refused"));
        assert_eq!(get(&conn, "p1").unwrap().unwrap().config, json!({"docLint": true}));
        assert!(crate::config_history::list(&conn, Scope::Project("p1"), 10).unwrap().is_empty());
    }

    /// `f` reads other rows through the transaction it is given (TS resolves card-policy ids against the task list in the
    /// same synchronous handler) and hands `post` a payload; `post` sees the OLD config, the new one and that payload.
    #[test]
    fn f_reads_in_the_transaction_and_post_sees_the_old_config_and_the_payload() {
        let conn = mem();
        insert_row(&conn, &Project { config: json!({"docLint": true}), ..sample("p1", "one") }).unwrap();
        insert_row(&conn, &sample("p2", "two")).unwrap();
        let out = replace_config::<(), i64, ()>(
            &conn,
            "p1",
            "human",
            |tx, _| {
                let projects: i64 = tx.query_row("SELECT COUNT(*) FROM projects", [], |r| r.get(0)).unwrap();
                Ok((json!({"docLint": false}), projects))
            },
            |_, before, next, projects| {
                assert_eq!((before.config.clone(), next.clone(), projects), (json!({"docLint": true}), json!({"docLint": false}), 2));
                Ok(())
            },
        )
        .unwrap();
        assert!(matches!(out, ConfigReplace::Replaced { .. }));
    }

    /// The post-write step runs in the same transaction, BEFORE the after re-read (TS a0cafef2): what it changes in the
    /// config is the recorded `after`, and its failure rolls the write back.
    #[test]
    fn the_post_write_step_shares_the_transaction_and_runs_before_the_after_read() {
        let conn = mem();
        insert_row(&conn, &Project { config: json!({}), ..sample("p1", "one") }).unwrap();
        let out = replace_config::<(), (), ()>(
            &conn,
            "p1",
            "human",
            |_, _| Ok((json!({"docLint": true}), ())),
            |tx, _, next, ()| {
                let stored: String = tx.query_row("SELECT config_json FROM projects WHERE id = 'p1'", [], |r| r.get(0))?;
                assert_eq!(serde_json::from_str::<Value>(&stored)?, *next);
                tx.execute("UPDATE projects SET name = 'rekeyed', config_json = ? WHERE id = 'p1'", [r#"{"docLint":true,"rekeyed":1}"#])?;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(out, ConfigReplace::Replaced { before: json!({}), after: json!({"docLint": true, "rekeyed": 1}), out: () });
        assert_eq!(get(&conn, "p1").unwrap().unwrap().name, "rekeyed");
        let history = crate::config_history::list(&conn, Scope::Project("p1"), 10).unwrap();
        assert_eq!(history[0].next, json!({"docLint": true, "rekeyed": 1}));
        let failed = replace_config::<(), (), ()>(
            &conn,
            "p1",
            "human",
            |_, _| Ok((json!({"docLint": false}), ())),
            |_, _, _, ()| Err(StoreError::NestedTransaction),
        );
        assert!(failed.is_err());
        let p = get(&conn, "p1").unwrap().unwrap();
        assert_eq!(p.config, json!({"docLint": true, "rekeyed": 1}));
        assert_eq!(crate::config_history::list(&conn, Scope::Project("p1"), 10).unwrap().len(), 1);
    }
}
