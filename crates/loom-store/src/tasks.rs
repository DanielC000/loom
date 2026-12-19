//! The tasks aggregate: one project's cards, relation edges and board columns, read as one snapshot.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use loom_contract::config::{column_key_for_role, resolve_kanban_columns};
use loom_contract::control_chars::strip_control_chars;
use loom_contract::number::JsNumber;
use loom_contract::task::{EdgeKind, Task, TaskGraph, TaskRelation};
use rusqlite::{Connection, OptionalExtension, Row};
use serde_json::{json, Value};

use crate::repo::{flag, in_tx, marks, query_all};
use crate::time::iso_now;
use crate::{meta, Store, StoreError};

#[derive(Debug, Clone)]
pub struct TaskContext {
    /// The project's column objects exactly as stored.
    pub columns: Vec<Value>,
    pub graph: TaskGraph,
    /// Ids of cards with at least one linked Request.
    carded_requests: HashSet<String>,
    card_policies: bool,
    /// Why every card is refused when the project is bound to a repository: its `merged` needs a git scan this build does not run.
    repo_refusal: Option<&'static str>,
}

impl TaskContext {
    pub fn terminal_key(&self) -> Option<&str> {
        column_key_for_role(&self.columns, "terminal")
    }

    pub fn work_ready_key(&self) -> Option<&str> {
        column_key_for_role(&self.columns, "workReady")
    }

    /// Why a card cannot be answered by the task tools yet: each is a state whose read-time resolution
    /// (git ship state, deferral auto-clear, Requests, card policies) the slice does not implement.
    pub fn unsupported(&self, t: &Task) -> Option<&'static str> {
        if let Some(why) = self.repo_refusal {
            return Some(why);
        }
        if t.repo_key.is_some() {
            return Some("a card with its own repoKey (its merged ship state needs a git scan)");
        }
        if self.card_policies {
            return Some("a project with card policies");
        }
        if t.merged_sha.is_some() {
            return Some("a card with a merged ship state");
        }
        if t.deferred || t.deferred_until_task_id.is_some() || t.deferred_until_event.is_some() || t.deferred_stuck {
            return Some("a deferred card");
        }
        if !t.deferred_items.is_empty() || self.graph.tasks.iter().any(|o| o.deferred_items.iter().any(|i| i["toTaskId"] == json!(t.id))) {
            return Some("a card with deferred items");
        }
        if t.held_request_id.is_some() || self.carded_requests.contains(&t.id) {
            return Some("a card with linked Requests");
        }
        None
    }
}

/// `(id, title)` of every card of the project in board order (`ORDER BY column_key, position`, as `listTasks` reads them).
pub(crate) fn id_titles(conn: &Connection, project_id: &str) -> Result<Vec<(String, String)>, StoreError> {
    query_all(conn, "SELECT id, title FROM tasks WHERE project_id = ? ORDER BY column_key, position", [project_id], |r| {
        Ok((r.get(0)?, r.get(1)?))
    })
}

/// One new card, the columns of TS `insertTask` (db.ts 10025). Title and body are STRIPPED of control bytes, never refused (decision e7dabf95:
/// seeding runs at boot and must not fail); `version` takes its column default of 1. Two parts of the TS call are not here: the sticky card-policy
/// title match (`card_policy_matches_v2`, db.ts 10033; template apply calls this on ANY project, so it is latent until card-policy enforcement is ported,
/// cutover-notes D-row for `d98098aa`) and the deferral edges of `deferredUntilTaskId`, which no caller sets.
pub(crate) fn insert(conn: &Connection, t: &Task) -> Result<(), StoreError> {
    conn.execute(
        "INSERT INTO tasks (id, project_id, title, body, column_key, position, priority, held, deferred, held_by, created_at, updated_at, repo_key, parent_id,
                            deferred_stuck, deferred_at, deferred_reason, deferred_items, deferred_until_event)
         VALUES (@id, @project_id, @title, @body, @column_key, @position, @priority, @held, @deferred, @held_by, @created_at, @updated_at, @repo_key, @parent_id,
                 @deferred_stuck, @deferred_at, @deferred_reason, @deferred_items, @deferred_until_event)",
        rusqlite::named_params! {
            "@id": t.id, "@project_id": t.project_id, "@title": strip_control_chars(&t.title), "@body": strip_control_chars(&t.body),
            "@column_key": t.column_key, "@position": t.position.0, "@priority": t.priority, "@held": flag(t.held), "@deferred": flag(t.deferred),
            "@held_by": t.held_by, "@created_at": t.created_at, "@updated_at": t.updated_at, "@repo_key": t.repo_key, "@parent_id": t.parent_id,
            "@deferred_stuck": flag(t.deferred_stuck), "@deferred_at": t.deferred_at, "@deferred_reason": t.deferred_reason,
            "@deferred_items": serde_json::to_string(&t.deferred_items)?,
            "@deferred_until_event": t.deferred_until_event.as_ref().map(serde_json::to_string).transpose()?,
        },
    )?;
    Ok(())
}

