//! The usage-limit resume watcher: the recovery half of usage-limit survival, always on (a manually started session can hit the cap too). TS:
//! `RateLimitWatcher` (`orchestration/rate-limit-watcher.ts`).
//!
//! Each tick walks the live sessions in an active episode (a deadline armed) and moves each one step:
//! - parked, reset passed: resume (clear the park, drop the global latch only if it holds nothing beyond this park (compare-and-clear), re-submit the
//!   held turn). The reset is checked BEFORE the deadline: a first tick that only comes after `until + grace` (daemon down) finds a park whose limit has
//!   reset, and a resume that is late re-bases the deadline so the resumed turn gets its own window. Parked, reset still ahead, deadline passed: bail
//!   (a backstop: a park's deadline is armed at or after its `until + grace`).
//! - recovering (resumed) and idle: the resumed turn finished without re-capping, so the episode ends, unless no resume was recorded since the cap (an
//!   interrupted resume): then the episode is closed without a replay. A cap that lands since the idle read leaves the episode alone. Recovering,
//!   busy and past the deadline: bail.
//!
//! A session that stopped or exited is not live, so the store's query leaves it out and it is never resumed.

use std::sync::Arc;
use std::time::Duration;

use loom_contract::config::EnvLayer;
use loom_contract::error::Classify;
use loom_contract::iso_date::{iso_from_millis, parse_iso_ms};
use loom_contract::session::Session;
use loom_engine::{ClaudeUsageFile, ClearReason};
use loom_store::{iso_now, EventInput, LoopBreakerState, Store, StoreError};
use serde_json::{json, Map, Value};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use super::in_flight::CapsInFlight;
use super::{bail_episode, now_ms, rate_limit_config, RateLimitHost};

/// How long a stop waits for the pass in flight before aborting it: long enough for a healthy resume (a store write, a file removal, a prompt
/// submit), short enough that a hung host does not hold the shutdown.
const STOP_GRACE: Duration = Duration::from_secs(5);

/// What one tick did, for the log and for tests.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TickReport {
    pub resumed: Vec<String>,
    pub recovered: Vec<String>,
    pub bailed: Vec<String>,
}

pub struct RateLimitWatcher<H: RateLimitHost> {
    store: Store,
    host: H,
    usage: Arc<ClaudeUsageFile>,
    layer: EnvLayer,
    cancel: CancellationToken,
    caps: CapsInFlight,
    /// The tick cadence: what a resume's lateness is measured against.
    interval: Duration,
}

struct EpisodeReads {
    window_ms: f64,
    grace_ms: f64,
    cap_at: Option<String>,
}

/// The `rate_limit_resumed` event's detail: whether the resume was late, and the deadline the episode carries from here on.
struct RecoveryWindow {
    late: bool,
    deadline: Option<String>,
}

/// `new Date(x) <= now`: an unparsable time never passes.
fn reached(time: Option<&str>, now_ms: f64) -> bool {
    time.and_then(parse_iso_ms).is_some_and(|ms| ms <= now_ms)
}

/// A resume the park's clear started but nothing recorded: the session was capped, its park is gone, and no resume was stamped since that cap. A stop
/// that aborted the pass between the clear and the stamp, or a restart, leaves exactly this. The held turn was lifted by that attempt or by a
/// human clear, so the watcher replays nothing: it only closes the episode's bookkeeping.
fn resume_unfinished(state: Option<&LoopBreakerState>) -> bool {
    let Some(capped) = state.and_then(|state| state.last_cap_at.as_deref()).and_then(parse_iso_ms) else { return false };
    let resumed = state.and_then(|state| state.last_resumed_at.as_deref()).and_then(parse_iso_ms);
    !resumed.is_some_and(|resumed| resumed >= capped)
}

