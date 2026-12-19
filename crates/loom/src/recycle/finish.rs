//! Finishing a hand-back that a reclaim claim retired and nothing completed (card b9cb561b). TS has none of this: its hand-back is one synchronous turn
//! (`recoverFleetAfterFailedRecycleSuccessor`, sessions/service.ts:18763-18804), so it cannot stop between the retirement and `recycle_fleet_recovered`.
//! The key is the events alone (`loom_store::finished_for`): a RETIRED marker whose predecessor holds no completion naming it.
//! @decision b9cb561b — one finisher, under the lineage lock, re-reading the key and the successor's liveness once it holds it; a live successor is never
//! touched, a dead predecessor is never resurrected (the finisher waits for it), and the hand-back's own idempotent steps and its last-step completion
//! marker are reused, never copied.

use std::collections::HashSet;
use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use loom_session::short;
use loom_store::{finished_for, StoreError};
use tokio_util::sync::CancellationToken;

use super::settle::{sleep_or_cancel, Reclaimed};
use super::Recycler;

/// A background finisher that keeps failing or waiting logs its first line and then one in this many.
const LOG_EVERY: u32 = 20;

/// What one finish did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Finish {
    /// The hand-back ran to its completion marker.
    Done,
    /// A completion or a resolution is already filed: nothing was moved.
    Settled,
    /// Nothing can finish this pair any more (its predecessor row is gone, or a later recycle superseded it): no nudge, no alert and no event, the state itself
    /// closes it (the store's list no longer names it).
    Obsolete,
    /// The predecessor is not alive (an ARCHIVED one included: the boot's crash pass archives every manager it recovers, and only a resume clears it): nothing
    /// is resurrected, and one alert stands for the pair. The pair is still owed.
    PredecessorGone,
    /// The successor is alive: a live successor is never retired or reclaimed, and the pair is not finished.
    SuccessorLive,
}

/// A finish that faulted on a store step, and the successor of the pair it was for (none when the list of owed pairs itself could not be read).
#[derive(Debug)]
pub(super) struct Faulted {
    pub error: StoreError,
    pub fresh: Option<String>,
}

/// The pairs whose finish faulted, and what the pairs that did finish answer: a fault never hides a pair that was reclaimed in the same pass.
#[derive(Debug)]
pub(super) struct OwedFaults {
    pub finished: Owed,
    pub faults: Vec<Faulted>,
}

/// What a predecessor's own `recycle_reattempt` found owed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Owed {
    /// Nothing is owed (or what was owed is not the caller's to answer).
    Nothing,
    /// A hand-back was finished or reported: answered like a reclaim.
    Reclaimed(String),
    /// Another path finished it first.
    Settled,
}

/// What a reattempt answers once one more owed pair was finished: the first pair that was reclaimed wins, and a pair another path finished only answers while
/// none was (`recycle_reattempt`'s own settled refusal, reattempt.rs).
fn next_answer(answer: Owed, done: Finish, fresh: &str) -> Owed {
    match (answer, done) {
        (Owed::Reclaimed(first), _) => Owed::Reclaimed(first),
        (_, Finish::Done | Finish::PredecessorGone) => Owed::Reclaimed(fresh.to_owned()),
        (Owed::Nothing, Finish::Settled) => Owed::Settled,
        (answer, _) => answer,
    }
}

/// The line a background finisher's end is logged with: a hand-back is only "finished" when this finisher (or another path) finished it.
fn end_message(finish: Finish) -> &'static str {
    match finish {
        Finish::Done => "was finished",
        Finish::Settled => "was already finished by another path",
        Finish::Obsolete => "is obsolete: its predecessor is gone or a later recycle superseded it; nothing was moved",
        Finish::SuccessorLive => "was not finished: its successor is alive, which is never retired",
        Finish::PredecessorGone => "is waiting for its predecessor",
    }
}

fn log_end(predecessor: &str, fresh: &str, finish: Finish) {
    tracing::info!(session = %short(predecessor), "[recycle] the hand-back of {} {}", short(fresh), end_message(finish));
}

