//! The daemon's end of the hook route: it verifies a hook's token against the run that owns it and hands the hook to the session. TS: the hook
//! switch in `PtyHost` (host.ts:10183-10401), of which this card ports `SessionStart`'s effects up to readiness: the engine session id and its
//! rotation record, the first-ready stamp, and file removal. The other cases are cards 7c7a46e5 (attribution, drift, the InstructionsLoaded audit,
//! the reconcile of a session flagged unhealthy) and 68f03ab0; the mode climb and the boot timers are card d9b9f570's.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use loom_engine::{is_engine_session_id, redacted_excerpt, ContentLogging};
use loom_gateway::{logged_session, HookConsumer, HookEvent, HookTokens, LogGate};
use loom_session::{HookBarrier, HookDelivery, HookKind, HookQueued, HookRefusal, SessionRegistry};
use loom_store::Store;
use serde_json::Value;
use tokio::runtime::Handle;
use tokio::sync::oneshot;

use crate::rate_limit::{detect_usage_limit, CapSink};
use crate::session_recorder::{announce_session_write, RecorderSignals};
use crate::spawn::hook_lane::Lanes;
use crate::spawn::runs::SessionRuns;

/// How long a `SessionStart`'s effects wait for the actor to apply it before they log and wait again. A `TimedOut` barrier is never proceeded on
/// (decision fcd0fa07): the effects are deferred until the hook is applied or the session is gone, never skipped.
const BARRIER_TIMEOUT: Duration = Duration::from_secs(30);
const UNHEALTHY_LOG_WINDOW: Duration = Duration::from_secs(60);
const UNHEALTHY_LOG_KEY: &str = "hook-session-unhealthy";
const TIMEOUT_LOG_KEY: &str = "hook-barrier-timeout";

/// Where a session that may have lost state is flagged, until card 7c7a46e5 reconciles it from its transcript. The warning passes once a window
/// however many sessions or hooks flag.
struct Flagged {
    gate: LogGate,
    count: AtomicU64,
}

impl Flagged {
    fn new() -> Self {
        Self { gate: LogGate::new(UNHEALTHY_LOG_WINDOW), count: AtomicU64::new(0) }
    }

    /// Whether the warning named `key` may be written now: one per window per key, however many sessions or hooks raise it.
    fn may_log(&self, key: &'static str) -> bool {
        self.gate.allow_key(key, std::time::Instant::now())
    }

    fn flag(&self, session_id: &str, why: &str) {
        self.count.fetch_add(1, Ordering::SeqCst);
        if self.may_log(UNHEALTHY_LOG_KEY) {
            tracing::warn!(session = %logged_session(session_id), why, "the session may have lost state; it is flagged but not yet reconciled from its transcript (card 7c7a46e5)");
        }
    }
}

/// The engine session id of a `SessionStart`, validated where it is taken off the hook so that no raw id (up to the 1 MiB body limit) lives in an
/// effect task that may wait on a stalled actor. An id that is not a plain token is never kept (it would be placed after `--resume`) and is
/// carried only as its redacted length-and-hash form; the session still becomes ready.
#[derive(Debug, PartialEq, Eq)]
enum EngineId {
    Absent,
    Kept(String),
    Refused(String),
}

fn engine_id_of(hook: &Value) -> EngineId {
    match hook.get("session_id").and_then(Value::as_str) {
        None => EngineId::Absent,
        Some(id) if is_engine_session_id(id) => EngineId::Kept(id.to_owned()),
        Some(id) => EngineId::Refused(redacted_excerpt(id, ContentLogging::Off)),
    }
}

/// An engine session id as a log line may carry it: whole if it is one the daemon would keep, else only its length and hash.
fn shown(id: &str) -> String {
    if is_engine_session_id(id) {
        id.to_owned()
    } else {
        redacted_excerpt(id, ContentLogging::Off)
    }
}

impl HookTokens for SessionRuns {
    fn verify(&self, session_id: &str, token: &str) -> bool {
        self.verify_hook_token(session_id, token)
    }
}

pub struct SessionHooks {
    registry: SessionRegistry,
    runtime: Handle,
    effects: Effects,
    lanes: Arc<Lanes>,
    refused: AtomicU64,
    flagged: Arc<Flagged>,
    caps: Option<Arc<dyn CapSink>>,
}