impl<H: RateLimitHost + 'static> RateLimitWatcher<H> {
    pub fn new(
        store: Store,
        host: H,
        usage: Arc<ClaudeUsageFile>,
        layer: EnvLayer,
        cancel: CancellationToken,
        caps: CapsInFlight,
        interval: Duration,
    ) -> Self {
        Self { store, host, usage, layer, cancel, caps, interval }
    }

    /// One pass at `now_ms`. A failure to list the episodes ends the pass, as a throwing query ends the reference's tick; the next pass starts over. A
    /// failure of one session's step is logged and the pass goes on: a session that cannot be stepped (a malformed breaker row) stays as it is, so the
    /// next pass retries it, and it never holds up another session's resume or bail. TS has no such isolation (its one throw ends the whole tick).
    pub async fn tick(&self, now_ms: f64) -> Result<TickReport, StoreError> {
        let mut report = TickReport::default();
        for session in self.store.session_rate_limit_episodes().await? {
            if self.cancel.is_cancelled() {
                return Ok(report);
            }
            if !self.host.is_alive(&session.id) || self.caps.is_in_flight(&session.id) {
                continue;
            }
            if let Err(error) = self.step(&session, now_ms, &mut report).await {
                tracing::error!(session = %session.id, kind = ?error.kind(), "[rate-limit-watcher] a session's step failed; the other sessions are still stepped");
            }
        }
        Ok(report)
    }

    pub(super) async fn step(&self, session: &Session, now_ms: f64, report: &mut TickReport) -> Result<(), StoreError> {
        let deadline = session.rate_limit_deadline.as_deref().filter(|deadline| !deadline.is_empty());
        let deadline_passed = reached(deadline, now_ms);
        let id = &session.id;
        let raw_deadline = session.rate_limit_deadline.as_deref();
        if let Some(until) = session.rate_limited_until.as_deref() {
            if reached(Some(until), now_ms) {
                if self.resume(id, until, session.role.as_deref(), now_ms, raw_deadline).await? {
                    report.resumed.push(id.clone());
                }
            } else if deadline_passed {
                self.bail(id, deadline).await?;
                report.bailed.push(id.clone());
            }
        } else if !(self.host.is_busy(id) || self.host.is_held(id)) {
            let state = self.store.session_loop_breaker_state(id.clone()).await?;
            let cap_at = state.as_ref().and_then(|state| state.last_cap_at.clone());
            let ended = if resume_unfinished(state.as_ref()) {
                tracing::warn!(
                    "[rate-limit-watcher] {id} idle with no resume recorded since its cap: closing the episode without a replay"
                );
                self.finish_resume(id, session.role.as_deref(), now_ms, cap_at).await?
            } else {
                self.succeed(id, cap_at).await?
            };
            if ended {
                report.recovered.push(id.clone());
            }
        } else if deadline_passed {
            self.bail(id, deadline).await?;
            report.bailed.push(id.clone());
        }
        Ok(())
    }

    /// Clears the park and keeps the deadline, re-based first when the resume is late (see [`Self::recovery_window`]): the episode goes on until it
    /// succeeds or bails. The global usage record is dropped only by compare-and-clear: another session's later reset or newer hit survives this resume,
    /// so the spawn gate stays shut. The session's own cap instant is read before the resume stamp below changes any breaker state. TS clears the park
    /// first (primary f0cdb750b); Rust re-bases first because its store calls can fail, and a failure after the clear would lose the held turn.
    /// Whether the session was lifted: a session that was not held has nothing to resume, so no resume is recorded (@decision 9a9e6249).
    async fn resume(&self, id: &str, until: &str, role: Option<&str>, now_ms: f64, deadline: Option<&str>) -> Result<bool, StoreError> {
        // Every fallible step comes first: one that fails after the park is cleared would lose the held turn, since the next tick no longer finds the park.
        let reads = self.episode_reads(id).await?;
        let window = self.recovery_window(id, now_ms, deadline, reads.grace_ms).await?;
        self.store.session_set_rate_limited_until(id.to_owned(), None, None).await?;
        tracing::info!("[rate-limit-watcher] {id} resume reset={until}");
        self.replay(id, role, now_ms, reads, window).await
    }

    /// The tail of a resume whose park is already gone: the record's compare-and-clear, its audit event, a manager's cap-queue drain and the episode's
    /// end. It never lifts the host or stamps a resume: the session is idle and not held, so the interrupted attempt (or a human clear) already lifted
    /// it, and a lift here could only replay a turn a cap killed after the pass checked. A cap that landed since the step's reads ends nothing here: the
    /// episode, the record and a manager's queue are all left to that cap. TS has no such path.
    async fn finish_resume(&self, id: &str, role: Option<&str>, now_ms: f64, cap_at: Option<String>) -> Result<bool, StoreError> {
        let reads = self.episode_reads(id).await?;
        if !self.succeed(id, cap_at.clone()).await? {
            return Ok(false);
        }
        self.clear_and_audit(id, now_ms, cap_at, reads.window_ms).await?;
        if role == Some("manager") {
            self.host.drain_cap_queue(id);
        }
        Ok(true)
    }

    /// What the compare-and-clear and the late-resume check need, read before anything changes: the recency window, the grace and the session's own
    /// cap instant.
    async fn episode_reads(&self, id: &str) -> Result<EpisodeReads, StoreError> {
        let config = rate_limit_config(&self.store, &self.layer).await?;
        let cap_at = self.store.session_loop_breaker_state(id.to_owned()).await?.and_then(|state| state.last_cap_at);
        Ok(EpisodeReads { window_ms: config.recency_window_ms.0, grace_ms: config.deadline_after_reset_ms.0, cap_at })
    }

    /// A resume is LATE when the deadline is less than one grace minus one tick away: an on-time resume lags the reset by at most one tick and keeps
    /// nearly the whole grace, while a late one would see its turn bailed within a tick or two of resuming. A late resume re-bases the deadline to
    /// `now + grace` (never shortening it), before the park is cleared, so a failure leaves the park for the next tick.
    async fn recovery_window(&self, id: &str, now_ms: f64, deadline: Option<&str>, grace_ms: f64) -> Result<RecoveryWindow, StoreError> {
        let threshold = (grace_ms - self.interval.as_secs_f64() * 1000.0).max(1.0);
        let late = deadline.and_then(parse_iso_ms).is_some_and(|deadline_ms| deadline_ms - now_ms < threshold);
        if !late {
            return Ok(RecoveryWindow { late, deadline: deadline.map(str::to_owned) });
        }
        let rebased = iso_from_millis((now_ms + grace_ms) as i64);
        let stored = self.store.session_rebase_rate_limit_deadline_on_late_resume(id.to_owned(), rebased).await?;
        Ok(RecoveryWindow { late, deadline: stored })
    }

    async fn replay(
        &self,
        id: &str,
        role: Option<&str>,
        now_ms: f64,
        reads: EpisodeReads,
        window: RecoveryWindow,
    ) -> Result<bool, StoreError> {
        let cleared = self.clear_usage_record(id, now_ms, reads.cap_at, reads.window_ms).await;
        let lifted = self.host.resume_after_rate_limit(id).await;
        // The record's clear happened (or not) whatever the lift did, so its audit event precedes the not-lifted return.
        self.audit_clear(id, cleared).await?;
        if lifted {
            let at = iso_now();
            self.store.session_record_rate_limit_resume(id.to_owned(), at).await?;
            self.file(id, "rate_limit_resumed", Some(json!({ "late": window.late, "deadline": window.deadline }))).await?;
        } else {
            tracing::info!("[rate-limit-watcher] {id} park cleared, live not held: no lift");
        }
        if role == Some("manager") {
            self.host.drain_cap_queue(id);
        }
        Ok(lifted)
    }

    async fn clear_and_audit(&self, id: &str, now_ms: f64, cap_at: Option<String>, window_ms: f64) -> Result<(), StoreError> {
        let cleared = self.clear_usage_record(id, now_ms, cap_at, window_ms).await;
        self.audit_clear(id, cleared).await
    }

    async fn audit_clear(&self, id: &str, cleared: bool) -> Result<(), StoreError> {
        if cleared {
            self.file(id, "usage_latch_cleared", Some(json!({ "actor": "watcher" }))).await?;
        }
        Ok(())
    }

    /// Whether the compare-and-clear dropped the record. A kept record is named in the log by its reason (a bounded set, never content); a clear that
    /// fails leaves the record in place and counts as not cleared.
    async fn clear_usage_record(&self, id: &str, now_ms: f64, cap_at: Option<String>, window_ms: f64) -> bool {
        let usage = Arc::clone(&self.usage);
        match tokio::task::spawn_blocking(move || usage.clear_if_resolved(now_ms, cap_at.as_deref(), window_ms)).await {
            Ok(Ok(outcome)) => {
                if !outcome.cleared && outcome.reason != ClearReason::NoRecord {
                    tracing::info!("[rate-limit-watcher] {id} kept-usage-record reason={}", outcome.reason.as_str());
                }
                outcome.cleared
            }
            Ok(Err(error)) => {
                tracing::error!(%error, "[rate-limit-watcher] the usage record could not be cleared");
                false
            }
            Err(error) => {
                tracing::error!(%error, "[rate-limit-watcher] the usage record clear panicked or was cancelled");
                false
            }
        }
    }

    /// The resumed turn finished without re-capping: the episode is over, and its re-cap count must not carry into the next one. `cap_at` is the cap instant
    /// the step read while the session looked idle: a cap that landed since keeps its park, deadline and counters, and nothing is filed for it. Answers whether
    /// the episode ended.
    pub(super) async fn succeed(&self, id: &str, cap_at: Option<String>) -> Result<bool, StoreError> {
        let ended = self.store.session_end_rate_limit_episode(id.to_owned(), cap_at).await?;
        if ended {
            self.file(id, "rate_limit_recovered", Some(json!({ "actor": "watcher" }))).await?;
        }
        Ok(ended)
    }

    async fn bail(&self, id: &str, deadline: Option<&str>) -> Result<(), StoreError> {
        let deadline = deadline.unwrap_or_default();
        let detail =
            Map::from_iter([("deadline".to_owned(), Value::from(deadline)), ("reason".to_owned(), Value::from("watcher_deadline"))]);
        bail_episode(&self.store, &self.host, id, &format!("usage limit not cleared by {deadline} — auto-resume abandoned"), detail)
            .await?;
        tracing::info!("[rate-limit-watcher] {id} bail deadline={deadline}");
        Ok(())
    }

    async fn file(&self, id: &str, kind: &str, detail: Option<Value>) -> Result<(), StoreError> {
        let event = EventInput {
            manager_session_id: id.to_owned(),
            kind: kind.to_owned(),
            detail: detail.unwrap_or(Value::Null),
            ..EventInput::default()
        };
        self.store.event_append(event).await.map(|_| ())
    }

    /// Ticks every `interval` (the one cadence, also what a resume's lateness is measured against) until stopped, the first pass one whole interval after the start (TS: `setInterval`, whose first tick is not at
    /// once, so a session in an episode at boot waits one interval for its first look). Every pass runs on a task of its own, so a failure or a
    /// panic in one is logged and the next pass still runs (a tick that dies must not end the watcher). A stop lets the pass in flight finish the
    /// session it is on, for up to [`STOP_GRACE`], so a healthy resume is not split from the stamp that records it; the pass starts no further
    /// session after the stop (`tick` checks the stop before each one), and a pass still running at the grace is aborted, so a host that hangs
    /// cannot hold the shutdown.
    pub async fn run(self: Arc<Self>) {
        self.run_with_grace(STOP_GRACE).await;
    }

    pub(super) async fn run_with_grace(self: Arc<Self>, grace: Duration) {
        loop {
            tokio::select! {
                biased;
                () = self.cancel.cancelled() => return,
                () = tokio::time::sleep(self.interval) => {}
            }
            let pass = Arc::clone(&self);
            let mut task = tokio::spawn(async move { pass.tick(now_ms()).await });
            let outcome = tokio::select! {
                () = self.cancel.cancelled() => {
                    match tokio::time::timeout(grace, &mut task).await {
                        Ok(outcome) => log_outcome(outcome),
                        Err(_) => task.abort(),
                    }
                    return;
                }
                outcome = &mut task => outcome,
            };
            log_outcome(outcome);
        }
    }
}

