//! `SessionStart`'s effects over a real store, the registry and the fake pty: what is written, when it is announced, and what is never written.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use loom_pty::fake::{fake_child, FakeBackend};
use loom_pty::{PtyBackend, PtyChild, PtyError, SpawnSpec};
use loom_session::{HookKind, RecordFuture, SessionConfig, SessionHandle, SessionRecorder};
use serde_json::json;

use super::seams::{Hold, Seams};
use super::*;
use crate::spawn::prepare::tests::Fx;

fn hook_kind(hook: &Value) -> HookKind {
    kind_of(hook, || detect_usage_limit(hook).limited)
}

const WAIT: Duration = Duration::from_secs(20);

struct Quiet;

impl SessionRecorder for Quiet {
    fn record_busy(&self, _session_id: &str, _busy: bool) {}

    fn record_exit(&self, _session_id: &str, _exit: loom_session::ExitRecord) -> RecordFuture {
        Box::pin(async { Ok(()) })
    }

    fn record_exit_failed(
        self: Arc<Self>,
        session_id: &str,
        exit: loom_session::ExitRecord,
        _info: loom_session::SpawnFailureInfo,
    ) -> RecordFuture {
        self.record_exit(session_id, exit)
    }
}

/// What the row held at the moment a session-changed signal was sent: a signal sent before its write committed shows the old row.
#[derive(Debug, PartialEq, Eq)]
struct Observed {
    engine_id: Option<String>,
    ready: bool,
}

struct Seen {
    store: Store,
    runtime: Handle,
    rows: Mutex<Vec<Observed>>,
}

impl Seen {
    fn all(&self) -> Vec<Observed> {
        std::mem::take(&mut *self.rows.lock().unwrap_or_else(std::sync::PoisonError::into_inner))
    }

    fn count(&self) -> usize {
        self.rows.lock().map_or(0, |rows| rows.len())
    }
}

impl RecorderSignals for Seen {
    fn questions_inbox_changed(&self, _session_id: &str) {}

    fn session_changed(&self, session_id: &str) {
        let row = tokio::task::block_in_place(|| self.runtime.block_on(self.store.session_get(session_id.to_owned())));
        let observed = match row {
            Ok(Some(row)) => Observed { engine_id: row.engine_session_id, ready: row.reached_ready_at.is_some() },
            _ => Observed { engine_id: None, ready: false },
        };
        if let Ok(mut rows) = self.rows.lock() {
            rows.push(observed);
        }
    }
}

struct Rig {
    store: Store,
    registry: SessionRegistry,
    seen: Arc<Seen>,
    hooks: SessionHooks,
    _fx: Fx,
}

async fn rig(name: &str) -> Rig {
    rig_with(name, Seams::default()).await
}

async fn rig_with(name: &str, seams: Seams) -> Rig {
    let fx = Fx::new(name);
    let home = fx.scratch.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    let store = Store::boot(&home).await.unwrap();
    store
        .call(|conn| {
            Ok(conn.execute_batch(
                "INSERT INTO projects (id, name, repo_path, vault_path, created_at, reserved) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z', 0);
                 INSERT INTO agents (id, project_id, name) VALUES ('a', 'p', 'a');
                 INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity)
                     VALUES ('boss', 'p', 'a', '/w', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
                 INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, parent_session_id)
                     VALUES ('s1', 'p', 'a', '/w', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'boss');",
            )?)
        })
        .await
        .unwrap();
    let registry = SessionRegistry::new(Arc::new(Quiet));
    let seen = Arc::new(Seen { store: store.clone(), runtime: Handle::current(), rows: Mutex::default() });
    let hooks = SessionHooks::new(registry.clone(), Arc::new(SessionRuns::default()), Handle::current(), store.clone(), seen.clone())
        .with_seams(seams);
    Rig { store, registry, seen, hooks, _fx: fx }
}

