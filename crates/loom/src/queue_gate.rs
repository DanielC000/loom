//! The exclusion between a nudge's enqueue-and-record and a recycle's carry of the same queue. TS gets it for free (one synchronous tick); here both
//! halves await, so a nudge that queued its entry and was about to write its record could straddle the carry's flush and read: its entry carried
//! while its record is written after the read, or its record re-minted to the successor while its entry stayed on the predecessor, delivering twice (cards 1a3ce834 obligations 4 and 6, 8d661ee4).
//! The producers share the gate and never wait for each other; the carry takes it alone.
//! @decision 8d661ee4 — one process-wide gate, not one per session: a carry is short and rare, a lock map would need cleaning, and nothing a producer
//! or a carry does while holding it waits for the other, so it cannot deadlock.

use tokio::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};

static GATE: RwLock<()> = RwLock::const_new(());

/// Held by a producer from before it queues its entry until its record is written.
pub async fn producer() -> RwLockReadGuard<'static, ()> {
    GATE.read().await
}

/// Held by a carry from before it reads the records until its re-mints are done.
pub async fn carry() -> RwLockWriteGuard<'static, ()> {
    GATE.write().await
}
