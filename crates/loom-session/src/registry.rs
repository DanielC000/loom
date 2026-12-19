//! The registry of live sessions: one actor task each, supervised so that a panic in one ends only that session. It also answers whether a session
//! is reachable (a live pty, not only a verifying token) and keeps the per-session record of inbound MCP requests the idle watcher will read.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError, RwLock, Weak};
use std::time::Duration;

use loom_pty::{KillMode, ProcessTree, PtyBackend, PtyChild, SpawnSpec, StopReport};
use tokio::sync::{mpsc, watch, Semaphore};
use tokio::task::JoinHandle;

use crate::actor::{initial_snapshot, Actor, ActorParts, COMMAND_QUEUE};
use crate::api::{ExitReason, ExitRecord, ExitRow, ExitWrite, PendingWrite, SessionConfig, SessionError, SessionRecorder, Snapshot};
use crate::claim::{ClaimKey, ClaimMode, ClaimRefusal, ClaimRefused, Held};
use crate::clock::{Clock, SystemClock};
use crate::handle::SessionHandle;
use crate::hook::{HookDelivery, HookKind, HookRefusal, HookSeq, StartBuffer};
use crate::written::Written;

#[derive(Debug, thiserror::Error)]
pub enum StartError {
    #[error("session {0} already has a live actor")]
    Duplicate(String),
    /// The daemon is stopping (`end_all` ran): no start is admitted any more. Nothing was written and the id is free.
    #[error("the daemon is stopping, so no session can start")]
    Closed,
    /// The start's claim on its task or its manager's worker cap was refused; nothing was written and the id is free.
    #[error(transparent)]
    Refused(#[from] ClaimRefused),
    /// The id's previous run has ended but its exit row has not settled yet. Transient: a caller waits and retries, it never reads this as a live
    /// session (a resume's "task already has a live worker" refusal and the worker cap must not count it, nor refuse for it).
    #[error("session {0}'s previous run has ended and its exit row is not settled yet")]
    ExitPending(String),
    #[error(transparent)]
    Spawn(#[from] loom_pty::PtyError),
    /// The blocking part of the start did not come back. A panic's own message is deliberately not kept: a prepare step handles tokens and paths,
    /// and this error reaches callers and logs.
    #[error("the spawn task failed")]
    Join { panicked: bool },
}

impl StartError {
    /// Whether a caller that retries later can succeed without anything else changing: the id's previous run is still writing its exit row, or the
    /// claim was refused for a reason that passes (`ClaimRefused::transient`: a start or merge in flight, and a park wake's full cap; a spawn's
    /// full cap is queued, not retried). Never a live duplicate.
    pub fn is_transient(&self) -> bool {
        match self {
            StartError::ExitPending(_) => true,
            StartError::Refused(refused) => refused.transient,
            StartError::Duplicate(_) | StartError::Closed | StartError::Spawn(_) | StartError::Join { .. } => false,
        }
    }
}

/// What the registry knows of one router's requests to one session (the D3 census hook; the idle watcher's MCP-silence check reads it).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct McpSeen {
    pub count: u64,
    pub first_ms: u64,
    pub last_ms: u64,
}

struct Registered {
    handle: SessionHandle,
    token: u64,
    held: Held,
}

/// An id is held from the moment a start begins, so two starts for one id can never both spawn an engine. A slot carries what it holds (its task,
/// its manager), so a later claim sees a start still in progress as well as a running session.
enum Slot {
    /// `replaces` is the session this start takes the seat of (a recycle's predecessor): while that one still holds, the two are one seat.
    /// `pending_stop` is a stop that arrived before the engine did: `launch` applies it the moment the slot goes live.
    /// `hooks` are the hooks the engine sent before the actor existed; `launch` hands them to the session under the lock that makes it live.
    Starting {
        held: Held,
        replaces: Option<String>,
        pending_stop: Option<KillMode>,
        hooks: StartBuffer,
    },
    Live(Registered),
}

/// Where [`SessionRegistry::stop_target`] left a stop.
pub enum StopTarget {
    /// The session is live: the caller asks this handle to stop.
    Live(SessionHandle),
    /// The session is still starting: the stop is recorded and applied when its engine is up (or dropped with the start if it fails).
    Deferred,
    /// The registry holds nothing for the id.
    Absent,
}

impl Slot {
    /// Counts as a holder of its task and a user of its manager's cap: a start in progress, or a session with a live pty. A session whose run
    /// has ended and whose exit row is still being written is neither (the 3a ruling: it is transient, never a live worker).
    fn holds(&self) -> Option<&Held> {
        match self {
            Slot::Starting { held, .. } => Some(held),
            Slot::Live(registered) if registered.handle.snapshot().alive => Some(&registered.held),
            Slot::Live(_) => None,
        }
    }
}

/// The worker slots of `manager` that are in use. A recycle's start and the live predecessor it replaces are one seat, not two (the reference
/// counts the predecessor only, until it is stopped; once the predecessor has exited the successor counts one seat, which is stricter than the
/// reference, whose recycle is a synchronous 1:1 swap). Every claim that carries a cap (spawn, a manager's resume, a park wake) is for an id with
/// no holding slot, so there is no session of the claim's own to leave out.
fn cap_slots_in_use(sessions: &HashMap<String, Slot>, manager: &str) -> usize {
    let same_manager = |slot: &Slot| slot.holds().is_some_and(|held| held.manager_id.as_deref() == Some(manager));
    let is_replacement_of_a_holder = |slot: &Slot| match slot {
        Slot::Starting { replaces: Some(old), .. } => sessions.get(old).is_some_and(same_manager),
        Slot::Starting { replaces: None, .. } | Slot::Live(_) => false,
    };
    sessions.values().filter(|slot| same_manager(slot) && !is_replacement_of_a_holder(slot)).count()
}

/// The claim, judged against every slot but `claim.exclude`, in the order the reference checks it for the claim's path (a resume looks at a
/// spawn in flight first, a spawn or recycle at a live holder first: service.ts:3526-3532, 11234 then 11361 then 11371; a park wake looks at the
/// cap before any of them, 12822).
fn evaluate(sessions: &HashMap<String, Slot>, claim: &ClaimKey) -> Result<(), ClaimRefused> {
    if claim.mode == ClaimMode::Plain {
        return Ok(());
    }
    let others = || sessions.iter().filter(|(id, _)| Some(id.as_str()) != claim.exclude.as_deref());
    let task = claim.held.task_id.as_deref();
    let refused =
        |make: fn(ClaimMode, Option<String>, String) -> ClaimRefused, holder: String| make(claim.mode, claim.held.task_id.clone(), holder);
    let spawn_in_flight = || {
        let task = task?;
        // Over EVERY slot, `exclude` included: a recycle excludes its predecessor as a live holder, but a start of that predecessor still in
        // progress (a resume in prepare) is a start in flight on the task (service.ts:17892).
        sessions
            .values()
            .any(|slot| matches!(slot, Slot::Starting { held, .. } if held.task_id.as_deref() == Some(task)))
            .then(|| ClaimRefused::spawn_in_flight(claim.mode, claim.held.task_id.clone()))
    };
    let live_holder = || {
        let task = task?;
        others()
            .find(|(_, slot)| matches!(slot, Slot::Live(_)) && slot.holds().is_some_and(|held| held.task_id.as_deref() == Some(task)))
            .map(|(id, _)| refused(ClaimRefused::live_worker, id.clone()))
    };
    let cap_full = || {
        // A recycle is a 1:1 swap, never routed through spawn's cap admit (service.ts 17826-18290), so no `Cap` set on its key by any route is judged.
        let cap = claim.cap.as_ref().filter(|_| claim.mode != ClaimMode::Recycle)?;
        (cap_slots_in_use(sessions, &cap.manager_id) >= cap.limit).then(|| ClaimRefused::cap_full(claim.mode, cap.limit))
    };
    type Check<'a> = &'a dyn Fn() -> Option<ClaimRefused>;
    let in_order: [Check; 3] = match (claim.mode.is_resume(), claim.mode.cap_before_claim()) {
        (_, true) => [&cap_full, &spawn_in_flight, &live_holder],
        (true, false) => [&spawn_in_flight, &live_holder, &cap_full],
        (false, false) => [&live_holder, &spawn_in_flight, &cap_full],
    };
    for check in in_order {
        if let Some(refusal) = check() {
            return Err(refusal);
        }
    }
    Ok(())
}

struct Inner {
    sessions: RwLock<HashMap<String, Slot>>,
    /// Keyed by the registration token, never by the id: a later session of the same id has its own rows, and the end of an older one removes
    /// only its own.
    mcp_seen: Mutex<HashMap<(u64, String), McpSeen>>,
    recorder: Arc<dyn SessionRecorder>,
    clock: Arc<dyn Clock>,
    tokens: AtomicU64,
    /// Set (under the `sessions` write lock) by `end_all`: the daemon is stopping, so no start is admitted and every exit is a shutdown's.
    closed: Arc<AtomicBool>,
    /// Woken (after the `sessions` write lock is released) each time an id leaves the map, so a caller that was refused with `ExitPending` waits for
    /// the event it needs instead of sleeping.
    released: tokio::sync::Notify,
    /// Woken (after the `mcp_seen` lock is released) each time a request is recorded, so `wait_mcp_seen` waits for the row instead of polling.
    mcp_noted: tokio::sync::Notify,
}

impl Inner {
    /// Lock order is `sessions` then `mcp_seen`, everywhere.
    fn live_token(sessions: &HashMap<String, Slot>, session_id: &str) -> Option<u64> {
        match sessions.get(session_id) {
            Some(Slot::Live(registered)) => Some(registered.token),
            Some(Slot::Starting { .. }) | None => None,
        }
    }