fn adopt(rig: &Rig, id: &str) -> SessionHandle {
    let (child, _fake) = fake_child();
    rig.registry.adopt(id, child, SessionConfig::default()).unwrap()
}

fn session_start(rig: &Rig, id: &str, engine_id: Option<&str>) {
    let mut hook = json!({ "hook_event_name": "SessionStart" });
    if let Some(engine_id) = engine_id {
        hook["session_id"] = json!(engine_id);
    }
    rig.hooks.handle(HookEvent::new(id.to_owned(), hook, 10));
}

async fn within<T>(what: &str, future: impl std::future::Future<Output = T>) -> T {
    tokio::time::timeout(WAIT, future).await.unwrap_or_else(|_| panic!("timed out waiting for {what}"))
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    within(what, async {
        while !done() {
            tokio::task::yield_now().await;
        }
    })
    .await;
}

/// Every hook handed in so far has had all its effects: no turn is waiting or running.
async fn idle(rig: &Rig) {
    until("the hook effects to finish", || rig.hooks.lanes.is_idle()).await;
}

async fn row(rig: &Rig, id: &str) -> loom_contract::session::Session {
    rig.store.session_get(id.to_owned()).await.unwrap().expect("the row")
}

async fn rotations(rig: &Rig) -> Vec<serde_json::Value> {
    let events = rig.store.events_since(0, 100).await.unwrap();
    events.into_iter().filter(|e| e.event.kind == "engine_session_rotated").filter_map(|e| e.event.detail.clone()).collect()
}

/// `YYYY-MM-DDTHH:MM:SS.mmmZ`, every digit where a digit goes.
fn is_iso_instant(text: &str) -> bool {
    let shape = b"dddd-dd-ddTdd:dd:dd.dddZ";
    text.len() == shape.len()
        && text.bytes().zip(shape).all(|(byte, want)| if *want == b'd' { byte.is_ascii_digit() } else { byte == *want })
}

/// db.ts:8245-8247 and :8268-8273 as one flow: the id and its resumability are committed before anyone is told, the ready stamp is committed before
/// the second signal, and exactly two signals go out.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_start_records_the_engine_id_then_the_first_ready_and_announces_each_after_its_commit() {
    let rig = rig("hook-first").await;
    let handle = adopt(&rig, "s1");
    session_start(&rig, "s1", Some("eng-1"));
    idle(&rig).await;
    let after = row(&rig, "s1").await;
    assert_eq!(after.engine_session_id.as_deref(), Some("eng-1"));
    assert_eq!(after.resumability, "resumable");
    let stamp = after.reached_ready_at.clone().expect("the first-ready stamp");
    assert!(is_iso_instant(&stamp), "{stamp}");
    assert!(handle.snapshot().ready);
    assert_eq!(
        rig.seen.all(),
        [Observed { engine_id: Some("eng-1".into()), ready: false }, Observed { engine_id: Some("eng-1".into()), ready: true }],
        "each signal saw its own write already committed, and there were exactly two"
    );
    assert!(rotations(&rig).await.is_empty(), "a session's first id is no rotation");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_repeated_session_start_with_the_same_id_changes_and_announces_nothing() {
    let rig = rig("hook-repeat").await;
    adopt(&rig, "s1");
    session_start(&rig, "s1", Some("eng-1"));
    idle(&rig).await;
    let first = row(&rig, "s1").await;
    rig.seen.all();
    session_start(&rig, "s1", Some("eng-1"));
    idle(&rig).await;
    let again = row(&rig, "s1").await;
    let columns = |s: &loom_contract::session::Session| {
        (s.engine_session_id.clone(), s.resumability.clone(), s.reached_ready_at.clone(), s.last_activity.clone())
    };
    assert_eq!(columns(&again), columns(&first));
    assert_eq!(rig.seen.count(), 0, "nothing was written, so nobody is told");
    assert!(rotations(&rig).await.is_empty());
}