fn text(r: &Row<'_>, col: &str) -> rusqlite::Result<Option<String>> {
    r.get(col)
}

fn deferred_until_event(raw: Option<String>) -> Option<Value> {
    let v: Value = serde_json::from_str(&raw?).ok()?;
    let kind = v.get("kind")?.as_str()?;
    let key = v.get("key")?.as_str().filter(|k| !k.is_empty())?;
    matches!(kind, "gate-fail-naming" | "request-answered").then(|| json!({ "kind": kind, "key": key }))
}

/// The blockers behind a card's deferral alias: a bare id for one, an array for several.
fn deferral_alias(blockers: Option<&Vec<String>>) -> Option<Value> {
    match blockers?.as_slice() {
        [] => None,
        [one] => Some(json!(one)),
        many => Some(json!(many)),
    }
}

pub(crate) fn task(r: &Row<'_>, blockers: Option<&Vec<String>>) -> Result<Task, StoreError> {
    let flag = |col: &str| -> rusqlite::Result<bool> { Ok(r.get::<_, Option<i64>>(col)? == Some(1)) };
    Ok(Task {
        id: r.get("id")?,
        project_id: r.get("project_id")?,
        title: r.get("title")?,
        body: r.get("body")?,
        column_key: r.get("column_key")?,
        position: JsNumber(r.get("position")?),
        priority: r.get::<_, Option<String>>("priority")?.unwrap_or_else(|| "p2".into()),
        held: flag("held")?,
        deferred: flag("deferred")?,
        deferred_until_task_id: deferral_alias(blockers),
        parent_id: r.get("parent_id")?,
        deferred_stuck: flag("deferred_stuck")?,
        deferred_at: r.get("deferred_at")?,
        deferred_reason: r.get("deferred_reason")?,
        deferred_items: text(r, "deferred_items")?
            .filter(|s| !s.is_empty())
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default(),
        deferred_until_event: deferred_until_event(text(r, "deferred_until_event")?),
        held_by: r.get("held_by")?,
        held_request_id: r.get("held_request_id")?,
        repo_key: r.get("repo_key")?,
        merged_sha: r.get("merged_sha")?,
        merged_repo_key: r.get("merged_repo_key")?,
        merged_date: r.get("merged_date")?,
        merged_verification: r.get("merged_verification")?,
        merged_stamp_source: r.get("merged_stamp_source")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
        version: r.get::<_, Option<i64>>("version")?.unwrap_or(1),
    })
}