    /// Takes a finished session out: its entry (only if it is still its own) and its census rows.
    fn forget(&self, session_id: &str, token: u64) {
        let mut sessions = self.sessions.write().unwrap_or_else(PoisonError::into_inner);
        if Self::live_token(&sessions, session_id) == Some(token) {
            sessions.remove(session_id);
        }
        self.mcp_seen.lock().unwrap_or_else(PoisonError::into_inner).retain(|(row_token, _), _| *row_token != token);
        drop(sessions);
        self.released.notify_waiters();
    }
}

/// The hold on an id while its engine is being spawned. Dropping it without [`SessionRegistry::launch`] (a failed spawn, or a start whose caller
/// went away) gives the id back.
struct Reservation {
    inner: Arc<Inner>,
    session_id: String,
    held: Held,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        let mut sessions = self.inner.sessions.write().unwrap_or_else(PoisonError::into_inner);
        if matches!(sessions.get(&self.session_id), Some(Slot::Starting { .. })) {
            sessions.remove(&self.session_id);
        }
        drop(sessions);
        self.inner.released.notify_waiters();
    }
}

/// What a start hands back once its engine is spawned: the child, the files the prepare step wrote, and the id's reservation, which travels with
/// the spawn so it is held until the spawn has finished even if the caller of [`SessionRegistry::start_with`] went away. The fields drop in this
/// order, so an abandoned child is released and its files removed before its id is freed.
struct Spawned {
    child: PtyChild,
    written: Written,
    reservation: Reservation,
}

