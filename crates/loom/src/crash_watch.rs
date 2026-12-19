//! The crash-recovery watcher: every tick it resumes a session that died UNEXPECTEDLY while the daemon stayed healthy, boundedly, and tells it to carry
//! on. TS: `CrashRecoveryWatcher` (orchestration/crash-recovery-watcher.ts:360, started index.ts:1764, stopped :2138). It acts on a recorded trigger
//! (`session_died`, `worker_report_undelivered`) and never hard-kills anything.
//! @decision 22a44352 — the attempt event is filed BEFORE the resume, so a resume that instantly re-crashes still counts and the loop can never
//! under-count into a runaway. Past the cap it stops and escalates ONCE per episode (an event and a `lastError` banner); a session that stays live
//! for the stability window records `session_recovered` and resets the counter.
//! @decision c9e51581 — a manager with no stake in an isolated crash resumes silently; a manager and its own worker crashing in one tick is a known,
//! accepted one-tick undercount.
//! The `session_died` trigger is filed by [`crate::session_recorder::StoreRecorder::with_crash_filing`] at every exit. Not here, each with its owner: the producer of
//! `worker_report_undelivered` (the report-delivery path is the worker_report relay, card 0c394753: [`exit::record_undelivered_report`] is its seam), so the
//! watcher is inert for that trigger until it lands; the wake-impact test that silences a stake-less manager (card 0753e355, item 337f9f61:
//! [`TellOnStake`] stands in). The human pause is [`crate::wake::PauseControl`], the one latch every pause check reads (card 582f6763).
//! See `docs/decisions/8d661ee4-durable-nudge-seam.md`.

mod exit;
mod judge;
mod texts;
mod world;

use std::sync::Arc;
use std::time::Duration;

use loom_contract::event::OrchestrationEvent;
use loom_contract::number::JsNumber;
use loom_contract::session::Session;
use loom_session::short;
use loom_store::{iso_now, millis_from_iso, CrashRead, EventInput};
use serde_json::{json, Value};
use tokio::task::{JoinHandle, JoinSet};
use tokio_util::sync::CancellationToken;

pub use exit::record_undelivered_report;
#[cfg(test)]
pub use world::AlwaysTell;
pub use world::{Recoverer, ResumeRecoverer, StoreWorld, TellOnStake, WakeImpact, WatchStore};

use self::judge::{judge, Verdict};
use crate::nudge::{Nudge, NudgeKind, Nudges};
use crate::recover::derive_awaiting_review;
use crate::recycle::RECOVERABLE_ROLES;
use crate::resume::{resume_fleet_decided, FleetEntry, Pass, RetryPolicy};
use crate::wake::KillEpoch;

/// A resumed session must stay live this long since its last recovery activity before the episode counts as recovered (TS `STABILITY_WINDOW_MS`):
/// longer than one tick, so survival is observed and not just the instant the row goes live.
pub const STABILITY_WINDOW: Duration = Duration::from_secs(120);

/// How long the daemon's stop waits for a tick that is mid-store-call before it goes on to end the sessions and close the store.
pub const WATCHER_STOP_BOUND: Duration = Duration::from_secs(8);

pub struct CrashWatcher<S, R> {
    store: Arc<S>,
    recoverer: Arc<R>,
    nudges: Arc<dyn Nudges>,
    impact: Arc<dyn WakeImpact>,
    stability: Duration,
}

impl<S: WatchStore, R: Recoverer> CrashWatcher<S, R> {
    pub fn new(store: Arc<S>, recoverer: Arc<R>, nudges: Arc<dyn Nudges>, impact: Arc<dyn WakeImpact>) -> Self {
        Self { store, recoverer, nudges, impact, stability: STABILITY_WINDOW }
    }

    pub fn with_stability(mut self, stability: Duration) -> Self {
        self.stability = stability;
        self
    }

    /// One pass over every session that ever recorded a trigger. A candidate that cannot be read is logged and skipped; `cancel` ends the pass between
    /// candidates, and no store call starts after it.
    pub async fn tick(&self, now_ms: i64, cancel: &CancellationToken) {
        let ids = match self.store.trigger_ids().await {
            Ok(ids) => ids,
            Err(error) => {
                tracing::warn!("[crash-recovery-watcher] reading the candidates failed: {error}");
                return;
            }
        };
        for id in ids {
            if cancel.is_cancelled() {
                return;
            }
            if let Err(error) = self.candidate(&id, now_ms, cancel).await {
                tracing::warn!("[crash-recovery-watcher] {} skipped: {error}", short(&id));
            }
        }
    }

