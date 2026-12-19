//! The boot's home pin, handed to runtime code (card 300fcdd7, contract in `docs/decisions/300fcdd7-the-boots-home-pin-is-a-shared-guard-for-runtime-writes.md`).
//! It reads the pin from the slot the boot filled (`BootProgress::pin`), so it asserts the SAME `{dev, ino}` the boot took and the guard holds
//! none: a claim it hands out (`HomeAssert::claim`) does, for as long as the write that took it, and once the close released the pin it refuses
//! with `PinReleased`.
//! @decision d13d92cd — assert the boot's pin as the first statement of the job that writes, never a fresh one.
//! @decision 300fcdd7 — a `PinReleased` refusal must not run the pin's `on_refusal` nor mark the home refused. Defensive: today nothing reads the flag
//! after the close (the stop marker is written before it, and `marker_verdict` refuses on an empty slot), but `home_refused` means "a real swap was
//! seen", and a write that comes after the close is not one.

use std::sync::Arc;

use loom_engine::{HomeCheck, HomeRefusal, HomeShare};
use loom_skills::SkillStore;
use loom_store::{GuardRefused, HomeAssert, HomeClaim, OpenedDb};

use crate::env::Env;
use crate::real_home::{HomePin, RealHomeRefused, RefusalKind, NO_AGENT_MARKER};
use crate::stopping::{BootProgress, HomeClearance};

#[derive(Clone)]
pub struct HomeGuard {
    progress: BootProgress,
    home: String,
}

impl HomeGuard {
    pub fn new(env: &Env, progress: &BootProgress) -> Self {
        Self { progress: progress.clone(), home: env.home_raw.to_string_lossy().into_owned() }
    }

    /// Runs `assert` on the boot's pin, or refuses as released when the store's close took it: the one place both assertions treat the empty slot.
    fn on_pin(&self, stage: &'static str, assert: impl FnOnce(&HomePin) -> Result<(), RealHomeRefused>) -> Result<(), GuardRefused> {
        let verdict = match self.progress.pin() {
            Some(pin) => assert(&pin),
            None => Err(self.released(stage)),
        };
        verdict.map_err(|refused| GuardRefused(Box::new(refused.at_runtime())))
    }

    fn released(&self, stage: &'static str) -> RealHomeRefused {
        RealHomeRefused {
            marker: NO_AGENT_MARKER,
            home: self.home.clone(),
            kind: RefusalKind::PinReleased,
            stage: Some(stage),
            runtime: true,
        }
    }
}

impl HomeGuard {
    /// `store` with every write under the home asserting this guard (card 7619ce82). It takes the boot's clearance, which exists only once the pin does:
    /// a guard built earlier would read every write as released.
    pub fn guard_skills(&self, store: SkillStore, _cleared: &HomeClearance) -> SkillStore {
        store.guarded(Arc::new(self.clone()))
    }

    /// This guard as the check the claude-usage record's writers ask first.
    pub fn usage_check(&self) -> Arc<HomeCheck> {
        usage_check_of(Arc::new(self.clone()))
    }

    /// The check the usage gate asks first (card d2651e9e): the usage check, and a refusal as well once ANY assertion has found the home swapped, even
    /// if the path leads home again. The flag is the pin's own `on_refusal`, so there is one source of truth and the check marks nothing itself; a
    /// released pin refuses through the usage check and, as everywhere, leaves the flag alone. @decision d2651e9e
    pub fn gate_check(&self) -> Arc<HomeCheck> {
        let (progress, check) = (self.progress.clone(), self.usage_check());
        Arc::new(move |stage| {
            if progress.home_refused() {
                return Err(HomeRefusal("the boot or a later assertion found the home swapped".into()));
            }
            check(stage)
        })
    }
}

/// `home` as the check the claude-usage record's writers ask first (card c477750e): a share of the home claim, taken before the assertion and held by the
/// write it admits, as `loom_store::run_in_home` does for a job. The engine cannot call that helper (it has no store dependency), so the daemon injects this.
/// A refusal keeps the runtime wording `HomeGuard` gives it.
#[allow(clippy::disallowed_methods, reason = "blocking fs check: the writers ask it as the first statement of their own blocking job")]
pub fn usage_check_of(home: Arc<dyn HomeAssert>) -> Arc<HomeCheck> {
    Arc::new(move |stage| {
        let share = home.claim();
        home.assert(stage).map_err(|refused| HomeRefusal(refused.0))?;
        Ok(Box::new(share) as HomeShare)
    })
}

impl HomeAssert for HomeGuard {
    /// A clone of the boot's pin, which holds a share of the home claim; `None` once the store's close released it. A runtime write moves it into its own
    /// blocking job (`loom_store::run_in_home`), so the home stays claimed until that job returns. @decision a2a7ad2a
    fn claim(&self) -> Option<HomeClaim> {
        self.progress.pin().map(|pin| Box::new(pin) as HomeClaim)
    }

    fn assert(&self, stage: &'static str) -> Result<(), GuardRefused> {
        self.on_pin(stage, |pin| pin.assert(stage))
    }

    fn assert_opened(&self, stage: &'static str, opened: &OpenedDb<'_>) -> Result<(), GuardRefused> {
        self.on_pin(stage, |pin| pin.assert_opened(stage, opened))
    }
}
