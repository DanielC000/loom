//! Where a session reads "now". Every deadline the queue holds (a human submit awaiting confirmation, a give-up hold) is an absolute epoch
//! millisecond that is compared against wall time and restored across a daemon restart, so production reads the system clock, as the reference's
//! `Date.now()` does. A paused-clock test reads the tokio clock instead, so `advance` moves it.

use std::time::{SystemTime, UNIX_EPOCH};

use tokio::time::Instant;

pub trait Clock: Send + Sync + 'static {
    fn now_ms(&self) -> u64;
}

/// Epoch milliseconds from the system clock (`Date.now()`).
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> u64 {
        SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| u64::try_from(since.as_millis()).unwrap_or(u64::MAX))
    }
}

/// Epoch milliseconds from a start value plus the tokio clock, for tests: under a paused clock only `advance` moves it.
pub struct TokioClock {
    start: Instant,
    start_epoch_ms: u64,
}

impl TokioClock {
    pub fn new(start_epoch_ms: u64) -> Self {
        Self { start: Instant::now(), start_epoch_ms }
    }
}

impl Clock for TokioClock {
    fn now_ms(&self) -> u64 {
        self.start_epoch_ms.saturating_add(u64::try_from(self.start.elapsed().as_millis()).unwrap_or(u64::MAX))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_system_clock_reads_wall_time_in_epoch_milliseconds() {
        let wall = |at: SystemTime| u64::try_from(at.duration_since(UNIX_EPOCH).unwrap().as_millis()).unwrap();
        let before = wall(SystemTime::now());
        let read = SystemClock.now_ms();
        let after = wall(SystemTime::now());
        assert!(before <= read && read <= after, "{before} <= {read} <= {after}");
        assert!(read > 1_700_000_000_000, "an epoch value, not an uptime: {read}");
    }

    #[tokio::test(start_paused = true)]
    async fn the_tokio_clock_moves_only_when_the_paused_clock_advances() {
        let clock = TokioClock::new(5_000);
        assert_eq!(clock.now_ms(), 5_000);
        tokio::time::advance(std::time::Duration::from_millis(250)).await;
        assert_eq!(clock.now_ms(), 5_250);
    }
}
