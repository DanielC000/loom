//! Where the skill store lives: three siblings under the Loom home, plus the bundled asset directory. TS: `paths.ts` 323 to 348.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use loom_store::HomeAssert;

use crate::fs_guard::{AssetRoot, HomeRoot};

pub(crate) const SKILLS: &str = "skills";
pub(crate) const BASE: &str = "skill-base";
pub(crate) const PROVENANCE: &str = "skill-provenance.json";
pub(crate) const PRE_FF_BACKUPS: &str = ".pre-ff-backups";

/// One store-wide lock. The reference ran every store call on one thread, so no two ever interleaved; here each runs on the blocking pool,
/// and two calls share the fixed `<file>.tmp` of an atomic write and read-modify-write the provenance map. A caller holds it for one WHOLE
/// store call, inside the blocking job and never across an `.await`.
///
/// With a home guard, `run` takes a share of the home claim BEFORE the mutex and holds it until the job returns, so the assertion at each write
/// and the write itself live inside one claim, as `loom_store::run_in_home` does for a job. The order is always claim, then mutex: the claim is a
/// clone of an `Arc` and never waits, and nothing under the mutex waits on a claim. @decision 7619ce82
#[derive(Clone, Default)]
pub struct StoreLock {
    mutex: Arc<Mutex<()>>,
    home: Option<Arc<dyn HomeAssert>>,
    /// Test-only: the calls inside `run` that do not hold the lock yet, so a test can wait for a call to be parked on it.
    #[cfg(any(test, feature = "test-hooks"))]
    waiting: Arc<std::sync::atomic::AtomicUsize>,
    /// Test-only: how many times the lock has been taken, so a test can prove a whole call took it exactly once.
    #[cfg(any(test, feature = "test-hooks"))]
    acquired: Arc<std::sync::atomic::AtomicUsize>,
}

impl std::fmt::Debug for StoreLock {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoreLock").field("asserting", &self.home.is_some()).finish_non_exhaustive()
    }
}

impl StoreLock {
    pub fn run<T>(&self, job: impl FnOnce() -> T) -> T {
        let _share = self.home.as_ref().and_then(|home| home.claim());
        #[cfg(any(test, feature = "test-hooks"))]
        self.waiting.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let _held = self.mutex.lock().unwrap_or_else(PoisonError::into_inner);
        #[cfg(any(test, feature = "test-hooks"))]
        {
            self.waiting.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            self.acquired.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
        job()
    }

    #[cfg(any(test, feature = "test-hooks"))]
    #[doc(hidden)]
    pub fn acquisitions(&self) -> usize {
        self.acquired.load(std::sync::atomic::Ordering::SeqCst)
    }

    #[cfg(any(test, feature = "test-hooks"))]
    #[doc(hidden)]
    pub fn waiting(&self) -> usize {
        self.waiting.load(std::sync::atomic::Ordering::SeqCst)
    }
}

#[derive(Debug, Clone)]
pub struct SkillStore {
    home: HomeRoot,
    assets: AssetRoot,
    /// Windows would open another directory than Node does for `assets` (a segment ending in a dot or space), so the bundled set reads as missing.
    assets_aliased: bool,
    /// The package's own assets directory (TS `__dirname/../assets`), which `assets` never moves: `LOOM_ASSET_SKILLS` relocates the bundled skills only.
    package_assets: Option<PathBuf>,
    lock: StoreLock,
}

impl SkillStore {
    pub fn new(home: impl Into<PathBuf>, assets: impl Into<PathBuf>) -> Self {
        let assets = assets.into();
        let assets_aliased = loom_fspath::aliases_on_windows(&assets);
        Self {
            home: HomeRoot::new(home.into()),
            assets: AssetRoot::new(assets),
            assets_aliased,
            package_assets: None,
            lock: StoreLock::default(),
        }
    }

    /// The same store whose every write under the home asserts `home` first and whose lock holds a share of its claim for each call. Call it before the
    /// store is cloned: the clones made earlier keep the unguarded lock.
    pub fn guarded(mut self, home: Arc<dyn HomeAssert>) -> Self {
        self.home = self.home.asserting(Arc::clone(&home));
        self.lock.home = Some(home);
        self
    }

    /// The same store knowing where the package's own assets directory is (`None`: none was found, so nothing under it is read).
    pub fn with_package_assets(mut self, dir: Option<PathBuf>) -> Self {
        self.package_assets = dir;
        self
    }

    /// The package's own assets directory, where the skill fragments live.
    pub fn package_assets(&self) -> Option<&Path> {
        self.package_assets.as_deref()
    }

    /// The directory the bundled skills are READ from: `assets_dir`, or `None` (missing) when Windows would open another directory than Node does for it.
    pub(crate) fn bundled_root(&self) -> Option<&AssetRoot> {
        (!self.assets_aliased).then_some(&self.assets)
    }

    /// The handle every caller runs a whole store call under; clones of a store share one.
    pub fn lock(&self) -> StoreLock {
        self.lock.clone()
    }

    /// The root every store write is guarded under.
    pub fn home(&self) -> &HomeRoot {
        &self.home
    }

    /// `<home>/skills`: what sessions are injected from.
    pub fn skills_dir(&self) -> PathBuf {
        self.home.join(SKILLS)
    }

    /// `<home>/skill-base`: the shipped content as of the last sync, outside the injected dir on purpose.
    pub fn base_dir(&self) -> PathBuf {
        self.home.join(BASE)
    }

    pub fn provenance_file(&self) -> PathBuf {
        self.home.join(PROVENANCE)
    }

    /// The bundled skills: `LOOM_ASSET_SKILLS`, or the checkout's `packages/daemon/assets/skills`.
    pub fn assets_dir(&self) -> &Path {
        &self.assets
    }
}
