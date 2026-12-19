//! The registry and the handle over the fake backend, under a paused clock. A wait here is on an observable event (a snapshot change, a reply),
//! never a sleep; where two tasks must be ordered the test names the phase it waits for.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc as std_mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use loom_pty::fake::{fake_child, FakeBackend, FakeHandle};
use loom_pty::{KillMode, PtyBackend, PtyChild, PtyError, SpawnSpec, KILLED_EXIT_CODE};
use tokio::sync::oneshot;

use crate::actor::{Command, COMMAND_QUEUE};
use crate::hook::Envelope;
use crate::{
    DrainBlock, DrainConfig, DropReason, EnqueueOutcome, ExitReason, ExitRecord, HoldChange, Kind, Queued, SessionConfig, SessionError,
    SessionHandle, SessionRecorder, SessionRegistry, Snapshot, SpawnFailureInfo, StartError, TokioClock,
};
use crate::{
    ExitRow, HookBarrier, HookDelivery, HookKind, HookRefusal, HookTicket, RecordError, RecordFuture, HOOK_LAG_HARD_CAP, HOOK_LAG_SOFT_CAP,
    STARTING_HOOK_BUFFER,
};

fn queued_ticket(delivery: HookDelivery) -> Option<HookTicket> {
    match delivery {
        HookDelivery::Queued(queued) => Some(queued.ticket),
        HookDelivery::Buffered { .. } | HookDelivery::Refused(_) => None,
    }
}

const EPOCH: u64 = 5_000_000;

#[derive(Default)]
struct Log(Mutex<Vec<(String, ExitRecord)>>);

impl Log {
    fn all(&self) -> Vec<(String, ExitRecord)> {
        self.0.lock().unwrap().clone()
    }
}

impl SessionRecorder for Log {
    fn record_busy(&self, _session_id: &str, _busy: bool) {}

    fn record_exit(&self, session_id: &str, exit: ExitRecord) -> RecordFuture {
        self.0.lock().unwrap().push((session_id.to_owned(), exit));
        Box::pin(async { Ok(()) })
    }

    fn record_exit_failed(self: Arc<Self>, session_id: &str, exit: ExitRecord, _info: SpawnFailureInfo) -> RecordFuture {
        self.record_exit(session_id, exit)
    }
}

fn registry() -> (SessionRegistry, Arc<Log>) {
    let log = Arc::new(Log::default());
    (SessionRegistry::with_clock(log.clone(), Arc::new(TokioClock::new(EPOCH))), log)
}

fn agent(sender: &str, text: &str) -> Queued {
    Queued::new(text, Kind::Agent).from_sender(sender)
}

async fn ready(registry: &SessionRegistry, id: &str, cfg: SessionConfig) -> (SessionHandle, FakeHandle) {
    let (child, fake) = fake_child();
    let handle = registry.adopt(id, child, cfg).unwrap();
    handle.mark_ready().await.unwrap();
    (handle, fake)
}

fn turns(fake: &FakeHandle) -> Vec<String> {
    fake.written().chunks(4).map(|chunk| String::from_utf8_lossy(&chunk[1]).into_owned()).collect()
}

/// Waits for a published state. The clock is paused, so the bound is virtual time: a state that never comes fails the test and does not hang it.
async fn until(handle: &SessionHandle, reached: impl Fn(&Snapshot) -> bool) {
    let mut watch = handle.snapshot.clone();
    tokio::time::timeout(Duration::from_secs(60), watch.wait_for(reached))
        .await
        .expect("the state was never published")
        .expect("the session's snapshot closed before the state was published");
}

async fn until_dead(handle: &SessionHandle) {
    until(handle, |snapshot| !snapshot.alive).await;
}

/// Yields until `reached` holds. For an event on a blocking thread, which no snapshot or reply announces and which a paused clock cannot time.
async fn until_true(what: &str, reached: impl Fn() -> bool) {
    for _ in 0..1_000_000 {
        if reached() {
            return;
        }
        tokio::task::yield_now().await;
    }
    panic!("{what} never happened");
}

/// The supervisor removes the entry after the actor ends.
async fn until_removed(registry: &SessionRegistry, id: &str) {
    until_true(&format!("session {id} leaving the registry"), || registry.get(id).is_none()).await;
}

async fn until_killed(fake: &FakeHandle) {
    until_true("the process tree being taken down", || fake.killed()).await;
}

#[tokio::test(start_paused = true)]
async fn a_message_reaches_the_pty_and_the_snapshot_shows_it_without_a_message_to_the_actor() {
    let (registry, _log) = registry();
    let (handle, fake) = ready(&registry, "s1", SessionConfig::default()).await;
    assert_eq!(handle.enqueue(agent("w", "hello"), false).await, Ok(EnqueueOutcome::HandedOff));
    assert_eq!(turns(&fake), ["hello"]);
    let snapshot = handle.snapshot();
    assert!(snapshot.alive && snapshot.ready && snapshot.busy);
    assert_eq!((snapshot.submit_generation, snapshot.queued), (1, 0));
    assert_eq!(handle.enqueue(agent("x", "next"), false).await, Ok(EnqueueOutcome::Queued { position: 1, busy_for_ms: Some(0) }));
    assert_eq!(handle.snapshot().queued, 1);
    handle.turn_completed().await.unwrap();
    assert_eq!(turns(&fake), ["next"]);
}

#[tokio::test(start_paused = true)]
async fn a_session_that_is_not_ready_queues_until_it_is() {
    let (registry, _log) = registry();
    let (child, fake) = fake_child();
    let handle = registry.adopt("s1", child, SessionConfig::default()).unwrap();
    assert_eq!(handle.enqueue(agent("w", "early"), false).await, Ok(EnqueueOutcome::Queued { position: 1, busy_for_ms: None }));
    assert_eq!(handle.drain_block().await, Some(DrainBlock::Starting));
    handle.mark_ready().await.unwrap();
    assert_eq!(turns(&fake), ["early"]);
}

/// The reconcile tick is a safety net: a hold that ends by the clock alone, with no event, still drains.
#[tokio::test(start_paused = true)]
async fn the_reconcile_tick_drains_a_queue_whose_hold_expired_by_the_clock() {
    let (registry, _log) = registry();
    let cfg = SessionConfig { reconcile_every: Duration::from_secs(1), ..SessionConfig::default() };
    let (handle, fake) = ready(&registry, "s1", cfg).await;
    handle.hold(HoldChange::HumanSubmitHeldUntil(Some(EPOCH + 1_500))).await.unwrap();
    assert_eq!(handle.enqueue(agent("w", "after"), false).await, Ok(EnqueueOutcome::Queued { position: 1, busy_for_ms: None }));
    assert_eq!(handle.drain_block().await, Some(DrainBlock::HumanSubmit));
    tokio::time::advance(Duration::from_secs(2)).await;
    until(&handle, |snapshot| snapshot.queued == 0).await;
    assert_eq!(turns(&fake), ["after"]);
    assert_eq!(handle.drain_block().await, None);
}

#[test]
fn the_bounds_come_from_the_javascript_numbers_the_knobs_hold() {
    let cfg = DrainConfig::from_knobs(5.0, 20_000.0, false);
    assert_eq!((cfg.max_count, cfg.lookback, cfg.max_bytes, cfg.coalesce_agent_messages), (5, 5, 20_000, false));
    let fractional = DrainConfig::from_knobs(2.5, 40.9, true);
    assert_eq!(
        (fractional.max_count, fractional.lookback, fractional.max_bytes, fractional.coalesce_agent_messages),
        (3, 2, 40, true),
        "the drain and leapfrog bounds round the count up, the reorder's lookback rounds it down"
    );
    let negative = DrainConfig::from_knobs(-3.0, -1.0, false);
    assert_eq!((negative.max_count, negative.lookback, negative.max_bytes), (0, 0, 0));
    let unbounded = DrainConfig::from_knobs(f64::INFINITY, f64::INFINITY, false);
    assert_eq!((unbounded.max_count, unbounded.lookback, unbounded.max_bytes), (usize::MAX, usize::MAX, usize::MAX));
}

