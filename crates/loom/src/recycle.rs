//! Recycling a manager to a fresh successor (`recycle_me`). TS: `SessionService.recycleManager` (sessions/service.ts:19530) and `settleRecycleHandoff`.
//! The successor is started by `resume::recycle`; this module moves what the predecessor owns onto it, carries its queue, files the completion and
//! hands the predecessor's retirement to the settle loop. See `docs/decisions/1a3ce834-manager-recycle.md` for what this build does not carry.
//! @decision f1969787 — a handoff that is still incomplete after its one retry halts: the predecessor is never retired and both managers stay live.

mod carry;
mod continuation;
mod error;
mod finish;
mod guard;
mod lineage;
mod owed;
mod reattempt;
mod recovery;
mod settle;
mod text;
mod transfer;
mod watch;

use std::sync::{Arc, Mutex};

use loom_mcp::{ManagerRecycler, ReattemptFuture, RecycleFuture, RecycleRefusal, RecycledManager};
use loom_session::short;
use loom_store::{EventInput, Store};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

pub use carry::{carry_back, is_stale_context_nudge, pending_queue_carry, Mailbox, PendingCarry, Put};
pub use continuation::continuation_prompt;
pub use error::RecycleError;
pub use finish::Finish;
pub use recovery::{will_recover_automatically, Facts, Recovery};
pub(crate) use recovery::{RECOVERABLE_ROLES, TRIGGERS};
pub use settle::{settle, Fleet, Reclaimed, Settled, Settler, Timings, Workers};
pub use transfer::{ownership_transfer, run_with_one_retry, Step, Transfer};
pub use watch::{watch, Down, Halted, HaltedWorld, Watched};

pub use lineage::Lineages;

use finish::Finishers;

use crate::cap_queue::CapQueue;
use crate::env::Env;
use crate::nudge::Nudges;
use crate::recover::late::shared::event;
use crate::resume::{ResumeService, Successor};
use crate::start::StartCtx;
use crate::wake::PauseControl;
use text::{halt_for_predecessor, halt_for_successor, Stranded};

/// `recycle_me`'s answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recycled {
    pub new_manager_session_id: String,
    pub gen: i64,
    /// The steps still failing after the retry: the recycle halted and both managers are live.
    pub halted_steps: Option<Vec<String>>,
}

#[derive(Clone)]
pub struct Recycler {
    resume: ResumeService,
    store: Store,
    start: Arc<StartCtx>,
    cap_queue: Arc<Mutex<CapQueue>>,
    timings: Timings,
    recovery: Recovery,
    shutdown: CancellationToken,
    /// The settles and the halted watches still running: a daemon stop ends them all.
    settles: TaskTracker,
    /// The actors that settle one halted lineage take its lock, so they never interleave.
    lineages: Lineages,
    /// The pairs a background hand-back finisher runs for, so a second trigger never starts a second one.
    finishers: Finishers,
    /// The log's highest `seq` when this process booted, taken once before the gateway serves: the worker scope of a hand-back is decided against it
    /// (the order of the log, never a wall-clock instant, which can step between boots).
    boot_seq: i64,
    /// Where every nudge a settle or a reattempt sends goes.
    nudges: Arc<dyn Nudges>,
}

/// What a recycler needs to know about the daemon's own life: the token that ends it, the log's high-water mark taken when it booted and the human
/// pause every recovery question reads.
#[derive(Clone)]
pub struct Lifecycle {
    pub draining: CancellationToken,
    pub boot_seq: i64,
    pub pause: Arc<dyn PauseControl>,
}

impl Recycler {
    pub fn new(
        resume: ResumeService,
        store: Store,
        start: Arc<StartCtx>,
        cap_queue: Arc<Mutex<CapQueue>>,
        env: &Env,
        life: Lifecycle,
        nudges: Arc<dyn Nudges>,
    ) -> Self {
        let Lifecycle { draining: shutdown, boot_seq, pause } = life;
        let recovery = Recovery::new(store.clone(), resume.clone(), env.clone(), pause);
        Self {
            resume,
            store,
            start,
            cap_queue,
            timings: Timings::from_env(env),
            recovery,
            shutdown,
            settles: TaskTracker::new(),
            lineages: Lineages::default(),
            finishers: Finishers::default(),
            boot_seq,
            nudges,
        }
    }

