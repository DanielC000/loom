//! The one way a runtime write under the home runs: a blocking job that holds a share of the home claim and asserts the boot's pin before it writes.
//! @decision a2a7ad2a — the share moves INTO the blocking closure, never into the future that awaits it: a job that outlives its caller (a timeout
//! abandoned it, the caller was dropped) still holds the claim until it returns, and the assertion is the closure's first statement. A job that panics
//! is logged and fails closed (`HomeJobError::Panicked`); the panic is never resumed into the caller's task.

use std::sync::Arc;

use crate::{GuardRefused, HomeAssert};

/// Why a home job did not return a value.
#[derive(Debug)]
pub enum HomeJobError {
    /// The home guard refused the write: the job never ran, or stopped at its own assertion.
    Refused(GuardRefused),
    /// The job panicked. Logged by `run_in_home`; the claim was released when the panic unwound.
    Panicked,
    /// The blocking task was cancelled before it finished (the runtime shut down). Not a refusal: nothing says the home moved.
    Cancelled,
}

impl std::fmt::Display for HomeJobError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(refused) => refused.fmt(f),
            Self::Panicked => f.write_str("the job panicked"),
            Self::Cancelled => f.write_str("the job was cancelled before it finished"),
        }
    }
}

impl std::error::Error for HomeJobError {}

/// Runs `job` on the blocking pool, holding a share of the home claim until it returns, after asserting the home pin as its first statement. A refusal
/// is returned and `job` never runs. `job` gets the guard back (an owned handle, so closures built on it are `'static`) for the assertions of its own (`assert_opened` after it opens a file). A panic is
/// logged and answers `Panicked`, a cancelled task `Cancelled`; neither is ever a `Refused`.
#[allow(clippy::disallowed_methods, reason = "the assertion is the first statement of the job's own spawn_blocking")]
pub async fn run_in_home<T: Send + 'static>(
    home: Arc<dyn HomeAssert>,
    stage: &'static str,
    job: impl FnOnce(Arc<dyn HomeAssert>) -> T + Send + 'static,
) -> Result<T, HomeJobError> {
    let share = home.claim();
    let run = move || {
        let _share = share;
        home.assert(stage).map_err(HomeJobError::Refused)?;
        Ok(job(home))
    };
    match tokio::task::spawn_blocking(run).await {
        Ok(done) => done,
        Err(ended) => Err(failure_of(stage, &ended)),
    }
}

fn failure_of(stage: &'static str, ended: &tokio::task::JoinError) -> HomeJobError {
    if ended.is_panic() {
        tracing::error!(stage, "[home-job] the job panicked; failing closed");
        HomeJobError::Panicked
    } else {
        HomeJobError::Cancelled
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    use super::*;
    use crate::testing::{TempDir, TestHome};
    use crate::{HomeLock, StoreError};

    async fn home_holding(dir: &TempDir, refuse_at: Option<&'static str>) -> Arc<TestHome> {
        TestHome::new(Some(HomeLock::acquire(&dir.0).await.unwrap()), refuse_at)
    }

    #[tokio::test]
    async fn a_refused_assertion_returns_the_refusal_and_the_job_never_runs() {
        let dir = TempDir::new("home-job-refused");
        let home = home_holding(&dir, Some("the test write")).await;
        let ran = Arc::new(AtomicBool::new(false));
        let seen = ran.clone();
        let verdict = run_in_home(home, "the test write", move |_| seen.store(true, Ordering::SeqCst)).await;
        assert_eq!(verdict.map_err(|refused| refused.to_string()), Err("refused at the test write".to_owned()));
        assert!(!ran.load(Ordering::SeqCst), "the job ran after a refusal");
    }

    #[tokio::test]
    async fn an_asserted_job_runs_and_returns_its_value() {
        let dir = TempDir::new("home-job-runs");
        let home = home_holding(&dir, None).await;
        assert_eq!(run_in_home(home, "the test write", |_| 7).await.unwrap(), 7);
    }

    #[tokio::test]
    async fn a_panicking_job_fails_closed_and_releases_the_claim() {
        let dir = TempDir::new("home-job-panic");
        let home = home_holding(&dir, None).await;
        let verdict = run_in_home(home.clone(), "the test write", |_| -> () { panic!("a job that panics") }).await;
        assert!(matches!(verdict, Err(HomeJobError::Panicked)), "{verdict:?}");
        home.lock.lock().unwrap().take();
        drop(home);
        HomeLock::acquire_once_released(&dir.0, Duration::from_secs(30)).await.expect("the claim stayed held after the job panicked");
    }

    /// A task that was aborted before it finished is a cancel, never a refusal of the home.
    #[tokio::test]
    async fn a_cancelled_task_is_its_own_error_and_never_a_refusal() {
        let task = tokio::spawn(std::future::pending::<()>());
        task.abort();
        let ended = task.await.unwrap_err();
        assert!(matches!(failure_of("the test write", &ended), HomeJobError::Cancelled));
    }

    /// The claim is the job's own share: with every other share dropped, the home stays locked while the job runs and is free once it returns.
    #[tokio::test]
    async fn the_job_holds_the_home_claim_until_it_returns() {
        let dir = TempDir::new("home-job-share");
        let home = home_holding(&dir, None).await;
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let job = tokio::spawn(run_in_home(home.clone(), "the test write", move |_| {
            started_tx.send(()).unwrap();
            release_rx.recv().unwrap();
        }));
        started_rx.await.unwrap();
        home.lock.lock().unwrap().take();
        drop(home);
        assert!(matches!(HomeLock::acquire(&dir.0).await, Err(StoreError::HomeLocked(_))), "the job's share did not hold the claim");
        release_tx.send(()).unwrap();
        job.await.unwrap().unwrap();
        HomeLock::acquire_once_released(&dir.0, Duration::from_secs(30)).await.expect("the claim stayed held after the job returned");
    }
}