/// host.ts:10300-10313: a second `SessionStart` reporting another id for the same process replaces the id, files one durable event, and leaves the
/// first-ready stamp alone.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_start_with_another_id_rotates_the_engine_id_and_keeps_the_first_ready_stamp() {
    let rig = rig("hook-rotate").await;
    adopt(&rig, "s1");
    session_start(&rig, "s1", Some("eng-1"));
    idle(&rig).await;
    let first = row(&rig, "s1").await;
    rig.seen.all();
    session_start(&rig, "s1", Some("eng-2"));
    idle(&rig).await;
    let after = row(&rig, "s1").await;
    assert_eq!(after.engine_session_id.as_deref(), Some("eng-2"));
    assert_eq!(after.reached_ready_at, first.reached_ready_at, "the first ready is never moved");
    assert_eq!(rotations(&rig).await, [json!({ "previousEngineSessionId": "eng-1", "newEngineSessionId": "eng-2", "projectId": "p" })]);
    assert_eq!(rig.seen.all(), [Observed { engine_id: Some("eng-2".into()), ready: true }], "one write, one signal");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_start_that_names_no_engine_id_makes_the_session_ready_and_records_no_id() {
    let rig = rig("hook-no-id").await;
    let handle = adopt(&rig, "s1");
    session_start(&rig, "s1", None);
    idle(&rig).await;
    let after = row(&rig, "s1").await;
    assert_eq!((after.engine_session_id, after.resumability.as_str()), (None, "unknown"));
    assert!(after.reached_ready_at.is_some() && handle.snapshot().ready);
    assert_eq!(rig.seen.all(), [Observed { engine_id: None, ready: true }]);
}

/// A backend whose spawn waits at a gate, so a hook can arrive while the start is still in flight (the registry's slot is `Starting` and has no
/// handle).
struct Gated {
    entered: Arc<AtomicUsize>,
    release: Mutex<std::sync::mpsc::Receiver<()>>,
    inner: FakeBackend,
}

impl PtyBackend for Gated {
    fn spawn(&self, spec: SpawnSpec) -> Result<PtyChild, PtyError> {
        self.entered.fetch_add(1, Ordering::SeqCst);
        let _ = self.release.lock().map(|release| release.recv());
        self.inner.spawn(spec)
    }
}

/// 3d obligation 2 through the consumer: a `SessionStart` that reaches the daemon between the engine's spawn and the session going live is not lost; its
/// effects run once the session is live.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_start_that_arrives_while_the_start_is_in_flight_still_takes_effect() {
    let rig = rig("hook-starting").await;
    let (release, gate) = std::sync::mpsc::channel();
    let entered = Arc::new(AtomicUsize::new(0));
    let backend = Arc::new(Gated { entered: Arc::clone(&entered), release: Mutex::new(gate), inner: FakeBackend::new() });
    let starting = tokio::spawn({
        let registry = rig.registry.clone();
        async move { registry.start("s1", backend, SpawnSpec::new("engine", "."), SessionConfig::default()).await }
    });
    until("the spawn to begin", || entered.load(Ordering::SeqCst) == 1).await;
    assert!(rig.registry.get("s1").is_none(), "the slot is still Starting");
    session_start(&rig, "s1", Some("eng-1"));
    release.send(()).unwrap();
    let handle = within("the start", starting).await.unwrap().unwrap();
    idle(&rig).await;
    let after = row(&rig, "s1").await;
    assert_eq!(after.engine_session_id.as_deref(), Some("eng-1"));
    assert!(after.reached_ready_at.is_some() && handle.snapshot().ready);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_start_for_a_session_the_registry_does_not_hold_does_nothing() {
    let rig = rig("hook-ghost").await;
    session_start(&rig, "ghost", Some("eng-1"));
    assert!(rig.hooks.lanes.is_idle(), "no turn was taken");
    assert_eq!(rig.seen.count(), 0);
}