    fn settler(&self) -> Settler<'_> {
        Settler {
            store: &self.store,
            registry: self.start.registry(),
            cap_queue: &self.cap_queue,
            timings: self.timings,
            lineages: &self.lineages,
            boot_seq: self.boot_seq,
            nudges: self.nudges.as_ref(),
        }
    }

    /// Ends the settles that are still watching: nothing is decided and each marker stays, so the next boot reconciles the lineage.
    pub async fn stop(&self) {
        self.shutdown.cancel();
        self.settles.close();
        self.settles.wait().await;
    }

    /// How many settles are still watching a successor.
    #[cfg(test)]
    pub(crate) fn settles_running(&self) -> usize {
        self.settles.len()
    }

    /// How many background hand-back finishers run, and how many of their attempts failed.
    #[cfg(test)]
    pub(crate) fn finishers_running(&self) -> usize {
        self.finishers.running()
    }

    #[cfg(test)]
    pub(crate) fn finisher_failures(&self) -> usize {
        self.finishers.failed()
    }

    /// How many attempts of a background finisher found its predecessor not alive.
    #[cfg(test)]
    pub(crate) fn finisher_waits(&self) -> usize {
        self.finishers.waited()
    }

    /// Takes a halted lineage's lock the way a settling actor does: the first actor, held inside its move.
    #[cfg(test)]
    pub(crate) async fn hold_lineage(&self, predecessor: &str) -> tokio::sync::OwnedMutexGuard<()> {
        self.lineages.hold(predecessor).await
    }

    /// How many actors hold or wait on a halted lineage's lock.
    #[cfg(test)]
    pub(crate) fn lineage_actors(&self, predecessor: &str) -> usize {
        self.lineages.actors(predecessor)
    }

    pub async fn recycle_manager(&self, old_id: &str, handoff: &str) -> Result<Recycled, RecycleError> {
        // @decision b9cb561b — a recycle never starts while the predecessor still owes a hand-back: its own finish runs first, under the lineage lock.
        let _lineage = self.lineages.hold(old_id).await;
        self.refuse_while_owed(old_id).await?;
        self.guard_halted_successor(old_id, handoff).await?;
        let Successor { session: fresh, predecessor: old } = self.resume.start_recycle_successor(old_id, handoff).await?;
        let transfer = ownership_transfer(&self.store, &self.cap_queue, &old.id, &fresh.id).await;
        let registry = self.start.registry();
        let (old_box, fresh_box) = (registry.get(&old.id), registry.get(&fresh.id));
        let workers_failed = transfer.failed.contains(&Step::Workers);
        let carried = pending_queue_carry(&self.store, &old_box, &fresh_box, &old.id, &fresh.id, workers_failed).await;
        let mut failed: Vec<&str> = transfer.failed.iter().map(|step| step.name()).collect();
        if carried.failed {
            failed.push("pendingQueueCarry");
        }
        self.file_complete(&old.id, &fresh.id, fresh.gen, transfer.reparented_workers, &failed).await;
        self.resume.file_recycle_discovery(&fresh.id).await;
        if !failed.is_empty() {
            let steps: Vec<String> = failed.iter().map(|step| (*step).to_owned()).collect();
            self.halt(&old.id, &fresh, &steps, &carried.failed_refs, workers_failed).await;
            return Ok(Recycled { new_manager_session_id: fresh.id, gen: fresh.gen, halted_steps: Some(steps) });
        }
        self.spawn_settle(old.id.clone(), fresh.id.clone());
        Ok(Recycled { new_manager_session_id: fresh.id, gen: fresh.gen, halted_steps: None })
    }

    /// The state of a HALTED recycle (service.ts:19816-19906): the predecessor is never stopped and the successor stays live, so no settle runs; the
    /// settle marker is cleared here (nothing will clear it), and `recycle_ownership_transfer_failed` names what did not move, which the boot's halted
    /// reconcile reads. The stranded lists are observation only: a failed read gives an empty list and never stops the event. Then the successor watch
    /// is armed and both managers get their nudge row.
    /// The `halted_recycle_pending_for` marker is NOT written here: its one writer is the boot reconcile's `recycle_reparent_halted_lineage`, so a live
    /// halt leaves it null (TS `reparentHaltedRecycleLineage`, db.ts:9217, called only from halted-recycle-reconcile.ts).
    /// @decision f1969787 — a predecessor that something still depends on is never retired.
    async fn halt(
        &self,
        old: &str,
        fresh: &loom_contract::session::Session,
        steps: &[String],
        failed_refs: &[String],
        workers_failed: bool,
    ) {
        if let Err(error) = self.store.recycle_clear_settle_pending(old.to_owned()).await {
            tracing::error!(%error, "[recycle] the settle marker of {} could not be cleared on a halt", short(old));
        }
        let stranded_workers = if steps.iter().any(|s| s == "workers") { self.live_worker_ids(old).await } else { Vec::new() };
        let stranded_questions = if steps.iter().any(|s| s == "questions") {
            self.read_ids(self.store.question_ids_for_session(old.to_owned()).await)
        } else {
            Vec::new()
        };
        let stranded_wakes = if steps.iter().any(|s| s == "wakes") {
            self.read_ids(self.store.wake_ids_for_session(old.to_owned()).await)
        } else {
            Vec::new()
        };
        let detail = json!({
            "recycledFrom": old, "gen": fresh.gen, "failedSteps": steps, "strandedWorkerIds": stranded_workers, "strandedQuestionIds": stranded_questions,
            "strandedWakeIds": stranded_wakes, "failedMessageRefs": failed_refs, "pendingQueueCarrySkipped": workers_failed,
        });
        // `workerSessionId` is what the boot's halted reconcile keys its predecessor lookup on: never dropped.
        let halted =
            EventInput { worker_session_id: Some(old.to_owned()), ..event(&fresh.id, "recycle_ownership_transfer_failed", detail) };
        if let Err(error) = self.store.event_append(halted).await {
            tracing::error!(%error, session = %short(&fresh.id), "[recycle] the recycle_ownership_transfer_failed event could not be filed");
        }
        // If the successor dies before it is ready, whatever DID transfer comes back to the never-stopped predecessor.
        self.spawn_watch(old.to_owned(), fresh.id.clone());
        let stranded = Stranded {
            workers: &stranded_workers,
            questions: &stranded_questions,
            wakes: &stranded_wakes,
            failed_messages: failed_refs.len(),
            carry_skipped: workers_failed,
        };
        let settler = self.settler();
        settler.nudge(old, halt_for_predecessor(&fresh.id, steps, &stranded));
        settler.nudge(&fresh.id, halt_for_successor(old, steps, &stranded));
    }

    /// The halted watch: a tracked task, ended by a daemon stop. It holds no marker, so the next boot's halted reconcile owns whatever it left.
    fn spawn_watch(&self, old: String, fresh: String) {
        let this = self.clone();
        self.settles.spawn(async move {
            this.watch_halted(&old, &fresh).await;
        });
    }

    /// One run of the halted watch on this recycler's own pace and shutdown token; its clock starts now.
    pub(crate) async fn watch_halted(&self, old: &str, fresh: &str) -> Watched {
        let settler = self.settler();
        let world = HaltedWorld { settler: &settler, recovery: &self.recovery, lineages: &self.lineages };
        watch(&world, &self.timings, old, fresh, &self.shutdown).await
    }

    fn read_ids(&self, read: Result<Vec<String>, loom_store::StoreError>) -> Vec<String> {
        read.unwrap_or_else(|error| {
            tracing::warn!(%error, "[recycle] a stranded-id read failed; the halt event names none");
            Vec::new()
        })
    }

    async fn live_worker_ids(&self, old: &str) -> Vec<String> {
        let workers = self.store.session_workers(old.to_owned()).await;
        self.read_ids(workers.map(|rows| rows.into_iter().filter(|s| s.process_state == "live").map(|s| s.id).collect()))
    }

    /// `recycle_complete`: best effort, and it always names the failed steps (decision f1969787), so `reparentedWorkers: 0` is never read as "no workers".
    async fn file_complete(&self, old: &str, fresh: &str, gen: i64, reparented: usize, failed: &[&str]) {
        let mut detail = json!({ "recycledFrom": old, "gen": gen, "reparentedWorkers": reparented });
        if !failed.is_empty() {
            detail["failedSteps"] = Value::from(failed.to_vec());
        }
        if let Err(error) = self.store.event_append(event(fresh, "recycle_complete", detail)).await {
            tracing::warn!(%error, session = %short(fresh), "[recycle] the recycle_complete event could not be filed");
        }
    }

    fn spawn_settle(&self, old: String, fresh: String) {
        let this = self.clone();
        self.settles.spawn(async move {
            let outcome = settle(&this.settler(), &this.timings, &old, &fresh, &this.shutdown).await;
            if outcome == Settled::HandBackFailed {
                this.spawn_finisher(old, fresh);
            }
        });
    }
}

