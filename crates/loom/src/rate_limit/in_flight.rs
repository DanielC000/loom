//! Which sessions have a cap being handled. A cap's StopFailure holds the session's queue at once, but the park is written a few awaits later: a watcher
//! pass in between would see an idle session with an old deadline and end its episode, or replay its killed turn into the account that just capped it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

#[derive(Clone, Default)]
pub struct CapsInFlight(Arc<Mutex<HashMap<String, usize>>>);

impl CapsInFlight {
    /// Marks one cap of the session as being handled until the returned ticket is dropped.
    pub fn begin(&self, session_id: &str) -> CapTicket {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner).entry(session_id.to_owned()).or_default() += 1;
        CapTicket { flight: self.clone(), session_id: session_id.to_owned() }
    }

    pub fn is_in_flight(&self, session_id: &str) -> bool {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).contains_key(session_id)
    }
}

/// Ends the mark when dropped: after the handler finished, failed, panicked, or was never run.
pub struct CapTicket {
    flight: CapsInFlight,
    session_id: String,
}

impl Drop for CapTicket {
    fn drop(&mut self) {
        let mut marks = self.flight.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(count) = marks.get_mut(&self.session_id) {
            *count -= 1;
            if *count == 0 {
                marks.remove(&self.session_id);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_is_in_flight_from_begin_until_its_last_ticket_drops() {
        let flight = CapsInFlight::default();
        assert!(!flight.is_in_flight("s"));
        let first = flight.begin("s");
        let second = flight.begin("s");
        assert!(flight.is_in_flight("s") && !flight.is_in_flight("other"));
        drop(first);
        assert!(flight.is_in_flight("s"), "the second cap is still being handled");
        drop(second);
        assert!(!flight.is_in_flight("s"));
    }
}
