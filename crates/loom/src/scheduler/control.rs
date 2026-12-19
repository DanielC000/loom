//! What a stop needs to know of a running pass: whether it is inside a window it must not be aborted in, and the pass that ends when it is not.
//! A window covers writes only: a schedule's claim, its start and its event, or one write that is two statements (a deferral and its event). Every read a
//! pass makes is outside any window, so a stop can end it there. A stop closes the runner to new windows once its bound has lapsed (or a further signal
//! arrives), aborts the pass at the first moment no window is open, and is told each time one closes. The pass reads the stop (its token) at the top of
//! each schedule and in `Scheduler::open`, which every window goes through, so a stopped pass opens no window and ends by itself at its next iteration.
//! @decision 5a6b882f — a pass is aborted only OUTSIDE a window, under the same lock that opens it, so a claimed slot always reaches its event.

use std::future::Future;
use std::sync::{Mutex, MutexGuard, PoisonError};

use tokio::sync::Notify;
use tokio::task::{AbortHandle, JoinHandle};

/// How far the schedule being handled has got.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    /// Its slot is being claimed: the claim may or may not have landed.
    Claim,
    /// Its slot is claimed and its session is being started; the event follows.
    Start,
    /// A state change and its record are being written.
    Write,
}

/// The schedule a pass is handling, and how far it has got.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Claimed {
    pub schedule_id: String,
    pub agent_id: String,
    pub step: Step,
}

impl Claimed {
    /// What the pass is doing, for the log of a stop that waits for it or abandons it. Only a `Start` has a claimed slot.
    pub fn doing(&self) -> String {
        let what = match self.step {
            Step::Claim => "the claim of the slot of",
            Step::Start => "the start, with its slot claimed, of",
            Step::Write => "the write of the state of",
        };
        format!("{what} schedule {} (agent {})", self.schedule_id, self.agent_id)
    }
}

#[derive(Default)]
struct State {
    window: Option<Claimed>,
    closed: bool,
    pass: Option<AbortHandle>,
}

#[derive(Default)]
pub(super) struct Control {
    state: Mutex<State>,
    /// A permit is stored for each window that closed, so a stop that was not waiting yet is not missed.
    window_closed: Notify,
}

/// Open while one write is in flight. Dropping it (a panic included) closes it.
pub(super) struct Window<'a>(&'a Control);

impl Window<'_> {
    pub(super) fn advance(&self, step: Step) {
        if let Some(window) = &mut self.0.state().window {
            window.step = step;
        }
    }
}

impl Drop for Window<'_> {
    fn drop(&mut self) {
        self.0.state().window = None;
        self.0.window_closed.notify_one();
    }
}

impl Control {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Resolves once a window has closed since the last wait.
    pub(super) async fn window_closed(&self) {
        self.window_closed.notified().await;
    }

    /// Opens a window for `claimed`, or refuses once the runner has been closed by a stop.
    pub(super) fn enter(&self, claimed: Claimed) -> Option<Window<'_>> {
        let mut state = self.state();
        if state.closed {
            return None;
        }
        state.window = Some(claimed);
        Some(Window(self))
    }

    /// Spawns `pass` and tracks it, or refuses once the runner has been closed: a pass is tracked from its spawn, so a stop sees every pass there is.
    pub(super) fn spawn_pass<F>(&self, pass: F) -> Option<JoinHandle<F::Output>>
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        let mut state = self.state();
        if state.closed {
            return None;
        }
        let pass = tokio::spawn(pass);
        state.pass = Some(pass.abort_handle());
        Some(pass)
    }

    /// Closes the runner to new windows and passes, always, and aborts the pass, but only while no window is open. `Ok` says whether a pass was tracked:
    /// the runner then ends by itself once that pass has been released, and must be waited for, not aborted. `Err` names the window that is open: that
    /// pass is left running, can open no further window, and a later call aborts it once the window has closed.
    pub(super) fn close(&self) -> Result<bool, Claimed> {
        let mut state = self.state();
        state.closed = true;
        if let Some(claimed) = &state.window {
            return Err(claimed.clone());
        }
        let pass = state.pass.take();
        if let Some(pass) = &pass {
            pass.abort();
        }
        Ok(pass.is_some())
    }
}