/// The command channel is bounded: 256 commands wait while the actor is busy, the 257th does not fit, and its caller waits for room rather than
/// growing a queue. Phases: the actor reports it is parked, the channel is filled to the bound, the caller starts waiting, the actor is released.
#[tokio::test(start_paused = true)]
async fn the_command_channel_holds_exactly_its_bound_and_a_caller_waits_for_room() {
    let (registry, _log) = registry();
    let (handle, _fake) = ready(&registry, "s1", SessionConfig::default()).await;
    let (parked, actor_parked) = oneshot::channel();
    let (release, released) = oneshot::channel();
    handle.send(Command::Park { parked, release: released }).await.unwrap();
    actor_parked.await.unwrap();
    assert_eq!(COMMAND_QUEUE, 256, "the documented bound (docs/architecture.md 3.2)");
    for sent in 0..256 {
        let (reply, _answer) = oneshot::channel();
        assert!(try_send(&handle, Command::Drain { reply }), "command {sent} must fit");
    }
    let (reply, _answer) = oneshot::channel();
    assert!(!try_send(&handle, Command::Drain { reply }), "the 257th does not fit");
    let mut waiting = tokio::spawn({
        let handle = handle.clone();
        async move { handle.drain().await }
    });
    // The clock only moves once every task is idle, so a timeout that elapses proves the caller really is waiting on the full channel.
    assert!(tokio::time::timeout(Duration::from_secs(1), &mut waiting).await.is_err(), "a full channel makes its caller wait");
    release.send(()).unwrap();
    assert_eq!(waiting.await.unwrap(), Ok(()));
    assert!(handle.permits.available_permits() > 0);
}

/// A command queued without waiting for room: whether it fitted.
fn try_send(handle: &SessionHandle, command: Command) -> bool {
    match Arc::clone(&handle.permits).try_acquire_owned() {
        Ok(permit) => {
            handle.queue.send(Envelope::bounded(command, permit)).unwrap();
            true
        }
        Err(_) => false,
    }
}

/// A panic ends only its own session: the registry answers, another actor keeps draining, the failed session is recorded as `actor_panicked` and
/// its process tree was taken down.
#[tokio::test(start_paused = true)]
async fn a_panic_in_one_actor_ends_that_session_and_nothing_else() {
    let (registry, log) = registry();
    let (doomed, doomed_fake) = ready(&registry, "doomed", SessionConfig::default()).await;
    let (other, other_fake) = ready(&registry, "other", SessionConfig::default()).await;
    doomed.send(Command::Panic).await.unwrap();
    until_dead(&doomed).await;
    assert_eq!(doomed.snapshot().exit, Some(ExitRecord { reason: ExitReason::ActorPanicked, code: None, intended: false }));
    assert_eq!(log.all(), [("doomed".to_owned(), ExitRecord { reason: ExitReason::ActorPanicked, code: None, intended: false })]);
    until_killed(&doomed_fake).await;
    until_removed(&registry, "doomed").await;
    assert!(!registry.is_reachable("doomed"));
    assert_eq!(doomed.enqueue(agent("w", "x"), false).await, Ok(EnqueueOutcome::Dropped(DropReason::SessionDead)));
    assert_eq!(doomed.drain().await, Ok(()), "every other command answers as an exited actor does (B7)");
    assert!(registry.is_reachable("other"));
    assert_eq!(other.enqueue(agent("w", "still here"), false).await, Ok(EnqueueOutcome::HandedOff));
    assert_eq!(turns(&other_fake), ["still here"]);
    assert!(!other_fake.killed());
}

#[tokio::test(start_paused = true)]
async fn a_stop_clears_the_queue_kills_the_tree_and_ends_the_session() {
    let (registry, log) = registry();
    let (handle, fake) = ready(&registry, "s1", SessionConfig::default()).await;
    handle.enqueue(agent("w", "running"), false).await.unwrap();
    handle.enqueue(agent("x", "never written"), false).await.unwrap();
    let report = handle.stop(KillMode::Hard).await.unwrap().unwrap();
    assert!(report.exited);
    until_dead(&handle).await;
    assert!(fake.killed());
    assert_eq!(handle.snapshot().submit_generation, 2, "the stop bumped the generation the one turn had left at 1");
    assert_eq!(log.all(), [("s1".to_owned(), ExitRecord { reason: ExitReason::Exited, code: Some(KILLED_EXIT_CODE), intended: true })]);
    assert_eq!(turns(&fake), ["running"]);
    until_removed(&registry, "s1").await;
    assert!(!registry.is_reachable("s1"));
}

/// A token that still verifies for an exited session is not enough: reachability needs a live pty.
#[tokio::test(start_paused = true)]
async fn a_session_whose_process_exited_is_not_reachable() {
    let (registry, log) = registry();
    let (handle, fake) = ready(&registry, "s1", SessionConfig::default()).await;
    assert!(registry.is_reachable("s1"));
    assert!(!registry.is_reachable("unknown"));
    fake.exit(3);
    until_dead(&handle).await;
    assert!(!registry.is_reachable("s1"));
    assert_eq!(log.all(), [("s1".to_owned(), ExitRecord { reason: ExitReason::Exited, code: Some(3), intended: false })]);
}

#[tokio::test(start_paused = true)]
async fn a_second_actor_for_one_id_is_refused_and_its_child_is_released() {
    let (registry, _log) = registry();
    let (_first, _first_fake) = ready(&registry, "s1", SessionConfig::default()).await;
    let (child, second_fake) = fake_child();
    assert!(matches!(registry.adopt("s1", child, SessionConfig::default()), Err(StartError::Duplicate(id)) if id == "s1"));
    assert_eq!(registry.len(), 1);
    until_killed(&second_fake).await;
}

#[tokio::test(start_paused = true)]
async fn start_spawns_through_the_backend_on_a_blocking_thread() {
    let (registry, _log) = registry();
    let backend = Arc::new(FakeBackend::new());
    let handle = registry.start("s1", backend.clone(), SpawnSpec::new("engine", "."), SessionConfig::default()).await.unwrap();
    assert_eq!(backend.spawns(), 1);
    handle.mark_ready().await.unwrap();
    handle.enqueue(agent("w", "via backend"), false).await.unwrap();
    assert_eq!(turns(&backend.handle(0).unwrap()), ["via backend"]);
    assert!(matches!(
        registry.start("s1", backend.clone(), SpawnSpec::new("engine", "."), SessionConfig::default()).await,
        Err(StartError::Duplicate(_))
    ));
    assert_eq!(backend.spawns(), 1);
}