/// A running watcher: the loop's task and the token that ends it.
pub struct RateLimitRun {
    cancel: CancellationToken,
    join: JoinHandle<()>,
}

impl RateLimitRun {
    /// Cancels the loop and waits up to `bound` for it to end. The bound must exceed [`STOP_GRACE`]: the loop lets the pass in flight finish for up to
    /// that long, then aborts it. Past the bound the task is aborted and `false` says it did not end by itself.
    pub async fn stop(self, bound: Duration) -> bool {
        self.cancel.cancel();
        let abort = self.join.abort_handle();
        match tokio::time::timeout(bound, self.join).await {
            Ok(ended) => {
                if let Err(error) = ended {
                    tracing::error!(%error, "[rate-limit-watcher] the watcher task ended abnormally");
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

impl<H: RateLimitHost + 'static> RateLimitWatcher<H> {
    /// Starts the loop on its own task, ended by `stopping` (the daemon's drain) or by [`RateLimitRun::stop`].
    pub fn start(
        store: Store,
        host: H,
        usage: Arc<ClaudeUsageFile>,
        layer: EnvLayer,
        every: Duration,
        stopping: &CancellationToken,
        caps: CapsInFlight,
    ) -> RateLimitRun {
        let cancel = stopping.child_token();
        let watcher = Arc::new(Self::new(store, host, usage, layer, cancel.clone(), caps, every));
        RateLimitRun { cancel, join: tokio::spawn(watcher.run()) }
    }
}

/// How long a stop waits for the watcher: its own grace for the pass in flight, plus a margin.
pub const STOP_BOUND: Duration = Duration::from_secs(8);

fn log_outcome(outcome: Result<Result<TickReport, StoreError>, tokio::task::JoinError>) {
    match outcome {
        Ok(Ok(_)) => {}
        Ok(Err(error)) => tracing::error!(%error, "[rate-limit-watcher] a tick failed"),
        Err(error) => tracing::error!(%error, "[rate-limit-watcher] a tick panicked or was cancelled"),
    }
}
