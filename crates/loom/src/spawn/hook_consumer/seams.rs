//! Test seams for the effect task: they stand where a real barrier timeout and a run that ends mid-effect would, which a test cannot stage
//! by timing.

use std::sync::atomic::{AtomicUsize, Ordering};

use tokio::sync::{Notify, Semaphore};

#[derive(Default)]
pub struct Seams {
    /// How many barrier waits answer `TimedOut` before the real wait is made.
    forced_timeouts: AtomicUsize,
    /// When set, the effect task stops before the engine id is recorded, and says so, until it is released.
    hold: Option<Hold>,
}

pub struct Hold {
    pub reached: Notify,
    pub release: Semaphore,
}

impl Seams {
    pub fn with_forced_timeouts(count: usize) -> Self {
        Self { forced_timeouts: AtomicUsize::new(count), hold: None }
    }

    pub fn with_hold(hold: Hold) -> Self {
        Self { forced_timeouts: AtomicUsize::new(0), hold: Some(hold) }
    }

    pub fn hold(&self) -> Option<&Hold> {
        self.hold.as_ref()
    }

    pub fn take_forced_timeout(&self) -> bool {
        self.forced_timeouts.try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1)).is_ok()
    }

    pub async fn hold_before_capture(&self) {
        if let Some(hold) = &self.hold {
            hold.reached.notify_one();
            if let Ok(permit) = hold.release.acquire().await {
                permit.forget();
            }
        }
    }
}