/// fcd0fa07 allows skipping or deferring a `SessionStart` whose barrier timed out; skipping would leave the session never ready and not resumable.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_start_whose_barrier_times_out_waits_again_and_then_takes_effect() {
    let rig = rig_with("hook-timeout", Seams::with_forced_timeouts(3)).await;
    let handle = adopt(&rig, "s1");
    session_start(&rig, "s1", Some("eng-1"));
    idle(&rig).await;
    let after = row(&rig, "s1").await;
    assert_eq!(after.engine_session_id.as_deref(), Some("eng-1"));
    assert!(after.reached_ready_at.is_some() && handle.snapshot().ready);
    assert!(!rig.hooks.effects.seams.take_forced_timeout(), "all three timeouts were waited out, not skipped");
}

/// CR MAJOR-2: the engine id is later placed after `--resume`, so nothing that could read as a flag, a path or a log line is kept.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_engine_id_that_is_not_a_plain_token_is_never_recorded_and_the_session_still_becomes_ready() {
    let rig = rig("hook-bad-id").await;
    let handle = adopt(&rig, "s1");
    session_start(&rig, "s1", Some("eng-1"));
    idle(&rig).await;
    assert_eq!(row(&rig, "s1").await.engine_session_id.as_deref(), Some("eng-1"));
    let megabyte = "a".repeat(1024 * 1024);
    for bad in ["--x", "-", "a\nb", "a b", "../x", "", "_x", &"a".repeat(129), &megabyte] {
        session_start(&rig, "s1", Some(bad));
        idle(&rig).await;
        assert_eq!(row(&rig, "s1").await.engine_session_id.as_deref(), Some("eng-1"), "{:?} replaced the id", bad.get(..8));
        assert!(rotations(&rig).await.is_empty(), "{:?} filed a rotation", bad.get(..8));
    }
    assert!(row(&rig, "s1").await.reached_ready_at.is_some() && handle.snapshot().ready);
    session_start(&rig, "s1", Some(&"a".repeat(128)));
    idle(&rig).await;
    assert_eq!(row(&rig, "s1").await.engine_session_id, Some("a".repeat(128)), "control: 128 characters is the longest kept");
    assert_eq!(rotations(&rig).await.len(), 1, "control: a valid new id is a rotation");
}

/// CR 5f25c440: the raw id must not ride in a parked effect task, so it is checked where it is taken off the hook.
#[test]
fn the_engine_id_is_validated_when_it_is_taken_off_the_hook_and_no_raw_refused_id_is_retained() {
    let of = |id: serde_json::Value| engine_id_of(&json!({ "hook_event_name": "SessionStart", "session_id": id }));
    let uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";
    assert_eq!(of(json!(uuid)), EngineId::Kept(uuid.to_owned()));
    assert_eq!(of(json!(7)), EngineId::Absent);
    assert_eq!(engine_id_of(&json!({ "hook_event_name": "SessionStart" })), EngineId::Absent);
    let megabyte = "a".repeat(1024 * 1024);
    for refused in ["--x", "a\r\nb", megabyte.as_str()] {
        match of(json!(refused)) {
            EngineId::Refused(shown) => {
                assert!(shown.len() < 100 && !shown.contains("aaaa") && !shown.contains("--x") && !shown.contains('\n'), "{shown}")
            }
            other => panic!("{other:?}"),
        }
    }
}

#[test]
fn a_refused_engine_id_is_shown_by_its_length_only() {
    assert_eq!(shown("eng-1"), "eng-1");
    let shown = shown("line one\nline two");
    assert!(!shown.contains("line") && !shown.contains('\n'), "{shown}");
}

