//! The session delta against a real store. A wait is on a frame the hub delivers; "no extra frame" is shown by a later sentinel id arriving
//! next, never by a quiet period.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use tokio::time::timeout;

use super::*;
use crate::fixture::{rig, Rig};
use crate::fleet::Connection;

const BOUND: Duration = Duration::from_secs(30);
const SHORT: Duration = Duration::from_millis(5);
const NEVER: Duration = Duration::from_secs(3600);

/// The `/ws/fleet` upsert key set the judge pins (`ws-fleet-deltas.upsert-session-keys`).
const GOLDEN_KEYS: &str = include_str!("../../../../judge/goldens/ws-fleet-deltas.upsert-session-keys.json");

async fn plant(store: &Store, ids: &[&str]) {
    let rows: String = ids
        .iter()
        .map(|id| {
            format!(
                "INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, busy, created_at, last_activity)
                 VALUES ('{id}', 'fp', 'fa', '/w', 'live', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');"
            )
        })
        .collect();
    let sql = format!(
        "INSERT OR IGNORE INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('fp', 'fp', '/r', '/v', '2026-01-01T00:00:00.000Z');
         INSERT OR IGNORE INTO agents (id, project_id, name) VALUES ('fa', 'fp', 'fa');{rows}"
    );
    store.call(move |conn| Ok(conn.execute_batch(&sql)?)).await.unwrap();
}

async fn run(store: &Store, sql: &'static str) {
    store.call(move |conn| Ok(conn.execute_batch(sql)?)).await.unwrap();
}

/// Parks the DB thread inside one job until the returned sender sends or is dropped, so a read queued afterwards waits behind it. The job runs
/// its closure BEFORE the caller is answered, which is why this holds a `store.call` and not a `set_job_hook` (that hook runs after the job).
async fn hold_db(store: &Store) -> std::sync::mpsc::Sender<()> {
    let (release, held) = std::sync::mpsc::channel::<()>();
    let (parked_tx, parked_rx) = tokio::sync::oneshot::channel::<()>();
    let store = store.clone();
    tokio::spawn(async move {
        let _ = store
            .call(move |_| {
                let _ = parked_tx.send(());
                let _ = held.recv();
                Ok(())
            })
            .await;
    });
    parked_rx.await.expect("the DB thread parked inside the held job");
    release
}

/// Resolves once at least `n` jobs wait behind the one the DB thread is running.
async fn queued_jobs(store: &Store, n: usize) {
    while store.pending_jobs() < n {
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
}

async fn next(connection: &mut Connection) -> Value {
    let frame = timeout(BOUND, connection.frames.recv()).await.expect("a frame within the bound").expect("the hub is alive");
    serde_json::from_str(&frame).unwrap()
}

/// A feed over the rig's hub and store, one connected socket past its hello, and a count of the store jobs run from now on.
async fn feed_with_client(rig: &Rig, interval: Duration) -> (SessionFeed, Connection, Arc<AtomicUsize>) {
    let counted = Arc::new(AtomicUsize::new(0));
    let seen = Arc::clone(&counted);
    rig.state.store.set_job_hook(move || {
        seen.fetch_add(1, Ordering::SeqCst);
    });
    let feed = SessionFeed::with_interval(rig.state.fleet.clone(), rig.state.store.clone(), Handle::current(), interval);
    let mut connection = rig.state.fleet.connect().expect("under the connection cap");
    assert_eq!(next(&mut connection).await, json!({ "t": "hello", "v": 1 }));
    (feed, connection, counted)
}

fn upsert_id(frame: &Value) -> (&str, &str) {
    (frame["t"].as_str().unwrap_or_default(), frame["session"]["id"].as_str().unwrap_or_default())
}

#[test]
fn a_missing_row_is_a_remove_frame_carrying_the_id() {
    assert_eq!(frame_for("gone", Ok(None)), Some(json!({ "t": "session:remove", "id": "gone" })));
}

#[test]
fn a_fault_reading_an_id_sends_nothing_for_it() {
    assert_eq!(frame_for("bad", Err(StoreError::Panicked)), None);
}

#[tokio::test]
async fn a_live_row_is_an_upsert_with_the_judge_key_set_the_rest_row_and_the_three_null_projections() {
    let rig = rig().await;
    let item = rig.state.store.list_sessions().await.unwrap().into_iter().next().expect("the fixture database has a session");
    let frame = frame_for(&item.session.id, Ok(Some(item.clone()))).expect("a live row has a frame");
    assert_eq!(frame["t"], "session:upsert");
    assert_eq!(frame.as_object().unwrap().len(), 2, "only `t` and `session`");
    let mut keys: Vec<&str> = frame["session"].as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort_unstable();
    let golden: Vec<String> = serde_json::from_str(GOLDEN_KEYS).unwrap();
    assert_eq!(keys, golden);
    for projection in ["pendingMerge", "modalHold", "drainBlock"] {
        assert_eq!(frame["session"][projection], Value::Null, "{projection}");
    }
    let (_, rest) = rig.call("GET", "/api/sessions", "").await;
    let row = rest.as_array().unwrap().iter().find(|r| r["id"] == item.session.id.as_str()).expect("REST lists the same row");
    assert_eq!(&frame["session"], row, "the frame's session is the REST row");
}

#[tokio::test]
async fn a_burst_on_two_ids_is_one_store_job_and_one_frame_each_in_first_marked_order() {
    let rig = rig().await;
    plant(&rig.state.store, &["s1", "s2"]).await;
    let (feed, mut connection, jobs) = feed_with_client(&rig, SHORT).await;
    for id in ["s1", "s1", "s2", "s1"] {
        feed.mark_dirty(id);
    }
    let first = next(&mut connection).await;
    let second = next(&mut connection).await;
    assert_eq!((upsert_id(&first), upsert_id(&second)), (("session:upsert", "s1"), ("session:upsert", "s2")));
    assert_eq!(jobs.load(Ordering::SeqCst), 1, "the whole batch is read in one job");
    feed.mark_dirty("sentinel");
    assert_eq!(next(&mut connection).await, json!({ "t": "session:remove", "id": "sentinel" }), "no duplicate frame came before it");
    assert_eq!(feed.queued(), (0, false));
}

#[tokio::test]
async fn a_live_row_is_an_upsert_and_a_missing_or_archived_one_is_a_remove() {
    let rig = rig().await;
    plant(&rig.state.store, &["live", "archived"]).await;
    run(&rig.state.store, "UPDATE sessions SET archived_at = '2026-02-01T00:00:00.000Z' WHERE id = 'archived'").await;
    let (feed, mut connection, _) = feed_with_client(&rig, SHORT).await;
    for id in ["live", "archived", "nope"] {
        feed.mark_dirty(id);
    }
    assert_eq!(upsert_id(&next(&mut connection).await), ("session:upsert", "live"));
    assert_eq!(next(&mut connection).await, json!({ "t": "session:remove", "id": "archived" }));
    assert_eq!(next(&mut connection).await, json!({ "t": "session:remove", "id": "nope" }));
}

#[tokio::test]
async fn an_id_whose_read_fails_is_skipped_and_the_others_in_the_batch_still_flush() {
    let rig = rig().await;
    plant(&rig.state.store, &["bad", "good"]).await;
    run(&rig.state.store, "UPDATE sessions SET busy = 'x' WHERE id = 'bad'").await;
    let (feed, mut connection, _) = feed_with_client(&rig, SHORT).await;
    feed.mark_dirty("bad");
    feed.mark_dirty("good");
    assert_eq!(upsert_id(&next(&mut connection).await), ("session:upsert", "good"));
    feed.mark_dirty("sentinel");
    assert_eq!(next(&mut connection).await["id"], "sentinel", "the faulty id sent nothing");
}

#[tokio::test]
async fn with_no_socket_connected_a_mark_accumulates_nothing_arms_no_timer_and_reads_nothing() {
    let rig = rig().await;
    let jobs = Arc::new(AtomicUsize::new(0));
    let seen = Arc::clone(&jobs);
    rig.state.store.set_job_hook(move || {
        seen.fetch_add(1, Ordering::SeqCst);
    });
    let feed = SessionFeed::with_interval(rig.state.fleet.clone(), rig.state.store.clone(), Handle::current(), SHORT);
    feed.mark_dirty("s");
    assert_eq!(feed.queued(), (0, false));
    feed.flush().await;
    assert_eq!(jobs.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_flush_with_nothing_queued_or_with_the_last_socket_gone_reads_nothing_and_clears_the_batch() {
    let rig = rig().await;
    let (feed, connection, jobs) = feed_with_client(&rig, NEVER).await;
    feed.flush().await;
    assert_eq!(jobs.load(Ordering::SeqCst), 0, "an empty batch");
    feed.mark_dirty("s");
    assert_eq!(feed.queued(), (1, true));
    rig.state.fleet.disconnect(connection.id);
    feed.flush().await;
    assert_eq!((jobs.load(Ordering::SeqCst), feed.queued()), (0, (0, false)), "no socket at fire time");
}

/// Virtual time lets the interval pass while the DB thread is held; the clock is resumed before anything waits on the real thread.
#[tokio::test(start_paused = true)]
async fn a_mark_during_a_read_issues_no_second_read_and_the_last_frame_for_the_id_is_the_fresh_row() {
    let rig = rig().await;
    let store = rig.state.store.clone();
    plant(&store, &["x"]).await;
    run(&store, "UPDATE sessions SET title = 'old' WHERE id = 'x'").await;
    let (feed, mut connection, _) = feed_with_client(&rig, SHORT).await;
    let release = hold_db(&store).await;
    feed.mark_dirty("x");
    queued_jobs(&store, 1).await;
    let update = {
        let store = store.clone();
        tokio::spawn(async move { store.call(|conn| Ok(conn.execute("UPDATE sessions SET title = 'new' WHERE id = 'x'", [])?)).await })
    };
    queued_jobs(&store, 2).await;
    feed.mark_dirty("x");
    tokio::time::sleep(SHORT * 4).await;
    assert_eq!(store.pending_jobs(), 2, "the mark waits in the batch: no second read is issued while the first is in flight");
    tokio::time::resume();
    release.send(()).unwrap();
    update.await.unwrap().unwrap();
    let (stale, fresh) = (next(&mut connection).await, next(&mut connection).await);
    assert_eq!((stale["session"]["title"].as_str(), fresh["session"]["title"].as_str()), (Some("old"), Some("new")));
    feed.mark_dirty("sentinel");
    assert_eq!(next(&mut connection).await, json!({ "t": "session:remove", "id": "sentinel" }), "no frame for x came after the fresh one");
}

#[tokio::test]
async fn a_mark_during_a_read_is_not_lost_it_is_flushed_once_the_read_ends() {
    let rig = rig().await;
    let store = rig.state.store.clone();
    plant(&store, &["x", "y"]).await;
    let (feed, mut connection, _) = feed_with_client(&rig, SHORT).await;
    let release = hold_db(&store).await;
    feed.mark_dirty("x");
    queued_jobs(&store, 1).await;
    feed.mark_dirty("y");
    release.send(()).unwrap();
    assert_eq!(upsert_id(&next(&mut connection).await), ("session:upsert", "x"));
    assert_eq!(upsert_id(&next(&mut connection).await), ("session:upsert", "y"), "the mark made during the read has its own frame");
}

/// The one read of a batch panics (a task's panic is caught by the runtime, so only the unwind guard releases `armed`); a later mark must arm a new
/// flush and reach the socket. The wait is on the queue state the guard writes, then on the delivered frame.
#[tokio::test]
async fn a_panicking_flush_leaves_the_next_mark_able_to_arm() {
    let rig = rig().await;
    plant(&rig.state.store, &["boom", "after"]).await;
    let (feed, mut connection, _) = feed_with_client(&rig, SHORT).await;
    feed.0.panic_once.store(true, Ordering::SeqCst);
    feed.mark_dirty("boom");
    timeout(BOUND, async {
        while feed.0.panic_once.load(Ordering::SeqCst) || feed.queued() != (0, false) {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .expect("the panicking flush released `armed`");
    feed.mark_dirty("after");
    assert_eq!(upsert_id(&next(&mut connection).await), ("session:upsert", "after"));
}

#[tokio::test]
async fn shutdown_awaits_a_flush_that_is_reading_so_its_frames_are_broadcast() {
    let rig = rig().await;
    let store = rig.state.store.clone();
    plant(&store, &["x"]).await;
    let (feed, mut connection, _) = feed_with_client(&rig, SHORT).await;
    let release = hold_db(&store).await;
    feed.mark_dirty("x");
    queued_jobs(&store, 1).await;
    let stopping = tokio::spawn({
        let feed = feed.clone();
        async move { feed.shutdown().await }
    });
    release.send(()).unwrap();
    timeout(BOUND, stopping).await.expect("shutdown settled").unwrap();
    let frame: Value =
        serde_json::from_str(&connection.frames.try_recv().expect("the read batch was broadcast before shutdown returned")).unwrap();
    assert_eq!(upsert_id(&frame), ("session:upsert", "x"));
}

#[tokio::test]
async fn shutdown_drops_a_batch_that_only_waits_on_the_timer_and_a_later_mark_does_nothing() {
    let rig = rig().await;
    plant(&rig.state.store, &["x"]).await;
    let (feed, mut connection, jobs) = feed_with_client(&rig, NEVER).await;
    feed.mark_dirty("x");
    assert_eq!(feed.queued(), (1, true));
    timeout(BOUND, feed.shutdown()).await.expect("shutdown settled with the timer still sleeping");
    assert_eq!(feed.queued(), (0, false));
    feed.mark_dirty("x");
    assert_eq!(feed.queued(), (0, false), "a mark after shutdown is ignored");
    assert!(connection.frames.try_recv().is_err(), "the dropped batch sent nothing");
    assert_eq!(jobs.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn arming_a_closed_feed_spawns_no_timer() {
    let rig = rig().await;
    let (feed, _connection, _) = feed_with_client(&rig, SHORT).await;
    timeout(BOUND, feed.shutdown()).await.expect("shutdown settled");
    feed.arm();
    assert!(feed.pending().task.is_none(), "a timer armed after shutdown would hold the store open");
}

/// The reference sends `{...row, pendingMerge, modalHold, drainBlock}` with the row built by `toSession` (db.ts 12883-12948) plus the two names.
const REFERENCE_KEY_ORDER: [&str; 52] = [
    "id",
    "projectId",
    "agentId",
    "engineSessionId",
    "title",
    "reachedReadyAt",
    "cwd",
    "processState",
    "resumability",
    "busy",
    "createdAt",
    "lastActivity",
    "lastError",
    "role",
    "browserTesting",
    "documentConversion",
    "restrictedTools",
    "noCommit",
    "skills",
    "connections",
    "vaultWrite",
    "companionLeadMode",
    "scheduledSpawn",
    "capabilities",
    "harness",
    "codexProvider",
    "parentSessionId",
    "taskId",
    "worktreePath",
    "branch",
    "reviewBaseSha",
    "cutBaseSha",
    "reviewOfTaskId",
    "repoKey",
    "gen",
    "recycledFrom",
    "ctxInputTokens",
    "ctxTurns",
    "turnSeq",
    "ctxUpdatedAt",
    "model",
    "rateLimitedUntil",
    "rateLimitDeadline",
    "rateLimitBailedAt",
    "contextExhaustedAt",
    "archivedAt",
    "forcedPlain",
    "projectName",
    "agentName",
    "pendingMerge",
    "modalHold",
    "drainBlock",
];

#[tokio::test]
async fn the_upsert_session_keys_are_in_the_references_order() {
    let rig = rig().await;
    let item = rig.state.store.list_sessions().await.unwrap().into_iter().next().expect("the fixture database has a session");
    let id = item.session.id.clone();
    let frame = frame_for(&id, Ok(Some(item))).expect("a live row has a frame");
    let keys: Vec<&str> = frame["session"].as_object().unwrap().keys().map(String::as_str).collect();
    let expected: Vec<&str> = REFERENCE_KEY_ORDER.iter().copied().filter(|key| keys.contains(key)).collect();
    assert_eq!(keys, expected, "every key sent, in the reference's order");
}
