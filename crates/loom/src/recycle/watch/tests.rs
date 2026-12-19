use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use loom_contract::event::OrchestrationEvent;
use loom_store::RESOLVED_KIND;

use super::*;

const TIMINGS: Timings = Timings {
    flush_delay: Duration::ZERO,
    poll: Duration::from_millis(10),
    slow_poll: Duration::from_millis(50),
    timeout: Duration::from_millis(200),
};

/// A world that answers from a script and records what the loop did to it, in order.
struct Script {
    log: Mutex<Vec<String>>,
    /// `alive(fresh)` answers false from this call number on (1-based); `usize::MAX` never.
    dead_from: usize,
    /// `resolved` answers true from this call number on.
    resolved_from: usize,
    ready: bool,
    /// What a down successor is, per call number from the first dead one; the last answer repeats.
    down: Vec<Down>,
    alive_calls: AtomicUsize,
    resolved_calls: AtomicUsize,
    down_calls: AtomicUsize,
    /// The first this many reclaims fail midway.
    reclaim_fails: usize,
    reclaim_calls: AtomicUsize,
}

impl Script {
    fn new(dead_from: usize, down: Vec<Down>) -> Self {
        Self {
            log: Mutex::default(),
            dead_from,
            resolved_from: usize::MAX,
            ready: false,
            down,
            alive_calls: AtomicUsize::new(0),
            resolved_calls: AtomicUsize::new(0),
            down_calls: AtomicUsize::new(0),
            reclaim_fails: 0,
            reclaim_calls: AtomicUsize::new(0),
        }
    }

    fn note(&self, what: impl Into<String>) {
        self.log.lock().unwrap().push(what.into());
    }

    fn log(&self) -> Vec<String> {
        self.log.lock().unwrap().clone()
    }
}

impl Halted for Script {
    async fn resolved(&self, _: &str, _: &str) -> bool {
        self.resolved_calls.fetch_add(1, Ordering::SeqCst) + 1 >= self.resolved_from
    }

    fn alive(&self, _: &str) -> bool {
        self.alive_calls.fetch_add(1, Ordering::SeqCst) + 1 < self.dead_from
    }

    async fn ready(&self, _: &str) -> bool {
        self.ready
    }

    async fn down(&self, _: &str) -> Down {
        let n = self.down_calls.fetch_add(1, Ordering::SeqCst);
        self.down[n.min(self.down.len() - 1)]
    }

    async fn reclaim(&self, _: &str, _: &str) -> bool {
        self.note("reclaim");
        self.reclaim_calls.fetch_add(1, Ordering::SeqCst) >= self.reclaim_fails
    }

    async fn close_alert(&self, _: &str, _: &str) {
        self.note("close_alert");
    }

    async fn raise_alert(&self, _: &str, _: &str, waiting: bool) {
        self.note(format!("alert waiting={waiting}"));
    }
}

async fn run(script: &Script) -> Watched {
    watch(script, &TIMINGS, "old", "fresh", &CancellationToken::new()).await
}

fn marker(successor: &str) -> OrchestrationEvent {
    OrchestrationEvent {
        id: "e".into(),
        ts: "2026-01-01T00:00:00.000Z".into(),
        manager_session_id: successor.into(),
        worker_session_id: Some("old".into()),
        task_id: None,
        kind: RESOLVED_KIND.into(),
        detail: Some(json!({ "successorId": successor })),
    }
}

#[test]
fn only_a_marker_naming_this_successor_ends_the_watch() {
    assert!(resolved_for(&[marker("fresh")], "fresh"));
    assert!(!resolved_for(&[marker("other")], "fresh"), "another lineage's marker is not this one's (decision b59d11f6)");
    assert!(!resolved_for(&[], "fresh"));
}

#[tokio::test(start_paused = true)]
async fn a_dead_successor_with_nothing_to_keep_is_reclaimed_at_once() {
    let script = Script::new(2, vec![Down::Reclaim]);
    assert_eq!(run(&script).await, Watched::Reclaimed);
    assert_eq!(script.log(), ["reclaim"]);
}

#[tokio::test(start_paused = true)]
async fn a_reclaim_that_fails_midway_is_tried_again_on_the_next_tick() {
    let mut script = Script::new(1, vec![Down::Reclaim]);
    script.reclaim_fails = 2;
    assert_eq!(run(&script).await, Watched::Reclaimed);
    assert_eq!(script.log(), ["reclaim", "reclaim", "reclaim"], "two failed hand-backs, then the one that completed it");
}

