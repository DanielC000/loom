//! The fleet hub's session delta (TS `fleet-hub.ts` `markSessionDirty` and `flushDirty`, 105-157): a session write marks its id dirty, one shared
//! timer coalesces a burst, and the flush turns each dirty id into one frame for every socket: `session:remove` for a row that is missing or
//! archived, `session:upsert` for a live one.
//!
//! `pendingMerge`, `modalHold` and `drainBlock` go out as `null`, exactly as `/api/sessions` sends them. Their owners are not ported: `pendingMerge`
//! needs the merge ops (P8-7); `modalHold` and `drainBlock` need the PTY host (P8-5).

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use loom_contract::session::SessionListItem;
use loom_store::{Store, StoreError};
use serde_json::{json, Value};
use tokio::runtime::Handle;
use tokio::task::JoinHandle;

use crate::fleet::FleetHub;

/// The reference's debounce between a session becoming dirty and its delta going out (`DIRTY_FLUSH_MS`).
pub const DIRTY_FLUSH: Duration = Duration::from_millis(200);

/// A session as `/api/sessions` and the `session:upsert` frame both send it.
pub(crate) fn session_row(item: &SessionListItem) -> serde_json::Result<Value> {
    let mut row = serde_json::to_value(item)?;
    for projection in ["pendingMerge", "modalHold", "drainBlock"] {
        row[projection] = Value::Null;
    }
    Ok(row)
}

/// The frame one dirty id resolves to. A fault on one id is that id's alone: it is logged by id and sends nothing.
fn frame_for(id: &str, read: Result<Option<SessionListItem>, StoreError>) -> Option<Value> {
    match read.map(|row| row.map(|item| session_row(&item))) {
        Ok(None) => Some(json!({ "t": "session:remove", "id": id })),
        Ok(Some(Ok(session))) => Some(json!({ "t": "session:upsert", "session": session })),
        Ok(Some(Err(_))) | Err(_) => {
            tracing::warn!(session = id, "a dirty session could not be read for the fleet feed");
            None
        }
    }
}

#[derive(Default)]
struct Pending {
    order: Vec<String>,
    seen: HashSet<String>,
    armed: bool,
    /// A flush has taken its batch and is reading it, so `shutdown` waits for it instead of cutting it off.
    flushing: bool,
    closed: bool,
    task: Option<JoinHandle<()>>,
}

struct Inner {
    hub: FleetHub,
    store: Store,
    runtime: Handle,
    interval: Duration,
    pending: Mutex<Pending>,
    #[cfg(test)]
    panic_once: std::sync::atomic::AtomicBool,
}

/// Ends one flush on every path, an unwind included: the batch marked meanwhile is armed again, and with nothing marked `armed` is released so the
/// next mark can arm. Without it a panic in the read would leave `armed` true forever and the feed silently dead. It does not look at `closed`:
/// `shutdown` empties the batch and a closed feed accepts no mark, so a closed feed has nothing to re-arm and `arm` refuses anyway.
struct EndFlush<'a>(&'a SessionFeed);

impl Drop for EndFlush<'_> {
    fn drop(&mut self) {
        let again = {
            let mut pending = self.0.pending();
            pending.flushing = false;
            pending.armed = !pending.order.is_empty();
            pending.armed
        };
        if again {
            self.0.arm();
        }
    }
}

#[derive(Clone)]
pub struct SessionFeed(Arc<Inner>);

impl SessionFeed {
    pub fn new(hub: FleetHub, store: Store, runtime: Handle) -> Self {
        Self::with_interval(hub, store, runtime, DIRTY_FLUSH)
    }

    pub fn with_interval(hub: FleetHub, store: Store, runtime: Handle, interval: Duration) -> Self {
        Self(Arc::new(Inner {
            hub,
            store,
            runtime,
            interval,
            pending: Mutex::default(),
            #[cfg(test)]
            panic_once: Default::default(),
        }))
    }

    fn pending(&self) -> MutexGuard<'_, Pending> {
        self.0.pending.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Marks a session dirty. With no socket connected this does nothing at all: no accumulation, no read and no timer. Otherwise the id joins the
    /// batch and the one shared timer is armed if it is not already, so a burst of writes, to one id or several, becomes a single flush.
    pub fn mark_dirty(&self, id: &str) {
        if self.0.hub.client_count() == 0 {
            return;
        }
        let mut pending = self.pending();
        if pending.closed {
            return;
        }
        if pending.seen.insert(id.to_owned()) {
            pending.order.push(id.to_owned());
        }
        if std::mem::replace(&mut pending.armed, true) {
            return;
        }
        drop(pending);
        self.arm();
    }

    /// The timer is spawned and its handle stored under one lock hold, and only while the feed is open, so a `shutdown` always finds the handle of any
    /// timer that exists: it can neither miss a just-spawned one nor await a stale one.
    fn arm(&self) {
        let mut pending = self.pending();
        if !pending.closed {
            let feed = self.clone();
            pending.task = Some(self.0.runtime.spawn(async move {
                tokio::time::sleep(feed.0.interval).await;
                feed.flush().await;
            }));
        }
    }

    /// One flush at a time. `armed` stays true from the mark that armed the timer until this flush has ended, so a mark during the read waits
    /// in the batch and is flushed by the re-arm in `EndFlush`, never concurrently with this read (the reference's flush is one synchronous tick, so
    /// a later flush can never deliver an older row than an earlier one).
    async fn flush(&self) {
        let ids = {
            let mut pending = self.pending();
            pending.flushing = true;
            pending.seen.clear();
            std::mem::take(&mut pending.order)
        };
        let _end = EndFlush(self);
        self.resolve(ids).await;
    }

    /// Ends the feed so the store can close. A flush that is reading is awaited, so the frames it owes are broadcast; a batch that is only waiting on
    /// the timer is dropped, which is acceptable because the caller has stopped the hub first, so every socket is already being closed and would not use it.
    /// A mark after this does nothing.
    pub async fn shutdown(&self) {
        let task = {
            let mut pending = self.pending();
            pending.closed = true;
            pending.armed = false;
            pending.seen.clear();
            pending.order.clear();
            let task = pending.task.take();
            if let Some(task) = task.as_ref().filter(|_| !pending.flushing) {
                task.abort();
            }
            task
        };
        if let Some(task) = task {
            let _ = task.await;
        }
    }

    /// Reads the batch in ONE store job and broadcasts a frame per id, in the order the ids were first marked. Nothing is awaited between a row's
    /// read result and the remove-or-upsert decision. An empty batch, or no socket left at fire time, reads nothing.
    async fn resolve(&self, ids: Vec<String>) {
        if ids.is_empty() || self.0.hub.client_count() == 0 {
            return;
        }
        #[cfg(test)]
        assert!(!self.0.panic_once.swap(false, std::sync::atomic::Ordering::SeqCst), "seeded flush panic");
        let reads = match self.0.store.session_list_items(ids).await {
            Ok(reads) => reads,
            Err(_) => return tracing::warn!("the fleet feed's session read failed, so its batch is dropped"),
        };
        for (id, read) in reads {
            if let Some(frame) = frame_for(&id, read) {
                self.0.hub.broadcast(&frame);
            }
        }
    }

    #[cfg(test)]
    fn queued(&self) -> (usize, bool) {
        let pending = self.pending();
        (pending.order.len(), pending.armed)
    }
}

#[cfg(test)]
mod tests;