/// The census hook: counted per session and router, only for a session the registry holds, and gone with the session.
#[tokio::test(start_paused = true)]
async fn inbound_mcp_requests_are_counted_per_router_for_live_sessions_only() {
    let (registry, _log) = registry();
    let (handle, fake) = ready(&registry, "s1", SessionConfig::default()).await;
    registry.note_mcp_request("s1", "mcp");
    tokio::time::advance(Duration::from_millis(150)).await;
    registry.note_mcp_request("s1", "mcp");
    registry.note_mcp_request("s1", "mcp-orch");
    registry.note_mcp_request("ghost", "mcp");
    let seen = registry.mcp_seen("s1", "mcp").unwrap();
    assert_eq!((seen.count, seen.first_ms, seen.last_ms), (2, EPOCH, EPOCH + 150), "stamped by the registry's clock, not the caller's");
    assert_eq!(registry.mcp_seen("s1", "mcp-orch").unwrap().count, 1);
    assert_eq!(registry.census_rows(), 2, "one row per router of s1; the ghost left none");
    fake.exit(0);
    until_dead(&handle).await;
    until_removed(&registry, "s1").await;
    until_true("the census rows leaving with their session", || registry.census_rows() == 0).await;
}

/// TS `waitForMcpSeen`: true on the router's first request (woken by it, never by polling), false for a session that is gone or a bound that passes.
#[tokio::test(start_paused = true)]
async fn wait_mcp_seen_resolves_on_the_request_and_ends_on_exit_or_bound() {
    let (registry, _log) = registry();
    let (handle, fake) = ready(&registry, "s1", SessionConfig::default()).await;
    let bound = Duration::from_secs(9);
    let waiting = {
        let registry = registry.clone();
        tokio::spawn(async move { registry.wait_mcp_seen("s1", "mcp-orch", bound).await })
    };
    tokio::task::yield_now().await;
    registry.note_mcp_request("s1", "mcp");
    tokio::task::yield_now().await;
    assert!(!waiting.is_finished(), "another router's request does not release the wait");
    registry.note_mcp_request("s1", "mcp-orch");
    assert!(waiting.await.unwrap());
    assert!(registry.wait_mcp_seen("s1", "mcp-orch", bound).await, "an already seen router answers at once");
    assert!(!registry.wait_mcp_seen("s1", "never", Duration::from_millis(50)).await, "the bound ends the wait with false");
    assert!(!registry.wait_mcp_seen("ghost", "mcp-orch", bound).await, "a session nobody holds will never connect");
    let dying = {
        let registry = registry.clone();
        tokio::spawn(async move { registry.wait_mcp_seen("s1", "never", bound).await })
    };
    tokio::task::yield_now().await;
    fake.exit(0);
    until_dead(&handle).await;
    assert!(!dying.await.unwrap(), "an exit ends the wait before its bound");
}

/// TS `enqueueStdin` answers one thing for a session that is not alive (h:11749). Here the session ended after the message was sent and before it
/// was answered: the actor panics with the enqueue still in its channel, so the reply is dropped unanswered. (The other timing, a send to an actor
/// already gone, is asserted in the panic test above.)
#[tokio::test(start_paused = true)]
async fn an_enqueue_whose_actor_ends_before_it_answers_is_a_dead_session_drop() {
    let (registry, _log) = registry();
    let (handle, _fake) = ready(&registry, "s1", SessionConfig::default()).await;
    let (parked, actor_parked) = oneshot::channel();
    let (release, released) = oneshot::channel();
    handle.send(Command::Park { parked, release: released }).await.unwrap();
    actor_parked.await.unwrap();
    handle.send(Command::Panic).await.unwrap();
    let enqueue = tokio::spawn({
        let handle = handle.clone();
        async move { handle.enqueue(agent("w", "x"), false).await }
    });
    until_true("the enqueue waiting in the channel behind the panic", || handle.permits.available_permits() == COMMAND_QUEUE - 2).await;
    release.send(()).unwrap();
    assert_eq!(enqueue.await.unwrap(), Ok(EnqueueOutcome::Dropped(DropReason::SessionDead)));
}

/// A backend whose spawn is held at a gate, so a test can place a second start while the first is mid-spawn.
struct GatedBackend {
    inner: FakeBackend,
    entered: AtomicUsize,
    release: Mutex<std_mpsc::Receiver<()>>,
}

impl PtyBackend for GatedBackend {
    fn spawn(&self, spec: SpawnSpec) -> Result<PtyChild, PtyError> {
        self.entered.fetch_add(1, Ordering::SeqCst);
        let _ = self.release.lock().unwrap().recv();
        self.inner.spawn(spec)
    }
}

fn gated() -> (Arc<GatedBackend>, std_mpsc::Sender<()>) {
    let (release, gate) = std_mpsc::channel();
    (Arc::new(GatedBackend { inner: FakeBackend::new(), entered: AtomicUsize::new(0), release: Mutex::new(gate) }), release)
}

fn start(registry: &SessionRegistry, backend: &Arc<GatedBackend>) -> tokio::task::JoinHandle<Result<SessionHandle, StartError>> {
    let (registry, backend) = (registry.clone(), Arc::clone(backend));
    tokio::spawn(async move { registry.start("s1", backend, SpawnSpec::new("engine", "."), SessionConfig::default()).await })
}

/// Two starts for one id must not both launch an engine. Phases: the first start reaches the backend and waits at the gate; the second is placed;
/// it either answers at once (refused) or reaches the backend too; only then are both released.
#[tokio::test(start_paused = true)]
async fn two_concurrent_starts_for_one_id_spawn_exactly_one_engine() {
    let (registry, _log) = registry();
    let (backend, release) = gated();
    let first = start(&registry, &backend);
    until_true("the first start reaching the backend", || backend.entered.load(Ordering::SeqCst) == 1).await;
    let second = start(&registry, &backend);
    until_true("the second start being refused or reaching the backend", || {
        second.is_finished() || backend.entered.load(Ordering::SeqCst) == 2
    })
    .await;
    release.send(()).unwrap();
    release.send(()).unwrap();
    let (first, second) = (first.await.unwrap(), second.await.unwrap());
    assert!(matches!(second, Err(StartError::Duplicate(ref id)) if id == "s1"), "the second start must be refused");
    assert!(first.is_ok());
    assert_eq!(backend.inner.spawns(), 1, "one engine was spawned");
    assert_eq!(registry.len(), 1);
}

/// `isSessionLive` (index.ts, 9d73e537) is true for processState `starting`: an id mid-spawn counts, one that never started or whose spawn failed
/// does not.
#[tokio::test(start_paused = true)]
async fn an_id_mid_spawn_is_live_or_starting_and_a_failed_spawn_is_not() {
    let (registry, _log) = registry();
    assert!(!registry.is_live_or_starting("s1"), "an id that never started");
    let (backend, release) = gated();
    let starting = start(&registry, &backend);
    until_true("the start reaching the backend", || backend.entered.load(Ordering::SeqCst) == 1).await;
    assert!(registry.get("s1").is_none(), "a Starting slot has no handle yet, which is why `get` cannot answer this");
    assert!(registry.is_live_or_starting("s1"));
    release.send(()).unwrap();
    assert!(starting.await.unwrap().is_ok());
    assert!(registry.is_live_or_starting("s1"), "once started it is live");
    let failed = registry.start("s2", Arc::new(FailingBackend), SpawnSpec::new("engine", "."), SessionConfig::default()).await;
    assert!(matches!(failed, Err(StartError::Spawn(_))));
    assert!(!registry.is_live_or_starting("s2"));
}

struct FailingBackend;

impl PtyBackend for FailingBackend {
    fn spawn(&self, _spec: SpawnSpec) -> Result<PtyChild, PtyError> {
        Err(PtyError::Spawn("no engine".into()))
    }
}