    async fn candidate(&self, id: &str, now_ms: i64, cancel: &CancellationToken) -> Result<(), String> {
        // The decision begins here, before any read: a kill-all that fires after this refuses the resume at its claim, whatever the pause says by then.
        let decided_at = self.recoverer.kill_epoch();
        let Some(CrashRead { session, events, last_seq }) = self.store.read(id).await? else { return Ok(()) };
        if session.engine_session_id.as_deref().is_none_or(str::is_empty) || session.resumability == "dead" {
            return Ok(());
        }
        let Some(role) = session.role.clone().filter(|role| RECOVERABLE_ROLES.contains(&role.as_str())) else { return Ok(()) };
        if self.store.superseded(id).await? {
            return Ok(());
        }
        let Some(max) = self.store.max_attempts(&session.project_id).await?.filter(|max| *max > 0.0) else { return Ok(()) };
        if self.recoverer.paused(&session) {
            return Ok(());
        }
        let stability = i64::try_from(self.stability.as_millis()).unwrap_or(i64::MAX);
        match judge(&events, &session.process_state, now_ms, stability) {
            Some(Verdict::Recovered { attempts }) => self.recovered(&session, attempts, last_seq).await,
            Some(Verdict::Down { attempts, abandoned, trigger }) => {
                // Structural refusals, not crashes: skipped BEFORE an attempt is filed or the cap is judged (cards 63edeb55, 936dd348).
                if role == "manager" && self.recoverer.second_live_manager(&session).await.is_some() {
                    return Ok(());
                }
                if role == "worker" && self.recoverer.task_claim_refusal(&session).await.is_some() {
                    return Ok(());
                }
                if (attempts as f64) >= max {
                    return if abandoned { Ok(()) } else { self.abandon(&session, &role, attempts).await };
                }
                let episode = Episode { role: &role, events: &events, trigger: &trigger, last_seq };
                self.resume(&session, &episode, attempts + 1, max, cancel, decided_at).await
            }
            Some(Verdict::Resolved | Verdict::Wait) | None => Ok(()),
        }
    }

    fn event(session: &Session, kind: &str, detail: Value) -> EventInput {
        EventInput {
            manager_session_id: session.parent_session_id.clone().unwrap_or_else(|| session.id.clone()),
            kind: kind.to_owned(),
            detail,
            worker_session_id: Some(session.id.clone()),
            task_id: session.task_id.clone(),
        }
    }

    /// Closes the episode in one write that refuses if the session died again, or went down, after the read this verdict was made on.
    async fn recovered(&self, session: &Session, attempts: usize, last_seq: i64) -> Result<(), String> {
        let event = Self::event(session, "session_recovered", json!({ "afterAttempts": attempts }));
        if self.store.file_recovered(event, last_seq).await? {
            tracing::info!("[crash-recovery-watcher] {} stably resumed after {attempts} attempt(s) — counter reset", session.id);
        } else {
            tracing::info!("[crash-recovery-watcher] {} changed under the read; its recovery is judged again on the next tick", session.id);
        }
        Ok(())
    }

    /// The cap is reached: stop resuming and escalate once, loudly on Mission Control (the event and the banner), plus a heads-up to a live manager.
    async fn abandon(&self, session: &Session, role: &str, attempts: usize) -> Result<(), String> {
        let event = Self::event(session, "session_recovery_abandoned", json!({ "role": role, "attempts": attempts }));
        self.store.file_abandoned(event, texts::crash_loop_banner(role, &session.id, attempts)).await?;
        if role == "worker" {
            self.tell_parent(session, attempts).await;
        }
        tracing::warn!(
            "[crash-recovery-watcher] GAVE UP on {} ({role}) after {attempts} re-death(s) — escalated via the session's lastError banner",
            session.id
        );
        Ok(())
    }

    /// Best effort: the event and the banner are the durable surface, this only saves the manager a poll.
    async fn tell_parent(&self, worker: &Session, attempts: usize) {
        let Some(parent_id) = worker.parent_session_id.as_deref() else { return };
        let parent = match self.store.session(parent_id).await {
            Ok(Some(parent)) if parent.process_state == "live" => parent,
            _ => return,
        };
        let text = texts::parent_notice(&worker.id, worker.task_id.as_deref(), attempts);
        drop(self.nudges.send(Nudge { session_id: parent.id, role: parent.role, text, task_id: None, kind: NudgeKind::Warning }));
    }

