use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use super::*;

const TIMINGS: Timings = Timings {
    flush_delay: Duration::from_millis(100),
    poll: Duration::from_millis(10),
    slow_poll: Duration::from_millis(50),
    timeout: Duration::from_millis(200),
};

/// A world that answers from a script and records what the loop did to it, in order.
struct Script {
    log: Mutex<Vec<&'static str>>,
    /// `ready` answers true from this call number on (1-based); `usize::MAX` never.
    ready_from: usize,
    /// `alive(fresh)` answers false from this call number on.
    dead_from: usize,
    ready_calls: AtomicUsize,
    alive_calls: AtomicUsize,
    /// `recover` answers that the hand-back failed.
    hand_back_fails: bool,
}

impl Script {
    fn new(ready_from: usize, dead_from: usize) -> Self {
        Self {
            log: Mutex::default(),
            ready_from,
            dead_from,
            ready_calls: AtomicUsize::new(0),
            alive_calls: AtomicUsize::new(0),
            hand_back_fails: false,
        }
    }

    fn note(&self, what: &'static str) {
        self.log.lock().unwrap().push(what);
    }

    fn log(&self) -> Vec<&'static str> {
        self.log.lock().unwrap().clone()
    }
}

impl Fleet for Script {
    async fn ready(&self, _: &str) -> bool {
        self.ready_calls.fetch_add(1, Ordering::SeqCst) + 1 >= self.ready_from
    }

    fn alive(&self, _: &str) -> bool {
        self.alive_calls.fetch_add(1, Ordering::SeqCst) + 1 < self.dead_from
    }

    async fn stop_predecessor(&self, _: &str) {
        self.note("stop");
    }

    async fn close_alert(&self, _: &str, _: &str) {
        self.note("close_alert");
    }

    async fn recover(&self, _: &str, _: &str) -> bool {
        self.note("recover");
        !self.hand_back_fails
    }

    async fn raise_alert(&self, _: &str, _: &str) {
        self.note("alert");
    }

    async fn clear_marker(&self, _: &str) {
        self.note("clear");
    }
}

async fn run(script: &Script) -> Settled {
    settle(script, &TIMINGS, "old", "fresh", &CancellationToken::new()).await
}

#[tokio::test(start_paused = true)]
async fn a_ready_successor_stops_the_predecessor_and_the_marker_is_cleared_last() {
    let script = Script::new(3, usize::MAX);
    assert_eq!(run(&script).await, Settled::SuccessorReady);
    assert_eq!(script.log(), ["stop", "close_alert", "clear"]);
}

#[tokio::test(start_paused = true)]
async fn nothing_is_decided_before_the_flush_floor_has_passed() {
    let script = Script::new(1, usize::MAX);
    let start = tokio::time::Instant::now();
    run(&script).await;
    assert!(tokio::time::Instant::now() - start >= TIMINGS.flush_delay, "even an already-ready successor waits out the flush floor");
}

#[tokio::test(start_paused = true)]
async fn a_dead_successor_hands_the_fleet_back_and_the_marker_is_cleared_after() {
    let script = Script::new(usize::MAX, 2);
    assert_eq!(run(&script).await, Settled::SuccessorDied);
    assert_eq!(script.log(), ["recover", "clear"]);
}

/// Decision b9cb561b: the loop never clears the marker of a hand-back that failed (the claim clears it in the retiring transaction), and says so.
#[tokio::test(start_paused = true)]
async fn a_failed_hand_back_leaves_the_marker_and_is_reported() {
    let script = Script { hand_back_fails: true, ..Script::new(usize::MAX, 2) };
    assert_eq!(run(&script).await, Settled::HandBackFailed);
    assert_eq!(script.log(), ["recover"], "no clear after a failed recover");
}

#[tokio::test(start_paused = true)]
async fn ready_is_checked_before_alive_so_a_ready_then_dead_successor_still_retires_the_predecessor() {
    let script = Script::new(1, 1);
    assert_eq!(run(&script).await, Settled::SuccessorReady);
    assert_eq!(script.log(), ["stop", "close_alert", "clear"]);
    assert_eq!(script.alive_calls.load(Ordering::SeqCst), 0, "the alive read is never reached");
}

#[tokio::test(start_paused = true)]
async fn the_timeout_raises_the_alert_once_and_the_loop_keeps_watching_until_the_successor_is_ready() {
    // 100 ms floor + 200 ms bound at a 10 ms poll is ~20 ticks before the alert; ready only arrives after ~60 more reads.
    let script = Script::new(80, usize::MAX);
    assert_eq!(run(&script).await, Settled::SuccessorReady);
    assert_eq!(script.log(), ["alert", "stop", "close_alert", "clear"], "one alert, then the late ready is still caught");
}

/// The completion nudge says only what moved: the live text is the reference's, the boot's names live, parked and exited separately and never claims workers
/// that did not move.
#[test]
fn the_completion_nudge_names_the_workers_that_moved_and_only_those() {
    let head = format!(
        "[loom:recycle-failed] your successor {} died before becoming ready — your recycle did not take effect; ",
        short("12345678-abcd")
    );
    let tail = "wakes/questions/cap-queue/pending are back on you — re-read worker_list to continue.";
    let moved = |live, parked, exited| MovedWorkers { live, parked, exited };
    let text = |scope, moved| hand_back_text("12345678-abcd", scope, &moved, None);
    let reopened = hand_back_text("12345678-abcd", Workers::Live, &moved(0, 0, 0), Some("abcdefgh-1234"));
    assert_eq!(
        reopened,
        format!(
            "[loom:recycle-failed] your earlier successor {} (it died before becoming ready) is back on you because its replacement {} was lost too — your recycle did not take effect; your workers/{tail}",
            short("12345678-abcd"),
            short("abcdefgh-1234")
        ),
        "a reopened pair never presents the earlier successor's death as fresh news"
    );
    assert_eq!(text(Workers::Live, moved(0, 0, 0)), format!("{head}your workers/{tail}"));
    assert_eq!(text(Workers::Boot, moved(0, 0, 0)), format!("{head}no workers were moved by this run; your {tail}"));
    assert_eq!(text(Workers::Boot, moved(2, 0, 0)), format!("{head}workers moved back to you: 2 live, 0 exited; your {tail}"));
    assert_eq!(
        text(Workers::Boot, moved(1, 0, 1)),
        format!("{head}workers moved back to you: 1 live, 1 exited (the exited ones need re-dispatch); your {tail}")
    );
    assert_eq!(
        text(Workers::Boot, moved(0, 2, 0)),
        format!("{head}workers moved back to you: 0 live, 2 parked, 0 exited; your {tail}"),
        "a parked worker is never counted as exited"
    );
    assert_eq!(
        text(Workers::Boot, moved(1, 1, 1)),
        format!("{head}workers moved back to you: 1 live, 1 parked, 1 exited (the exited ones need re-dispatch); your {tail}")
    );
}

#[tokio::test(start_paused = true)]
async fn a_daemon_stop_decides_nothing_and_leaves_the_marker() {
    let script = Script::new(usize::MAX, usize::MAX);
    let cancel = CancellationToken::new();
    let stopping = cancel.clone();
    let outcome = tokio::join!(settle(&script, &TIMINGS, "old", "fresh", &cancel), async move {
        tokio::time::sleep(Duration::from_millis(130)).await;
        stopping.cancel();
    });
    assert_eq!(outcome.0, Settled::Cancelled);
    assert!(!script.log().contains(&"clear"), "{:?}", script.log());
    assert!(!script.log().contains(&"stop"), "{:?}", script.log());
}