#[tokio::test(start_paused = true)]
async fn a_dead_successor_that_will_be_resumed_is_waited_for_then_alerted_once_and_never_reclaimed() {
    let script = Script::new(1, vec![Down::Waiting]);
    let outcome = tokio::time::timeout(Duration::from_secs(5), run(&script)).await;
    assert!(outcome.is_err(), "the watch keeps waiting while a resume is expected");
    assert_eq!(script.log(), ["alert waiting=true"], "one alert only, and no reclaim");
}

#[tokio::test(start_paused = true)]
async fn a_waiting_successor_that_stops_being_expected_is_reclaimed_on_a_later_tick() {
    let script = Script::new(1, vec![Down::Waiting, Down::Waiting, Down::Reclaim]);
    assert_eq!(run(&script).await, Watched::Reclaimed);
    assert_eq!(script.log(), ["reclaim"]);
}

#[tokio::test(start_paused = true)]
async fn an_unreadable_successor_decides_nothing() {
    let script = Script::new(1, vec![Down::Unknown, Down::Unknown, Down::Reclaim]);
    assert_eq!(run(&script).await, Watched::Reclaimed);
    assert_eq!(script.down_calls.load(Ordering::SeqCst), 3, "each tick asked again instead of deciding");
}

#[tokio::test(start_paused = true)]
async fn a_resolved_lineage_ends_the_watch_even_when_the_successor_is_dead() {
    let mut script = Script::new(1, vec![Down::Reclaim]);
    script.resolved_from = 1;
    assert_eq!(run(&script).await, Watched::Standdown);
    assert!(script.log().is_empty(), "nothing is reclaimed once a reattempt resolved it");
    assert_eq!(script.down_calls.load(Ordering::SeqCst), 0, "the stand-down is checked before the successor is read");
}

#[tokio::test(start_paused = true)]
async fn a_resolution_that_lands_mid_watch_ends_it_on_the_next_tick() {
    let mut script = Script::new(usize::MAX, vec![Down::Reclaim]);
    script.resolved_from = 4;
    assert_eq!(run(&script).await, Watched::Standdown);
    assert!(script.log().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_ready_successor_closes_the_alert_and_nothing_else_is_done() {
    let mut script = Script::new(usize::MAX, vec![Down::Reclaim]);
    script.ready = true;
    assert_eq!(run(&script).await, Watched::SuccessorReady);
    assert_eq!(script.log(), ["close_alert"], "no stop of the predecessor and no reclaim: only the alert's counterpart");
}

#[tokio::test(start_paused = true)]
async fn a_successor_that_is_neither_ready_nor_dead_is_alerted_once_at_the_bound() {
    let script = Script::new(usize::MAX, vec![Down::Reclaim]);
    let outcome = tokio::time::timeout(Duration::from_secs(5), run(&script)).await;
    assert!(outcome.is_err());
    assert_eq!(script.log(), ["alert waiting=false"]);
}

#[tokio::test(start_paused = true)]
async fn the_slow_poll_after_the_alert_is_a_bounded_interval_not_a_spin() {
    let script = Script::new(usize::MAX, vec![Down::Reclaim]);
    let _ = tokio::time::timeout(Duration::from_secs(10), run(&script)).await;
    let polls = script.alive_calls.load(Ordering::SeqCst);
    let bound = 200 / 10 + 1 + (10_000 - 200) / 50 + 2;
    assert!((20..=bound).contains(&polls), "{polls} polls in 10s: the pre-alert poll is 10ms for 200ms, then 50ms");
}

#[tokio::test(start_paused = true)]
async fn a_daemon_stop_ends_a_watching_task() {
    let script = Script::new(usize::MAX, vec![Down::Reclaim]);
    let cancel = CancellationToken::new();
    let task = watch(&script, &TIMINGS, "old", "fresh", &cancel);
    let stop = async {
        tokio::time::sleep(Duration::from_millis(500)).await;
        cancel.cancel();
    };
    let (outcome, ()) = tokio::join!(task, stop);
    assert_eq!(outcome, Watched::Cancelled);
    assert!(script.log().iter().all(|entry| entry.starts_with("alert")), "a stop decides nothing: at most the alert already due");
}
