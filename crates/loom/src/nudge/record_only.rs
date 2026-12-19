//! The sink that keeps what it is asked to send and answers `NotDispatched`: nothing replays it. For tests that look at what a pass decided to say.

use std::sync::Mutex;

use super::{Dispatch, Nudge, NudgeReceipt, Nudges};

#[derive(Debug, Default)]
pub struct RecordOnly {
    sent: Mutex<Vec<Nudge>>,
}

impl RecordOnly {
    pub fn sent(&self) -> Vec<Nudge> {
        self.sent.lock().map(|held| held.clone()).unwrap_or_default()
    }
}

impl Nudges for RecordOnly {
    fn send(&self, nudge: Nudge) -> NudgeReceipt {
        if let Ok(mut held) = self.sent.lock() {
            held.push(nudge);
        }
        NudgeReceipt::known(Dispatch::NotDispatched)
    }
}