/// A value whose drop can block (a child's pty close, a file removal). Wherever it is dropped, the drop is handed to a blocking thread: a start
/// whose caller went away is dropped by the runtime on an async thread, which must never be the one that closes a pty. With no runtime to hand it
/// to (the runtime is being torn down) the drop runs inline, on the thread that is shutting down.
struct OffThread<T: Send + 'static>(Option<T>);

impl<T: Send + 'static> OffThread<T> {
    fn new(value: T) -> Self {
        Self(Some(value))
    }

    fn take(mut self) -> Option<T> {
        self.0.take()
    }
}

impl<T: Send + 'static> Drop for OffThread<T> {
    fn drop(&mut self) {
        let Some(value) = self.0.take() else { return };
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                runtime.spawn_blocking(move || drop(value));
            }
            Err(_) => drop(value),
        }
    }
}

/// What the blocking part of a start ended in. A failure has already released its files and its id by the time it is returned.
enum Prepared<E> {
    Ready(OffThread<Spawned>),
    Failed(StartWithError<E>),
}

fn join_failed<E>(error: tokio::task::JoinError) -> StartWithError<E> {
    StartWithError::Start(StartError::Join { panicked: error.is_panic() })
}

/// A session that started: its handle, and the files its prepare step wrote, which the session now owns (removing them at ready and at exit is
/// its owner's job).
pub struct Started {
    pub handle: SessionHandle,
    pub files: Vec<PathBuf>,
}

#[derive(Debug)]
pub enum StartWithError<E> {
    Start(StartError),
    /// The caller's own prepare step failed; its files were removed and the id is free.
    Prepare(E),
}

#[derive(Clone)]
pub struct SessionRegistry {
    inner: Arc<Inner>,
}

/// A registry that does not keep itself alive: what a recorder the registry itself owns holds to find its sessions again, since a strong clone there
/// would be a cycle (registry, recorder, registry) that nothing could ever drop.
#[derive(Clone)]
pub struct WeakRegistry {
    inner: std::sync::Weak<Inner>,
    closed: Arc<AtomicBool>,
}

impl WeakRegistry {
    /// Whether the daemon is stopping: `end_all` has run, or the registry has been dropped. Read without the registry, so a recorder that outlives
    /// it still tells a shutdown's exit from an ordinary one.
    pub fn is_shutting_down(&self) -> bool {
        self.closed.load(Ordering::SeqCst) || self.inner.strong_count() == 0
    }

    /// The registry, or `None` once every strong holder has been dropped (the daemon is stopping).
    pub fn upgrade(&self) -> Option<SessionRegistry> {
        self.inner.upgrade().map(|inner| SessionRegistry { inner })
    }
}

impl SessionRegistry {
    pub fn downgrade(&self) -> WeakRegistry {
        WeakRegistry { inner: Arc::downgrade(&self.inner), closed: Arc::clone(&self.inner.closed) }
    }

    /// A registry whose sessions read the system clock (the reference's `Date.now()`).
    pub fn new(recorder: Arc<dyn SessionRecorder>) -> Self {
        Self::with_clock(recorder, Arc::new(SystemClock))
    }

    pub fn with_clock(recorder: Arc<dyn SessionRecorder>, clock: Arc<dyn Clock>) -> Self {
        Self {
            inner: Arc::new(Inner {
                sessions: RwLock::new(HashMap::new()),
                mcp_seen: Mutex::new(HashMap::new()),
                recorder,
                clock,
                tokens: AtomicU64::new(0),
                closed: Arc::new(AtomicBool::new(false)),
                released: tokio::sync::Notify::new(),
                mcp_noted: tokio::sync::Notify::new(),
            }),
        }
    }