fn relations(conn: &Connection, project_id: &str) -> Result<Vec<TaskRelation>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT from_task_id, to_task_id, type, declared, gates_deferral, released FROM task_relations
         WHERE project_id = ?1 ORDER BY created_at, rowid",
    )?;
    let rows = stmt.query_map([project_id], |r| {
        let kind = EdgeKind::parse(&r.get::<_, String>(2)?);
        let bit = |i: usize| -> rusqlite::Result<bool> { Ok(r.get::<_, i64>(i)? == 1) };
        Ok(match kind {
            Some(kind) => {
                Some(TaskRelation { from: r.get(0)?, to: r.get(1)?, kind, declared: bit(3)?, gates_deferral: bit(4)?, released: bit(5)? })
            }
            None => None,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?.into_iter().flatten().collect())
}

pub(crate) fn context(conn: &Connection, project_id: &str) -> Result<Option<TaskContext>, StoreError> {
    let Some((config, repo_path, repos)) = conn
        .query_row("SELECT config_json, repo_path, repos FROM projects WHERE id = ?1", [project_id], |r| {
            Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?))
        })
        .optional()?
    else {
        return Ok(None);
    };
    let config: Value = config.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
    let columns = resolve_kanban_columns(config.get("kanbanColumns"))
        .map_err(|_| StoreError::Unsupported("a project whose board columns do not parse"))?;
    let repo_refusal = repo_refusal(repo_path, repos);
    let card_policies = config.pointer("/orchestration/cardPolicies").is_some_and(|v| !v.is_null());

    let relations = relations(conn, project_id)?;
    let mut blockers = std::collections::HashMap::<String, Vec<String>>::new();
    for e in relations.iter().filter(|e| e.kind == EdgeKind::Blocks && e.gates_deferral) {
        blockers.entry(e.to.clone()).or_default().push(e.from.clone());
    }
    let mut stmt = conn.prepare("SELECT * FROM tasks WHERE project_id = ?1 ORDER BY column_key, position")?;
    let tasks = stmt
        .query_map([project_id], |r| Ok(task(r, blockers.get(&r.get::<_, String>("id")?))))?
        .map(|r| r?)
        .collect::<Result<Vec<_>, _>>()?;

    let mut stmt = conn.prepare("SELECT DISTINCT task_id FROM questions WHERE project_id = ?1 AND task_id IS NOT NULL")?;
    let linked = stmt.query_map([project_id], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
    // a legacy request links by the card's 8-char id prefix
    let carded_requests = tasks
        .iter()
        .filter(|t| linked.iter().any(|l| *l == t.id || *l == t.id.chars().take(8).collect::<String>()))
        .map(|t| t.id.clone())
        .collect();

    let terminal_key = column_key_for_role(&columns, "terminal").map(str::to_owned);
    Ok(Some(TaskContext { columns, graph: TaskGraph { tasks, relations, terminal_key }, carded_requests, card_policies, repo_refusal }))
}

/// A project bound to any path that exists on disk is refused, not only one whose root holds `.git`: git finds a repository by walking up,
/// so a project bound to a subdirectory of a monorepo has a ship state too. A registry that does not parse is refused rather than ignored.
fn repo_refusal(primary: Option<String>, registry: Option<String>) -> Option<&'static str> {
    const BOUND: &str = "a card on a project bound to a repository path that exists (its merged ship state needs a git scan)";
    let registered = match registry.as_deref().filter(|s| !s.trim().is_empty()) {
        None => Vec::new(),
        Some(raw) => match serde_json::from_str::<Vec<Value>>(raw) {
            Ok(list) => list,
            Err(_) => return Some("a project whose repo registry does not parse"),
        },
    };
    let registered = registered.iter().filter_map(|r| r.get("path").and_then(Value::as_str));
    let exists = primary.iter().map(String::as_str).chain(registered).filter(|p| !p.is_empty()).any(|p| Path::new(p).exists());
    exists.then_some(BOUND)
}

/// Whether a card on ANOTHER project's board matches `reference` (exactly, or as an id prefix of 8 or more characters).
pub(crate) fn exists_elsewhere(conn: &Connection, project_id: &str, reference: &str) -> Result<bool, StoreError> {
    let prefix_ok = reference.chars().count() >= loom_contract::task::MIN_ID_PREFIX_LEN;
    let hits: i64 = conn.query_row(
        "SELECT COUNT(*) FROM tasks WHERE project_id != ?1 AND (id = ?2 OR (?3 AND substr(id, 1, length(?2)) = ?2))",
        rusqlite::params![project_id, reference, prefix_ok],
        |r| r.get(0),
    )?;
    Ok(hits > 0)
}

