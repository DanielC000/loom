//! The emergency kill of the workers over the real service, registry, store and a fake pty (card acc6c907): which sessions it stops and retires, what it
//! counts, that a worker is retired before it is stopped, and that one worker's failure never leaves the rest running.

use std::sync::Mutex;

use loom_session::Held;
use loom_store::StoreError;

use super::stop::{until, BOUND};
use super::unpark::{event_rows, manager, park, wake_row, worker_of};
use super::*;
use crate::session_stop::{kill_workers_with, retire_worker_if_worker, KillHost};

/// A worker row in `state`, listed in the order of `rank` (a lower rank is listed earlier), with no engine behind it.
fn row_at(rig: &Rig, id: &str, rank: u32, state: &str) -> Session {
    let mut session = worker_of(rig, id, "m1", None);
    session.process_state = state.to_owned();
    session.last_activity = format!("2026-01-01T00:00:0{}.000Z", 9 - rank);
    session
}

async fn retired_workers(rig: &Rig) -> Vec<String> {
    let mut ids: Vec<String> = event_rows(rig, "worker_retired").await.into_iter().filter_map(|event| event.worker_session_id).collect();
    ids.sort();
    ids
}

/// The real store behind the walk's seam, writing every retirement and stop it is asked for into one timeline.
struct Scripted {
    store: Store,
    timeline: Mutex<Vec<String>>,
    failing_park_check: Option<&'static str>,
    /// The ids the registry is said to hold.
    held: Vec<&'static str>,
    /// What the registry's own slot says each held id claims.
    claims: Vec<(&'static str, Held)>,
    /// The listing of worker rows fails.
    failing_listing: bool,
    /// How many reads of each row fail before one succeeds.
    failing_reads: Mutex<Vec<(&'static str, usize)>>,
}

impl Scripted {
    fn new(rig: &Rig) -> Self {
        Self {
            store: rig.store.clone(),
            timeline: Mutex::new(Vec::new()),
            failing_park_check: None,
            held: Vec::new(),
            claims: Vec::new(),
            failing_listing: false,
            failing_reads: Mutex::new(Vec::new()),
        }
    }

    fn timeline(&self) -> Vec<String> {
        self.timeline.lock().unwrap().clone()
    }
}

impl KillHost for Scripted {
    async fn workers(&self) -> Result<Vec<Session>, StoreError> {
        if self.failing_listing {
            return Err(StoreError::Invariant("the listing was refused"));
        }
        self.store.session_workers_all().await
    }

    fn held_ids(&self) -> Vec<String> {
        self.held.iter().map(|id| (*id).to_owned()).collect()
    }

    fn held_claim(&self, session_id: &str) -> Option<Held> {
        self.claims.iter().find(|(id, _)| *id == session_id).map(|(_, held)| held.clone())
    }

    async fn session(&self, session_id: &str) -> Result<Option<Session>, StoreError> {
        let fails = {
            let mut reads = self.failing_reads.lock().unwrap();
            reads.iter_mut().find(|(id, left)| *id == session_id && *left > 0).map(|(_, left)| *left -= 1).is_some()
        };
        if fails {
            return Err(StoreError::Invariant("the row read was refused"));
        }
        self.store.session_get(session_id.to_owned()).await
    }

    async fn is_parked(&self, session_id: &str) -> Result<bool, StoreError> {
        if self.failing_park_check == Some(session_id) {
            return Err(StoreError::Invariant("the park check was refused"));
        }
        self.store.session_is_worker_parked(session_id.to_owned()).await
    }

    async fn retire(&self, session_id: &str) -> Result<(), StoreError> {
        let done = retire_worker_if_worker(&self.store, session_id, "kill_all_workers").await;
        self.timeline.lock().unwrap().push(format!("retire:{session_id}:{}", if done.is_ok() { "ok" } else { "err" }));
        done
    }

    fn stop(&self, session_id: &str) {
        self.timeline.lock().unwrap().push(format!("stop:{session_id}"));
    }
}

#[tokio::test]
async fn the_kill_stops_and_counts_live_workers_only_and_retires_parked_ones_too() {
    let rig = rig("kill-all-selection").await;
    manager(&rig).await;
    for id in ["w1", "w2"] {
        seed(&rig, worker_of(&rig, id, "m1", None)).await;
        rig.svc.resume(id, human()).await.unwrap();
    }
    seed(&rig, row(&rig, "plain", None)).await;
    rig.svc.resume("plain", human()).await.unwrap();
    seed(&rig, worker_of(&rig, "pk", "m1", Some("t1"))).await;
    park(&rig, "pk", "m1", Some("t1"), Some("park-wake")).await;
    seed(&rig, worker_of(&rig, "ex", "m1", None)).await;
    rig.store.wake_insert(wake_row("ex-wake", "ex")).await.unwrap();
    let child = |n| rig.backend.fake.handle(n).expect("the resume spawned a child");
    let (first, second, plain) = (child(0), child(1), child(2));

    let answer = tokio::time::timeout(BOUND, SessionControl::kill_all_workers(&rig.svc)).await;
    let stopped = answer.expect("answered").expect("the rows were read").stopped;

    assert_eq!(stopped, 2, "the count is the live workers: a parked, an exited and a non-worker session are not in it");
    until("both live workers were killed", || first.killed() && second.killed()).await;
    until("the registry let both go", || !rig.svc.is_live_or_starting("w1") && !rig.svc.is_live_or_starting("w2")).await;
    let asked_to_exit = |child: &loom_pty::fake::FakeHandle| child.written().iter().any(|write| write.as_slice() == b"\x03");
    assert!(!asked_to_exit(&first) && !asked_to_exit(&second), "a kill-all is a hard stop: no worker is first asked to exit with Ctrl-C");
    assert!(!plain.killed() && rig.svc.is_live_or_starting("plain"), "a session that is not a worker survives the kill");
    assert_eq!(rig.backend.fake.spawns(), 3, "a parked worker is retired, never started or stopped");
    assert_eq!(
        retired_workers(&rig).await,
        ["pk", "w1", "w2"],
        "live and parked workers are retired; an exited unparked one is left alone"
    );
    let reasons: Vec<_> = event_rows(&rig, "worker_retired").await.into_iter().filter_map(|event| event.detail).collect();
    assert_eq!(reasons.len(), 3, "each retired worker has exactly one retirement: {reasons:?}");
    assert!(reasons.iter().all(|detail| detail["reason"] == "kill_all_workers"), "every retirement names the kill: {reasons:?}");
    assert_eq!(rig.store.wake_get("park-wake".to_owned()).await.unwrap(), None, "the parked worker's wake is cancelled");
    assert!(rig.store.wake_get("ex-wake".to_owned()).await.unwrap().is_some(), "an unparked exited worker keeps its wake");
}

#[tokio::test]
async fn a_live_worker_is_retired_before_its_stop_is_requested() {
    let rig = rig("kill-all-order").await;
    manager(&rig).await;
    for (id, rank) in [("w1", 1), ("w2", 2)] {
        seed(&rig, row_at(&rig, id, rank, "live")).await;
    }
    let host = Scripted::new(&rig);

    kill_workers_with(&host).await.unwrap();

    assert_eq!(
        host.timeline(),
        ["retire:w1:ok", "stop:w1", "retire:w2:ok", "stop:w2"],
        "a wake that fires after a stop must find the retirement already filed, or it respawns the worker"
    );
}

#[tokio::test]
async fn a_failed_retirement_is_logged_the_worker_is_still_stopped_and_every_later_worker_is_still_handled() {
    let rig = rig("kill-all-retire-fails").await;
    manager(&rig).await;
    for (id, rank) in [("w1", 1), ("w2", 2), ("w3", 3)] {
        seed(&rig, row_at(&rig, id, rank, "live")).await;
    }
    seed(&rig, worker_of(&rig, "pk", "m1", None)).await;
    park(&rig, "pk", "m1", None, None).await;
    rig.store
        .call(|conn| {
            Ok(conn.execute_batch(
                "CREATE TRIGGER refuse_w2 BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'worker_retired' AND NEW.worker_session_id = 'w2'
                 BEGIN SELECT RAISE(ABORT, 'w2 retirement refused'); END;",
            )?)
        })
        .await
        .unwrap();
    let host = Scripted::new(&rig);

    let stopped = kill_workers_with(&host).await.unwrap().stopped;

    assert_eq!(stopped, 3, "a failed retirement does not change the count");
    assert_eq!(
        host.timeline(),
        ["retire:w1:ok", "stop:w1", "retire:w2:err", "stop:w2", "retire:w3:ok", "stop:w3", "retire:pk:ok"],
        "the worker whose retirement failed is still stopped, and the workers after it and the parked one are still handled"
    );
    assert_eq!(retired_workers(&rig).await, ["pk", "w1", "w3"], "only the failed retirement is missing from the log");
}

#[tokio::test]
async fn a_failed_park_check_is_logged_and_neither_the_live_workers_nor_the_other_parked_ones_are_missed() {
    let rig = rig("kill-all-park-check-fails").await;
    manager(&rig).await;
    for (id, rank, state) in [("w1", 1, "live"), ("w2", 2, "live"), ("pk1", 3, "exited"), ("pk2", 4, "exited")] {
        seed(&rig, row_at(&rig, id, rank, state)).await;
    }
    for id in ["pk1", "pk2"] {
        park(&rig, id, "m1", None, None).await;
    }
    let mut host = Scripted::new(&rig);
    host.failing_park_check = Some("pk1");

    let answered = kill_workers_with(&host).await;

    assert_eq!(
        answered.ok().map(|outcome| outcome.stopped),
        Some(2),
        "a failed park check must not fail the kill, and the count is still the live workers"
    );
    assert_eq!(
        host.timeline(),
        ["retire:w1:ok", "stop:w1", "retire:w2:ok", "stop:w2", "retire:pk2:ok"],
        "the live workers are handled before any park check, and a failed check skips only its own worker"
    );
}

/// Card 2f667dc3: what the registry holds that the rows do not show is retired and stopped by the same two steps, before any parked worker is read, once
/// per worker, and a session that is not a worker is never touched.
#[tokio::test]
async fn a_worker_only_the_registry_holds_is_retired_then_stopped_once_after_the_live_rows_and_before_the_parked_ones() {
    let rig = rig("kill-all-registry-sweep").await;
    manager(&rig).await;
    seed(&rig, row_at(&rig, "w1", 1, "live")).await;
    seed(&rig, row_at(&rig, "starting", 2, "exited")).await;
    seed(&rig, row_at(&rig, "pk", 3, "exited")).await;
    park(&rig, "pk", "m1", None, None).await;
    seed(&rig, row(&rig, "plain", None)).await;
    let mut host = Scripted::new(&rig);
    host.held = vec!["w1", "starting", "pk", "plain", "ghost"];

    let stopped = kill_workers_with(&host).await.unwrap().stopped;

    assert_eq!(stopped, 1, "the count is still the rows that said live");
    assert_eq!(
        host.timeline(),
        ["retire:w1:ok", "stop:w1", "retire:starting:ok", "stop:starting", "retire:pk:ok", "stop:pk"],
        "a live row is handled once, a held worker is retired then stopped, a held parked worker is not retired twice, a plain one is left alone"
    );
    assert_eq!(retired_workers(&rig).await, ["pk", "starting", "w1"], "one retirement each");
}

/// Card 2f667dc3, review minor: a listing that fails must not leave a held worker running, and the error still reaches the route.
#[tokio::test]
async fn the_registry_is_swept_even_when_the_worker_rows_cannot_be_listed_and_the_error_is_still_answered() {
    let rig = rig("kill-all-listing-fails").await;
    manager(&rig).await;
    seed(&rig, row_at(&rig, "starting", 1, "exited")).await;
    let mut host = Scripted::new(&rig);
    host.held = vec!["starting"];
    host.failing_listing = true;

    let answered = kill_workers_with(&host).await;

    assert!(answered.is_err(), "the failed read is still the answer");
    assert_eq!(host.timeline(), ["retire:starting:ok", "stop:starting"], "the held worker was retired and stopped first");
}

/// A held id whose row read fails once is read again; one that fails twice is decided from the registry's own claim, and is never stopped on a guess.
#[tokio::test]
async fn a_held_row_that_cannot_be_read_is_retried_then_decided_from_its_claim_and_otherwise_left_alone_and_reported() {
    let rig = rig("kill-all-unreadable-held").await;
    manager(&rig).await;
    seed(&rig, row_at(&rig, "once", 1, "exited")).await;
    seed(&rig, row_at(&rig, "claimed", 2, "exited")).await;
    seed(&rig, row(&rig, "unknown", None)).await;
    seed(&rig, row_at(&rig, "fresh", 3, "exited")).await;
    let mut host = Scripted::new(&rig);
    // `gone` and `gone-plain` have no row at all: a read that answers nothing is decided by the claim too.
    host.held = vec!["once", "claimed", "unknown", "fresh", "gone", "gone-plain"];
    host.claims = vec![
        ("claimed", Held { task_id: Some("t1".to_owned()), manager_id: Some("m1".to_owned()), worker: true }),
        ("unknown", Held::default()),
        // A fresh worker start holds neither a task nor a manager: only its worker flag names it.
        ("fresh", Held { worker: true, ..Held::default() }),
        ("gone", Held { worker: true, ..Held::default() }),
        ("gone-plain", Held::default()),
    ];
    host.failing_reads = Mutex::new(vec![("once", 1), ("claimed", 2), ("unknown", 2), ("fresh", 2)]);

    let outcome = kill_workers_with(&host).await.unwrap();

    assert_eq!(
        host.timeline(),
        [
            "retire:once:ok",
            "stop:once",
            "retire:claimed:ok",
            "stop:claimed",
            "retire:fresh:ok",
            "stop:fresh",
            "retire:gone:ok",
            "stop:gone"
        ],
        "{:?}",
        host.timeline()
    );
    assert_eq!(outcome.unverified, ["unknown", "gone-plain"], "the ones that could not be classified are named, not stopped");
}
