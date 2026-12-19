//! The recorder signals that reach `/ws/fleet`: a committed session write marks the session dirty for the fleet feed, and a changed Request inbox
//! is the contentless `questions` frame (TS `server.ts` 957-975).

use std::sync::Arc;
use std::time::Duration;

use loom_gateway::{FleetHub, SessionFeed};
use loom_store::Store;
use serde_json::json;

use crate::session_recorder::RecorderSignals;
use crate::start::StartCtx;

pub struct FleetSignals {
    hub: FleetHub,
    feed: SessionFeed,
}

impl FleetSignals {
    pub fn new(hub: FleetHub, feed: SessionFeed) -> Self {
        Self { hub, feed }
    }

    /// Closes every `/ws/fleet` socket (a serve that was cut short, as a second signal does, leaves them open) and ends the fleet feed, so nothing
    /// either holds keeps the store open. Called once, after the gateway has stopped serving.
    pub async fn shutdown(&self) {
        self.hub.stop();
        self.feed.shutdown().await;
    }
}

/// The last step of a shutdown: the fleet feed ends and is let go, then the store closes. The caller has already dropped every other store holder (the
/// gateway state, the start context and its sources); the close waits for all of them, so it is bounded and a holder left over is reported, not hung on.
pub async fn close_store(fleet: Arc<FleetSignals>, store: Store, bound: Duration) -> bool {
    if tokio::time::timeout(bound, fleet.shutdown()).await.is_err() {
        tracing::warn!("the fleet feed did not end within its bound; closing the store anyway");
    }
    drop(fleet);
    tokio::time::timeout(bound, store.close()).await.is_ok()
}

/// The whole end of a daemon that has stopped serving: every live session run is ended first (its files removed while the registry still answers
/// for it, and no exit row written: a shutdown's exits write none; a running session's actor holds the recorder, and with it the store), then
/// the start context is let go, then the fleet feed ends and the store closes. Each of the three waits (the sessions, the feed, the store) is
/// bounded by `bound`, so the worst case is about three times it.
/// @decision 5e4b0230 — the runs end BEFORE the start context and the registry are dropped and before `close_store`; reordering either leaves a live
/// session holding the store, or an exit that finds no registry and leaves the hook-token files on disk.
pub async fn end_sessions_then_close_store(start: Arc<StartCtx>, fleet: Arc<FleetSignals>, store: Store, bound: Duration) -> bool {
    if !start.end_sessions(bound).await {
        tracing::warn!("live sessions were still ending when the wait for them ran out");
    }
    drop(start);
    close_store(fleet, store, bound).await
}

impl RecorderSignals for FleetSignals {
    fn questions_inbox_changed(&self, _session_id: &str) {
        self.hub.broadcast(&json!({ "t": "questions" }));
    }

    fn session_changed(&self, session_id: &str) {
        self.feed.mark_dirty(session_id);
    }
}