/// CR MINOR-1: a capture queued behind the barrier does not write for a run that ended while it waited.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_capture_held_back_while_its_run_ends_writes_nothing_afterwards() {
    let rig =
        rig_with("hook-ended", Seams::with_hold(Hold { reached: tokio::sync::Notify::new(), release: tokio::sync::Semaphore::new(0) }))
            .await;
    let (child, fake) = fake_child();
    let handle = rig.registry.adopt("s1", child, SessionConfig::default()).unwrap();
    session_start(&rig, "s1", Some("eng-1"));
    let hold = rig.hooks.effects.seams.hold().expect("the hold");
    within("the effect task to reach the capture", hold.reached.notified()).await;
    fake.exit(0);
    until("the run to end", || !handle.snapshot().alive).await;
    assert!(rig.store.session_clear_engine_session_id("s1".to_owned()).await.is_ok());
    hold.release.add_permits(1);
    idle(&rig).await;
    assert_eq!(row(&rig, "s1").await.engine_session_id, None, "the ended run's capture did not set the cleared id again");
    assert!(rotations(&rig).await.is_empty());
}

/// RPR MINOR: a failed engine-id write is flagged so the reconcile of 7c7a46e5 can see it; the session is still made ready.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failed_engine_id_write_flags_the_session_and_it_still_becomes_ready() {
    let rig = rig("hook-write-fails").await;
    let handle = adopt(&rig, "s1");
    rig.store
        .call(|conn| {
            Ok(conn.execute_batch(
                "CREATE TRIGGER no_engine_id BEFORE UPDATE OF engine_session_id ON sessions BEGIN SELECT RAISE(ABORT, 'refused'); END;",
            )?)
        })
        .await
        .unwrap();
    assert_eq!(rig.hooks.flagged.count.load(Ordering::SeqCst), 0);
    session_start(&rig, "s1", Some("eng-1"));
    idle(&rig).await;
    assert_eq!(rig.hooks.flagged.count.load(Ordering::SeqCst), 1, "the failed write flagged the session");
    let after = row(&rig, "s1").await;
    assert_eq!(after.engine_session_id, None);
    assert!(after.reached_ready_at.is_some() && handle.snapshot().ready);
}

#[derive(Default)]
struct Caps {
    reported: Mutex<Vec<(String, Option<f64>)>>,
    flight: crate::rate_limit::CapsInFlight,
    /// Whether the session was marked in flight when its cap was reported.
    marked_when_reported: Mutex<Vec<bool>>,
}

impl crate::rate_limit::CapSink for Caps {
    fn begin(&self, session_id: &str) -> crate::rate_limit::CapTicket {
        self.flight.begin(session_id)
    }

    fn on_rate_limited(&self, session_id: &str, detection: &crate::rate_limit::UsageLimitDetection, ticket: crate::rate_limit::CapTicket) {
        self.marked_when_reported.lock().unwrap().push(self.flight.is_in_flight(session_id));
        self.reported.lock().unwrap().push((session_id.to_owned(), detection.resets_at_seconds));
        drop(ticket);
    }
}

/// The consumer reports a usage-limit cap to the producer, with the reset the hook carried, and reports nothing for any other hook.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_usage_limit_stop_failure_is_reported_to_the_cap_sink_and_no_other_hook_is() {
    let rig = rig("caps").await;
    let _handle = adopt(&rig, "s1");
    let caps = Arc::new(Caps::default());
    let hooks = rig.hooks.with_caps(caps.clone());
    let send = |hook: serde_json::Value| hooks.handle(HookEvent::new("s1".to_owned(), hook, 10));
    send(json!({ "hook_event_name": "StopFailure", "error": "billing_error" }));
    send(json!({ "hook_event_name": "Stop", "error": "rate_limit" }));
    send(json!({ "hook_event_name": "StopFailure", "error": "rate_limit", "resetsAt": 5 }));
    assert_eq!(*caps.reported.lock().unwrap(), [("s1".to_owned(), Some(5.0))]);
    assert_eq!(*caps.marked_when_reported.lock().unwrap(), [true], "the session is marked in flight while its cap is handed on");
    assert!(!caps.flight.is_in_flight("s1"), "and the mark ends with the ticket");
}

/// Asks, at the instant `begin` is called, whether the session's hook sequence has moved since before the hook was handled.
struct HeldAtBegin {
    handle: SessionHandle,
    before: loom_session::HookTicket,
    unchanged_when_begun: Mutex<Vec<bool>>,
}