/// The id is held while a spawn is in flight and given back when it ends: a spawn that fails frees it, and a start whose caller went away
/// mid-spawn keeps it until the spawn has finished and its child has been released.
#[tokio::test(start_paused = true)]
async fn a_failed_or_abandoned_start_gives_its_id_back() {
    let (registry, _log) = registry();
    let failed = registry.start("s1", Arc::new(FailingBackend), SpawnSpec::new("engine", "."), SessionConfig::default()).await;
    assert!(matches!(failed, Err(StartError::Spawn(_))));
    assert_eq!(registry.len(), 0);
    let (backend, release) = gated();
    let abandoned = start(&registry, &backend);
    until_true("the start reaching the backend", || backend.entered.load(Ordering::SeqCst) == 1).await;
    abandoned.abort();
    assert!(abandoned.await.is_err_and(|error| error.is_cancelled()));
    assert!(
        matches!(registry.adopt("s1", fake_child().0, SessionConfig::default()), Err(StartError::Duplicate(_))),
        "the spawn is still running, so its id is still held after its caller went away"
    );
    release.send(()).unwrap();
    until_true("the abandoned spawn finishing and freeing its id", || {
        registry.adopt("s1", fake_child().0, SessionConfig::default()).is_ok()
    })
    .await;
    assert!(backend.inner.handle(0).unwrap().killed(), "the abandoned child was released before its id was freed");
}

/// A panicked actor is published dead and leaves the registry BEFORE its tree kill finishes: the kill is held, and while it waits the session is
/// not reachable and the id is free for a restart.
#[tokio::test(start_paused = true)]
async fn a_panicked_session_is_dead_and_gone_before_its_tree_kill_finishes() {
    let (registry, log) = registry();
    let (handle, fake) = ready(&registry, "s1", SessionConfig::default()).await;
    let release = fake.hold_kill();
    handle.send(Command::Panic).await.unwrap();
    until_true("the tree kill beginning", || fake.kill_started()).await;
    assert!(!fake.killed(), "the kill is still waiting");
    assert!(!handle.snapshot().alive, "published dead");
    assert!(!registry.is_reachable("s1"));
    until_removed(&registry, "s1").await;
    assert!(!fake.killed(), "out of the registry while the kill still waits: the id waits for the row, never for the kill");
    assert_eq!(log.all(), [("s1".to_owned(), ExitRecord { reason: ExitReason::ActorPanicked, code: None, intended: false })]);
    let (child, _restarted) = fake_child();
    assert!(registry.adopt("s1", child, SessionConfig::default()).is_ok(), "a restart is not refused while the kill waits");
    release.send(()).unwrap();
    until_killed(&fake).await;
}

/// The deadlines a session holds are absolute epoch milliseconds, so the production clock is wall time: a deadline an hour ahead holds a message,
/// one that has passed does not. (A clock that read uptime would treat both as the far future.)
#[tokio::test(start_paused = true)]
async fn a_deadline_is_compared_against_wall_time() {
    let registry = SessionRegistry::new(Arc::new(Log::default()));
    let wall = u64::try_from(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis()).unwrap();
    let (ahead, ahead_fake) = ready(&registry, "ahead", SessionConfig::default()).await;
    ahead.hold(HoldChange::HumanSubmitHeldUntil(Some(wall + 3_600_000))).await.unwrap();
    assert_eq!(ahead.enqueue(agent("w", "x"), false).await, Ok(EnqueueOutcome::Queued { position: 1, busy_for_ms: None }));
    assert_eq!(ahead.drain_block().await, Some(DrainBlock::HumanSubmit));
    assert!(turns(&ahead_fake).is_empty());
    let (passed, passed_fake) = ready(&registry, "passed", SessionConfig::default()).await;
    passed.hold(HoldChange::HumanSubmitHeldUntil(Some(wall - 1))).await.unwrap();
    assert_eq!(passed.enqueue(agent("w", "x"), false).await, Ok(EnqueueOutcome::HandedOff));
    assert_eq!(turns(&passed_fake), ["x"]);
}

/// A recorder whose row commits when the test says so, and with the result it says. Dropping the sender without sending commits it.
struct Gated {
    gate: Mutex<Option<oneshot::Receiver<Result<(), String>>>>,
}

impl Gated {
    fn new() -> (Arc<Self>, oneshot::Sender<Result<(), String>>) {
        let (verdict, gate) = oneshot::channel();
        (Arc::new(Self { gate: Mutex::new(Some(gate)) }), verdict)
    }
}

impl SessionRecorder for Gated {
    fn record_busy(&self, _session_id: &str, _busy: bool) {}

    fn record_exit(&self, _session_id: &str, _exit: ExitRecord) -> RecordFuture {
        let gate = self.gate.lock().unwrap().take();
        Box::pin(async move {
            match gate {
                Some(gate) => match gate.await {
                    Ok(Err(message)) => Err(RecordError(message)),
                    Ok(Ok(())) | Err(_) => Ok(()),
                },
                None => Ok(()),
            }
        })
    }

    fn record_exit_failed(self: Arc<Self>, session_id: &str, exit: ExitRecord, _info: SpawnFailureInfo) -> RecordFuture {
        self.record_exit(session_id, exit)
    }
}

fn registry_with(recorder: Arc<dyn SessionRecorder>) -> SessionRegistry {
    SessionRegistry::with_clock(recorder, Arc::new(TokioClock::new(EPOCH)))
}

/// Parks the actor and returns the release; the actor has said it is not reading its queue.
async fn park(handle: &SessionHandle) -> oneshot::Sender<()> {
    let (parked, actor_parked) = oneshot::channel();
    let (release, released) = oneshot::channel();
    handle.send(Command::Park { parked, release: released }).await.unwrap();
    actor_parked.await.unwrap();
    release
}

/// A command queued behind a parked actor, in the order the test calls this.
fn queue_enqueue(handle: &SessionHandle, text: &str) -> oneshot::Receiver<Result<EnqueueOutcome, SessionError>> {
    let (reply, answer) = oneshot::channel();
    assert!(try_send(handle, Command::Enqueue { message: Box::new(agent("w", text)), head_insert: false, reply }));
    answer
}

/// B1: a hook and the commands around it are applied in the order they arrived (the reference runs both inline on one thread). Here an enqueue
/// that arrived before a Stop is queued behind the busy turn, the Stop then delivers it, and the enqueue that arrived after finds the session
/// busy again. A hook applied ahead of the commands would hand the first enqueue straight to the engine.
#[tokio::test(start_paused = true)]
async fn a_hook_is_applied_in_arrival_order_with_the_commands_around_it() {
    let (registry, _log) = registry();
    let (handle, fake) = ready(&registry, "s1", SessionConfig::default()).await;
    assert_eq!(handle.enqueue(agent("w", "a"), false).await, Ok(EnqueueOutcome::HandedOff));
    let release = park(&handle).await;
    let before = queue_enqueue(&handle, "b");
    let ticket = handle.deliver_hook(HookKind::Stop).ok().map(|queued| queued.ticket);
    let after = queue_enqueue(&handle, "c");
    release.send(()).unwrap();
    assert_eq!(ticket.map(|t| t.seq), Some(1));
    assert!(
        matches!(before.await.unwrap(), Ok(EnqueueOutcome::Queued { position: 1, .. })),
        "queued behind the turn the Stop had not yet ended"
    );
    assert!(
        matches!(after.await.unwrap(), Ok(EnqueueOutcome::Queued { position: 1, .. })),
        "the Stop delivered b, so c finds the session busy"
    );
    assert_eq!(turns(&fake), ["a", "b"]);
}