    /// Returns once the registry holds nothing under `session_id`: the run's exit row has settled (or the start that reserved it has given up).
    /// Anchored on the release itself; the caller bounds the wait.
    pub async fn wait_released(&self, session_id: &str) {
        loop {
            let released = self.inner.released.notified();
            tokio::pin!(released);
            released.as_mut().enable();
            if !self.is_live_or_starting(session_id) {
                return;
            }
            released.await;
        }
    }

    /// Whether `claim` would be refused by what the registry holds right now: the read-only twin of the check a start makes, which never runs the
    /// claim's own facts (a merge or gate in flight). TS `findTaskClaimRefusal` (service.ts:3536).
    pub fn claim_refusal(&self, claim: &ClaimKey) -> Option<ClaimRefused> {
        evaluate(&self.inner.sessions.read().unwrap_or_else(PoisonError::into_inner), claim).err()
    }

    pub fn get(&self, session_id: &str) -> Option<SessionHandle> {
        match self.inner.sessions.read().unwrap_or_else(PoisonError::into_inner).get(session_id) {
            Some(Slot::Live(registered)) => Some(registered.handle.clone()),
            Some(Slot::Starting { .. }) | None => None,
        }
    }

    /// Routes a stop under one write lock, so it can neither miss a start that goes live meanwhile nor outlive one that fails: a live session's
    /// handle is returned, and a start in progress records the stop (a hard one outranks a graceful one) for `launch` to apply.
    pub fn stop_target(&self, session_id: &str, how: KillMode) -> StopTarget {
        let mut sessions = self.inner.sessions.write().unwrap_or_else(PoisonError::into_inner);
        match sessions.get_mut(session_id) {
            Some(Slot::Live(registered)) => StopTarget::Live(registered.handle.clone()),
            Some(Slot::Starting { pending_stop, .. }) => {
                if *pending_stop != Some(KillMode::Hard) {
                    *pending_stop = Some(how);
                }
                StopTarget::Deferred
            }
            None => StopTarget::Absent,
        }
    }

    /// The reference's `processState` of `live` or `starting` (`isSessionLive`, index.ts, decision 9d73e537): an id whose engine is still being
    /// spawned counts, and so does a run that has ended while its exit row is not yet written, because the row still says `live` until then.
    /// An id the registry no longer holds does not.
    pub fn is_live_or_starting(&self, session_id: &str) -> bool {
        self.inner.sessions.read().unwrap_or_else(PoisonError::into_inner).contains_key(session_id)
    }

    /// Whether the id's run has ended while its exit row is still being written: the registry holds it, but nothing is running.
    pub fn is_exiting(&self, session_id: &str) -> bool {
        let sessions = self.inner.sessions.read().unwrap_or_else(PoisonError::into_inner);
        matches!(sessions.get(session_id), Some(Slot::Live(registered)) if !registered.handle.snapshot().alive)
    }

    /// Every id the registry holds, a start in progress and an exit still being written included. A snapshot: a start that claims after it is not in it.
    pub fn held_ids(&self) -> Vec<String> {
        self.inner.sessions.read().unwrap_or_else(PoisonError::into_inner).keys().cloned().collect()
    }

    /// What the registry's own slot for `session_id` holds (the task and manager its claim named): the one fact about a held id that needs no row read.
    /// `None` for an id it does not hold or whose run has ended.
    pub fn held_claim(&self, session_id: &str) -> Option<Held> {
        self.inner.sessions.read().unwrap_or_else(PoisonError::into_inner).get(session_id).and_then(Slot::holds).cloned()
    }

    /// The worker slots of `manager_id` in use right now, by the count every capped claim is judged against (live sessions and starts in
    /// progress, a recycle and its predecessor one seat). A read only: a start still judges its own claim atomically, so this can only be
    /// used to decide early, never to admit.
    pub fn worker_seats(&self, manager_id: &str) -> usize {
        cap_slots_in_use(&self.inner.sessions.read().unwrap_or_else(PoisonError::into_inner), manager_id)
    }