impl crate::rate_limit::CapSink for HeldAtBegin {
    fn begin(&self, _session_id: &str) -> crate::rate_limit::CapTicket {
        self.unchanged_when_begun.lock().unwrap().push(self.handle.hooks_delivered() == self.before);
        crate::rate_limit::CapsInFlight::default().begin("x")
    }

    fn on_rate_limited(&self, _: &str, _: &crate::rate_limit::UsageLimitDetection, _: crate::rate_limit::CapTicket) {}
}

/// The consumer takes the cap's ticket BEFORE it delivers the hook that holds the session: a watcher pass that sees the hold must already see the mark.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_cap_ticket_is_taken_before_the_hold_is_delivered() {
    let rig = rig("caps-order").await;
    let handle = adopt(&rig, "s1");
    let sink =
        Arc::new(HeldAtBegin { handle: handle.clone(), before: handle.hooks_delivered(), unchanged_when_begun: Mutex::new(Vec::new()) });
    let hooks = rig.hooks.with_caps(sink.clone());
    hooks.handle(HookEvent::new("s1".to_owned(), json!({ "hook_event_name": "StopFailure", "error": "rate_limit" }), 10));
    until("the hold to be published", || handle.snapshot().rate_limited).await;
    assert_eq!(*sink.unchanged_when_begun.lock().unwrap(), [true], "the ticket is taken before the hook is delivered to the session");
    assert_ne!(handle.hooks_delivered(), sink.before, "and the hook was delivered after it");
}

/// A hook that never reaches the actor (the session is gone) must not leave its cap's mark behind: the watcher would skip that session for good.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_cap_hook_leaves_no_mark_in_flight() {
    let rig = rig("caps-gone").await;
    let caps = Arc::new(Caps::default());
    let hooks = rig.hooks.with_caps(caps.clone());
    hooks.handle(HookEvent::new("no-such-session".to_owned(), json!({ "hook_event_name": "StopFailure", "error": "rate_limit" }), 10));
    assert!(caps.reported.lock().unwrap().is_empty(), "nothing is reported for a session that is gone");
    assert!(!caps.flight.is_in_flight("no-such-session"));
}

/// The rate-limit watcher asks the real host, never the store, whether a turn is in flight and whether a cap holds the session: a wrong mapping here
/// would bring back a watcher that ends an episode over a turn still running.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_rate_limit_host_reads_busy_and_the_cap_hold_from_the_live_session() {
    use crate::rate_limit::{NoCapQueue, RateLimitHost, RegistryHost};
    let rig = rig("host-reads").await;
    let handle = adopt(&rig, "s1");
    let host = RegistryHost::new(&rig.registry, Arc::new(NoCapQueue));
    session_start(&rig, "s1", Some("eng-1"));
    idle(&rig).await;
    until("the session to be ready", || handle.snapshot().ready).await;
    assert_eq!((host.is_alive("s1"), host.is_busy("s1"), host.is_held("s1")), (true, false, false));
    assert_eq!(
        (host.is_alive("ghost"), host.is_busy("ghost"), host.is_held("ghost")),
        (false, false, false),
        "a session that is not there"
    );

    handle.enqueue(loom_session::Queued::new("a turn", loom_session::Kind::Warning), false).await.unwrap();
    assert_eq!((host.is_busy("s1"), host.is_held("s1")), (true, false), "a delivered turn is in flight");

    rig.hooks.handle(HookEvent::new("s1".to_owned(), json!({ "hook_event_name": "StopFailure", "error": "rate_limit" }), 10));
    until("the capped turn to end", || !host.is_busy("s1")).await;
    assert!(host.is_held("s1"), "the capped turn is over, and the hold is what keeps the queue");
}