/// B1 barrier, both outcomes: it answers `Applied` once the actor has applied the hook, and `TimedOut` (never a silent proceed) while it has not.
#[tokio::test(start_paused = true)]
async fn the_barrier_answers_applied_once_the_hook_is_applied_and_timed_out_while_it_is_not() {
    let (registry, _log) = registry();
    let (handle, _fake) = ready(&registry, "s1", SessionConfig::default()).await;
    let release = park(&handle).await;
    let ticket = handle.deliver_hook(HookKind::Stop).unwrap().ticket;
    assert_eq!(handle.hooks_delivered(), ticket);
    assert_eq!(handle.hooks_applied_through(ticket, Duration::from_secs(1)).await, HookBarrier::TimedOut);
    assert_eq!(handle.snapshot().hooks_applied, 0, "the hook is still waiting");
    release.send(()).unwrap();
    assert_eq!(handle.hooks_applied_through(ticket, Duration::from_secs(60)).await, HookBarrier::Applied);
    assert_eq!(handle.snapshot().hooks_applied, 1);
}

/// B1 barrier, the third outcome: a session that ends with a hook unapplied has no state to attribute against.
#[tokio::test(start_paused = true)]
async fn the_barrier_answers_gone_for_a_hook_a_session_ended_without_applying() {
    let (recorder, commit) = Gated::new();
    let registry = registry_with(recorder);
    let (handle, fake) = ready(&registry, "s1", SessionConfig::default()).await;
    let release = park(&handle).await;
    let ticket = handle.deliver_hook(HookKind::Stop).unwrap().ticket;
    fake.exit(0);
    release.send(()).unwrap();
    assert_eq!(
        handle.hooks_applied_through(ticket, Duration::from_secs(1)).await,
        HookBarrier::Gone,
        "the answer comes with the exit, not after the exit row has committed"
    );
    assert!(!handle.snapshot().exit_row.is_settled());
    commit.send(Ok(())).unwrap();
    until_removed(&registry, "s1").await;
    assert_eq!(handle.deliver_hook(HookKind::Stop).err(), Some(HookRefusal::Gone), "a hook for an ended session is moot");
    assert!(matches!(registry.deliver_hook("s1", HookKind::Stop), HookDelivery::Refused(HookRefusal::Gone)));
}

/// B1 / requirement 2: a hook takes no place in the bounded command queue, so a full queue never refuses a watched-tool PreToolUse.
#[tokio::test(start_paused = true)]
async fn a_watched_tool_hook_is_never_refused_by_a_full_command_queue() {
    let (registry, _log) = registry();
    let (handle, _fake) = ready(&registry, "s1", SessionConfig::default()).await;
    let release = park(&handle).await;
    for sent in 0..COMMAND_QUEUE {
        let (reply, _answer) = oneshot::channel();
        assert!(try_send(&handle, Command::Drain { reply }), "command {sent} must fit");
    }
    let (reply, _answer) = oneshot::channel();
    assert!(!try_send(&handle, Command::Drain { reply }), "the queue is full");
    let watched = HookKind::PreToolUse { watched: true };
    assert_eq!(queued_ticket(registry.deliver_hook("s1", watched)).map(|t| t.seq), Some(1));
    let second = queued_ticket(registry.deliver_hook("s1", watched)).expect("a watched hook is never refused");
    assert_eq!(second.seq, 2);
    release.send(()).unwrap();
    assert_eq!(handle.hooks_applied_through(second, Duration::from_secs(60)).await, HookBarrier::Applied);
}

/// B2: an exit is reachable-dead at once and settled only when its row has committed; a subscriber that notifies waits for the settled state.
#[tokio::test(start_paused = true)]
async fn an_exit_is_dead_at_once_and_settles_only_after_its_row_commits() {
    let (recorder, commit) = Gated::new();
    let registry = registry_with(recorder);
    let (handle, fake) = ready(&registry, "s1", SessionConfig::default()).await;
    assert_eq!(handle.snapshot().exit_row, ExitRow::NotExited);
    fake.exit(0);
    until_dead(&handle).await;
    until(&handle, |s| s.exit_row == ExitRow::Pending).await;
    assert!(!registry.is_reachable("s1"), "reachability flips with the exit, not with the row");
    assert!(!handle.snapshot().exit_row.is_settled(), "the row has not committed");
    commit.send(Ok(())).unwrap();
    until(&handle, |s| s.exit_row == ExitRow::Committed).await;
}

/// B2 / triage 3: a row that fails to write still settles the exit, as the reference's viewers hear of an exit whose row write threw.
#[tokio::test(start_paused = true)]
async fn an_exit_whose_row_fails_still_settles_as_failed() {
    let (recorder, commit) = Gated::new();
    let registry = registry_with(recorder);
    let (handle, fake) = ready(&registry, "s1", SessionConfig::default()).await;
    fake.exit(0);
    until(&handle, |s| s.exit_row == ExitRow::Pending).await;
    commit.send(Err("disk full".to_owned())).unwrap();
    until(&handle, |s| s.exit_row.is_settled()).await;
    assert_eq!(handle.snapshot().exit_row, ExitRow::Failed);
}

/// B2: a wedged store cannot hold an exit unsettled for ever: the wait is bounded, and no caller waits on it (their commands were refused first).
#[tokio::test(start_paused = true)]
async fn an_exit_whose_row_never_commits_settles_as_failed_after_the_bound() {
    let (recorder, _commit_never_sent) = Gated::new();
    let registry = registry_with(recorder);
    let cfg = SessionConfig { record_timeout: Duration::from_secs(5), ..SessionConfig::default() };
    let (handle, fake) = ready(&registry, "s1", cfg).await;
    fake.exit(0);
    until(&handle, |s| s.exit_row == ExitRow::Pending).await;
    assert_eq!(handle.drain().await, Ok(()), "a caller of an exited session is answered while the row is still being written");
    until(&handle, |s| s.exit_row.is_settled()).await;
    assert_eq!(handle.snapshot().exit_row, ExitRow::Failed);
}

/// B2: the panic path takes the same route: dead at once, settled after its row, and settled as failed when the row fails.
#[tokio::test(start_paused = true)]
async fn a_panicked_session_settles_its_exit_after_its_row_in_both_outcomes() {
    for (verdict, settled) in [(Ok(()), ExitRow::Committed), (Err("disk full".to_owned()), ExitRow::Failed)] {
        let (recorder, commit) = Gated::new();
        let registry = registry_with(recorder);
        let (handle, _fake) = ready(&registry, "s1", SessionConfig::default()).await;
        handle.send(Command::Panic).await.unwrap();
        until_dead(&handle).await;
        until(&handle, |s| s.exit_row == ExitRow::Pending).await;
        assert!(!handle.snapshot().exit_row.is_settled(), "the row has not committed");
        commit.send(verdict).unwrap();
        until(&handle, |s| s.exit_row.is_settled()).await;
        assert_eq!(handle.snapshot().exit_row, settled);
    }
}

/// B5: a hard kill that does not go through the actor's queue: the actor is parked and the tree still goes down. Only the tree captured at spawn
/// is signalled; a session the registry does not hold, and a tree that is already dead, are `None`.
#[tokio::test(start_paused = true)]
async fn a_tree_is_killed_without_the_actor_and_only_the_captured_one() {
    let (registry, _log) = registry();
    let (handle, fake) = ready(&registry, "s1", SessionConfig::default()).await;
    let release = park(&handle).await;
    let report = registry.kill_tree("s1", KillMode::Hard).await.expect("the kill ran").expect("the captured tree is killed");
    assert!(report.exited && fake.killed());
    assert!(matches!(registry.kill_tree("ghost", KillMode::Hard).await, Ok(None)), "an id the registry does not hold names no tree");
    assert!(matches!(handle.kill_tree(KillMode::Hard).await, Ok(None)), "a dead tree is not signalled again");
    release.send(()).unwrap();
    until_dead(&handle).await;
}

