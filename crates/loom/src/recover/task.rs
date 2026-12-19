//! The crash recovery as a task of the running daemon: it waits until the gateway is accepting, runs the pass, and ends when the daemon starts
//! stopping. TS: the consumer at index.ts:1961, which runs inline in `main()` after the listeners are up.
//! @decision 579bb935 — nothing before `Serve` may wait on an inbound call, and a resume never does: the pass starts only once `ready` fires, and a
//! stop cancels it between attempts but never cuts an attempt short (an attempt holds the resume gate and may be mid-spawn).
//! See `docs/decisions/579bb935-crash-recovery-executor.md`.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use super::execute::{recover_crash_orphaned, Plan, Recovered, RecoveryStore};
use super::late::{FinishReconciles, ReconcileEarly};
use super::nudge_text::Boot;
use super::nul_scan::NulScan;
use super::CrashOrphanedWorker;
use crate::nudge::Nudges;
use crate::resume::{FleetResumer, RetryPolicy};

/// How long the daemon's stop waits for the pass before it goes on to end the sessions (the prewarm's bound, `claude_version::STOP_BOUND`).
pub const RECOVERY_STOP_BOUND: Duration = Duration::from_secs(8);

/// What the boot decided and read for the pass.
pub struct RecoveryInputs {
    pub workers: Vec<CrashOrphanedWorker>,
    pub solo_managers: Vec<String>,
    /// What the early recycle reconciles decided; stage 1 finishes them and hands stage 2 the retired and consolidated sets.
    pub early: ReconcileEarly,
    /// What the NUL scan has found already (card 2fe0d8a9); the pass adds `scanning`'s result to it.
    pub nul: HashMap<String, NulScan>,
    /// The budgeted NUL pre-pass, started by `main` right after the derivation so it overlaps the rest of boot. It never fails and ends within its own
    /// budget; the pass awaits it once the gateway is accepting, and a stop ends that wait.
    pub scanning: Option<JoinHandle<HashMap<String, NulScan>>>,
    /// Each recovered session's busy flag before the stale reconcile zeroed it.
    pub busy_at_crash: HashMap<String, bool>,
    pub boot: Boot,
}

impl RecoveryInputs {
    /// Nothing to do: a lineage the early phases left, or a session the crash left, is work. An early result alone must start the task, or its marker
    /// would never be finished on a boot with no orphans.
    pub fn is_empty(&self) -> bool {
        self.workers.is_empty() && self.solo_managers.is_empty() && self.early.is_empty()
    }
}

/// The running pass.
pub struct RecoveryTask {
    stopping: CancellationToken,
    /// Cancelled when the pass has ended, whichever way it ended.
    ended: CancellationToken,
    task: JoinHandle<()>,
}

impl RecoveryTask {
    /// Starts the pass once `ready` fires (the gateway is accepting). A `ready` that is dropped unsent means the gateway never came up: nothing is
    /// recovered. `stopping` ends the pass, before it starts and between attempts.
    pub fn start<R, S, N, L, T>(
        resumer: Arc<R>,
        store: Arc<S>,
        sink: Arc<N>,
        late: Arc<L>,
        mut inputs: RecoveryInputs,
        ready: oneshot::Receiver<T>,
        stopping: &CancellationToken,
    ) -> Self
    where
        R: FleetResumer + 'static,
        S: RecoveryStore + 'static,
        N: Nudges + 'static,
        L: FinishReconciles + 'static,
        T: Send + 'static,
    {
        let stopping = stopping.child_token();
        let cancel = stopping.clone();
        let ended = CancellationToken::new();
        let end_guard = ended.clone().drop_guard();
        let task = tokio::spawn(async move {
            let _end = end_guard;
            // `biased`: a stop already requested wins over a gateway that came up in the same instant.
            tokio::select! {
                biased;
                () = cancel.cancelled() => return,
                opened = ready => {
                    if opened.is_err() {
                        tracing::warn!("[crash-recovery] the gateway never started accepting; nothing is recovered");
                        return;
                    }
                }
            }
            // The pass decides here, before any read: a kill-all that fires after this refuses every resume of the pass at its claim.
            let decided_at = resumer.kill_epoch();
            // @decision 08c81809 — stage 1 runs BEFORE stage 2 and always: the sets stage 2 filters on exist only once it has finished.
            let finished = late.finish(std::mem::take(&mut inputs.early), cancel.clone()).await;
            if let Some(scanning) = inputs.scanning.take() {
                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return,
                    scanned = scanning => match scanned {
                        Ok(found) => inputs.nul.extend(found),
                        Err(error) => tracing::warn!("[crash-recovery] the NUL-file scan ended abnormally ({error}); recovery goes on without it"),
                    },
                }
            }
            let plan = Plan {
                workers: &inputs.workers,
                solo_managers: &inputs.solo_managers,
                retired: &finished.retired,
                consolidated: &finished.consolidated,
                nul: &inputs.nul,
                busy_at_crash: &inputs.busy_at_crash,
                boot: &inputs.boot,
                now_ms: now_millis(),
                decided_at,
                policy: RetryPolicy::default(),
            };
            let out = recover_crash_orphaned(&*resumer, &*store, &*sink, &plan, &cancel).await;
            tracing::info!("{}", summary_line(&out, &inputs.boot));
        });
        Self { stopping, ended, task }
    }

    /// Fires once the pass has ended (the fleet it recovers is resumed by then): what a step that reads a resumed session's liveness waits for.
    pub fn ended(&self) -> CancellationToken {
        self.ended.clone()
    }

    /// Cancels the pass and waits for it up to `bound`. An attempt in progress is never aborted: dropping it mid-spawn could leave a half-started
    /// child, so a pass still running at the bound is left to finish (the registry's close refuses any later start).
    pub async fn stop(mut self, bound: Duration) {
        self.stopping.cancel();
        match tokio::time::timeout(bound, &mut self.task).await {
            Err(_) => {
                tracing::warn!("[crash-recovery] the pass is still finishing an attempt after its stop bound; leaving it to end on its own")
            }
            Ok(Err(joined)) => tracing::error!("[crash-recovery] the pass ended abnormally: {joined}"),
            Ok(Ok(())) => {}
        }
    }
}

fn now_millis() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// The boot's one-line account of the pass (index.ts:1977).
pub(super) fn summary_line(out: &Recovered, boot: &Boot) -> String {
    let mut line = format!("[boot] crash recovery: re-parented {} in-flight worker(s) to their resumed manager(s)", out.resumed.len());
    let mut part = |count: usize, text: &str| {
        if count > 0 {
            line.push_str(&format!(", {count} {text}"));
        }
    };
    part(out.skipped_parked.len(), "resumed-but-parked (usage hold honored)");
    part(out.failed.len(), "unresumable (skipped)");
    part(out.managers_failed.len(), "manager(s) themselves unresumable (check [crash-recovery] logs above for why)");
    part(out.retired_skipped.len(), "skipped as a retired recycle successor (see the reconcile line above)");
    part(out.consolidated_skipped.len(), "skipped as an already-consolidated halted-recycle predecessor (see the reconcile line above)");
    part(out.refused.len(), "refused by name (not resumable on this daemon)");
    part(out.interrupted.len(), "left unattempted because the daemon is stopping");
    if boot.clean_stop {
        line.push_str(" (clean stop marker found — nudges classified as a restart, not a crash)");
    }
    if let Some(iteration) = boot.supervisor_iteration {
        line.push_str(&format!(" (supervisor iteration {iteration})"));
    }
    line
}

#[cfg(test)]
mod tests;
