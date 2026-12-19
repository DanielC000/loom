//! The late recycle reconciles (card e004f55a, `recover::late`) over a real store, a fake resumer and a recording nudge sink.
//! Every lineage here is planted the way the early phase leaves it (decisions 08c81809, 54434e27); the early phase itself is `boot_order.rs`'s.

#![allow(clippy::disallowed_methods, reason = "a test removes its own temp home synchronously")]

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use loom::env::{sibling_of, Env};
use loom::nudge::{Dispatch, DurableNudges, Nudge, NudgeReceipt, Nudges};
use loom::recover::{
    FinishReconciles, Finished, HaltedEarly, LateReconcile, LateResumer, Moved, Pair, ReconcileEarly, SettleEarly, Stranded,
};
use loom::resume::ResumeError;
use loom::stopping::BootProgress;
use loom_gateway::ControlFuture;
use loom_session::{ExitRecord, RecordFuture, SessionRecorder, SessionRegistry, SpawnFailureInfo};
use loom_store::Store;
use tokio_util::sync::CancellationToken;

type Res<T = ()> = Result<T, Box<dyn std::error::Error>>;
const TS: &str = "2026-01-01T00:00:00.000Z";
const BASE: &str = "PRAGMA foreign_keys = OFF;
    INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z');
    INSERT INTO agents (id, project_id, name) VALUES ('a', 'p', 'a');";

/// A home under the target dir (plus the two siblings the boot makes), removed on drop.
struct TempHome(PathBuf);

impl TempHome {
    fn new(tag: &str) -> Self {
        let home = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("late-{tag}-{}", std::process::id()));
        let this = Self(home);
        this.remove();
        this
    }

    fn remove(&self) {
        for dir in [self.0.clone(), sibling_of(&self.0, "-worktrees"), sibling_of(&self.0, "-projects")] {
            for _ in 0..200 {
                if std::fs::remove_dir_all(&dir).is_ok() || !dir.exists() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        }
    }

    fn env(&self) -> Result<Env, loom::env::EnvError> {
        let home = self.0.to_string_lossy().into_owned();
        Env::from_lookup(&|name| match name {
            "LOOM_HOME" => Some(home.clone()),
            "LOOM_PORT" => Some("0".to_owned()),
            _ => None,
        })
    }
}

impl Drop for TempHome {
    fn drop(&mut self) {
        self.remove();
    }
}

async fn world(tag: &str, sql: &str) -> Res<(TempHome, Store)> {
    let home = TempHome::new(tag);
    let prepared = loom::boot::prepare(&home.env()?, &BootProgress::default()).await?;
    let store = prepared.store.clone();
    drop(prepared);
    let sql = format!("{BASE} {sql}");
    store.call(move |conn| Ok(conn.execute_batch(&sql)?)).await?;
    Ok((home, store))
}

fn session(id: &str, set: &[(&str, &str)]) -> String {
    let mut cols = vec![
        ("id", id),
        ("project_id", "p"),
        ("agent_id", "a"),
        ("cwd", "/gone"),
        ("process_state", "exited"),
        ("created_at", TS),
        ("last_activity", TS),
    ];
    cols.retain(|(name, _)| !set.iter().any(|(s, _)| s == name));
    cols.extend_from_slice(set);
    let names: Vec<&str> = cols.iter().map(|(n, _)| *n).collect();
    let values: Vec<String> = cols.iter().map(|(_, v)| format!("'{}'", v.replace('\'', "''"))).collect();
    format!("INSERT INTO sessions ({}) VALUES ({});", names.join(", "), values.join(", "))
}