/// B7: every handle call answers a session that is gone as an exited actor answers it (TS: a silent no-op), one answer per call.
#[tokio::test(start_paused = true)]
async fn every_handle_call_answers_a_gone_session_as_an_exited_actor_does() {
    let (registry, _log) = registry();
    let (handle, _fake) = ready(&registry, "s1", SessionConfig::default()).await;
    handle.send(Command::Panic).await.unwrap();
    until_dead(&handle).await;
    until_removed(&registry, "s1").await;
    assert_eq!(handle.enqueue(agent("w", "x"), false).await, Ok(EnqueueOutcome::Dropped(DropReason::SessionDead)));
    assert_eq!(handle.turn_completed().await, Ok(()));
    assert_eq!(handle.drain().await, Ok(()));
    assert_eq!(handle.mark_ready().await, Ok(()));
    assert_eq!(handle.hold(HoldChange::DrainHeld(true)).await, Ok(()));
    assert_eq!(handle.drain_block().await, None);
    assert!(matches!(handle.stop(KillMode::Hard).await, Ok(None)));
    let ticket = HookTicket { token: handle.token, seq: 1 };
    assert_eq!(handle.hooks_applied_through(ticket, Duration::from_secs(60)).await, HookBarrier::Gone, "the one caller that must see it");
}

/// One handle call, by number, and whether it answered as an exited actor does.
async fn answered_as_an_exited_actor(handle: SessionHandle, call: usize) -> bool {
    match call {
        0 => handle.enqueue(agent("w", "x"), false).await == Ok(EnqueueOutcome::Dropped(DropReason::SessionDead)),
        1 => handle.turn_completed().await == Ok(()),
        2 => handle.drain().await == Ok(()),
        3 => handle.mark_ready().await == Ok(()),
        4 => handle.hold(HoldChange::DrainHeld(true)).await == Ok(()),
        5 => handle.drain_block().await.is_none(),
        _ => matches!(handle.stop(KillMode::Hard).await, Ok(None)),
    }
}

/// O28: a call whose actor accepted it into the queue and then died before answering (the reply sender dropped with the queue) is mapped per call,
/// exactly as a call sent after the actor ended is. A call that surfaced `ActorGone` here would fail its caller for a session that merely ended.
#[tokio::test(start_paused = true)]
async fn a_call_whose_actor_dies_before_it_answers_gets_the_exited_answer_per_method() {
    for call in 0..7 {
        let (registry, _log) = registry();
        let (handle, _fake) = ready(&registry, "s1", SessionConfig::default()).await;
        let release = park(&handle).await;
        handle.send(Command::Panic).await.unwrap();
        let waiting = tokio::spawn(answered_as_an_exited_actor(handle.clone(), call));
        until_true("the call being queued behind the panic", || handle.permits.available_permits() == COMMAND_QUEUE - 2).await;
        release.send(()).unwrap();
        assert!(waiting.await.unwrap(), "call {call} did not answer as an exited actor does");
    }
}

/// Code review E: a ticket is bound to the incarnation that issued it, so a restart of the same id never answers `Applied` for a hook of the
/// session before it.
#[tokio::test(start_paused = true)]
async fn a_ticket_of_an_earlier_session_of_the_id_is_never_applied_by_the_next_one() {
    let (registry, _log) = registry();
    let (old, old_fake) = ready(&registry, "s1", SessionConfig::default()).await;
    let ticket = old.deliver_hook(HookKind::Stop).unwrap().ticket;
    old.hooks_applied_through(ticket, Duration::from_secs(60)).await;
    old_fake.exit(0);
    until_removed(&registry, "s1").await;
    let (new, _new_fake) = ready(&registry, "s1", SessionConfig::default()).await;
    assert!(new.deliver_hook(HookKind::Stop).is_ok());
    new.hooks_applied_through(new.hooks_delivered(), Duration::from_secs(60)).await;
    assert_eq!(
        new.snapshot().hooks_applied,
        1,
        "the new session has applied a hook of its own, so a bare count would satisfy the old ticket"
    );
    assert_eq!(new.hooks_applied_through(ticket, Duration::from_secs(60)).await, HookBarrier::Gone);
}

const NEVER_DROPPED: [HookKind; 8] = [
    HookKind::SessionStart,
    HookKind::UserPromptSubmit,
    HookKind::Stop,
    HookKind::StopFailure { rate_limited: false },
    HookKind::StopFailure { rate_limited: true },
    HookKind::SubagentStart,
    HookKind::SubagentStop,
    HookKind::PreToolUse { watched: true },
];

/// 3d obligation 1, the stalled-actor flood: while the actor does not apply anything, droppable hooks are refused once the lag reaches the soft
/// cap, and every hook that must not be dropped is still queued, past the hard cap too, where the delivery says the session is wedged. Nothing
/// that was queued is lost: once the actor runs, it has applied all of them.
#[tokio::test(start_paused = true)]
async fn a_stalled_actor_refuses_droppable_hooks_at_the_soft_cap_and_never_drops_the_rest() {
    let (registry, _log) = registry();
    let (handle, _fake) = ready(&registry, "s1", SessionConfig::default()).await;
    let release = park(&handle).await;
    for _ in 0..HOOK_LAG_SOFT_CAP {
        assert!(handle.deliver_hook(HookKind::Other).is_ok());
    }
    assert_eq!(handle.deliver_hook(HookKind::Other).err(), Some(HookRefusal::Lagging));
    assert_eq!(handle.deliver_hook(HookKind::PreToolUse { watched: false }).err(), Some(HookRefusal::Lagging));
    for kind in NEVER_DROPPED {
        assert!(!handle.deliver_hook(kind).unwrap().lagging, "{kind:?} is queued below the hard cap");
    }
    while handle.hooks_delivered().seq < HOOK_LAG_HARD_CAP {
        assert!(handle.deliver_hook(HookKind::Stop).is_ok());
    }
    assert_eq!(handle.deliver_hook(HookKind::Other).err(), Some(HookRefusal::Lagging));
    let past = handle.deliver_hook(HookKind::SessionStart).unwrap();
    assert!(past.lagging, "past the hard cap the delivery says the session is wedged, and still queues the hook");
    release.send(()).unwrap();
    assert_eq!(handle.hooks_applied_through(past.ticket, Duration::from_secs(60)).await, HookBarrier::Applied);
    assert_eq!(handle.snapshot().hooks_applied, past.ticket.seq, "every queued hook was applied");
}

/// 3d obligation 2: a hook that arrives while the start is still spawning is kept, and the session it becomes receives it first, in arrival order,
/// before any hook delivered once it is live.
#[tokio::test(start_paused = true)]
async fn a_hook_sent_while_the_start_is_spawning_reaches_the_session_in_order() {
    let (registry, _log) = registry();
    let (backend, release) = gated();
    let starting = start(&registry, &backend);
    until_true("the start reaching the backend", || backend.entered.load(Ordering::SeqCst) == 1).await;
    let HookDelivery::Buffered { queued: first, overflowed } = registry.deliver_hook("s1", HookKind::SessionStart) else {
        panic!("a hook of a starting session must be kept");
    };
    assert!(!overflowed);
    let HookDelivery::Buffered { queued: second, .. } = registry.deliver_hook("s1", HookKind::Stop) else { panic!("kept") };
    release.send(()).unwrap();
    let handle = starting.await.unwrap().unwrap();
    let (first, second) = (first.await.unwrap(), second.await.unwrap());
    assert_eq!((first.ticket.seq, second.ticket.seq), (1, 2));
    assert_eq!(first.ticket.token, handle.token, "the ticket is bound to the incarnation the start became");
    let live = queued_ticket(registry.deliver_hook("s1", HookKind::Stop)).unwrap();
    assert_eq!(live.seq, 3, "a hook delivered once the session is live queues behind the replayed ones");
    assert_eq!(handle.hooks_applied_through(live, Duration::from_secs(60)).await, HookBarrier::Applied);
    assert_eq!(handle.snapshot().hooks_applied, 3);
}