/// The (predecessor, successor) pairs a background finisher already runs for.
#[derive(Clone, Default)]
pub(super) struct Finishers {
    running: Arc<Mutex<HashSet<(String, String)>>>,
    /// Every attempt of a background finisher that failed, over the process lifetime.
    failed: Arc<AtomicUsize>,
    /// Every attempt of a background finisher that found its predecessor not alive, over the process lifetime.
    waited: Arc<AtomicUsize>,
}

/// Holds a pair's place in the set and gives it back on every exit, a panic included.
struct Running {
    finishers: Finishers,
    pair: (String, String),
}

impl Drop for Running {
    fn drop(&mut self) {
        self.finishers.running.lock().unwrap_or_else(PoisonError::into_inner).remove(&self.pair);
    }
}

impl Finishers {
    fn claim(&self, pair: &(String, String)) -> Option<Running> {
        let inserted = self.running.lock().unwrap_or_else(PoisonError::into_inner).insert(pair.clone());
        inserted.then(|| Running { finishers: self.clone(), pair: pair.clone() })
    }

    #[cfg(test)]
    pub(super) fn running(&self) -> usize {
        self.running.lock().unwrap_or_else(PoisonError::into_inner).len()
    }

    #[cfg(test)]
    pub(super) fn failed(&self) -> usize {
        self.failed.load(Ordering::SeqCst)
    }

    #[cfg(test)]
    pub(super) fn waited(&self) -> usize {
        self.waited.load(Ordering::SeqCst)
    }
}

impl Recycler {
    /// Finishes one lineage under its lock.
    pub(crate) async fn finish_hand_back(&self, predecessor: &str, fresh: &str) -> Result<Finish, StoreError> {
        let _lineage = self.lineages.hold(predecessor).await;
        self.finish_locked(predecessor, fresh).await
    }

    /// The finish for a caller that already holds the predecessor's lineage lock. The key and both liveness reads are taken here, under that lock. The
    /// workers scope is the pair's own (`Settler::scope_of`), never the caller's.
    async fn finish_locked(&self, predecessor: &str, fresh: &str) -> Result<Finish, StoreError> {
        let events = self.store.events_for_session(predecessor.to_owned()).await?;
        if finished_for(&events, fresh) {
            return Ok(Finish::Settled);
        }
        let settler = self.settler();
        if settler.alive_now(fresh) {
            return Ok(Finish::SuccessorLive);
        }
        if self.obsolete(predecessor, fresh).await? {
            return Ok(Finish::Obsolete);
        }
        if !settler.alive_now(predecessor) {
            settler.file_successor_died(predecessor, fresh).await;
            return Ok(Finish::PredecessorGone);
        }
        Ok(match settler.reclaim(predecessor, fresh).await? {
            Reclaimed::Done => Finish::Done,
            Reclaimed::Settled => Finish::Settled,
            Reclaimed::PredecessorGone => Finish::PredecessorGone,
        })
    }

    /// Nothing can finish the pair any more: its predecessor row is gone, or a later recycle (a successor other than `fresh`) superseded it. An ARCHIVED
    /// predecessor is never obsolete: the boot's crash pass archives every manager it recovers, and a resume clears it.
    async fn obsolete(&self, predecessor: &str, fresh: &str) -> Result<bool, StoreError> {
        if self.store.session_get(predecessor.to_owned()).await?.is_none() {
            return Ok(true);
        }
        self.store.session_has_successor_other_than(predecessor.to_owned(), fresh.to_owned()).await
    }

    /// `recycle_reattempt` for a caller with no halted successor: every retired-but-unrecovered successor of its own is finished, and the first one a
    /// finish answered is answered like a reclaim (a `Settled` finish like the reattempt's settled refusal). The caller holds the lineage lock. A pair
    /// whose successor is alive is not finished and never logged or answered as such.
    /// Every owed pair is tried, so one faulting pair never hides another: the faults of all of them come back.
    pub(super) async fn finish_owed(&self, predecessor: &str) -> Result<Owed, OwedFaults> {
        let mut answer = Owed::Nothing;
        let owed = self
            .store
            .recycle_unfinished_for(predecessor.to_owned())
            .await
            .map_err(|error| OwedFaults { finished: Owed::Nothing, faults: vec![Faulted { error, fresh: None }] })?;
        let mut faults = Vec::new();
        for pair in owed {
            let done = match self.finish_locked(&pair.predecessor_id, &pair.fresh_id).await {
                Ok(done) => done,
                Err(error) => {
                    self.spawn_finisher(pair.predecessor_id, pair.fresh_id.clone());
                    faults.push(Faulted { error, fresh: Some(pair.fresh_id) });
                    continue;
                }
            };
            if !matches!(done, Finish::SuccessorLive) {
                tracing::info!(session = %short(predecessor), ?done, "[recycle] a reattempt settled the hand-back of {}", short(&pair.fresh_id));
            }
            answer = next_answer(answer, done, &pair.fresh_id);
        }
        if faults.is_empty() {
            Ok(answer)
        } else {
            Err(OwedFaults { finished: answer, faults })
        }
    }