/// Only a StopFailure that is a usage-limit cap tells the actor to hold: a billing error and a clean Stop do not.
#[test]
fn only_a_stop_failure_that_is_a_usage_limit_is_flagged_rate_limited() {
    let kind = |error: serde_json::Value| hook_kind(&json!({ "hook_event_name": "StopFailure", "error": error }));
    assert_eq!(kind(json!("rate_limit")), HookKind::StopFailure { rate_limited: true });
    assert_eq!(kind(json!("Too Many Requests")), HookKind::StopFailure { rate_limited: true });
    assert_eq!(kind(json!("billing_error")), HookKind::StopFailure { rate_limited: false });
    assert_eq!(hook_kind(&json!({ "hook_event_name": "StopFailure" })), HookKind::StopFailure { rate_limited: false });
    assert_eq!(hook_kind(&json!({ "hook_event_name": "Stop", "error": "rate_limit" })), HookKind::Stop);
}

/// RPR MAJOR through the whole ingress: a session whose gateway share is already full of never-dropped hooks still has its `SessionStart` admitted,
/// handed on and applied.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_start_is_applied_when_its_gateway_share_is_full_of_never_dropped_hooks() {
    use loom_gateway::{Admission, HookIngress, Limits};
    let rig = rig("hook-share-full").await;
    let handle = adopt(&rig, "s1");
    let consumer = Arc::new(SessionHooks::new(
        rig.registry.clone(),
        Arc::new(SessionRuns::default()),
        Handle::current(),
        rig.store.clone(),
        rig.seen.clone(),
    ));
    let limits = Limits { capacity: 3, per_session: 3, ..Limits::default() };
    let ingress = HookIngress::with_limits(Arc::new(SessionRuns::default()), consumer, limits);
    for _ in 0..3 {
        assert_eq!(ingress.submit(HookEvent::new("s1".to_owned(), json!({ "hook_event_name": "Stop" }), 10)), Admission::Queued);
    }
    let start = json!({ "hook_event_name": "SessionStart", "session_id": "eng-1" });
    assert_eq!(
        ingress.submit(HookEvent::new("s1".to_owned(), start, 10)),
        Admission::Queued,
        "the share is full and the hook is still admitted"
    );
    let drain = tokio::spawn({
        let ingress = ingress.clone();
        async move { ingress.drain().await }
    });
    until("the SessionStart to be applied", || handle.snapshot().ready).await;
    drain.abort();
    idle(&rig).await;
    assert_eq!(row(&rig, "s1").await.engine_session_id.as_deref(), Some("eng-1"));
    assert_eq!(ingress.dropped(), 0);
}

/// The session layer and the gateway queue classify the same RAW hooks as never dropped: the lag cap and the start buffer keep what the queue keeps.
/// Not covered: a hook the gateway shrank (a `PreToolUse` with a non-table name classifies here as `watched:false`; forged input only).
#[test]
fn the_session_layer_never_drops_exactly_what_the_gateway_queue_never_drops() {
    let watched = "mcp__loom-orchestration__worker_report";
    let samples = [
        json!({ "hook_event_name": "SessionStart" }),
        json!({ "hook_event_name": "UserPromptSubmit" }),
        json!({ "hook_event_name": "Stop" }),
        json!({ "hook_event_name": "StopFailure" }),
        json!({ "hook_event_name": "SubagentStart" }),
        json!({ "hook_event_name": "SubagentStop" }),
        json!({ "hook_event_name": "PreToolUse", "tool_name": watched }),
        json!({ "hook_event_name": "PreToolUse", "tool_name": "Bash" }),
        json!({ "hook_event_name": "PostToolUse", "tool_name": watched }),
        json!({ "hook_event_name": "InstructionsLoaded" }),
        json!({ "hook_event_name": 7 }),
        json!({}),
    ];
    for hook in samples {
        let gateway = HookEvent::new("s".to_owned(), hook.clone(), 1).never_dropped();
        assert_eq!(hook_kind(&hook).never_dropped(), gateway, "{hook}");
    }
    assert!(HookKind::SessionStart.never_dropped());
}
