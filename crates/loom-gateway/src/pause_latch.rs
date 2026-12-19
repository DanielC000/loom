//! The human pause registry: the scopes (`"global"`, or a manager's session id) whose new work is halted. TS: `OrchestrationControl`
//! (orchestration/control.ts), the one latch every pause check in the daemon reads.
//! @decision sha:5d398a7b — in-memory on purpose: a restart resets to unpaused, which is the safe failure. Never persist it.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

/// The scope that pauses every manager.
pub const GLOBAL_SCOPE: &str = "global";

type Listener = Arc<dyn Fn() + Send + Sync>;

/// There is no `Default`: `new` is the only constructor, and `clippy.toml` disallows it outside `loom::orchestration`, so every consumer shares ONE latch.
pub struct PauseLatch {
    /// Insertion order, as the reference's `Set` keeps it: `pausedScopes()` answers in the order the scopes were first paused.
    scopes: Mutex<Vec<String>>,
    on_change: Mutex<Option<Listener>>,
    /// Held from a mutation through its listener, so the frames a listener sends leave in the order the changes were made. The listener never
    /// awaits (the fleet broadcast is a queue push), so a `std` lock is safe here.
    sequencing: Mutex<()>,
    kills: AtomicU64,
}

impl PauseLatch {
    #[expect(clippy::new_without_default, reason = "a `Default` would be a second constructor the clippy.toml disallow cannot see")]
    pub fn new() -> Self {
        Self { scopes: Mutex::new(Vec::new()), on_change: Mutex::new(None), sequencing: Mutex::new(()), kills: AtomicU64::new(0) }
    }

    /// Runs after every `pause`, `resume` and `kill`, including one that changed nothing. Replaces any earlier listener.
    pub fn set_on_change(&self, listener: impl Fn() + Send + Sync + 'static) {
        *self.on_change.lock().unwrap_or_else(PoisonError::into_inner) = Some(Arc::new(listener));
    }

    pub fn pause(&self, scope: &str) {
        let _sequenced = self.sequencing.lock().unwrap_or_else(PoisonError::into_inner);
        self.insert(scope);
        self.notify();
    }

    /// The kill-all's latch: the global pause AND a new kill epoch, as one change. A start records the epoch when it decides to go ahead, and its claim
    /// refuses if the epoch moved, so a start already in flight when the kill fired is refused even after the pause is lifted. The caller bumps this
    /// BEFORE it sweeps the registry, so every start either holds a slot the sweep finds or claims after the bump and is refused.
    pub fn kill(&self) {
        let _sequenced = self.sequencing.lock().unwrap_or_else(PoisonError::into_inner);
        self.insert(GLOBAL_SCOPE);
        self.kills.fetch_add(1, Ordering::SeqCst);
        self.notify();
    }

    /// How many kill-alls have fired; a start compares the value it read when it decided with the value at its claim.
    pub fn kill_epoch(&self) -> u64 {
        self.kills.load(Ordering::SeqCst)
    }

    fn insert(&self, scope: &str) {
        let mut scopes = self.scopes.lock().unwrap_or_else(PoisonError::into_inner);
        if !scopes.iter().any(|held| held == scope) {
            scopes.push(scope.to_owned());
        }
    }

    pub fn resume(&self, scope: &str) {
        let _sequenced = self.sequencing.lock().unwrap_or_else(PoisonError::into_inner);
        self.scopes.lock().unwrap_or_else(PoisonError::into_inner).retain(|held| held != scope);
        self.notify();
    }

    /// A manager is paused when the global scope is paused or its own scope is.
    pub fn is_paused(&self, manager_id: &str) -> bool {
        self.scopes.lock().unwrap_or_else(PoisonError::into_inner).iter().any(|held| held == GLOBAL_SCOPE || held == manager_id)
    }

    /// The global scope itself, whatever any manager's own scope says.
    pub fn is_globally_paused(&self) -> bool {
        self.scopes.lock().unwrap_or_else(PoisonError::into_inner).iter().any(|held| held == GLOBAL_SCOPE)
    }

    pub fn paused_scopes(&self) -> Vec<String> {
        self.scopes.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// A listener that panics never breaks the pause or resume that fired it (the reference swallows its throw).
    fn notify(&self) {
        let listener = self.on_change.lock().unwrap_or_else(PoisonError::into_inner).clone();
        if let Some(listener) = listener {
            if catch_unwind(AssertUnwindSafe(|| listener())).is_err() {
                tracing::error!("[pause] the status-change listener panicked; the pause state is unaffected");
            }
        }
    }
}

#[cfg(test)]
mod tests;