    /// A background finisher for one pair, deduped, tracked in `settles` and ended by a daemon stop. It retries at the slow poll until the pair is finished
    /// or closed.
    pub(crate) fn spawn_finisher(&self, predecessor: String, fresh: String) {
        let pair = (predecessor, fresh);
        let Some(running) = self.finishers.claim(&pair) else { return };
        let this = self.clone();
        self.settles.spawn(async move {
            this.run_finisher(&pair.0, &pair.1).await;
            drop(running);
        });
    }

    async fn run_finisher(&self, predecessor: &str, fresh: &str) {
        let mut tries: u32 = 0;
        while !self.shutdown.is_cancelled() {
            match self.finish_hand_back(predecessor, fresh).await {
                Ok(Finish::PredecessorGone) => {
                    self.finishers.waited.fetch_add(1, Ordering::SeqCst);
                    if tries.is_multiple_of(LOG_EVERY) {
                        tracing::warn!(session = %short(predecessor), "[recycle] the hand-back of {} waits for its predecessor to be live again", short(fresh));
                    }
                }
                Ok(finish) => return log_end(predecessor, fresh, finish),
                Err(error) => {
                    if tries.is_multiple_of(LOG_EVERY) {
                        tracing::error!(%error, tries, "[recycle] finishing the hand-back of {} onto {} failed; trying again", short(fresh), short(predecessor));
                    }
                    self.finishers.failed.fetch_add(1, Ordering::SeqCst);
                }
            }
            tries = tries.saturating_add(1);
            if !sleep_or_cancel(self.timings.slow_poll, &self.shutdown).await {
                return;
            }
        }
    }

    /// Waits for the crash recovery pass to end (at once when no pass runs): a predecessor the pass has not resumed yet reads as dead, and a finisher started
    /// before it would file a false `successor-died` alert. False when the daemon stops first.
    pub(crate) async fn recovery_ended(&self, recovered: Option<CancellationToken>) -> bool {
        let Some(recovered) = recovered else { return true };
        tokio::select! {
            biased;
            () = self.shutdown.cancelled() => false,
            () = recovered.cancelled() => true,
        }
    }

    /// The boot's finish, once the crash recovery has resumed the fleet (the predecessor's liveness is read after it): a finisher for every owed pair. Each
    /// pair that was retired before this boot moves every child of the dead successor, the exited ones the crash pass counted as failed included
    /// (decision 08c81809).
    pub fn spawn_boot_finish(&self, recovered: Option<CancellationToken>) {
        let this = self.clone();
        self.settles.spawn(async move {
            let store = this.store.clone();
            this.boot_finish(recovered, async move { store.recycle_list_unfinished().await }).await;
        });
    }

    /// The body of the boot's finish, a future of its own so a test can poll it: `owed` (the list of unfinished pairs) is not touched until the recovery pass
    /// has ended.
    pub(crate) async fn boot_finish<L>(&self, recovered: Option<CancellationToken>, owed: L)
    where
        L: Future<Output = Result<Vec<loom_store::Unfinished>, StoreError>>,
    {
        if !self.recovery_ended(recovered).await {
            return;
        }
        match owed.await {
            Ok(owed) => {
                for pair in owed {
                    self.spawn_finisher(pair.predecessor_id, pair.fresh_id);
                }
            }
            Err(error) => {
                tracing::error!(%error, "[recycle] the boot could not list the hand-backs left unfinished; the next boot tries again")
            }
        }
    }
}

#[cfg(test)]
mod tests;
