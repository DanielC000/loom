//! The process's async runtime, and how long leaving it may take.
//! @decision 42cf3944 — the exit is bounded by `EXIT_BOUND`: dropping a runtime waits for its blocking jobs with no limit, so a marker write the stop abandoned must not decide when the process ends. The cut applies to EVERY blocking-pool job, not only the marker's.

use std::future::Future;
use std::io;
use std::time::Duration;

/// How long the process waits, after the daemon's future has finished, for jobs still on the blocking pool before it goes. EVERY such job still running
/// is cut off then, whatever it is (a marker write, a skill copy, a route's job), and is lost mid-way: whatever must finish has to be awaited inside the
/// daemon's future before it returns. A stop's whole wait is bounded in `stopping` plus this.
pub const EXIT_BOUND: Duration = Duration::from_secs(1);

/// A ticker's cadence from a configured number of milliseconds: `default` when the number is not positive and finite, since a zero or a NaN is no
/// cadence.
pub fn every(ms: f64, default: Duration) -> Duration {
    Duration::try_from_secs_f64(ms / 1000.0).ok().filter(|every| !every.is_zero()).unwrap_or(default)
}

/// Runs `future` to completion on a multi-thread runtime, then leaves the runtime within `bound`, cutting off every job still on its blocking pool.
pub fn run<F: Future>(future: F, bound: Duration) -> io::Result<F::Output> {
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build()?;
    let output = runtime.block_on(future);
    runtime.shutdown_timeout(bound);
    Ok(output)
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;

    #[test]
    fn a_cadence_that_is_not_positive_and_finite_is_the_default() {
        let default = Duration::from_secs(60);
        assert_eq!(every(250.0, default), Duration::from_millis(250));
        for bad in [0.0, -5.0, f64::NAN, f64::INFINITY] {
            assert_eq!(every(bad, default), default, "{bad}");
        }
    }

    #[test]
    fn the_exit_does_not_wait_for_blocking_work_longer_than_the_bound() {
        let (release, held) = std::sync::mpsc::channel::<()>();
        // The job really blocks a pool thread. A helper thread lets it go after a while, so a missing bound shows as a slow exit, not a hang.
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(8));
            drop(release);
        });
        let started = Instant::now();
        let output = run(
            async move {
                drop(tokio::task::spawn_blocking(move || held.recv()));
                7
            },
            Duration::from_millis(100),
        )
        .unwrap();
        let took = started.elapsed();
        assert_eq!(output, 7);
        assert!(took < Duration::from_secs(5), "the exit waited {took:?} for a blocking job");
    }

    #[test]
    fn the_futures_output_comes_back() {
        assert_eq!(run(async { "done" }, EXIT_BOUND).unwrap(), "done");
    }
}