struct GatedFailing {
    entered: AtomicUsize,
    release: Mutex<std_mpsc::Receiver<()>>,
}

impl PtyBackend for GatedFailing {
    fn spawn(&self, _spec: SpawnSpec) -> Result<PtyChild, PtyError> {
        self.entered.fetch_add(1, Ordering::SeqCst);
        let _ = self.release.lock().unwrap().recv();
        Err(PtyError::Spawn("no engine".into()))
    }
}

/// A start that fails takes its kept hooks with it: the waiting receiver errors, so the consumer treats the hook as the moot hook of a session
/// that never was, and nothing is replayed into a later start of the id.
#[tokio::test(start_paused = true)]
async fn a_failed_start_discards_the_hooks_it_kept() {
    let (registry, _log) = registry();
    let (release, gate) = std_mpsc::channel();
    let backend = Arc::new(GatedFailing { entered: AtomicUsize::new(0), release: Mutex::new(gate) });
    let starting = tokio::spawn({
        let (registry, backend) = (registry.clone(), Arc::clone(&backend));
        async move { registry.start("s1", backend, SpawnSpec::new("engine", "."), SessionConfig::default()).await }
    });
    until_true("the start reaching the backend", || backend.entered.load(Ordering::SeqCst) == 1).await;
    let HookDelivery::Buffered { queued, .. } = registry.deliver_hook("s1", HookKind::SessionStart) else { panic!("kept") };
    release.send(()).unwrap();
    assert!(matches!(starting.await.unwrap(), Err(StartError::Spawn(_))));
    assert!(queued.await.is_err(), "the hook of a start that failed is dropped with it");
    let (next, _fake) = ready(&registry, "s1", SessionConfig::default()).await;
    assert_eq!(next.hooks_delivered().seq, 0, "nothing of the failed start reached the next session of the id");
}

/// The start's buffer is bounded: a droppable hook is refused when it is full, a hook that must not be dropped takes the place of the oldest
/// droppable one, and when only such hooks are kept, one more is kept beyond the bound and says so. None of them is lost at launch.
#[tokio::test(start_paused = true)]
async fn the_start_buffer_is_bounded_and_never_discards_a_hook_that_must_be_kept() {
    let (registry, _log) = registry();
    let (backend, release) = gated();
    let starting = start(&registry, &backend);
    until_true("the start reaching the backend", || backend.entered.load(Ordering::SeqCst) == 1).await;
    let mut droppable = Vec::new();
    for _ in 0..STARTING_HOOK_BUFFER {
        let HookDelivery::Buffered { queued, .. } = registry.deliver_hook("s1", HookKind::Other) else { panic!("room for it") };
        droppable.push(queued);
    }
    assert!(matches!(registry.deliver_hook("s1", HookKind::Other), HookDelivery::Refused(HookRefusal::Lagging)));
    let HookDelivery::Buffered { queued: kept, overflowed } = registry.deliver_hook("s1", HookKind::Stop) else { panic!("kept") };
    assert!(!overflowed, "it took the place of a droppable hook");
    let mut must_keep = vec![kept];
    for _ in 1..STARTING_HOOK_BUFFER {
        let HookDelivery::Buffered { queued, .. } = registry.deliver_hook("s1", HookKind::Stop) else { panic!("kept") };
        must_keep.push(queued);
    }
    let HookDelivery::Buffered { queued: beyond, overflowed } = registry.deliver_hook("s1", HookKind::SessionStart) else { panic!("kept") };
    assert!(overflowed, "the buffer holds only hooks that must be kept, so this one is kept beyond the bound");
    must_keep.push(beyond);
    release.send(()).unwrap();
    starting.await.unwrap().unwrap();
    for (index, queued) in must_keep.into_iter().enumerate() {
        assert_eq!(queued.await.unwrap().ticket.seq, index as u64 + 1, "arrival order, none lost");
    }
    for queued in droppable {
        assert!(queued.await.is_err(), "every droppable hook was replaced by one that must be kept");
    }
}

/// Code review A: the id is held until the exit row has settled, on the actor's own path and on the panic path. A start of it meanwhile is
/// `ExitPending` (never `Duplicate`, which says a live actor holds it), it is not a running session, and it is free once the row settles.
#[tokio::test(start_paused = true)]
async fn an_id_whose_exit_row_is_pending_refuses_a_restart_as_exit_pending_on_both_paths() {
    for panics in [false, true] {
        let (recorder, commit) = Gated::new();
        let registry = registry_with(recorder);
        let (handle, fake) = ready(&registry, "s1", SessionConfig::default()).await;
        assert_eq!(registry.len(), 1);
        assert!(!registry.is_exiting("s1"), "a running session is not exiting (panics={panics})");
        if panics {
            handle.send(Command::Panic).await.unwrap();
        } else {
            fake.exit(0);
        }
        until(&handle, |s| s.exit_row == ExitRow::Pending).await;
        assert!(
            matches!(registry.adopt("s1", fake_child().0, SessionConfig::default()), Err(StartError::ExitPending(_))),
            "panics={panics}"
        );
        assert_eq!(registry.len(), 0, "an ended session is not a running one (panics={panics})");
        assert!(registry.is_exiting("s1") && registry.is_live_or_starting("s1"), "held, and nothing running (panics={panics})");
        commit.send(Ok(())).unwrap();
        until_removed(&registry, "s1").await;
        assert!(!registry.is_exiting("s1"), "a settled id is held by nothing (panics={panics})");
        assert!(registry.adopt("s1", fake_child().0, SessionConfig::default()).is_ok(), "free once the row settled (panics={panics})");
    }
}

/// The row records the process's own exit code, even though the actor's teardown runs after its exit arm already ended the session.
#[tokio::test(start_paused = true)]
async fn the_exit_row_records_the_exit_code_of_the_process() {
    let (registry, log) = registry();
    let (handle, fake) = ready(&registry, "s1", SessionConfig::default()).await;
    fake.exit(7);
    until(&handle, |s| s.exit_row.is_settled()).await;
    assert_eq!(log.all(), [("s1".to_owned(), ExitRecord { reason: ExitReason::Exited, code: Some(7), intended: false })]);
}

/// A recorder that panics.
struct Panicking;

impl SessionRecorder for Panicking {
    fn record_busy(&self, _session_id: &str, _busy: bool) {}

    fn record_exit(&self, _session_id: &str, _exit: ExitRecord) -> RecordFuture {
        Box::pin(async { panic!("test: the recorder panics") })
    }

    fn record_exit_failed(self: Arc<Self>, session_id: &str, exit: ExitRecord, _info: SpawnFailureInfo) -> RecordFuture {
        self.record_exit(session_id, exit)
    }
}

/// Code review D: a recorder that panics settles the row as failed, keeps the exit code, and does not take the actor's panic path.
#[tokio::test(start_paused = true)]
async fn a_recorder_that_panics_settles_the_row_as_failed_and_keeps_the_exit() {
    let registry = registry_with(Arc::new(Panicking));
    let (handle, fake) = ready(&registry, "s1", SessionConfig::default()).await;
    fake.exit(7);
    until(&handle, |s| s.exit_row.is_settled()).await;
    let snapshot = handle.snapshot();
    assert_eq!(snapshot.exit_row, ExitRow::Failed);
    assert_eq!(
        snapshot.exit,
        Some(ExitRecord { reason: ExitReason::Exited, code: Some(7), intended: false }),
        "the exit is the process's, not a panic's"
    );
    let (panicked, _fake) = ready(&registry, "s2", SessionConfig::default()).await;
    panicked.send(Command::Panic).await.unwrap();
    until(&panicked, |s| s.exit_row.is_settled()).await;
    assert_eq!(panicked.snapshot().exit_row, ExitRow::Failed);
}