/// SQLite's default host-parameter ceiling is far above this; TS binds the ids in chunks of this size.
const COLUMN_KEYS_CHUNK: usize = 300;

/// `column_key` only, never the full card (decision c1161989): the bulk form boot reconcile reads in place of one
/// `getTask` per session. An unknown id is simply absent.
pub(crate) fn column_keys_by_ids(conn: &Connection, ids: &[String]) -> Result<HashMap<String, String>, StoreError> {
    let mut keys = HashMap::new();
    for chunk in ids.chunks(COLUMN_KEYS_CHUNK) {
        let rows = query_all(
            conn,
            &format!("SELECT id, column_key FROM tasks WHERE id IN ({})", marks(chunk.len())),
            rusqlite::params_from_iter(chunk),
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )?;
        keys.extend(rows);
    }
    Ok(keys)
}

impl Store {
    pub async fn task_column_keys_by_ids(&self, ids: Vec<String>) -> Result<HashMap<String, String>, StoreError> {
        self.call(move |conn| column_keys_by_ids(conn, &ids)).await
    }
}

const HELD_BACKFILL_KEY: &str = "task_held_title_backfill_done";

/// The legacy owner-gated title heuristic, `(HOLD|CONFIRM)` with the ASCII word boundary JS uses. Kept only to seed
/// `held` from cards that predate the flag; it never gates a live decision.
fn is_owner_held_title(title: &str) -> bool {
    let word = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    ["HOLD", "CONFIRM"].iter().any(|w| {
        title.match_indices(w).any(|(at, _)| !word(title[..at].chars().next_back()) && !word(title[at + w.len()..].chars().next()))
    })
}