/// What a `SessionStart` does once the actor has applied it. Cheap to clone into the task that runs it.
#[derive(Clone)]
struct Effects {
    runs: Arc<SessionRuns>,
    store: Store,
    signals: Arc<dyn RecorderSignals>,
    flagged: Arc<Flagged>,
    #[cfg(test)]
    seams: Arc<seams::Seams>,
}

/// A hook that was delivered: to its session, or to the start that will become it.
enum Delivered {
    Now(HookQueued),
    Later(oneshot::Receiver<HookQueued>),
}

impl Delivered {
    /// `None` when the start the hook waited for failed.
    async fn queued(self) -> Option<HookQueued> {
        match self {
            Self::Now(queued) => Some(queued),
            Self::Later(receiver) => receiver.await.ok(),
        }
    }
}

impl SessionHooks {
    pub fn new(
        registry: SessionRegistry,
        runs: Arc<SessionRuns>,
        runtime: Handle,
        store: Store,
        signals: Arc<dyn RecorderSignals>,
    ) -> Self {
        let flagged = Arc::new(Flagged::new());
        let effects = Effects {
            runs,
            store,
            signals,
            flagged: Arc::clone(&flagged),
            #[cfg(test)]
            seams: Arc::default(),
        };
        Self { registry, runtime, effects, lanes: Arc::default(), refused: AtomicU64::new(0), flagged, caps: None }
    }

    /// Reports every StopFailure that is a usage-limit cap to `caps`, which opens the episode (the actor's hold is the hook kind's own effect).
    pub fn with_caps(mut self, caps: Arc<dyn CapSink>) -> Self {
        self.caps = Some(caps);
        self
    }

    /// [`SessionHooks::new`] with test seams in the effect task.
    #[cfg(test)]
    fn with_seams(mut self, seams: seams::Seams) -> Self {
        self.effects.seams = Arc::new(seams);
        self
    }

    fn start_effects(&self, event: HookEvent, delivered: Delivered) {
        let mut turn = self.lanes.enter(&event.session_id);
        let engine_id = engine_id_of(&event.hook);
        let (effects, id) = (self.effects.clone(), event.session_id);
        self.runtime.spawn(async move {
            turn.begin().await;
            effects.session_start(&id, engine_id, delivered).await;
        });
    }
}

impl Effects {
    async fn session_start(&self, id: &str, engine_id: EngineId, delivered: Delivered) {
        let Some(queued) = delivered.queued().await else { return };
        if !self.applied(id, &queued).await {
            return;
        }
        let (handle, runs) = (queued.handle, Arc::clone(&self.runs));
        let run = handle.token();
        let started = Arc::clone(&runs);
        if tokio::task::spawn_blocking(move || started.on_session_start(run)).await.is_err() {
            return;
        }
        #[cfg(test)]
        self.seams.hold_before_capture().await;
        if handle.snapshot().alive {
            match engine_id {
                EngineId::Kept(engine_id) => self.capture_engine_id(id, engine_id).await,
                EngineId::Refused(reported) => {
                    tracing::warn!(session = %logged_session(id), %reported, "the engine session id the hook reported is not a plain token: not recorded");
                }
                EngineId::Absent => {}
            }
        }
        let first_ready = !handle.snapshot().ready;
        if handle.mark_ready().await.is_err() {
            return;
        }
        if first_ready {
            self.stamp_ready(id).await;
        }
        let _ = tokio::task::spawn_blocking(move || runs.on_ready(run)).await;
    }

    /// Waits until the actor has applied the hook, however many timeouts that takes: a `TimedOut` barrier is logged and waited on again, never
    /// proceeded on and never skipped (decision fcd0fa07). False when the session ended first.
    async fn applied(&self, id: &str, queued: &HookQueued) -> bool {
        loop {
            match self.barrier(queued).await {
                HookBarrier::Applied => return true,
                HookBarrier::Gone => return false,
                HookBarrier::TimedOut => {
                    if self.flagged.may_log(TIMEOUT_LOG_KEY) {
                        tracing::warn!(session = %logged_session(id), "SessionStart is not applied yet: its effects keep waiting for the actor");
                    }
                }
            }
        }
    }

    async fn barrier(&self, queued: &HookQueued) -> HookBarrier {
        #[cfg(test)]
        if self.seams.take_forced_timeout() {
            return HookBarrier::TimedOut;
        }
        queued.handle.hooks_applied_through(queued.ticket, BARRIER_TIMEOUT).await
    }