impl ManagerRecycler for Recycler {
    /// The recycle runs on a TRACKED task of its own, so a caller that stops waiting (a dropped call) cannot leave a successor started with its handoff
    /// undone, and a daemon stop waits for it.
    fn recycle_manager(&self, manager_session_id: String, handoff: String) -> RecycleFuture {
        let recycler = self.clone();
        Box::pin(async move {
            let tracked = recycler.clone();
            let done = recycler.settles.spawn(async move { tracked.recycle_manager(&manager_session_id, &handoff).await }).await;
            match done {
                Ok(Ok(recycled)) => Ok(RecycledManager {
                    new_manager_session_id: recycled.new_manager_session_id,
                    gen: recycled.gen,
                    halted_steps: recycled.halted_steps,
                }),
                Ok(Err(error)) => Err(error.into_refusal()),
                Err(error) => {
                    tracing::error!(%error, "[recycle] the recycle task failed");
                    Err(RecycleRefusal { message: "the recycle could not be completed: its task failed".to_owned(), barred: false })
                }
            }
        })
    }

    /// Runs on a tracked task of its own for the same reason: a caller that stops waiting must not leave a lineage half settled.
    fn reattempt_manager(&self, manager_session_id: String, handoff_note: String) -> ReattemptFuture {
        let recycler = self.clone();
        Box::pin(async move {
            let tracked = recycler.clone();
            let done = recycler.settles.spawn(async move { tracked.reattempt(&manager_session_id, &handoff_note).await }).await;
            done.unwrap_or_else(|error| {
                tracing::error!(%error, "[recycle] the reattempt task failed");
                Err(RecycleRefusal { message: "the reattempt could not be completed: its task failed".to_owned(), barred: false })
            })
        })
    }
}