/// A row of `table` with `set`, every other NOT NULL column without a default filled with a placeholder by its declared type.
async fn row(store: &Store, table: &str, set: &[(&str, &str)]) -> Res {
    let (table, set): (String, Vec<(String, String)>) =
        (table.to_owned(), set.iter().map(|(c, v)| ((*c).to_owned(), (*v).to_owned())).collect());
    store
        .call(move |conn| {
            let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
            let cols: Vec<(String, String, i64, Option<String>)> =
                stmt.query_map([], |r| Ok((r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?.collect::<Result<_, _>>()?;
            let (mut names, mut values) = (Vec::new(), Vec::new());
            for (name, ty, not_null, default) in cols {
                if let Some((_, v)) = set.iter().find(|(c, _)| *c == name) {
                    names.push(name);
                    values.push(v.clone());
                } else if not_null == 1 && default.is_none() {
                    let numeric = matches!(ty.to_uppercase().as_str(), "INTEGER" | "REAL" | "NUMERIC");
                    names.push(name);
                    values.push(if numeric { "0" } else { "x" }.to_owned());
                }
            }
            let quoted: Vec<String> = values.iter().map(|v| format!("'{}'", v.replace('\'', "''"))).collect();
            conn.execute_batch(&format!("INSERT INTO {table} ({}) VALUES ({});", names.join(","), quoted.join(",")))?;
            Ok(())
        })
        .await?;
    Ok(())
}

async fn column(store: &Store, table: &str, id: &str, column: &str) -> Res<Option<String>> {
    let sql = format!("SELECT CAST({column} AS TEXT) FROM {table} WHERE id = ?");
    let id = id.to_owned();
    Ok(store.call(move |conn| Ok(conn.query_row(&sql, [id], |r| r.get::<_, Option<String>>(0))?)).await?)
}

async fn exec(store: &Store, sql: &str) -> Res {
    let sql = sql.to_owned();
    store.call(move |conn| Ok(conn.execute_batch(&sql)?)).await?;
    Ok(())
}

/// Counts every resume, and refuses the ids it was told to.
#[derive(Default)]
struct Resumer {
    calls: Mutex<Vec<(String, bool)>>,
    refuse: HashSet<String>,
    /// Ended by the first resume, the stop arriving in the middle of a phase.
    stop: Option<CancellationToken>,
}

impl Resumer {
    fn stopping(stop: &CancellationToken) -> Self {
        Self { stop: Some(stop.clone()), ..Self::default() }
    }

    fn refusing(ids: &[&str]) -> Self {
        Self { refuse: ids.iter().map(|id| (*id).to_owned()).collect(), ..Self::default() }
    }

    fn calls(&self) -> Vec<(String, bool)> {
        self.calls.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }
}

impl LateResumer for Resumer {
    fn resume(&self, session_id: &str, allow_superseded: bool) -> ControlFuture<Result<(), ResumeError>> {
        self.calls.lock().unwrap_or_else(PoisonError::into_inner).push((session_id.to_owned(), allow_superseded));
        let refused = self.refuse.contains(session_id);
        if let Some(stop) = &self.stop {
            stop.cancel();
        }
        Box::pin(async move {
            if refused {
                Err(ResumeError::NotFound)
            } else {
                Ok(())
            }
        })
    }
}

struct Sink {
    dispatch: Dispatch,
    intents: Mutex<Vec<Nudge>>,
    /// Ended by the first nudge.
    stop: Option<CancellationToken>,
}

impl Sink {
    fn answering(dispatch: Dispatch) -> Self {
        Self { dispatch, intents: Mutex::default(), stop: None }
    }
}

impl Nudges for Sink {
    fn send(&self, nudge: Nudge) -> NudgeReceipt {
        if let Some(stop) = &self.stop {
            stop.cancel();
        }
        self.intents.lock().unwrap_or_else(PoisonError::into_inner).push(nudge);
        NudgeReceipt::known(self.dispatch)
    }
}

struct Run {
    finished: Finished,
    resumer: Arc<Resumer>,
    sink: Arc<Sink>,
}

async fn run_with(store: &Store, early: ReconcileEarly, resumer: Resumer, dispatch: Dispatch, cancel: CancellationToken) -> Run {
    run_on(store, early, resumer, Sink::answering(dispatch), cancel).await
}

async fn run_on(store: &Store, early: ReconcileEarly, resumer: Resumer, sink: Sink, cancel: CancellationToken) -> Run {
    let (resumer, sink) = (Arc::new(resumer), Arc::new(sink));
    let late = LateReconcile::new(store.clone(), Arc::clone(&resumer), Arc::clone(&sink));
    let finished = late.finish(early, cancel).await;
    drop(late);
    Run { finished, resumer, sink }
}

async fn run(store: &Store, early: ReconcileEarly, resumer: Resumer) -> Run {
    run_with(store, early, resumer, Dispatch::Dispatched, CancellationToken::new()).await
}

fn moved(predecessor: &str, fresh: &str, workers: usize) -> Moved {
    Moved { predecessor_id: predecessor.to_owned(), fresh_id: fresh.to_owned(), reparented_workers: workers }
}

fn pair(predecessor: &str, fresh: &str) -> Pair {
    Pair { predecessor_id: predecessor.to_owned(), fresh_id: fresh.to_owned() }
}

fn settle(early: SettleEarly) -> ReconcileEarly {
    ReconcileEarly { settle: early, ..ReconcileEarly::default() }
}

fn halted(early: HaltedEarly) -> ReconcileEarly {
    ReconcileEarly { halted: early, ..ReconcileEarly::default() }
}

fn set(ids: &[&str]) -> HashSet<String> {
    ids.iter().map(|id| (*id).to_owned()).collect()
}

async fn kinds(store: &Store, session: &str, kind: &str) -> Res<Vec<loom_contract::event::OrchestrationEvent>> {
    Ok(store.events_for_session(session.to_owned()).await?.into_iter().filter(|e| e.kind == kind).collect())
}

async fn queue(store: &Store, worker: &str, msg: &str, text: &str) -> Res {
    let event = loom_store::EventInput {
        manager_session_id: "boss".into(),
        kind: "session_message_queued".into(),
        detail: serde_json::json!({"msgId": msg, "text": text, "sender": "boss"}),
        worker_session_id: Some(worker.into()),
        task_id: None,
    };
    store.event_append(event).await?;
    Ok(())
}

/// A predecessor whose settle marker names `F`, as the early phase's `recovered` bucket leaves the rows: the successor already unlinked.
const SETTLED: &str = "UPDATE sessions SET recycle_settle_pending_for = 'F' WHERE id = 'P';";

// ---- settle: recovered ----

#[tokio::test]
async fn a_recovered_lineage_is_archived_resumed_announced_and_only_then_its_marker_clears() -> Res {
    let sql = [
        session("P", &[("role", "manager"), ("archived_at", TS)]),
        session("F", &[("role", "manager"), ("recycled_from", "P")]),
        SETTLED.into(),
    ]
    .concat();
    let (_home, store) = world("settle-recovered", &sql).await?;
    queue(&store, "F", "m1", "[loom:from-manager · other]\nhello").await?;
    let run = run(&store, settle(SettleEarly { recovered: vec![moved("P", "F", 3)], ..Default::default() }), Resumer::default()).await;

    assert_eq!(run.finished.retired, set(&["F"]));
    assert_eq!((run.finished.settle.recovered.as_slice(), run.finished.settle.stranded.len()), (&["P".to_owned()][..], 0));
    assert_eq!(run.resumer.calls(), [("P".to_owned(), true)], "the predecessor is resumed with allowSuperseded, the dead successor never");
    let recovered = kinds(&store, "P", "recycle_fleet_recovered").await?;
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].detail, Some(serde_json::json!({"deadSuccessorId": "F", "oldStillLive": true, "reparentedWorkers": 3})));
    assert_eq!(column(&store, "sessions", "P", "recycle_settle_pending_for").await?, None, "the marker clears last");
    assert!(column(&store, "sessions", "F", "archived_at").await?.is_some(), "the dead successor is archived");
    assert_eq!(column(&store, "sessions", "F", "recycled_from").await?, None, "and cut from the predecessor it was linked to");
    assert_eq!(column(&store, "sessions", "F", "resumability").await?.as_deref(), Some("dead"));
    assert!(column(&store, "sessions", "F", "last_error")
        .await?
        .is_some_and(|e| e.starts_with("[loom:recycle-failed] this session never reached ready")));
    assert_eq!(kinds(&store, "P", "recycle_successor_retired").await?.len(), 1, "the retirement marker the resume refusal reads");
    let carried = store.queued_messages_unresolved_for_worker("P".into()).await?;
    assert_eq!(carried.len(), 1, "the held message follows the fleet onto the predecessor");
    assert!(carried[0]
        .detail
        .as_ref()
        .is_some_and(|d| d["text"].as_str().is_some_and(|t| t.starts_with("[loom:inherited-by-recycle · predecessor:F]"))));
    assert!(store.queued_messages_unresolved_for_worker("F".into()).await?.is_empty());
    let intents = run.sink.intents.lock().unwrap().clone();
    assert_eq!(intents.len(), 1);
    assert_eq!(intents[0].session_id, "P");
    assert_eq!(intents[0].role.as_deref(), Some("manager"));
    assert!(intents[0].text.starts_with("[loom:recycle-failed] a recycle settle for this session was lost to a daemon restart (card 08c81809) — your successor F never reached SessionStart; your workers/wakes/questions are back on you"));
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_platform_predecessor_is_told_only_about_its_wakes_and_questions() -> Res {
    let sql = [session("P", &[("role", "platform")]), session("F", &[("role", "platform")]), SETTLED.into()].concat();
    let (_home, store) = world("settle-platform", &sql).await?;
    let run = run(&store, settle(SettleEarly { recovered: vec![moved("P", "F", 0)], ..Default::default() }), Resumer::default()).await;
    let intents = run.sink.intents.lock().unwrap().clone();
    assert!(intents[0].text.ends_with("; your wakes/questions are back on you."), "{}", intents[0].text);
    assert_eq!(intents[0].role.as_deref(), Some("platform"), "the role rides on the nudge for the delivery to branch on");
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_recovered_lineage_whose_predecessor_will_not_resume_is_stranded_visibly_and_the_successor_stays_retired() -> Res {
    let sql = [session("P", &[("role", "manager"), ("archived_at", TS)]), session("F", &[("role", "manager")]), SETTLED.into()].concat();
    let (_home, store) = world("settle-recovered-fails", &sql).await?;
    let run =
        run(&store, settle(SettleEarly { recovered: vec![moved("P", "F", 1)], ..Default::default() }), Resumer::refusing(&["P"])).await;
    assert_eq!(run.finished.retired, set(&["F"]), "the exclusion is recorded before anything that can fail");
    assert_eq!((run.finished.settle.recovered.len(), run.finished.settle.stranded.as_slice()), (0, &["P".to_owned()][..]));
    assert_eq!(column(&store, "sessions", "P", "archived_at").await?, None, "un-archived so the banner shows on the live rail");
    assert_eq!(column(&store, "sessions", "P", "process_state").await?.as_deref(), Some("exited"));
    assert_eq!(
        column(&store, "sessions", "P", "last_error").await?.as_deref(),
        Some("[loom:orphaned-fleet] A recycle settle for this session was lost to a daemon restart (card 08c81809) — its successor F never reached SessionStart, and this predecessor is also not resumable. No automatic owner exists for its fleet; a human must intervene.")
    );
    assert_eq!(kinds(&store, "P", "recycle_fleet_stranded_across_restart").await?.len(), 1);
    assert!(kinds(&store, "P", "recycle_fleet_recovered").await?.is_empty());
    assert_eq!(column(&store, "sessions", "P", "recycle_settle_pending_for").await?, None);
    assert!(run.sink.intents.lock().unwrap().is_empty(), "no recovery nudge for a stranded lineage");
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_row_whose_finish_fails_keeps_its_marker_but_its_successor_is_already_retired() -> Res {
    let sql = [session("P", &[("role", "manager")]), session("F", &[("role", "manager")]), SETTLED.into()].concat();
    let (_home, store) = world("settle-throws", &sql).await?;
    exec(&store, "CREATE TRIGGER forced BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'recycle_fleet_recovered' BEGIN SELECT RAISE(ABORT, 'forced'); END;").await?;
    let run = run(&store, settle(SettleEarly { recovered: vec![moved("P", "F", 1)], ..Default::default() }), Resumer::default()).await;
    assert_eq!(run.finished.retired, set(&["F"]));
    assert!(run.finished.settle.recovered.is_empty());
    assert_eq!(column(&store, "sessions", "P", "recycle_settle_pending_for").await?.as_deref(), Some("F"), "the next boot retries");
    store.close().await;
    Ok(())
}

// ---- settle: deferred ----

const ALERT: &str = "INSERT INTO orchestration_events (id, ts, manager_session_id, kind, detail_json, seq) VALUES
    ('alert', '2026-01-02T00:00:00.000Z', 'P', 'recycle_fleet_unresolved', '{\"deadSuccessorId\":\"F\",\"reason\":\"timeout\"}', 9001);";

#[tokio::test]
async fn a_deferred_successor_that_resumes_stays_the_owner_and_a_genuine_alert_is_resolved_with_only_the_later_questions_cancelled() -> Res
{
    let sql =
        [session("P", &[("role", "manager")]), session("F", &[("role", "manager"), ("recycled_from", "P")]), SETTLED.into(), ALERT.into()]
            .concat();
    let (_home, store) = world("settle-deferred", &sql).await?;
    row(&store, "questions", &[("id", "q-before"), ("session_id", "P"), ("project_id", "p"), ("created_at", "2026-01-01T00:00:00.000Z")])
        .await?;
    row(&store, "questions", &[("id", "q-after"), ("session_id", "P"), ("project_id", "p"), ("created_at", "2026-01-03T00:00:00.000Z")])
        .await?;
    let run = run(&store, settle(SettleEarly { deferred: vec![pair("P", "F")], ..Default::default() }), Resumer::default()).await;
    assert_eq!(run.resumer.calls(), [("F".to_owned(), false)], "the successor is resumed WITHOUT allowSuperseded");
    assert_eq!(run.finished.settle.confirmed_live, ["F"]);
    assert!(run.finished.retired.is_empty(), "a legitimate owner is never retired");
    let resolved = kinds(&store, "P", "recycle_fleet_resolved").await?;
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0].detail, Some(serde_json::json!({"successorId": "F"})));
    assert_eq!(column(&store, "questions", "q-after", "state").await?.as_deref(), Some("cancelled"));
    assert_eq!(
        column(&store, "questions", "q-after", "cancelled_reason").await?.as_deref(),
        Some("your successor F reached SessionStart — it is now the legitimate fleet owner; stopping it would undo that")
    );
    assert_eq!(column(&store, "questions", "q-before", "state").await?.as_deref(), Some("pending"));
    assert_eq!(column(&store, "sessions", "P", "recycle_settle_pending_for").await?, None);
    assert_eq!(column(&store, "sessions", "F", "recycled_from").await?.as_deref(), Some("P"), "the lineage is untouched");
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_deferred_successor_with_no_open_alert_files_no_resolution() -> Res {
    let sql = [session("P", &[("role", "manager")]), session("F", &[("role", "manager"), ("recycled_from", "P")]), SETTLED.into()].concat();
    let (_home, store) = world("settle-deferred-quiet", &sql).await?;
    let run = run(&store, settle(SettleEarly { deferred: vec![pair("P", "F")], ..Default::default() }), Resumer::default()).await;
    assert_eq!(run.finished.settle.confirmed_live, ["F"]);
    assert!(kinds(&store, "P", "recycle_fleet_resolved").await?.is_empty(), "decision 92c20eb9: never unconditionally");
    assert_eq!(column(&store, "sessions", "P", "recycle_settle_pending_for").await?, None);
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_deferred_successor_files_no_resolution_for_a_halted_alert_or_another_successors_alert() -> Res {
    let halted = ALERT.replace("\"reason\":\"timeout\"", "\"reason\":\"timeout\",\"halted\":true");
    let other = ALERT.replace("\"deadSuccessorId\":\"F\"", "\"deadSuccessorId\":\"G\"");
    for (tag, alert) in [("settle-halted-alert", halted), ("settle-other-alert", other)] {
        assert_ne!(alert, ALERT, "{tag}: the variant must differ");
        let sql =
            [session("P", &[("role", "manager")]), session("F", &[("role", "manager"), ("recycled_from", "P")]), SETTLED.into(), alert]
                .concat();
        let (_home, store) = world(tag, &sql).await?;
        let run = run(&store, settle(SettleEarly { deferred: vec![pair("P", "F")], ..Default::default() }), Resumer::default()).await;
        assert_eq!(run.finished.settle.confirmed_live, ["F"], "{tag}");
        assert!(kinds(&store, "P", "recycle_fleet_resolved").await?.is_empty(), "{tag}: decision 92c20eb9");
        store.close().await;
    }
    Ok(())
}

#[tokio::test]
async fn a_store_failure_after_a_good_successor_resume_never_falls_through_to_the_predecessor() -> Res {
    let sql =
        [session("P", &[("role", "manager")]), session("F", &[("role", "manager"), ("recycled_from", "P")]), SETTLED.into(), ALERT.into()]
            .concat();
    let (_home, store) = world("settle-deferred-throws", &sql).await?;
    exec(&store, "CREATE TRIGGER forced BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'recycle_fleet_resolved' BEGIN SELECT RAISE(ABORT, 'forced'); END;").await?;
    let run = run(&store, settle(SettleEarly { deferred: vec![pair("P", "F")], ..Default::default() }), Resumer::default()).await;
    assert_eq!(
        run.resumer.calls(),
        [("F".to_owned(), false)],
        "TS's catch-all would also resume the predecessor and reparent a live successor's fleet"
    );
    assert_eq!(column(&store, "sessions", "P", "recycle_settle_pending_for").await?.as_deref(), Some("F"));
    assert_eq!(column(&store, "sessions", "F", "recycled_from").await?.as_deref(), Some("P"));
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_deferred_successor_that_will_not_resume_hands_everything_back_to_the_predecessor() -> Res {
    let sql = [
        session("P", &[("role", "manager")]),
        session(
            "F",
            &[("role", "manager"), ("recycled_from", "P"), ("pending_owner_msg_excerpt", "ask"), ("pending_owner_msg_count", "2")],
        ),
        session("W", &[("role", "worker"), ("parent_session_id", "F")]),
        SETTLED.into(),
    ]
    .concat();
    let (_home, store) = world("settle-deferred-falls", &sql).await?;
    row(&store, "wakes", &[("id", "wk"), ("session_id", "F")]).await?;
    row(&store, "questions", &[("id", "qq"), ("session_id", "F"), ("project_id", "p")]).await?;
    row(&store, "event_triggers", &[("id", "et"), ("target_session_id", "F")]).await?;
    row(&store, "webhook_endpoints", &[("id", "we"), ("path", "we"), ("target_session_id", "F")]).await?;
    row(&store, "connections", &[("id", "c")]).await?;
    row(&store, "poll_jobs", &[("id", "pj"), ("session_id", "F"), ("connection_id", "c")]).await?;
    let run = run(&store, settle(SettleEarly { deferred: vec![pair("P", "F")], ..Default::default() }), Resumer::refusing(&["F"])).await;
    assert_eq!(run.resumer.calls(), [("F".to_owned(), false), ("P".to_owned(), true)]);
    assert_eq!(run.finished.retired, set(&["F"]));
    assert_eq!(run.finished.settle.recovered, ["P"]);
    assert_eq!(column(&store, "sessions", "W", "parent_session_id").await?.as_deref(), Some("P"));
    for (table, col, id) in [
        ("wakes", "session_id", "wk"),
        ("questions", "session_id", "qq"),
        ("event_triggers", "target_session_id", "et"),
        ("webhook_endpoints", "target_session_id", "we"),
        ("poll_jobs", "session_id", "pj"),
    ] {
        assert_eq!(column(&store, table, id, col).await?.as_deref(), Some("P"), "{table} follows the fleet");
    }
    assert_eq!(column(&store, "sessions", "P", "pending_owner_msg_excerpt").await?.as_deref(), Some("ask"));
    assert_eq!(column(&store, "sessions", "F", "recycled_from").await?, None, "the dead successor is unlinked");
    let recovered = kinds(&store, "P", "recycle_fleet_recovered").await?;
    assert_eq!(recovered[0].detail.as_ref().map(|d| d["reparentedWorkers"].clone()), Some(serde_json::json!(1)));
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_deferred_lineage_where_neither_side_resumes_is_stranded_and_the_successor_is_left_untouched() -> Res {
    let sql = [
        session("P", &[("role", "manager"), ("archived_at", TS)]),
        session("F", &[("role", "manager"), ("recycled_from", "P")]),
        SETTLED.into(),
    ]
    .concat();
    let (_home, store) = world("settle-deferred-both", &sql).await?;
    let run =
        run(&store, settle(SettleEarly { deferred: vec![pair("P", "F")], ..Default::default() }), Resumer::refusing(&["F", "P"])).await;
    assert!(run.finished.retired.is_empty(), "NEVER RESURRECT: the successor's lineage is not touched");
    assert_eq!(column(&store, "sessions", "F", "recycled_from").await?.as_deref(), Some("P"));
    assert_eq!(column(&store, "sessions", "F", "archived_at").await?, None);
    assert!(column(&store, "sessions", "P", "last_error")
        .await?
        .is_some_and(|e| e.contains("reached ready durably but could not actually be resumed")));
    assert_eq!(run.finished.settle.stranded, ["P"]);
    store.close().await;
    Ok(())
}

// ---- settle: stranded ----

#[tokio::test]
async fn a_stranded_lineage_says_which_way_it_got_there() -> Res {
    let sql = [
        session("P", &[("archived_at", TS)]),
        session("F", &[]),
        session("P2", &[("archived_at", TS)]),
        session("F2", &[]),
        SETTLED.into(),
    ]
    .concat();
    let (_home, store) = world("settle-stranded", &sql).await?;
    let stranded = |p: &str, f: &str, ready: bool| Stranded {
        predecessor_id: p.into(),
        fresh_id: f.into(),
        successor_reached_ready_but_unlinked: ready,
    };
    let run = run(
        &store,
        settle(SettleEarly { stranded: vec![stranded("P", "F", false), stranded("P2", "F2", true)], ..Default::default() }),
        Resumer::default(),
    )
    .await;
    assert!(run.resumer.calls().is_empty());
    assert_eq!(run.finished.settle.stranded, ["P", "P2"]);
    assert!(column(&store, "sessions", "P", "last_error")
        .await?
        .is_some_and(|e| e.contains("its successor F never reached SessionStart, and")));
    assert!(column(&store, "sessions", "P2", "last_error").await?.is_some_and(|e| e.contains(
        "its successor F2 reached SessionStart and was already superseded by this predecessor in an earlier boot, but that boot's own recovery never completed, and this predecessor is no longer resumable either, and"
    )));
    assert!(run.finished.retired.is_empty());
    store.close().await;
    Ok(())
}

// ---- halted ----

const HALTED: &str = "UPDATE sessions SET halted_recycle_pending_for = 'F' WHERE id = 'P';";

#[tokio::test]
async fn a_halted_recovered_lineage_completes_only_once_its_nudge_is_dispatched() -> Res {
    let sql = [
        session(
            "P",
            &[
                ("role", "manager"),
                ("last_error", "[loom:orphaned-fleet] A halted recycle's successor F is unresumable, and this predecessor"),
            ],
        ),
        session("F", &[("role", "manager")]),
        HALTED.into(),
    ]
    .concat();
    let (_home, store) = world("halted-recovered", &sql).await?;
    queue(&store, "F", "m1", "plain").await?;
    let run = run(&store, halted(HaltedEarly { recovered: vec![moved("P", "F", 2)], ..Default::default() }), Resumer::default()).await;
    assert!(run.resumer.calls().is_empty(), "a halted recovery never resumes: the predecessor is still live");
    assert_eq!(run.finished.retired, set(&["F"]));
    assert_eq!(run.finished.halted.recovered, ["P"]);
    assert_eq!(column(&store, "sessions", "P", "last_error").await?, None, "its own earlier banner is cleared");
    assert_eq!(column(&store, "sessions", "P", "halted_recycle_pending_for").await?, None);
    let done = kinds(&store, "P", "recycle_fleet_recovered").await?;
    assert_eq!(
        (done.len(), done[0].detail.clone()),
        (1, Some(serde_json::json!({"deadSuccessorId": "F", "oldStillLive": true, "reparentedWorkers": 2})))
    );
    assert_eq!(run.sink.intents.lock().unwrap().len(), 1);
    assert!(run.sink.intents.lock().unwrap()[0]
        .text
        .starts_with("[loom:recycle-failed] a daemon restart found your halted recycle's successor F unresumable"));
    assert!(column(&store, "sessions", "F", "archived_at").await?.is_some());
    assert_eq!(store.queued_messages_unresolved_for_worker("P".into()).await?.len(), 1);
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn only_the_exact_halted_banner_is_cleared_never_another_orphaned_fleet_banner() -> Res {
    let sql = [
        session("P", &[("role", "manager"), ("last_error", "[loom:orphaned-fleet] a different banner")]),
        session("F", &[("role", "manager")]),
        HALTED.into(),
    ]
    .concat();
    let (_home, store) = world("halted-banner", &sql).await?;
    run(&store, halted(HaltedEarly { recovered: vec![moved("P", "F", 0)], ..Default::default() }), Resumer::default()).await;
    assert_eq!(column(&store, "sessions", "P", "last_error").await?.as_deref(), Some("[loom:orphaned-fleet] a different banner"));
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn an_undispatched_nudge_leaves_the_halted_marker_set_and_the_completion_unfiled_for_a_later_boot() -> Res {
    let sql = [session("P", &[("role", "manager")]), session("F", &[("role", "manager")]), HALTED.into()].concat();
    let (_home, store) = world("halted-undispatched", &sql).await?;
    let run = run_with(
        &store,
        halted(HaltedEarly { recovered: vec![moved("P", "F", 1)], ..Default::default() }),
        Resumer::default(),
        Dispatch::NotDispatched,
        CancellationToken::new(),
    )
    .await;
    assert_eq!(column(&store, "sessions", "P", "halted_recycle_pending_for").await?.as_deref(), Some("F"));
    assert!(kinds(&store, "P", "recycle_fleet_recovered").await?.is_empty());
    assert!(run.finished.halted.recovered.is_empty());
    assert_eq!(run.finished.retired, set(&["F"]), "the successor is still archived and retired");
    assert!(column(&store, "sessions", "F", "archived_at").await?.is_some());
    store.close().await;
    Ok(())
}

/// A registry with no session in it: the predecessor of a late pass is not live yet.
struct Quiet;

impl SessionRecorder for Quiet {
    fn record_busy(&self, _session_id: &str, _busy: bool) {}

    fn record_exit(&self, _session_id: &str, _exit: ExitRecord) -> RecordFuture {
        Box::pin(async { Ok(()) })
    }

    fn record_exit_failed(self: Arc<Self>, session_id: &str, exit: ExitRecord, _info: SpawnFailureInfo) -> RecordFuture {
        self.record_exit(session_id, exit)
    }
}

/// What the early pass lists on a boot: the halted lineage while its marker is still set.
async fn early_of_boot(store: &Store) -> Res<ReconcileEarly> {
    let still_halted = column(store, "sessions", "P", "halted_recycle_pending_for").await?.is_some();
    Ok(halted(HaltedEarly { recovered: if still_halted { vec![moved("P", "F", 1)] } else { Vec::new() }, ..Default::default() }))
}

/// Decision 0d4effab, UPDATED: the nudge goes through the REAL sink to a predecessor that is not live, which records it and answers `Recorded`. That
/// is complete (TS answers dispatched once the record exists), so the lineage ends after the FIRST boot and the second boot writes nothing more.
#[tokio::test]
async fn a_halted_recovered_lineage_with_no_live_predecessor_is_complete_after_one_boot_with_one_record() -> Res {
    let sql = [session("P", &[("role", "manager")]), session("F", &[("role", "manager")]), HALTED.into()].concat();
    let (_home, store) = world("halted-recorded", &sql).await?;
    let sink = Arc::new(DurableNudges::new(store.clone(), SessionRegistry::new(Arc::new(Quiet))));
    for boot in 1..=2 {
        let late = LateReconcile::new(store.clone(), Arc::new(Resumer::default()), Arc::clone(&sink));
        let finished = late.finish(early_of_boot(&store).await?, CancellationToken::new()).await;
        if boot == 1 {
            assert_eq!(finished.halted.recovered, ["P"], "boot 1 completes the lineage");
            assert_eq!(column(&store, "sessions", "P", "halted_recycle_pending_for").await?, None, "boot 1 clears the marker");
        }
        let records = store.queued_messages_unresolved_for_worker("P".into()).await?;
        assert_eq!(records.len(), 1, "boot {boot}: exactly one [loom:recycle-failed] record: {records:?}");
        assert_eq!(kinds(&store, "P", "recycle_fleet_recovered").await?.len(), 1, "boot {boot}: the completion is filed once");
    }
    assert!(sink.stop(Duration::from_secs(5)).await, "the sink's tasks ended");
    drop(sink);
    tokio::time::timeout(Duration::from_secs(20), store.close()).await.expect("the store closed: nothing still holds it");
    Ok(())
}

/// The other half of `Recorded`: a predecessor that is not live AND a record that cannot be written leaves the nudge in no one's hands, so the halted
/// lineage keeps its marker and files no completion, for a later boot to retry.
#[tokio::test]
async fn a_halted_recovered_lineage_whose_nudge_could_not_even_be_recorded_keeps_its_marker() -> Res {
    let sql = [session("P", &[("role", "manager")]), session("F", &[("role", "manager")]), HALTED.into()].concat();
    let (_home, store) = world("halted-not-recorded", &sql).await?;
    exec(
        &store,
        "CREATE TRIGGER no_queued_record BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'session_message_queued' BEGIN SELECT RAISE(ABORT, 'no'); END;",
    )
    .await?;
    let sink = Arc::new(DurableNudges::new(store.clone(), SessionRegistry::new(Arc::new(Quiet))));
    let late = LateReconcile::new(store.clone(), Arc::new(Resumer::default()), Arc::clone(&sink));
    let finished = late.finish(early_of_boot(&store).await?, CancellationToken::new()).await;
    assert!(finished.halted.recovered.is_empty(), "a nudge nobody took over does not complete the lineage");
    assert_eq!(column(&store, "sessions", "P", "halted_recycle_pending_for").await?.as_deref(), Some("F"), "the marker stays");
    assert!(kinds(&store, "P", "recycle_fleet_recovered").await?.is_empty());
    assert!(store.queued_messages_unresolved_for_worker("P".into()).await?.is_empty());
    drop(late);
    assert!(sink.stop(Duration::from_secs(5)).await, "the sink's tasks ended");
    drop(sink);
    tokio::time::timeout(Duration::from_secs(20), store.close()).await.expect("the store closed: nothing still holds it");
    Ok(())
}

#[tokio::test]
async fn a_rerun_after_the_completion_was_filed_only_clears_the_marker_and_nudges_nobody() -> Res {
    let sql = [session("P", &[("role", "manager")]), session("F", &[("role", "manager")]), HALTED.into()].concat();
    let (_home, store) = world("halted-rerun", &sql).await?;
    store
        .event_append(loom_store::EventInput {
            manager_session_id: "P".into(),
            kind: "recycle_fleet_recovered".into(),
            detail: serde_json::json!({"deadSuccessorId": "F"}),
            worker_session_id: None,
            task_id: None,
        })
        .await?;
    let run = run(&store, halted(HaltedEarly { recovered: vec![moved("P", "F", 0)], ..Default::default() }), Resumer::default()).await;
    assert!(run.sink.intents.lock().unwrap().is_empty());
    assert_eq!(kinds(&store, "P", "recycle_fleet_recovered").await?.len(), 1, "no duplicate event");
    assert_eq!(column(&store, "sessions", "P", "halted_recycle_pending_for").await?, None);
    assert_eq!(run.finished.halted.recovered, ["P"]);
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_both_dead_lineage_is_consolidated_as_bookkeeping_and_the_predecessor_joins_the_consolidated_set() -> Res {
    let sql = [
        session("P", &[("role", "manager"), ("archived_at", TS)]),
        session("F", &[("role", "manager")]),
        session("W1", &[("role", "worker"), ("parent_session_id", "P"), ("task_id", "t1")]),
        session("X1", &[("role", "reviewer"), ("parent_session_id", "P")]),
        HALTED.into(),
    ]
    .concat();
    let (_home, store) = world("halted-consolidated", &sql).await?;
    let run = run(&store, halted(HaltedEarly { consolidated: vec![moved("P", "F", 2)], ..Default::default() }), Resumer::default()).await;
    assert!(run.resumer.calls().is_empty(), "never resumed, only made visible");
    assert_eq!(
        (run.finished.consolidated, run.finished.retired),
        (set(&["P"]), set(&["F"])),
        "the PREDECESSOR is consolidated, the successor retired"
    );
    assert_eq!(column(&store, "sessions", "P", "archived_at").await?, None);
    assert_eq!(column(&store, "sessions", "P", "process_state").await?.as_deref(), Some("exited"));
    assert_eq!(
        column(&store, "sessions", "P", "last_error").await?.as_deref(),
        Some("[loom:orphaned-fleet] A halted recycle's successor F is unresumable, and this predecessor is also not resumable this boot — its fleet (2 child session(s), plus whatever wakes/questions/pending had transferred) has been consolidated back onto THIS session as bookkeeping only. No automatic owner exists; a human must intervene (reassign the workers or start a new manager).")
    );
    let events = kinds(&store, "P", "recycle_split_lineage_consolidated").await?;
    assert_eq!(events.len(), 1);
    let detail = events[0].detail.clone().unwrap();
    assert_eq!(
        (&detail["deadSuccessorId"], &detail["childSessionCount"], &detail["workersTruncated"]),
        (&serde_json::json!("F"), &serde_json::json!(2), &serde_json::json!(false))
    );
    assert_eq!(detail["workers"].as_array().map(Vec::len), Some(1), "only worker-role children are listed");
    assert_eq!(
        (&detail["workers"][0]["workerSessionId"], &detail["workers"][0]["taskId"]),
        (&serde_json::json!("W1"), &serde_json::json!("t1"))
    );
    assert_eq!(column(&store, "sessions", "P", "halted_recycle_pending_for").await?, None);
    assert!(run.sink.intents.lock().unwrap().is_empty(), "a consolidated predecessor is not nudged");
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn the_consolidated_worker_list_is_capped_and_says_so() -> Res {
    let mut sql = vec![session("P", &[("role", "manager")]), session("F", &[("role", "manager")]), HALTED.to_owned()];
    for n in 0..21 {
        sql.push(session(&format!("W{n}"), &[("role", "worker"), ("parent_session_id", "P")]));
    }
    let (_home, store) = world("halted-cap", &sql.concat()).await?;
    run(&store, halted(HaltedEarly { consolidated: vec![moved("P", "F", 21)], ..Default::default() }), Resumer::default()).await;
    let detail = kinds(&store, "P", "recycle_split_lineage_consolidated").await?[0].detail.clone().unwrap();
    assert_eq!(
        (detail["workers"].as_array().map(Vec::len), &detail["workersTruncated"], &detail["childSessionCount"]),
        (Some(20), &serde_json::json!(true), &serde_json::json!(21))
    );
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_consolidation_rerun_files_no_second_event() -> Res {
    let sql = [session("P", &[("role", "manager")]), session("F", &[("role", "manager")]), HALTED.into()].concat();
    let (_home, store) = world("halted-consolidated-rerun", &sql).await?;
    store
        .event_append(loom_store::EventInput {
            manager_session_id: "P".into(),
            kind: "recycle_split_lineage_consolidated".into(),
            detail: serde_json::json!({"deadSuccessorId": "F"}),
            worker_session_id: None,
            task_id: None,
        })
        .await?;
    let run = run(&store, halted(HaltedEarly { consolidated: vec![moved("P", "F", 0)], ..Default::default() }), Resumer::default()).await;
    assert_eq!(kinds(&store, "P", "recycle_split_lineage_consolidated").await?.len(), 1);
    assert_eq!(column(&store, "sessions", "P", "halted_recycle_pending_for").await?, None);
    assert_eq!(run.finished.consolidated, set(&["P"]), "still consolidated this boot");
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn an_open_alert_whose_successor_is_resumable_is_named_and_left_open() -> Res {
    let sql = [session("P", &[("role", "manager")]), session("F", &[("role", "manager"), ("recycled_from", "P")]), ALERT.into()].concat();
    let (_home, store) = world("halted-pending", &sql).await?;
    let run = run(&store, halted(HaltedEarly { pending_resolution: vec![pair("P", "F")], ..Default::default() }), Resumer::default()).await;
    assert_eq!(run.finished.halted.pending_resolution, ["F"]);
    assert!(run.resumer.calls().is_empty());
    assert!(kinds(&store, "P", "recycle_fleet_resolved").await?.is_empty(), "the observer is not ported: the alert stays open");
    assert_eq!(column(&store, "sessions", "F", "recycled_from").await?.as_deref(), Some("P"));
    store.close().await;
    Ok(())
}

// ---- both ----

#[tokio::test]
async fn a_stop_before_a_row_leaves_every_marker_set_and_touches_nothing() -> Res {
    let sql = [session("P", &[("role", "manager")]), session("F", &[("role", "manager")]), SETTLED.into()].concat();
    let (_home, store) = world("cancelled", &sql).await?;
    let cancel = CancellationToken::new();
    cancel.cancel();
    let early = ReconcileEarly {
        settle: SettleEarly { recovered: vec![moved("P", "F", 1)], ..Default::default() },
        halted: HaltedEarly { consolidated: vec![moved("P", "F", 1)], ..Default::default() },
    };
    let run = run_with(&store, early, Resumer::default(), Dispatch::Dispatched, cancel).await;
    assert_eq!(run.finished, Finished::default());
    assert!(run.resumer.calls().is_empty());
    assert_eq!(column(&store, "sessions", "P", "recycle_settle_pending_for").await?.as_deref(), Some("F"));
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_failed_reparent_write_in_the_deferred_hand_back_still_leaves_the_successor_retired() -> Res {
    let sql = [session("P", &[("role", "manager")]), session("F", &[("role", "manager"), ("recycled_from", "P")]), SETTLED.into()].concat();
    let (_home, store) = world("settle-deferred-retired", &sql).await?;
    row(&store, "wakes", &[("id", "wk"), ("session_id", "F")]).await?;
    exec(&store, "CREATE TRIGGER forced BEFORE UPDATE ON wakes BEGIN SELECT RAISE(ABORT, 'forced'); END;").await?;
    let run = run(&store, settle(SettleEarly { deferred: vec![pair("P", "F")], ..Default::default() }), Resumer::refusing(&["F"])).await;
    assert_eq!(run.resumer.calls(), [("F".to_owned(), false), ("P".to_owned(), true)]);
    assert_eq!(run.finished.retired, set(&["F"]), "the exclusion is in effect although the hand-back threw");
    assert_eq!(
        column(&store, "sessions", "P", "recycle_settle_pending_for").await?.as_deref(),
        Some("F"),
        "the marker stays for the next boot"
    );
    assert!(run.finished.settle.recovered.is_empty());
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_stop_after_the_recovered_rows_leaves_the_deferred_and_stranded_ones_alone() -> Res {
    let sql = [
        session("P1", &[("role", "manager")]),
        session("F1", &[("role", "manager")]),
        session("P2", &[("role", "manager")]),
        session("F2", &[("role", "manager")]),
        session("P3", &[("role", "manager")]),
        session("F3", &[("role", "manager")]),
        "UPDATE sessions SET recycle_settle_pending_for = 'F1' WHERE id = 'P1';
         UPDATE sessions SET recycle_settle_pending_for = 'F2' WHERE id = 'P2';
         UPDATE sessions SET recycle_settle_pending_for = 'F3' WHERE id = 'P3';"
            .into(),
    ]
    .concat();
    let (_home, store) = world("settle-stop-recovered", &sql).await?;
    let stop = CancellationToken::new();
    let early = SettleEarly {
        recovered: vec![moved("P1", "F1", 0)],
        deferred: vec![pair("P2", "F2")],
        stranded: vec![Stranded { predecessor_id: "P3".into(), fresh_id: "F3".into(), successor_reached_ready_but_unlinked: false }],
    };
    let run = run_on(&store, settle(early), Resumer::stopping(&stop), Sink::answering(Dispatch::Dispatched), stop).await;
    assert_eq!(run.resumer.calls(), [("P1".to_owned(), true)], "the stop ends the phase before the deferred row");
    assert_eq!(run.finished.settle.recovered, ["P1"]);
    assert_eq!(column(&store, "sessions", "P2", "recycle_settle_pending_for").await?.as_deref(), Some("F2"));
    assert_eq!(column(&store, "sessions", "P3", "recycle_settle_pending_for").await?.as_deref(), Some("F3"));
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_stop_after_the_deferred_rows_leaves_the_stranded_ones_alone() -> Res {
    let sql = [
        session("P2", &[("role", "manager")]),
        session("F2", &[("role", "manager")]),
        session("P3", &[("role", "manager")]),
        session("F3", &[("role", "manager")]),
        "UPDATE sessions SET recycle_settle_pending_for = 'F2' WHERE id = 'P2';
         UPDATE sessions SET recycle_settle_pending_for = 'F3' WHERE id = 'P3';"
            .into(),
    ]
    .concat();
    let (_home, store) = world("settle-stop-deferred", &sql).await?;
    let stop = CancellationToken::new();
    let early = SettleEarly {
        deferred: vec![pair("P2", "F2")],
        stranded: vec![Stranded { predecessor_id: "P3".into(), fresh_id: "F3".into(), successor_reached_ready_but_unlinked: false }],
        ..Default::default()
    };
    let run = run_on(&store, settle(early), Resumer::stopping(&stop), Sink::answering(Dispatch::Dispatched), stop).await;
    assert_eq!(run.finished.settle.confirmed_live, ["F2"]);
    assert!(run.finished.settle.stranded.is_empty());
    assert_eq!(column(&store, "sessions", "P3", "recycle_settle_pending_for").await?.as_deref(), Some("F3"));
    assert_eq!(column(&store, "sessions", "P3", "last_error").await?, None, "no banner for a row the stop never reached");
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_stop_after_the_halted_recovered_rows_leaves_the_consolidated_ones_alone() -> Res {
    let sql = [
        session("P1", &[("role", "manager")]),
        session("F1", &[("role", "manager")]),
        session("P2", &[("role", "manager")]),
        session("F2", &[("role", "manager")]),
        "UPDATE sessions SET halted_recycle_pending_for = 'F1' WHERE id = 'P1';
         UPDATE sessions SET halted_recycle_pending_for = 'F2' WHERE id = 'P2';"
            .into(),
    ]
    .concat();
    let (_home, store) = world("halted-stop-recovered", &sql).await?;
    let stop = CancellationToken::new();
    let sink = Sink { dispatch: Dispatch::Dispatched, intents: Mutex::default(), stop: Some(stop.clone()) };
    let early = HaltedEarly { recovered: vec![moved("P1", "F1", 0)], consolidated: vec![moved("P2", "F2", 0)], ..Default::default() };
    let run = run_on(&store, halted(early), Resumer::default(), sink, stop).await;
    assert_eq!(run.finished.halted.recovered, ["P1"]);
    assert!(run.finished.consolidated.is_empty() && run.finished.halted.consolidated.is_empty());
    assert_eq!(column(&store, "sessions", "P2", "halted_recycle_pending_for").await?.as_deref(), Some("F2"));
    assert_eq!(column(&store, "sessions", "F2", "archived_at").await?, None);
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_stop_before_the_halted_recovered_rows_touches_nothing() -> Res {
    let sql = [session("P", &[("role", "manager")]), session("F", &[("role", "manager")]), HALTED.into()].concat();
    let (_home, store) = world("halted-stop-before", &sql).await?;
    let stop = CancellationToken::new();
    stop.cancel();
    let run = run_with(
        &store,
        halted(HaltedEarly { recovered: vec![moved("P", "F", 0)], ..Default::default() }),
        Resumer::default(),
        Dispatch::Dispatched,
        stop,
    )
    .await;
    assert_eq!(run.finished, Finished::default());
    assert!(run.sink.intents.lock().unwrap().is_empty());
    assert_eq!(column(&store, "sessions", "P", "halted_recycle_pending_for").await?.as_deref(), Some("F"));
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_failed_settle_marker_clear_files_no_recovery_event() -> Res {
    let sql = [session("P", &[("role", "manager")]), session("F", &[("role", "manager")]), SETTLED.into()].concat();
    let (_home, store) = world("settle-one-call", &sql).await?;
    exec(&store, "CREATE TRIGGER forced BEFORE UPDATE OF recycle_settle_pending_for ON sessions WHEN NEW.recycle_settle_pending_for IS NULL BEGIN SELECT RAISE(ABORT, 'forced'); END;").await?;
    let run = run(&store, settle(SettleEarly { recovered: vec![moved("P", "F", 1)], ..Default::default() }), Resumer::default()).await;
    assert!(kinds(&store, "P", "recycle_fleet_recovered").await?.is_empty(), "the event and the clear are one transaction");
    assert_eq!(column(&store, "sessions", "P", "recycle_settle_pending_for").await?.as_deref(), Some("F"));
    assert!(run.finished.settle.recovered.is_empty());
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_failed_settle_marker_clear_leaves_a_stranded_row_with_no_event() -> Res {
    let sql = [session("P", &[("role", "manager"), ("archived_at", TS)]), session("F", &[("role", "manager")]), SETTLED.into()].concat();
    let (_home, store) = world("stranded-one-call", &sql).await?;
    exec(&store, "CREATE TRIGGER forced BEFORE UPDATE OF recycle_settle_pending_for ON sessions WHEN NEW.recycle_settle_pending_for IS NULL BEGIN SELECT RAISE(ABORT, 'forced'); END;").await?;
    let early = SettleEarly {
        stranded: vec![Stranded { predecessor_id: "P".into(), fresh_id: "F".into(), successor_reached_ready_but_unlinked: false }],
        ..Default::default()
    };
    run(&store, settle(early), Resumer::default()).await;
    assert!(kinds(&store, "P", "recycle_fleet_stranded_across_restart").await?.is_empty());
    assert_eq!(column(&store, "sessions", "P", "recycle_settle_pending_for").await?.as_deref(), Some("F"));
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn the_settle_runs_before_the_halted_phase() -> Res {
    let sql = [
        session("P", &[("role", "manager")]),
        session("F", &[("role", "manager")]),
        session("P2", &[("role", "manager")]),
        session("F2", &[("role", "manager")]),
        SETTLED.into(),
        "UPDATE sessions SET halted_recycle_pending_for = 'F2' WHERE id = 'P2';".into(),
    ]
    .concat();
    let (_home, store) = world("order", &sql).await?;
    let early = ReconcileEarly {
        settle: SettleEarly { recovered: vec![moved("P", "F", 0)], ..Default::default() },
        halted: HaltedEarly { recovered: vec![moved("P2", "F2", 0)], ..Default::default() },
    };
    let run = run(&store, early, Resumer::default()).await;
    let order: Vec<String> = run.sink.intents.lock().unwrap().iter().map(|i| i.session_id.clone()).collect();
    assert_eq!(order, ["P", "P2"]);
    assert_eq!(run.finished.retired, set(&["F", "F2"]));
    store.close().await;
    Ok(())
}