    /// TS `onEngineSessionId` (index.ts:514-517): the id, with its rotation record, and only after the commit the session-changed signal. The id
    /// was validated when it was taken off the hook (`engine_id_of`).
    async fn capture_engine_id(&self, id: &str, engine_id: String) {
        let capture = match self.store.session_capture_engine_session_id(id.to_owned(), engine_id.clone()).await {
            Ok(capture) => capture,
            Err(error) => {
                tracing::error!(session = %logged_session(id), %error, "the engine session id was not recorded");
                self.flagged.flag(id, "the engine session id was not recorded");
                return;
            }
        };
        if capture.unchanged {
            return;
        }
        if let Some(previous) = &capture.previous {
            tracing::warn!(session = %logged_session(id), previous = %shown(previous), new = %engine_id, "[pty] engine session id ROTATED mid-session (SessionStart fired without a new spawn)");
        }
        self.announce(id, capture.write.inbox_changed).await;
    }

    /// TS `onReady` (index.ts:519): the first time only is stamped (the store keeps the original on a later ready), and the signal follows the commit.
    async fn stamp_ready(&self, id: &str) {
        match self.store.session_set_reached_ready(id.to_owned()).await {
            Ok(_) => self.announce(id, false).await,
            Err(error) => tracing::error!(session = %logged_session(id), %error, "the first-ready stamp was not recorded"),
        }
    }

    async fn announce(&self, id: &str, inbox_changed: bool) {
        if let Err(error) = announce_session_write(&self.store, self.signals.as_ref(), id, inbox_changed).await {
            tracing::error!(session = %logged_session(id), %error, "a committed session write was not announced");
        }
    }
}

/// The kind of a hook body, as the session layer tells them apart. A name that is missing or not a string is `Other`, and so is every name the
/// session layer does not count by itself. The usage-limit answer is supplied by the caller, who also wants the detection itself and must not run it twice.
fn kind_of(hook: &Value, usage_limit: impl FnOnce() -> bool) -> HookKind {
    match hook.get("hook_event_name").and_then(Value::as_str) {
        Some("SessionStart") => HookKind::SessionStart,
        Some("UserPromptSubmit") => HookKind::UserPromptSubmit,
        Some("PreToolUse") => HookKind::PreToolUse { watched: HookEvent::watched_tool(hook) },
        Some("Stop") => HookKind::Stop,
        Some("StopFailure") => HookKind::StopFailure { rate_limited: usage_limit() },
        Some("SubagentStart") => HookKind::SubagentStart,
        Some("SubagentStop") => HookKind::SubagentStop,
        _ => HookKind::Other,
    }
}

impl HookConsumer for SessionHooks {
    /// Runs on the hook queue's drain task, which serves every session: it returns at once, and a `SessionStart`'s effects run on their own task,
    /// in the order the hooks arrived.
    fn handle(&self, event: HookEvent) {
        let mut detection = None;
        let kind = kind_of(&event.hook, || {
            let found = detect_usage_limit(&event.hook);
            let limited = found.limited;
            detection = Some(found);
            limited
        });
        let cap = match (kind, &self.caps, detection) {
            (HookKind::StopFailure { rate_limited: true }, Some(caps), Some(found)) => Some((caps, caps.begin(&event.session_id), found)),
            _ => None,
        };
        let (delivered, unhealthy) = match self.registry.deliver_hook(&event.session_id, kind) {
            HookDelivery::Queued(queued) => {
                let lagging = queued.lagging;
                (Delivered::Now(queued), lagging)
            }
            HookDelivery::Buffered { queued, overflowed } => (Delivered::Later(queued), overflowed),
            HookDelivery::Refused(HookRefusal::Lagging) => {
                let refused = self.refused.fetch_add(1, Ordering::SeqCst) + 1;
                if refused.is_power_of_two() {
                    tracing::warn!(session = %logged_session(&event.session_id), refused, "a droppable hook was refused: the session is far behind its hooks");
                }
                return;
            }
            HookDelivery::Refused(HookRefusal::Gone) => return,
        };
        if unhealthy {
            self.unhealthy(&event.session_id);
        }
        if let Some((caps, ticket, found)) = cap {
            caps.on_rate_limited(&event.session_id, &found, ticket);
        }
        if kind == HookKind::SessionStart {
            self.start_effects(event, delivered);
        }
    }

    fn unhealthy(&self, session_id: &str) {
        self.flagged.flag(session_id, "a never-dropped hook was cut down, or the session is far behind its hooks");
    }
}

#[cfg(test)]
mod seams;
#[cfg(test)]
mod tests;