/// Code review C: a kill that fails on its blocking thread is an error, never "already exited", on the actor's stop and on the out-of-band kill.
#[tokio::test(start_paused = true)]
async fn a_kill_that_fails_is_an_error_and_not_an_already_exited_answer() {
    let (registry, _log) = registry();
    let (stopped, stopped_fake) = ready(&registry, "stopped", SessionConfig::default()).await;
    stopped_fake.panic_on_kill();
    assert!(matches!(stopped.stop(KillMode::Hard).await, Err(SessionError::StopFailed(_))));
    let (killed, killed_fake) = ready(&registry, "killed", SessionConfig::default()).await;
    killed_fake.panic_on_kill();
    assert!(matches!(killed.kill_tree(KillMode::Hard).await, Err(SessionError::StopFailed(_))));
}

/// B6: the drain block and the instant it stops being current are in the snapshot, so a list of sessions reads them with no message.
#[tokio::test(start_paused = true)]
async fn the_drain_block_and_its_deadline_are_published_in_the_snapshot() {
    let (registry, _log) = registry();
    let (child, _fake) = fake_child();
    let handle = registry.adopt("s1", child, SessionConfig::default()).unwrap();
    handle.enqueue(agent("w", "early"), false).await.unwrap();
    assert_eq!(handle.snapshot().drain_block, Some(DrainBlock::Starting));
    handle.mark_ready().await.unwrap();
    assert_eq!(handle.snapshot().drain_block, None);
    handle.turn_completed().await.unwrap();
    handle.hold(HoldChange::DrainHeld(true)).await.unwrap();
    handle.enqueue(agent("x", "held"), false).await.unwrap();
    assert_eq!(handle.snapshot().drain_block, Some(DrainBlock::DrainHeld));
    assert_eq!(handle.snapshot().drain_block_until_ms, None, "a hold that ends only by an event has no deadline");
    handle.hold(HoldChange::DrainHeld(false)).await.unwrap();
    handle.turn_completed().await.unwrap();
    handle.hold(HoldChange::HumanSubmitHeldUntil(Some(EPOCH + 5_000))).await.unwrap();
    handle.enqueue(agent("y", "later"), false).await.unwrap();
    assert_eq!(handle.snapshot().drain_block, Some(DrainBlock::HumanSubmit));
    assert_eq!(handle.snapshot().drain_block_until_ms, Some(EPOCH + 5_000));
}

#[tokio::test(start_paused = true)]
async fn wait_ready_resolves_true_only_once_the_session_is_ready() {
    let (registry, _log) = registry();
    let (child, _fake) = fake_child();
    let handle = registry.adopt("s1", child, SessionConfig::default()).unwrap();
    let waiter = tokio::spawn({
        let handle = handle.clone();
        async move { handle.wait_ready().await }
    });
    tokio::task::yield_now().await;
    assert!(!waiter.is_finished(), "a booting session is not ready");
    handle.mark_ready().await.unwrap();
    assert!(waiter.await.unwrap());
    assert!(handle.wait_ready().await, "an already-ready session answers at once");
}

#[tokio::test(start_paused = true)]
async fn wait_ready_resolves_false_when_the_session_ends_first() {
    let (registry, _log) = registry();
    let (child, fake) = fake_child();
    let handle = registry.adopt("s1", child, SessionConfig::default()).unwrap();
    let waiter = tokio::spawn({
        let handle = handle.clone();
        async move { handle.wait_ready().await }
    });
    fake.exit(1);
    assert!(!waiter.await.unwrap());
    until_dead(&handle).await;
    assert!(!handle.wait_ready().await, "an ended session never becomes ready");
}

/// A session whose first turn was written, then a rate-limited StopFailure applied: the actor holds, with one more message queued behind the hold.
async fn capped(registry: &SessionRegistry) -> (SessionHandle, FakeHandle) {
    let (handle, fake) = ready(registry, "s1", SessionConfig::default()).await;
    assert_eq!(handle.enqueue(agent("w", "turn1"), false).await, Ok(EnqueueOutcome::HandedOff));
    let ticket = queued_ticket(registry.deliver_hook("s1", HookKind::StopFailure { rate_limited: true })).unwrap();
    assert_eq!(handle.hooks_applied_through(ticket, Duration::from_secs(60)).await, HookBarrier::Applied);
    assert!(matches!(handle.enqueue(agent("w", "later"), false).await, Ok(EnqueueOutcome::Queued { .. })));
    (handle, fake)
}

/// A resume future dropped AFTER its command was sent (the watcher's abort at its stop grace): the actor still finishes the whole step, once. No
/// half-written turn, and a second resume finds the session busy on the replay and writes nothing.
#[tokio::test(start_paused = true)]
async fn a_resume_dropped_after_its_send_still_replays_the_killed_turn_exactly_once() {
    let (registry, _log) = registry();
    let (handle, fake) = capped(&registry).await;
    assert_eq!(handle.snapshot().drain_block, Some(DrainBlock::RateLimited));
    let release = park(&handle).await;
    let abandoned = tokio::time::timeout(Duration::from_secs(1), handle.resume_after_rate_limit()).await;
    assert!(abandoned.is_err(), "the actor is parked, so the call is still waiting and is dropped");
    release.send(()).unwrap();
    until(&handle, |snapshot| snapshot.submit_generation == 2).await;
    assert_eq!(turns(&fake), ["turn1", "turn1"]);
    assert_eq!(handle.snapshot().drain_block, Some(DrainBlock::Busy));
    assert_eq!(handle.resume_after_rate_limit().await, Ok(false), "the first lift took the hold: a second lifts nothing");
    assert!(turns(&fake).is_empty(), "a session already busy on the replay is not replayed again (a read of the fake's writes takes them)");
}

/// A resume future dropped BEFORE its command was sent (no room in the actor's queue): nothing happened, so the hold is still set and the held turn
/// is still there for the next try.
#[tokio::test(start_paused = true)]
async fn a_resume_dropped_before_its_send_changes_nothing() {
    let (registry, _log) = registry();
    let (handle, fake) = capped(&registry).await;
    let release = park(&handle).await;
    while try_send(&handle, Command::Drain { reply: oneshot::channel().0 }) {}
    let abandoned = tokio::time::timeout(Duration::from_secs(1), handle.resume_after_rate_limit()).await;
    assert!(abandoned.is_err(), "no permit was free, so the call never sent");
    release.send(()).unwrap();
    assert_eq!(handle.drain_block().await, Some(DrainBlock::RateLimited));
    assert_eq!(turns(&fake), ["turn1"]);
    assert_eq!(handle.resume_after_rate_limit().await, Ok(true));
    assert_eq!(turns(&fake), ["turn1"], "the retry replays the held turn once");
}

#[tokio::test(start_paused = true)]
async fn resuming_a_session_that_is_gone_answers_false() {
    let (registry, _log) = registry();
    let (handle, fake) = ready(&registry, "s1", SessionConfig::default()).await;
    fake.exit(1);
    until_dead(&handle).await;
    assert_eq!(handle.resume_after_rate_limit().await, Ok(false));
}