    /// Records the attempt FIRST, then resumes through the one fleet-resume core, then tells the session to carry on. A cancelled tick files nothing:
    /// an unattended resume is a spend, and the daemon is stopping.
    async fn resume(
        &self,
        session: &Session,
        episode: &Episode<'_>,
        attempt: usize,
        max: f64,
        cancel: &CancellationToken,
        decided_at: KillEpoch,
    ) -> Result<(), String> {
        if cancel.is_cancelled() {
            return Ok(());
        }
        let filed = Self::event(session, "session_resume_attempt", json!({ "attempt": attempt, "maxAttempts": JsNumber(max) }));
        if !self.store.file_attempt(filed, episode.last_seq, &session.process_state).await? {
            tracing::info!(
                "[crash-recovery-watcher] {} changed under the read; no attempt is filed and nothing is resumed, it is judged again on the next tick",
                session.id
            );
            return Ok(());
        }
        let entry = FleetEntry { session_id: session.id.clone(), role: Some(episode.role.into()) };
        let report =
            resume_fleet_decided(Pass::CrashRecovery, &*self.recoverer, &[entry], RetryPolicy::default(), cancel, decided_at).await;
        let started = report.resumed.contains(&session.id);
        // A skip is a start the pause or a kill-all (or a task claim) refused: nothing began, so it is no crash and must not count toward the cap, or a
        // pause would walk the worker into a false "gave up" (@decision 2f667dc3).
        let skipped = report.task_claim_skipped.iter().any(|skipped| skipped.session_id == session.id);
        let outcome = if started {
            "started".to_owned()
        } else if skipped {
            match self.store.unfile_attempt(&session.id, episode.last_seq).await {
                Ok(_) => {}
                Err(error) => {
                    tracing::warn!("[crash-recovery-watcher] {} the skipped attempt could not be taken back: {error}", short(&session.id))
                }
            }
            let why = report.task_claim_skipped.iter().map(|skipped| skipped.reason.as_str());
            format!("skipped (not counted): {}", why.collect::<Vec<_>>().join("; "))
        } else {
            let why = report.failed.iter().chain(&report.refused).map(|skipped| skipped.reason.as_str());
            format!("failed: {}", why.collect::<Vec<_>>().join("; "))
        };
        tracing::info!(
            "[crash-recovery-watcher] auto-resume {} ({}) attempt {attempt}/{} → {outcome}",
            session.id,
            episode.role,
            JsNumber(max).0
        );
        if started {
            self.nudge(session, episode).await;
        }
        Ok(())
    }

    async fn nudge(&self, session: &Session, episode: &Episode<'_>) {
        let role = episode.role;
        let text = match role {
            "worker" | "assistant" => {
                let review = derive_awaiting_review(episode.events);
                texts::worker_nudge(role, review.awaiting_review.then_some(review.reported_state).flatten())
            }
            _ => {
                let live = self.store.live_workers(&session.id).await.unwrap_or(0);
                let queued_io = usize::from(episode.trigger == "worker_report_undelivered");
                if self.impact.is_no_op(session, live, queued_io).await {
                    None
                } else {
                    Some(texts::manager_nudge(role, episode.trigger))
                }
            }
        };
        if let Some(text) = text {
            let kind = NudgeKind::Warning;
            drop(self.nudges.send(Nudge {
                session_id: session.id.clone(),
                role: Some(role.to_owned()),
                text,
                task_id: session.task_id.clone(),
                kind,
            }));
        }
    }
}

/// What a tick knows of the death it is answering.
struct Episode<'a> {
    role: &'a str,
    events: &'a [OrchestrationEvent],
    /// The kind of the latest trigger event.
    trigger: &'a str,
    /// The highest `seq` of the read this verdict was made on: the attempt is filed only if nothing newer exists.
    last_seq: i64,
}

/// A running watcher. [`WatcherHandle::stop`] ends it; dropping the handle without stopping leaves the task running until the token is cancelled.
pub struct WatcherHandle {
    cancel: CancellationToken,
    join: JoinHandle<()>,
}

impl WatcherHandle {
    /// Cancels the loop and waits (up to `bound`) for a tick that is mid-store-call to finish, so after `true` no tick touches the store. Past the
    /// bound the task is aborted and `false` says it did not end by itself.
    pub async fn stop(self, bound: Duration) -> bool {
        self.cancel.cancel();
        let abort = self.join.abort_handle();
        match tokio::time::timeout(bound, self.join).await {
            Ok(ended) => {
                if let Err(error) = ended {
                    tracing::error!("[crash-recovery-watcher] the watcher task ended abnormally: {error}");
                }
                true
            }
            Err(_) => {
                abort.abort();
                false
            }
        }
    }
}

/// Starts the loop: a tick every `every`, the first after one full interval (TS `setInterval`). `stopping` is the daemon's own token; the handle
/// stops the loop on its own as well.
pub fn start<S, R>(watcher: CrashWatcher<S, R>, every: Duration, stopping: &CancellationToken) -> WatcherHandle
where
    S: WatchStore + 'static,
    R: Recoverer + 'static,
{
    // `CrashWatcher<S, R>` is `Send + Sync` for these bounds, so a tick can run on its own task.
    let cancel = stopping.child_token();
    let token = cancel.clone();
    let watcher = Arc::new(watcher);
    let join = tokio::spawn(async move {
        let mut interval = tokio::time::interval_at(tokio::time::Instant::now() + every, every);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                () = token.cancelled() => break,
                _ = interval.tick() => {}
            }
            let now_ms = millis_from_iso(&iso_now()).unwrap_or_default();
            // Each tick is its own task in a set the loop owns: a panic ends that tick only, and an aborted loop aborts its tick with it.
            let (running, stopping) = (Arc::clone(&watcher), token.clone());
            let mut tick = JoinSet::new();
            tick.spawn(async move { running.tick(now_ms, &stopping).await });
            if let Some(Err(error)) = tick.join_next().await {
                tracing::error!("[crash-recovery-watcher] a tick ended abnormally ({error}); the next one runs as scheduled");
            }
        }
    });
    WatcherHandle { cancel, join }
}

#[cfg(test)]
mod tests;
