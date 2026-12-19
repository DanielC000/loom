//! One lock per halted predecessor. A halted lineage is settled by three actors (the watch's reclaim, a `recycle_reattempt`, a halted successor's forward
//! settle); each moves the fleet in several store jobs, so the actors of ONE lineage take this lock for their whole move and never interleave.
//! @decision bd882a5e — a multi-job transfer and a hand-back of the same lineage must never run together: the one-job store guards decide who WINS, this
//! lock keeps the loser from running while the winner is still moving things.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

#[derive(Clone, Default)]
pub struct Lineages {
    locks: Arc<Mutex<HashMap<String, Arc<AsyncMutex<()>>>>>,
}

impl Lineages {
    /// Waits for every other actor of `predecessor`'s lineage; the lineage is free again when the guard drops.
    pub async fn hold(&self, predecessor: &str) -> OwnedMutexGuard<()> {
        let lock = {
            let mut locks = self.locks.lock().unwrap_or_else(PoisonError::into_inner);
            Arc::clone(locks.entry(predecessor.to_owned()).or_default())
        };
        lock.lock_owned().await
    }

    /// How many actors hold or wait on `predecessor`'s lock right now.
    #[cfg(test)]
    pub(crate) fn actors(&self, predecessor: &str) -> usize {
        let locks = self.locks.lock().unwrap_or_else(PoisonError::into_inner);
        locks.get(predecessor).map_or(0, |lock| Arc::strong_count(lock) - 1)
    }
}

#[cfg(test)]
mod tests;
