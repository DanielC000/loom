//! Whether the account is near its Claude usage limit: the READ of `<home>/tmp/claude-usage.json`. TS: `isLikelyNearClaudeUsageLimit`
//! (orchestration/usage-awareness.ts:85) with the live `platform.rateLimit.recencyWindowMs` every ticker resolves per tick.
//!
//! The record, its writers, its bounded read and the predicate live in `loom_engine::ClaudeUsageFile`, where the rules (the account is held until
//! max(binding reset, hit + window), the time members follow `new Date(x)`, a record that cannot be read within bounds HOLDS) are written down. The producer (`rate_limit`) and the two human clear
//! routes call its writers; `/api/usage/limits` is card 3444445e.
//! A malformed or non-object record reads as empty (not limited), as in TS.
//!
//! Where a parse gap leaves Rust and Node disagreeing, the direction differs by member: a HIT string Rust cannot parse but Node can reads as no hit,
//! so the account is NOT limited (fails OPEN); a RESET of `true` reads as unusable and falls to the recency window (fails CLOSED when the hit is
//! recent). Neither is reachable from this daemon's own writes, which format numeric instants themselves (see `claude_usage::stamp`).
//!
//! This gate (`ClaudeUsage`) is handed to the wake and schedule tickers (card 0cce76a6).

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use loom_contract::atomic_write::DEFAULT_RETRY_LIMIT;
use loom_contract::config::{resolve_config, EnvLayer};
use loom_engine::{ClaudeUsageFile, HomeCheck};
use loom_store::Store;
use tokio::runtime::Handle;

use crate::wake::UsageGate;

/// The window a hit stays relevant for when no reset is known. Resolved live: a human can change it between two ticks.
pub trait RecencyWindow: Send + Sync {
    /// Blocks on the store, so it is called off the async runtime. An error means the window is unknown.
    fn window_ms(&self) -> Result<f64, String>;
}

/// `resolveConfig(undefined, db.getPlatformConfig()).platform.rateLimit.recencyWindowMs`, read from the store on every call.
pub struct PlatformWindow {
    store: Store,
    layer: EnvLayer,
    runtime: Handle,
}

impl PlatformWindow {
    pub fn new(store: Store, layer: EnvLayer, runtime: Handle) -> Self {
        Self { store, layer, runtime }
    }
}

impl RecencyWindow for PlatformWindow {
    fn window_ms(&self) -> Result<f64, String> {
        let (_, typed) = self.runtime.block_on(self.store.platform_config_view()).map_err(|error| error.to_string())?;
        Ok(resolve_config(None, Some(&typed), &self.layer).platform.rate_limit.recency_window_ms.0)
    }
}

const GATE_STAGE: &str = "the usage gate";

/// The real [`UsageGate`]. [`UsageGate::is_limited`] blocks (a file read and a store read), so a caller on the runtime wraps it in `spawn_blocking`.
/// A home the daemon is no longer in HOLDS the gate: the record's path then leads to another home, whose record says nothing about this account.
/// Rust-only (TS has no home pin). @decision d2651e9e — the home check is the gate's first statement and its answer is never cached.
pub struct ClaudeUsage {
    file: ClaudeUsageFile,
    window: Arc<dyn RecencyWindow>,
    home: Arc<HomeCheck>,
    held_noted: AtomicBool,
}

impl ClaudeUsage {
    /// `home` is asked first by every read (`HomeGuard::gate_check` in the daemon).
    pub(crate) fn guarded(home: &Path, window: Arc<dyn RecencyWindow>, check: Arc<HomeCheck>) -> Self {
        Self { file: ClaudeUsageFile::new(home, DEFAULT_RETRY_LIMIT), window, home: check, held_noted: AtomicBool::new(false) }
    }

    /// The gate at one instant (ms since the epoch); an error is an unknown recency window. A refused home check holds the gate (`Ok(true)`) before the
    /// window or the record is read; the share an accepted check hands out lives until this returns.
    pub fn try_is_limited_at(&self, now_ms: f64) -> Result<bool, String> {
        let _home = match (self.home)(GATE_STAGE) {
            Ok(share) => share,
            Err(refusal) => {
                if !self.held_noted.swap(true, Ordering::Relaxed) {
                    tracing::error!(%refusal, "[usage] the home check refused; the account is treated as limited");
                }
                return Ok(true);
            }
        };
        self.held_noted.store(false, Ordering::Relaxed);
        let window_ms = self.window.window_ms()?;
        Ok(self.file.read().is_limited(now_ms, window_ms))
    }

    /// An unknown window holds: the schedule runner starts nothing on it, like the reference's tick that throws on its config read.
    pub fn is_limited_at(&self, now_ms: f64) -> bool {
        self.try_is_limited_at(now_ms).unwrap_or_else(|error| {
            tracing::error!(%error, "[usage] the recency window could not be read; the account is treated as limited");
            true
        })
    }
}

impl UsageGate for ClaudeUsage {
    fn is_limited(&self) -> bool {
        self.is_limited_at(now_ms())
    }

    fn try_is_limited(&self) -> Result<bool, String> {
        self.try_is_limited_at(now_ms())
    }
}

fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |elapsed| elapsed.as_millis() as f64)
}

/// A gate over a home that never refuses, for the tests that are about the record and the window and not about the home.
#[cfg(test)]
pub(crate) fn open_gate(home: &Path, window: Arc<dyn RecencyWindow>) -> ClaudeUsage {
    ClaudeUsage::guarded(home, window, open_check())
}

#[cfg(test)]
pub(crate) fn open_check() -> Arc<HomeCheck> {
    Arc::new(|_| Ok(Box::new(()) as loom_engine::HomeShare))
}

/// A window a test fixes (or fails), shared by this module's tests and the tick tests that run over the real gate.
#[cfg(test)]
pub(crate) struct TestWindow(pub(crate) Result<f64, String>);

#[cfg(test)]
impl RecencyWindow for TestWindow {
    fn window_ms(&self) -> Result<f64, String> {
        self.0.clone()
    }
}

#[cfg(test)]
mod tests;