/// One-time backfill of `held` from the legacy title heuristic, so cards that were parked by title keep the idle
/// watchdog's discount. Every flagged card is marked human-held (it was parked by the owner-only convention). The updates
/// and the marker are one transaction: a failure leaves no marker and the next boot retries. Returns how many cards it
/// flagged; zero once the marker is set.
pub(crate) fn backfill_held_from_titles_once(conn: &Connection) -> Result<usize, StoreError> {
    in_tx(conn, |tx| {
        if meta::get(tx, HELD_BACKFILL_KEY)?.is_some() {
            return Ok(0);
        }
        let candidates =
            query_all(tx, "SELECT id, title FROM tasks WHERE held = 0", [], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let mut flagged = 0;
        for (id, _) in candidates.iter().filter(|(_, title)| is_owner_held_title(title)) {
            tx.execute("UPDATE tasks SET held = 1, held_by = 'human' WHERE id = ?", [id])?;
            flagged += 1;
        }
        meta::set(tx, HELD_BACKFILL_KEY, &iso_now())?;
        Ok(flagged)
    })
}

impl crate::Store {
    pub async fn tasks_backfill_held_from_titles_once(&self) -> Result<usize, StoreError> {
        self.call(backfill_held_from_titles_once).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An in-memory database with the reference daemon's recorded schema, upgraded the way boot upgrades it, and one project.
    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        // rows reference sessions and agents the tests do not need
        conn.pragma_update(None, "foreign_keys", false).unwrap();
        conn.execute_batch(include_str!("../../../judge/fixtures/slice/schema.sql")).unwrap();
        crate::migrate::run(&conn).unwrap();
        conn.execute(
            "INSERT INTO projects (id, name, repo_path, vault_path, config_json, created_at) VALUES ('p', 'p', '', '', ?1, 't')",
            [r#"{"kanbanColumns":[{"key":"a","label":"A","role":"workReady"},{"key":"z","label":"Z","role":null}]}"#],
        )
        .unwrap();
        conn
    }

    fn card(conn: &Connection, id: &str, extra: &str) {
        conn.execute_batch(&format!(
            "INSERT INTO tasks (id, project_id, title, body, column_key, position, created_at, updated_at) VALUES ('{id}', 'p', 't {id}', '', 'a', 1, 't', 't'); {extra}"
        ))
        .unwrap();
    }

    fn ctx(conn: &Connection) -> TaskContext {
        context(conn, "p").unwrap().unwrap()
    }

    #[test]
    fn the_stamp_source_marker_reads_back_as_stored_and_null_when_unset() {
        let conn = db();
        card(&conn, "plain", "");
        card(&conn, "scan", "UPDATE tasks SET merged_stamp_source = 'backfill' WHERE id = 'scan';");
        card(&conn, "tier", "UPDATE tasks SET merged_stamp_source = 'backfill-verification' WHERE id = 'tier';");
        let c = ctx(&conn);
        let source = |id: &str| c.graph.tasks.iter().find(|t| t.id == id).unwrap().merged_stamp_source.clone();
        assert_eq!(source("plain"), None);
        assert_eq!(source("scan").as_deref(), Some("backfill"));
        assert_eq!(source("tier").as_deref(), Some("backfill-verification"));
    }

    #[test]
    fn the_bulk_column_read_crosses_its_chunk_boundary_and_omits_unknown_ids() {
        let conn = db();
        let ids: Vec<String> = (0..650).map(|i| format!("c{i}")).collect();
        ids.iter().for_each(|id| card(&conn, id, ""));
        conn.execute("UPDATE tasks SET column_key = 'z' WHERE id IN ('c299', 'c300', 'c649')", []).unwrap();
        let mut asked = ids.clone();
        asked.push("unknown".into());
        let keys = column_keys_by_ids(&conn, &asked).unwrap();
        assert_eq!(keys.len(), 650);
        assert_eq!(["c0", "c298", "c299", "c300", "c649"].map(|id| keys[id].as_str()), ["a", "a", "z", "z", "z"]);
        assert!(column_keys_by_ids(&conn, &[]).unwrap().is_empty());
    }

    fn unsupported(c: &TaskContext, id: &str) -> Option<&'static str> {
        c.unsupported(c.graph.find(id).unwrap())
    }

    #[test]
    fn a_project_override_replaces_the_columns_and_names_the_terminal_lane() {
        let c = ctx(&db());
        assert_eq!(c.columns.len(), 2);
        assert_eq!((c.work_ready_key(), c.terminal_key()), (Some("a"), Some("z")), "no terminal role falls back to the last column");
    }

    #[test]
    fn an_unknown_project_has_no_context() {
        assert!(context(&db(), "nope").unwrap().is_none());
    }

    #[test]
    fn a_plain_card_is_supported() {
        let conn = db();
        card(&conn, "plain", "");
        assert_eq!(unsupported(&ctx(&conn), "plain"), None);
    }

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("loom-store-{tag}-{}-{:?}", std::process::id(), std::thread::current().id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    const BOUND: &str = "a card on a project bound to a repository path that exists (its merged ship state needs a git scan)";

    #[test]
    fn a_card_on_a_project_bound_to_a_path_that_exists_is_refused_because_merged_needs_git() {
        let repo = temp_dir("git");
        assert!(std::process::Command::new("git").arg("init").arg("-q").arg(&repo).status().unwrap().success());
        let conn = db();
        card(&conn, "plain", "");
        assert_eq!(unsupported(&ctx(&conn), "plain"), None, "no repo path, nothing to scan");
        conn.execute("UPDATE projects SET repo_path = ?1", [repo.to_str().unwrap()]).unwrap();
        assert_eq!(unsupported(&ctx(&conn), "plain"), Some(BOUND));
    }

    #[test]
    fn a_project_bound_to_a_subdirectory_of_a_repository_is_refused_because_git_walks_up() {
        let repo = temp_dir("monorepo");
        assert!(std::process::Command::new("git").arg("init").arg("-q").arg(&repo).status().unwrap().success());
        let sub = repo.join("packages").join("app");
        std::fs::create_dir_all(&sub).unwrap();
        assert!(!sub.join(".git").exists(), "the bound path itself holds no .git");
        let conn = db();
        card(&conn, "plain", "");
        conn.execute("UPDATE projects SET repo_path = ?1", [sub.to_str().unwrap()]).unwrap();
        assert_eq!(unsupported(&ctx(&conn), "plain"), Some(BOUND));
    }

    #[test]
    fn a_path_that_does_not_exist_has_no_ship_state_to_scan() {
        let conn = db();
        card(&conn, "plain", "");
        conn.execute("UPDATE projects SET repo_path = '/no/such/dir/for/loom'", []).unwrap();
        assert_eq!(unsupported(&ctx(&conn), "plain"), None);
    }

    #[test]
    fn a_repo_registry_that_does_not_parse_is_refused_not_ignored() {
        let conn = db();
        card(&conn, "plain", "");
        conn.execute("UPDATE projects SET repos = 'not json'", []).unwrap();
        assert_eq!(unsupported(&ctx(&conn), "plain"), Some("a project whose repo registry does not parse"));
    }

    #[test]
    fn a_card_in_a_registered_repo_is_refused_even_when_the_primary_is_not_a_repository() {
        let repo = temp_dir("registry");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let conn = db();
        card(&conn, "plain", "");
        let registry = serde_json::json!([{ "key": "other", "path": repo.to_str().unwrap() }]).to_string();
        conn.execute("UPDATE projects SET repos = ?1", [registry]).unwrap();
        assert!(unsupported(&ctx(&conn), "plain").is_some());
    }

    #[test]
    fn board_columns_come_back_exactly_as_stored() {
        let conn = db();
        let stored = serde_json::json!([
            { "key": "a", "label": "A", "role": "workReady", "accentColor": "#112233", "wipLimit": 3, "excludeFromIdleWatchdog": true },
            { "key": "z", "label": "Z" }
        ]);
        conn.execute("UPDATE projects SET config_json = ?1", [serde_json::json!({ "kanbanColumns": stored }).to_string()]).unwrap();
        let c = ctx(&conn);
        assert_eq!(Value::Array(c.columns.clone()), stored);
        assert_eq!(c.terminal_key(), Some("z"));
    }

    #[test]
    fn an_explicit_null_kanban_columns_lands_on_the_default_board() {
        let conn = db();
        conn.execute("UPDATE projects SET config_json = ?1", [r#"{"kanbanColumns":null}"#]).unwrap();
        let c = context(&conn, "p").unwrap().unwrap();
        assert_eq!(c.columns, loom_contract::config::default_kanban_columns());
        assert_eq!(column_key_for_role(&c.columns, "defaultLanding"), Some("backlog"));
    }

    #[test]
    fn columns_that_do_not_parse_are_refused_rather_than_replaced_by_the_default() {
        let conn = db();
        conn.execute("UPDATE projects SET config_json = ?1", [r#"{"kanbanColumns":[{"label":"no key"}]}"#]).unwrap();
        assert!(matches!(context(&conn, "p"), Err(StoreError::Unsupported(_))));
    }

    #[test]
    fn each_state_the_slice_cannot_resolve_is_refused() {
        let conn = db();
        card(&conn, "merged", "UPDATE tasks SET merged_sha = 'abc' WHERE id = 'merged';");
        card(&conn, "deferred", "UPDATE tasks SET deferred = 1 WHERE id = 'deferred';");
        card(&conn, "heldreq", "UPDATE tasks SET held_request_id = 'q' WHERE id = 'heldreq';");
        card(&conn, "donor", "UPDATE tasks SET deferred_items = '[{\"id\":\"i\",\"toTaskId\":\"target\"}]' WHERE id = 'donor';");
        card(&conn, "target", "");
        card(
            &conn,
            "asked",
            "INSERT INTO questions (id, session_id, project_id, title, task_id, created_at) VALUES ('q1', 's', 'p', 'q', 'asked', 't');",
        );
        let c = ctx(&conn);
        for (id, why) in [
            ("merged", "a card with a merged ship state"),
            ("deferred", "a deferred card"),
            ("heldreq", "a card with linked Requests"),
            ("donor", "a card with deferred items"),
            ("target", "a card with deferred items"),
            ("asked", "a card with linked Requests"),
        ] {
            assert_eq!(unsupported(&c, id), Some(why), "{id}");
        }
    }

    #[test]
    fn a_project_with_card_policies_refuses_every_card() {
        let conn = db();
        conn.execute("UPDATE projects SET config_json = '{\"orchestration\":{\"cardPolicies\":[{}]}}' WHERE id = 'p'", []).unwrap();
        card(&conn, "plain", "");
        assert_eq!(unsupported(&ctx(&conn), "plain"), Some("a project with card policies"));
    }

    #[test]
    fn the_deferral_alias_is_a_bare_id_for_one_blocker_and_an_array_for_several() {
        let conn = db();
        for id in ["x", "y", "w"] {
            card(&conn, id, "");
        }
        let edge = |from: &str, to: &str| {
            conn.execute(
                "INSERT INTO task_relations (id, project_id, from_task_id, to_task_id, type, declared, gates_deferral, released, created_at) VALUES (?1, 'p', ?2, ?3, 'blocks', 0, 1, 0, 't')",
                [format!("{from}{to}"), from.into(), to.into()],
            )
            .unwrap();
        };
        edge("x", "w");
        assert_eq!(ctx(&conn).graph.find("w").unwrap().deferred_until_task_id, Some(json!("x")));
        edge("y", "w");
        assert_eq!(ctx(&conn).graph.find("w").unwrap().deferred_until_task_id, Some(json!(["x", "y"])));
        assert_eq!(ctx(&conn).graph.find("x").unwrap().deferred_until_task_id, None);
    }

    #[test]
    fn a_card_on_another_project_is_found_by_exact_id_or_an_eight_character_prefix() {
        let conn = db();
        conn.execute("INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('q', 'q', '', '', 't')", []).unwrap();
        conn.execute(
            "INSERT INTO tasks (id, project_id, title, body, column_key, position, created_at, updated_at) VALUES ('abcdefgh-1234', 'q', 't', '', 'a', 1, 't', 't')",
            [],
        )
        .unwrap();
        assert!(exists_elsewhere(&conn, "p", "abcdefgh-1234").unwrap());
        assert!(exists_elsewhere(&conn, "p", "abcdefgh").unwrap());
        assert!(!exists_elsewhere(&conn, "p", "abcdefg").unwrap(), "seven characters is too short");
        assert!(!exists_elsewhere(&conn, "q", "abcdefgh").unwrap(), "its own project is not elsewhere");
        assert!(!exists_elsewhere(&conn, "p", "%").unwrap(), "a wildcard is not a prefix");
    }

    #[test]
    fn the_legacy_hold_title_matcher_uses_the_ascii_word_boundary() {
        for yes in ["HOLD", "x HOLD y", "(HOLD)", "fix — CONFIRM run-role intent", "a-CONFIRM", "HOLD."] {
            assert!(is_owner_held_title(yes), "{yes}");
        }
        for no in ["hold", "HOLDING", "UNHOLD", "_HOLD", "HOLD_x", "CONFIRMED", "9HOLD", "Hold CONFirm", ""] {
            assert!(!is_owner_held_title(no), "{no}");
        }
    }

    fn titled(conn: &Connection, id: &str, title: &str) {
        crate::testing::insert_row(conn, "tasks", &[("id", id), ("project_id", "p"), ("title", title), ("column_key", "a")]);
    }

    fn held(conn: &Connection, id: &str) -> (String, Option<String>) {
        conn.query_row("SELECT CAST(held AS TEXT), held_by FROM tasks WHERE id = ?", [id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
    }

    #[test]
    fn the_held_backfill_flags_title_matches_as_human_held_once() {
        let conn = crate::testing::mem();
        crate::testing::insert_project(&conn, "p");
        titled(&conn, "hold", "ship it — HOLD for owner");
        titled(&conn, "plain", "an ordinary card");
        titled(&conn, "lower", "hold the line");
        assert_eq!(backfill_held_from_titles_once(&conn).unwrap(), 1);
        assert_eq!(held(&conn, "hold"), ("1".into(), Some("human".into())));
        assert_eq!(held(&conn, "plain").0, "0");
        assert_eq!(held(&conn, "lower").0, "0");
        titled(&conn, "later", "CONFIRM first");
        assert_eq!(backfill_held_from_titles_once(&conn).unwrap(), 0, "a second call does nothing");
        assert_eq!(held(&conn, "later").0, "0");
    }

    #[test]
    fn a_held_backfill_that_fails_part_way_leaves_no_marker_and_no_flag() {
        let conn = crate::testing::mem();
        crate::testing::insert_project(&conn, "p");
        titled(&conn, "one", "HOLD one");
        titled(&conn, "two", "HOLD two");
        conn.execute_batch("CREATE TRIGGER no_second BEFORE UPDATE ON tasks WHEN NEW.id = 'two' BEGIN SELECT RAISE(ABORT, 'no'); END;")
            .unwrap();
        assert!(backfill_held_from_titles_once(&conn).is_err());
        assert_eq!((held(&conn, "one").0, meta::get(&conn, HELD_BACKFILL_KEY).unwrap()), ("0".into(), None));
        conn.execute_batch("DROP TRIGGER no_second").unwrap();
        assert_eq!(backfill_held_from_titles_once(&conn).unwrap(), 2, "the retry flags both");
    }

    #[test]
    fn a_held_backfill_whose_marker_cannot_be_written_flags_nothing() {
        let conn = crate::testing::mem();
        crate::testing::insert_project(&conn, "p");
        titled(&conn, "one", "HOLD one");
        conn.execute_batch("CREATE TRIGGER no_marker BEFORE INSERT ON app_meta BEGIN SELECT RAISE(ABORT, 'no'); END;").unwrap();
        assert!(backfill_held_from_titles_once(&conn).is_err());
        assert_eq!((held(&conn, "one").0, meta::get(&conn, HELD_BACKFILL_KEY).unwrap()), ("0".into(), None));
        conn.execute_batch("DROP TRIGGER no_marker").unwrap();
        assert_eq!(backfill_held_from_titles_once(&conn).unwrap(), 1);
    }

    fn new_card(id: &str) -> Task {
        Task {
            id: id.into(),
            project_id: "p".into(),
            title: "Pick\u{1b}[31m a goal\u{7}".into(),
            body: "body\u{0}text".into(),
            column_key: "a".into(),
            position: JsNumber(3.0),
            priority: "p2".into(),
            held: false,
            deferred: false,
            deferred_until_task_id: None,
            parent_id: None,
            deferred_stuck: false,
            deferred_at: None,
            deferred_reason: None,
            deferred_items: Vec::new(),
            deferred_until_event: None,
            held_by: None,
            held_request_id: None,
            repo_key: None,
            merged_sha: None,
            merged_repo_key: None,
            merged_date: None,
            merged_verification: None,
            merged_stamp_source: None,
            created_at: "2026-01-01T00:00:00.000Z".into(),
            updated_at: "2026-01-02T00:00:00.000Z".into(),
            version: 9,
        }
    }

    #[test]
    fn an_inserted_card_reads_back_with_its_columns_stripped_text_and_the_default_version() {
        let conn = db();
        insert(&conn, &new_card("c1")).unwrap();
        let ctx = ctx(&conn);
        let t = ctx.graph.tasks.iter().find(|t| t.id == "c1").unwrap();
        assert_eq!((t.column_key.as_str(), t.position.0, t.priority.as_str()), ("a", 3.0, "p2"));
        assert_eq!((t.created_at.as_str(), t.updated_at.as_str()), ("2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z"));
        assert_eq!(t.title, strip_control_chars("Pick\u{1b}[31m a goal\u{7}"));
        assert!(!t.title.contains('\u{7}') && !t.body.contains('\u{0}') && t.body.contains("text"));
        assert_eq!((t.version, t.held, t.deferred, t.deferred_items.len()), (1, false, false, 0));
    }

    #[test]
    fn a_card_insert_with_a_taken_id_is_an_error_and_writes_nothing() {
        let conn = db();
        insert(&conn, &new_card("c1")).unwrap();
        assert!(insert(&conn, &new_card("c1")).is_err());
        let n: i64 = conn.query_row("SELECT COUNT(*) FROM tasks WHERE id = 'c1'", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
    }
}
