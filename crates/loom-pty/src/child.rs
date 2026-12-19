use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::Sender;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::{mpsc, oneshot};

use crate::error::PtyError;
use crate::spec::{ExitInfo, KillMode, StopReport, StopTimings};

const EXIT_WAIT: Duration = Duration::from_secs(5);
const SETTLE_WAIT: Duration = Duration::from_secs(5);
const POLL: Duration = Duration::from_millis(20);
const CTRL_C: &[u8] = b"\x03";

/// What a backend must provide to hold and take down a session's whole tree.
pub(crate) trait Containment: Send + Sync {
    fn root_pid(&self) -> u32;
    /// Blocks until the root has exited. The root's pid stays reserved until the containment is dropped.
    fn wait_root(&self) -> ExitInfo;
    /// Every process the session holds except the root; an error means the OS could not say, which is never "none".
    fn members(&self) -> Result<Vec<u32>, PtyError>;
    /// Kills every member (the job, or the process group). Safe to repeat.
    fn terminate_tree(&self);
    /// Which mechanism holds this session, for logs and tests.
    fn describe(&self) -> &'static str;
}

/// State the waiter thread and the `ProcessTree` share.
pub(crate) struct Shared {
    containment: Box<dyn Containment>,
    alive: AtomicBool,
    /// Set before the stop itself kills anything, so the root's exit is then not mistaken for a natural one.
    stopping: AtomicBool,
    left_at_exit: AtomicUsize,
}

impl Shared {
    pub(crate) fn new(containment: Box<dyn Containment>) -> Self {
        Shared { containment, alive: AtomicBool::new(true), stopping: AtomicBool::new(false), left_at_exit: AtomicUsize::new(0) }
    }

    /// Waits for the root, then takes down whatever it left behind: the session owns its whole tree, not just its root.
    pub(crate) fn wait_and_teardown(&self) -> ExitInfo {
        let info = self.containment.wait_root();
        self.alive.store(false, Ordering::SeqCst);
        if !self.stopping.load(Ordering::SeqCst) {
            if let Ok(left) = self.containment.members() {
                self.left_at_exit.store(left.len(), Ordering::SeqCst);
                if !left.is_empty() {
                    tracing::info!(
                        root = self.containment.root_pid(),
                        left = left.len(),
                        "root exited with members left; taking them down"
                    );
                }
            }
        }
        self.containment.terminate_tree();
        info
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    #[cfg(feature = "test-support")]
    pub(crate) fn mark_exited(&self) {
        self.alive.store(false, Ordering::SeqCst);
    }

    fn kill_tree(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        self.containment.terminate_tree();
    }
}

/// Ordered input to the session; sending never blocks the caller.
#[derive(Clone)]
pub struct PtyWriter {
    tx: Sender<Vec<u8>>,
}

impl PtyWriter {
    pub(crate) fn new(tx: Sender<Vec<u8>>) -> Self {
        PtyWriter { tx }
    }

    pub fn write(&self, bytes: impl Into<Vec<u8>>) -> Result<(), PtyError> {
        self.tx.send(bytes.into()).map_err(|_| PtyError::InputClosed)
    }
}

pub struct PtyChild {
    pub output: mpsc::Receiver<Vec<u8>>,
    pub input: PtyWriter,
    pub exit: oneshot::Receiver<ExitInfo>,
    pub tree: ProcessTree,
}

/// The session's containment and its blocking stop path. Holding it holds the zombie root (POSIX) and the job,
/// pseudoconsole and process handle (Windows), so the owner must drop it once the session has exited; the TS host kept
/// its `Live` entries forever and the Rust session layer must not. `kill` blocks, and so can the drop that closes the last handle
/// (on Windows, closing the pseudoconsole waits for its output to drain): run both on a blocking thread.
pub struct ProcessTree {
    shared: Arc<Shared>,
    input: PtyWriter,
    timings: StopTimings,
}

impl ProcessTree {
    pub(crate) fn new(shared: Arc<Shared>, input: PtyWriter, timings: StopTimings) -> Self {
        ProcessTree { shared, input, timings }
    }

    pub fn root_pid(&self) -> u32 {
        self.shared.containment.root_pid()
    }

    pub fn containment(&self) -> &'static str {
        self.shared.containment.describe()
    }

    pub fn is_alive(&self) -> bool {
        self.shared.is_alive()
    }

    /// The session's processes other than the root.
    pub fn members(&self) -> Result<Vec<u32>, PtyError> {
        self.shared.containment.members()
    }

    #[allow(clippy::disallowed_methods, reason = "the stop path is blocking by design; callers run it on a blocking thread")]
    pub fn kill(&self, mode: KillMode) -> StopReport {
        let started = Instant::now();
        let before = self.members().map_or(0, |m| m.len());
        let escalated = match mode {
            KillMode::Hard => {
                self.shared.kill_tree();
                false
            }
            KillMode::Graceful => !self.ctrl_c_until_exit(started),
        };
        if escalated {
            self.shared.kill_tree();
        }
        self.report(started, escalated, before)
    }

    /// Sends the Ctrl-C schedule and returns whether the root exited before the kill deadline.
    fn ctrl_c_until_exit(&self, started: Instant) -> bool {
        for at in self.timings.ctrl_c_schedule() {
            if wait_until((started + at).saturating_duration_since(Instant::now()), || !self.is_alive()) {
                return true;
            }
            let _ = self.input.write(CTRL_C);
        }
        wait_until((started + self.timings.kill_after).saturating_duration_since(Instant::now()), || !self.is_alive())
    }

    /// Waits for the root, takes anything still held, and counts what is left from the containment's own member list.
    fn report(&self, started: Instant, escalated: bool, descendants_before: usize) -> StopReport {
        let exited = wait_until(EXIT_WAIT, || !self.is_alive());
        let exit_ms = started.elapsed().as_millis();
        self.shared.containment.terminate_tree();
        wait_until(SETTLE_WAIT, || self.members().is_ok_and(|m| m.is_empty()));
        StopReport {
            exited,
            escalated,
            exit_ms,
            descendants_before,
            reaped: self.shared.left_at_exit.load(Ordering::SeqCst),
            survivors: self.members().ok().map(|m| m.len()),
        }
    }
}

impl Drop for ProcessTree {
    fn drop(&mut self) {
        if self.is_alive() {
            self.shared.kill_tree();
        }
    }
}

#[allow(clippy::disallowed_methods, reason = "polls on the blocking stop path, never on a runtime thread")]
pub(crate) fn wait_until(timeout: Duration, mut pred: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if pred() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(POLL);
    }
}
