//! The actor reports each turn edge to its recorder, in its own order and only while a turn can exist (`@decision b96529d1`).

use std::sync::{Arc, Mutex};
use std::time::Duration;

use loom_pty::fake::fake_child;

use crate::{
    ExitRecord, HookKind, Kind, Queued, RecordFuture, SessionConfig, SessionHandle, SessionRecorder, SessionRegistry, SpawnFailureInfo,
    TokioClock,
};

#[derive(Default)]
struct Edges(Mutex<Vec<(String, bool)>>);

impl Edges {
    fn all(&self) -> Vec<(String, bool)> {
        self.0.lock().unwrap().clone()
    }
}

impl SessionRecorder for Edges {
    fn record_exit(&self, _session_id: &str, _exit: ExitRecord) -> RecordFuture {
        Box::pin(async { Ok(()) })
    }

    fn record_exit_failed(self: Arc<Self>, session_id: &str, exit: ExitRecord, _info: SpawnFailureInfo) -> RecordFuture {
        self.record_exit(session_id, exit)
    }

    fn record_busy(&self, session_id: &str, busy: bool) {
        self.0.lock().unwrap().push((session_id.to_owned(), busy));
    }
}

fn registry() -> (SessionRegistry, Arc<Edges>) {
    let edges = Arc::new(Edges::default());
    (SessionRegistry::with_clock(edges.clone(), Arc::new(TokioClock::new(9_000_000))), edges)
}

fn message(text: &str) -> Queued {
    Queued::new(text, Kind::Agent).from_sender("w")
}

async fn applied(handle: &SessionHandle, kind: HookKind) {
    let ticket = handle.deliver_hook(kind).unwrap().ticket;
    handle.hooks_applied_through(ticket, Duration::from_secs(60)).await;
}

#[tokio::test(start_paused = true)]
async fn a_delivery_and_a_stop_report_the_rising_and_the_falling_edge_in_that_order() {
    let (registry, edges) = registry();
    let handle = registry.adopt("s1", fake_child().0, SessionConfig::default()).unwrap();
    handle.mark_ready().await.unwrap();
    assert!(edges.all().is_empty(), "a ready session that has not been given a turn has reported no edge");
    handle.enqueue(message("go"), false).await.unwrap();
    assert_eq!(edges.all(), [("s1".to_owned(), true)]);
    applied(&handle, HookKind::Stop).await;
    assert_eq!(edges.all(), [("s1".to_owned(), true), ("s1".to_owned(), false)]);
}

#[tokio::test(start_paused = true)]
async fn a_stop_before_the_session_is_ready_reports_no_edge() {
    let (registry, edges) = registry();
    let handle = registry.adopt("s1", fake_child().0, SessionConfig::default()).unwrap();
    applied(&handle, HookKind::Stop).await;
    assert!(edges.all().is_empty(), "a booting session has no turn to end, so there is nothing to persist");
}