    /// The sessions with a running actor; an id whose engine is still being spawned, or whose run has ended and whose exit row is still being
    /// written, is not one.
    pub fn len(&self) -> usize {
        let sessions = self.inner.sessions.read().unwrap_or_else(PoisonError::into_inner);
        sessions.values().filter(|slot| matches!(slot, Slot::Live(registered) if registered.handle.snapshot().alive)).count()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// TS `isMcpReachable`: a session with a live pty. A token that still verifies for an exited session is not enough.
    pub fn is_reachable(&self, session_id: &str) -> bool {
        self.get(session_id).is_some_and(|handle| handle.snapshot().alive)
    }

    /// Whether `end_all` has run: the daemon is stopping, so an exit is a shutdown's (it ends its run's files and writes no row).
    pub fn is_closed(&self) -> bool {
        self.inner.closed.load(Ordering::SeqCst)
    }

    /// Ends every session and waits, up to `bound`, until the registry holds no id: each exit settled (its recorder and the store it holds let go
    /// with the run). Every stop is asked at once, so the bound covers the slowest kill. A start still in flight is stopped once it is live.
    /// `true` when the registry emptied in time.
    pub async fn end_all(&self, how: KillMode, bound: Duration) -> bool {
        {
            let _sessions = self.inner.sessions.write().unwrap_or_else(PoisonError::into_inner);
            self.inner.closed.store(true, Ordering::SeqCst);
        }
        let deadline = tokio::time::Instant::now() + bound;
        let mut asked = std::collections::HashSet::new();
        let ending = async {
            loop {
                let (live, held) = {
                    let sessions = self.inner.sessions.read().unwrap_or_else(PoisonError::into_inner);
                    let live: Vec<SessionHandle> = sessions
                        .values()
                        .filter_map(|slot| match slot {
                            Slot::Live(registered) => Some(registered.handle.clone()),
                            Slot::Starting { .. } => None,
                        })
                        .collect();
                    (live, sessions.len())
                };
                if held == 0 {
                    return;
                }
                // Every stop is asked at once: a stop replies only after its tree kill, so asking one after another would make the bound cover
                // the sum of the kills instead of the slowest.
                for handle in live.into_iter().filter(|handle| asked.insert(handle.token())) {
                    tokio::spawn(async move {
                        let _ = handle.stop(how).await;
                    });
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::time::timeout_at(deadline, ending).await.is_ok()
    }

    /// Hands a hook to `session_id`: queued on its actor, or kept for the session a start in progress will become (the engine can send its first
    /// hook before `launch` has made the slot live). A live session is served under the read lock; anything else is decided again under the write
    /// lock, so a hook is never lost between the two and the common case never blocks the other sessions' lookups.
    pub fn deliver_hook(&self, session_id: &str, kind: HookKind) -> HookDelivery {
        let live = |registered: &Registered| match registered.handle.deliver_hook(kind) {
            Ok(queued) => HookDelivery::Queued(queued),
            Err(refusal) => HookDelivery::Refused(refusal),
        };
        if let Some(Slot::Live(registered)) = self.inner.sessions.read().unwrap_or_else(PoisonError::into_inner).get(session_id) {
            return live(registered);
        }
        let mut sessions = self.inner.sessions.write().unwrap_or_else(PoisonError::into_inner);
        match sessions.get_mut(session_id) {
            Some(Slot::Live(registered)) => live(registered),
            Some(Slot::Starting { hooks, .. }) => match hooks.push(kind) {
                Ok((queued, overflowed)) => HookDelivery::Buffered { queued, overflowed },
                Err(refusal) => HookDelivery::Refused(refusal),
            },
            None => HookDelivery::Refused(HookRefusal::Gone),
        }
    }

    /// Takes a session's process tree down without going through its actor (see `SessionHandle::kill_tree`).
    pub async fn kill_tree(&self, session_id: &str, how: KillMode) -> Result<Option<StopReport>, SessionError> {
        match self.get(session_id) {
            Some(handle) => handle.kill_tree(how).await,
            None => Ok(None),
        }
    }

    /// Spawns the backend's child (on a blocking thread) and starts its actor. The id is held until the spawn has finished, even when this future
    /// is dropped first: a second start for it is refused before it can launch a second engine.
    pub async fn start(
        &self,
        session_id: &str,
        backend: Arc<dyn PtyBackend>,
        spec: SpawnSpec,
        cfg: SessionConfig,
    ) -> Result<SessionHandle, StartError> {
        let started = self.start_with(session_id, ClaimKey::none(), backend, cfg, move |_| Ok::<_, std::convert::Infallible>(spec)).await;
        match started {
            Ok(started) => Ok(started.handle),
            Err(StartWithError::Start(error)) => Err(error),
            Err(StartWithError::Prepare(never)) => match never {},
        }
    }

    /// Reserves `session_id` and its claim, then, on ONE blocking thread, runs the claim's facts, then `prepare` (the trust lock, the settings and
    /// mcp-config writes, the skills and the token: every file it writes is tracked in the [`Written`] it is given), then spawns the child, and
    /// starts the actor.
    ///
    /// Two starts of one id, or two claims on one task or the last free worker slot, are refused before either writes anything. Every failure
    /// (a refused claim, a failed or panicking prepare, a failed spawn) and a caller that drops this future all remove the written files and then
    /// free the id; the blocking thread owns both, so it finishes the cleanup whether or not anyone still waits.
    pub async fn start_with<E, P>(
        &self,
        session_id: &str,
        mut claim: ClaimKey,
        backend: Arc<dyn PtyBackend>,
        cfg: SessionConfig,
        prepare: P,
    ) -> Result<Started, StartWithError<E>>
    where
        E: Send + 'static,
        P: FnOnce(&mut Written) -> Result<SpawnSpec, E> + Send + 'static,
    {
        let reservation = match self.reserve(session_id, &claim) {
            Ok(reservation) => reservation,
            Err(StartError::Refused(full)) if matches!(full.kind, ClaimRefusal::CapFull { .. }) && !claim.mode.cap_before_claim() => {
                // The reference judges a merge in flight or a parked worker before the cap (service.ts:11234, 12788), and a caller that sees
                // `CapFull` may queue the start: a start those facts refuse must be told so, not queued. No slot is needed to run them.
                let refused = match claim.facts.take() {
                    Some(facts) => tokio::task::spawn_blocking(facts).await.map_err(join_failed)?,
                    None => None,
                };
                return Err(StartWithError::Start(StartError::Refused(refused.unwrap_or(full))));
            }
            Err(error) => return Err(StartWithError::Start(error)),
        };
        let facts = claim.facts.take();
        let prepared = tokio::task::spawn_blocking(move || {
            let mut written = Written::default();
            let spawned = (|| {
                if let Some(refusal) = facts.and_then(|facts| facts()) {
                    return Err(StartWithError::Start(StartError::Refused(refusal)));
                }
                let spec = prepare(&mut written).map_err(StartWithError::Prepare)?;
                backend.spawn(spec).map_err(|e| StartWithError::Start(StartError::Spawn(e)))
            })();
            match spawned {
                Ok(child) => Prepared::Ready(OffThread::new(Spawned { child, written, reservation })),
                Err(error) => {
                    drop(written);
                    drop(reservation);
                    Prepared::Failed(error)
                }
            }
        })
        .await
        .map_err(join_failed)?;
        match prepared {
            Prepared::Failed(error) => Err(error),
            Prepared::Ready(spawned) => {
                // The guard holds its value from construction until it is taken here, so `None` cannot happen; the arm exists only so that no
                // panic can come out of a start.
                let Some(Spawned { child, mut written, reservation }) = spawned.take() else {
                    return Err(StartWithError::Start(StartError::Join { panicked: false }));
                };
                let files = written.keep();
                Ok(Started { handle: self.launch(reservation, child, cfg), files })
            }
        }
    }

    /// Starts the actor of an already spawned child. The id must be free; a refused child is released on a blocking thread.
    pub fn adopt(&self, session_id: &str, child: PtyChild, cfg: SessionConfig) -> Result<SessionHandle, StartError> {
        match self.reserve(session_id, &ClaimKey::none()) {
            Ok(reservation) => Ok(self.launch(reservation, child, cfg)),
            Err(error) => {
                tokio::task::spawn_blocking(move || drop(child));
                Err(error)
            }
        }
    }

    /// The one place an id and its claim are taken: both are judged under the sessions write lock over every slot, a start in progress included,
    /// and the new slot goes in under the same lock, so no other start can see one without the other.
    fn reserve(&self, session_id: &str, claim: &ClaimKey) -> Result<Reservation, StartError> {
        let mut sessions = self.inner.sessions.write().unwrap_or_else(PoisonError::into_inner);
        if self.inner.closed.load(Ordering::SeqCst) {
            return Err(StartError::Closed);
        }
        match sessions.get(session_id) {
            Some(Slot::Live(registered)) if !registered.handle.snapshot().alive => {
                return Err(StartError::ExitPending(session_id.to_owned()))
            }
            Some(_) => return Err(StartError::Duplicate(session_id.to_owned())),
            None => {}
        }
        evaluate(&sessions, claim)?;
        // Only a recycle takes over another session's seat; a resume excludes its own row, which is no seat to take over.
        let replaces = claim.exclude.clone().filter(|old| claim.mode == ClaimMode::Recycle && old != session_id);
        sessions.insert(
            session_id.to_owned(),
            Slot::Starting { held: claim.held.clone(), replaces, pending_stop: None, hooks: StartBuffer::default() },
        );
        Ok(Reservation { inner: Arc::clone(&self.inner), session_id: session_id.to_owned(), held: claim.held.clone() })
    }

    fn launch(&self, reservation: Reservation, child: PtyChild, cfg: SessionConfig) -> SessionHandle {
        let id: Arc<str> = Arc::from(reservation.session_id.as_str());
        let (queue, commands) = mpsc::unbounded_channel();
        let (snapshot_tx, snapshot_rx) = watch::channel(initial_snapshot());
        let record_timeout = cfg.record_timeout;
        let snapshot_tx = Arc::new(snapshot_tx);
        let PtyChild { output, input, exit, tree } = child;
        let tree = Arc::new(tree);
        let pending_write = PendingWrite::default();
        let kill_requested = Arc::new(AtomicBool::new(false));
        let actor = Actor::new(ActorParts {
            kill_requested: Arc::clone(&kill_requested),
            pending_write: Arc::clone(&pending_write),
            id: Arc::clone(&id),
            cfg,
            clock: Arc::clone(&self.inner.clock),
            input,
            tree: Arc::clone(&tree),
            snapshot: Arc::clone(&snapshot_tx),
            recorder: Arc::clone(&self.inner.recorder),
        });
        let token = self.inner.tokens.fetch_add(1, Ordering::SeqCst) + 1;
        let handle = SessionHandle {
            id: Arc::clone(&id),
            queue,
            permits: Arc::new(Semaphore::new(COMMAND_QUEUE)),
            hooks: Arc::new(HookSeq::new()),
            tree: Arc::downgrade(&tree),
            snapshot: snapshot_rx,
            token,
            kill_requested,
        };
        let pending_stop = {
            let mut sessions = self.inner.sessions.write().unwrap_or_else(PoisonError::into_inner);
            let replaced = sessions.insert(
                reservation.session_id.clone(),
                Slot::Live(Registered { handle: handle.clone(), token, held: reservation.held.clone() }),
            );
            // Under the same lock as the swap, so a hook delivered meanwhile queues behind the replayed ones, never before them.
            match replaced {
                Some(Slot::Starting { hooks, pending_stop, .. }) => {
                    hooks.replay(&handle);
                    pending_stop
                }
                _ => None,
            }
        };
        drop(reservation);
        if let Some(how) = pending_stop {
            // The command queue is open before the actor runs, so the stop waits there for the actor; the registry holds the slot until the exit
            // is recorded, so `end_all` waits for it.
            let stopping = handle.clone();
            tokio::spawn(async move { stopping.stop_and_log(how).await });
        }
        // The slot is live BEFORE the actor can run: a child that has already exited reaches the recorder, which looks the run up here.
        let join = tokio::spawn(actor.run(commands, output, exit));
        tokio::spawn(supervise(Supervised {
            id,
            token,
            join,
            tree,
            snapshot: snapshot_tx,
            record_timeout,
            recorder: Arc::clone(&self.inner.recorder),
            pending_write,
            registry: Arc::downgrade(&self.inner),
        }));
        handle
    }

    /// The census hook: one inbound MCP request from `session_id` to `router`. A session the registry does not hold is not recorded, so the table
    /// is bounded by live sessions times routers. The time is the registry's own clock (the reference's `Date.now()`), never the caller's.
    pub fn note_mcp_request(&self, session_id: &str, router: &str) {
        let now_ms = self.inner.clock.now_ms();
        let sessions = self.inner.sessions.read().unwrap_or_else(PoisonError::into_inner);
        let Some(token) = Inner::live_token(&sessions, session_id) else {
            return;
        };
        let mut seen = self.inner.mcp_seen.lock().unwrap_or_else(PoisonError::into_inner);
        seen.entry((token, router.to_owned()))
            .and_modify(|s| {
                s.count += 1;
                s.last_ms = now_ms;
            })
            .or_insert(McpSeen { count: 1, first_ms: now_ms, last_ms: now_ms });
        drop(seen);
        drop(sessions);
        self.inner.mcp_noted.notify_waiters();
    }

    /// TS `waitForMcpSeen` (pty/host.ts:12365): resolves `true` once `router` has sent `session_id` a request, `false` when the session is gone
    /// (it will never connect) or `bound` passes. The caller delivers either way: a `false` is the "not connected yet" race, never a wedge.
    pub async fn wait_mcp_seen(&self, session_id: &str, router: &str, bound: Duration) -> bool {
        let wait = async {
            loop {
                let noted = self.inner.mcp_noted.notified();
                let released = self.inner.released.notified();
                tokio::pin!(noted, released);
                noted.as_mut().enable();
                released.as_mut().enable();
                if self.mcp_seen(session_id, router).is_some() {
                    return true;
                }
                if !self.is_live_or_starting(session_id) {
                    return false;
                }
                tokio::select! { () = &mut noted => {}, () = &mut released => {} }
            }
        };
        tokio::time::timeout(bound, wait).await.unwrap_or(false)
    }

    pub fn mcp_seen(&self, session_id: &str, router: &str) -> Option<McpSeen> {
        let sessions = self.inner.sessions.read().unwrap_or_else(PoisonError::into_inner);
        let token = Inner::live_token(&sessions, session_id)?;
        self.inner.mcp_seen.lock().unwrap_or_else(PoisonError::into_inner).get(&(token, router.to_owned())).copied()
    }
}

#[cfg(test)]
impl SessionRegistry {
    /// How many census rows the registry holds, whatever session they name.
    pub(crate) fn census_rows(&self) -> usize {
        self.inner.mcp_seen.lock().unwrap_or_else(PoisonError::into_inner).len()
    }
}

struct Supervised {
    id: Arc<str>,
    token: u64,
    join: JoinHandle<()>,
    tree: Arc<ProcessTree>,
    snapshot: Arc<watch::Sender<Snapshot>>,
    record_timeout: Duration,
    /// Held directly, not reached through `registry`: a registry that is gone must not leave the row of a panicked session pending for ever.
    recorder: Arc<dyn SessionRecorder>,
    /// The end of the exit write the actor had started, if it panicked after starting one.
    pending_write: PendingWrite,
    registry: Weak<Inner>,
}

/// Waits for the actor. On a wedged store a panic's subscribers can wait up to twice `record_timeout`: once for the actor's own started write,
/// once for the panic row. A panic is contained here, in this order: the session is published as dead, its tree kill is started on a blocking thread
/// (not awaited), the write the actor had already started is waited for (bounded by `record_timeout`), the `actor_panicked` exit row is settled
/// (bounded by `record_timeout`), and only then, once BOTH writes have ended (unbounded), is the registry entry forgotten, so a viewer never sees a
/// dead actor as reachable and a start of the id is `ExitPending` until neither write can still land. The tree is moved into `release`, so the
/// blocking thread always holds the last reference. No other session and not the registry are touched.
async fn supervise(s: Supervised) {
    let Supervised { id, token, join, tree, snapshot, record_timeout, recorder, pending_write, registry } = s;
    let panicked = join.await.is_err_and(|error| error.is_panic());
    let panic_record = ExitRecord { reason: ExitReason::ActorPanicked, code: None, intended: false };
    if panicked {
        tracing::error!(session = %id, "the session actor panicked; ending the session");
        snapshot.send_modify(|snapshot| {
            *snapshot = Snapshot {
                alive: false,
                ready: false,
                busy: false,
                rate_limited: false,
                stopping: false,
                queued: 0,
                submit_generation: snapshot.submit_generation,
                exit: Some(panic_record),
                exit_row: ExitRow::Pending,
                hooks_applied: snapshot.hooks_applied,
                drain_block: None,
                drain_block_until_ms: None,
            };
        });
    }
    release(tree, panicked);
    if panicked {
        // An actor that panicked after it had started its own exit write leaves that write running. The panic row is written after it, so the
        // final row is the panic's; the wait for it is bounded like the row itself, so a wedged store cannot keep subscribers waiting, and the id
        // is held until it has ended whatever happens.
        let actors_write = pending_write.lock().unwrap_or_else(PoisonError::into_inner).take();
        if let Some(actors_write) = &actors_write {
            let _ = tokio::time::timeout(record_timeout, actors_write.clone().wait()).await;
        }
        let mut write = ExitWrite::start(&recorder, &id, panic_record, None);
        let row = write.settle(record_timeout).await;
        snapshot.send_modify(|snapshot| snapshot.exit_row = row);
        write.ended().await;
        if let Some(actors_write) = actors_write {
            actors_write.wait().await;
        }
    }
    // The id is held until the row's write has ended, on this path as on the actor's own: a start of it before then is `ExitPending`.
    if let Some(registry) = registry.upgrade() {
        registry.forget(&id, token);
    }
}

/// The last reference to a tree can block when it drops, and killing one can block, so both happen on a blocking thread.
fn release(tree: Arc<ProcessTree>, kill: bool) {
    tokio::task::spawn_blocking(move || {
        if kill {
            tree.kill(KillMode::Hard);
        }
        drop(tree);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clock::TokioClock;
    use loom_pty::fake::fake_child;

    struct NoRecorder;
    impl SessionRecorder for NoRecorder {
        fn record_busy(&self, _session_id: &str, _busy: bool) {}

        fn record_exit(&self, _session_id: &str, _exit: ExitRecord) -> crate::api::RecordFuture {
            Box::pin(async { Ok(()) })
        }

        fn record_exit_failed(
            self: Arc<Self>,
            session_id: &str,
            exit: ExitRecord,
            _info: crate::spawn_failure::SpawnFailureInfo,
        ) -> crate::api::RecordFuture {
            self.record_exit(session_id, exit)
        }
    }

    fn registry() -> SessionRegistry {
        SessionRegistry::with_clock(Arc::new(NoRecorder), Arc::new(TokioClock::new(1_000)))
    }

    /// The end of an older session of an id can arrive after a newer one of the same id has registered (the old supervisor is a separate task).
    /// Rows are keyed by registration, so the newer session never reads the older one's, and the older one's cleanup removes only its own.
    #[tokio::test(start_paused = true)]
    async fn a_later_session_of_the_same_id_neither_inherits_nor_loses_census_rows() {
        let registry = registry();
        let (old_child, _old_fake) = fake_child();
        registry.adopt("s1", old_child, SessionConfig::default()).unwrap();
        registry.note_mcp_request("s1", "mcp");
        tokio::time::advance(std::time::Duration::from_millis(100)).await;
        registry.note_mcp_request("s1", "mcp");
        let old_token = match registry.inner.sessions.write().unwrap().remove("s1") {
            Some(Slot::Live(registered)) => registered.token,
            _ => panic!("the first session must be registered"),
        };
        let (new_child, _new_fake) = fake_child();
        registry.adopt("s1", new_child, SessionConfig::default()).unwrap();
        assert_eq!(registry.mcp_seen("s1", "mcp"), None, "the newer session does not inherit the older one's rows");
        tokio::time::advance(std::time::Duration::from_millis(100)).await;
        registry.note_mcp_request("s1", "mcp");
        assert_eq!(registry.mcp_seen("s1", "mcp"), Some(McpSeen { count: 1, first_ms: 1_200, last_ms: 1_200 }));
        registry.inner.forget("s1", old_token);
        assert_eq!(
            registry.mcp_seen("s1", "mcp"),
            Some(McpSeen { count: 1, first_ms: 1_200, last_ms: 1_200 }),
            "the older cleanup keeps the newer rows"
        );
        assert_eq!(registry.census_rows(), 1, "and removes its own");
        assert!(registry.is_reachable("s1"), "nor does it take the newer entry out");
        registry.note_mcp_request("ghost", "mcp");
        assert_eq!(registry.census_rows(), 1, "a session the registry does not hold is not recorded");
    }
}
