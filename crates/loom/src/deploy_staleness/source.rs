//! Where a start gets its staleness read from: the real checkout and git, or a fixed answer (a packaged install, a test).

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use super::compute::{compute, BuiltFacts, GitReader};
use super::{DeployStaleness, ReasonKind};

/// The whole read, past which it is abandoned (each git read has its own, shorter bound).
const READ_BOUND: Duration = Duration::from_secs(30);

/// The read did not complete; the start renders the not-measured notice and goes on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StalenessReadFailed(pub String);

pub type StalenessFuture<'a> = Pin<Box<dyn Future<Output = Result<DeployStaleness, StalenessReadFailed>> + Send + 'a>>;

/// A deploy-staleness read, fresh on every call and never cached (decision 5e30c4bd). The scheduler card plugs into this same seam.
pub trait StalenessSource: Send + Sync {
    fn read(&self) -> StalenessFuture<'_>;
    /// No checkout to compare against (a packaged install): a failed read stays silent instead of saying "not measured".
    fn packaged(&self) -> bool;
}

/// A daemon with no checkout: staleness never applies and nothing is said.
pub struct Packaged;

impl StalenessSource for Packaged {
    fn read(&self) -> StalenessFuture<'_> {
        Box::pin(async {
            Ok(DeployStaleness::Unavailable {
                reason: "this daemon is not running from a Loom source checkout (no .git at the resolved repo root) — not applicable to a packaged install"
                    .to_owned(),
                kind: ReasonKind::NotApplicable,
            })
        })
    }

    fn packaged(&self) -> bool {
        true
    }
}

/// The Loom checkout to compare against. `LOOM_REPO_ROOT` (`Env.repo_root`) wins when it names a directory with a `.git` (TS `loomRepoRoot`,
/// `paths.ts:547-551`) and is made absolute (`path.resolve`, `:549`), so the canonical layer's discovery ceiling is never a relative or empty path
/// (a root Windows would strip a trailing dot or space from holds no `.git` for Node's literal `existsSync`, so it is refused); otherwise the nearest ancestor of the executable that has a `.git` AND is a Loom checkout, so a foreign repository the binary
/// happens to sit in is never measured against. Neither: a packaged install.
pub fn resolve_repo_root(exe: Option<&Path>, configured: Option<&Path>) -> Option<PathBuf> {
    if let Some(root) = configured {
        let root = loom_fspath::resolve(root);
        return (!loom_fspath::aliases_on_windows(&root) && root.join(".git").exists()).then_some(root);
    }
    let is_loom_checkout = |dir: &&Path| dir.join(".git").exists() && dir.join("crates").join("loom").join("Cargo.toml").exists();
    exe?.ancestors().skip(1).find(is_loom_checkout).map(Path::to_path_buf)
}

pub struct GitStalenessSource {
    git: Arc<dyn GitReader>,
    repo_root: Option<PathBuf>,
    built_sha: Option<String>,
    exe: Option<PathBuf>,
    started: SystemTime,
}

impl GitStalenessSource {
    /// `repo_root` is the checkout to compare against (`None`: a packaged install); `exe` and `started` decide whether the binary on disk was
    /// replaced since this process began.
    pub fn new(
        git: Arc<dyn GitReader>,
        repo_root: Option<PathBuf>,
        built_sha: Option<String>,
        exe: Option<PathBuf>,
        started: SystemTime,
    ) -> Self {
        Self { git, repo_root, built_sha, exe, started }
    }

    /// Captured once, at boot: the sha compiled into this binary and the moment this process started (decisions f26339d7 and 9aa4e2c9).
    pub fn for_this_process(git: Arc<dyn GitReader>, configured_root: Option<&Path>) -> Self {
        let exe = std::env::current_exe().ok();
        let built_sha = option_env!("LOOM_BUILD_SHA").filter(|sha| *sha != "unknown").map(str::to_owned);
        let repo_root = resolve_repo_root(exe.as_deref(), configured_root);
        Self::new(git, repo_root, built_sha, exe, SystemTime::now())
    }

    async fn exe_replaced_after_start(&self) -> bool {
        let Some(exe) = &self.exe else { return false };
        match tokio::fs::metadata(exe).await.and_then(|meta| meta.modified()) {
            Ok(modified) => modified > self.started,
            Err(_) => false,
        }
    }
}

impl StalenessSource for GitStalenessSource {
    fn read(&self) -> StalenessFuture<'_> {
        Box::pin(async move {
            let Some(root) = &self.repo_root else { return Packaged.read().await };
            let facts = BuiltFacts { built_sha: self.built_sha.clone(), exe_replaced_after_start: self.exe_replaced_after_start().await };
            tokio::time::timeout(READ_BOUND, compute(&*self.git, root, &facts))
                .await
                .map_err(|_| StalenessReadFailed(format!("the staleness read took longer than {} s", READ_BOUND.as_secs())))
        })
    }

    fn packaged(&self) -> bool {
        self.repo_root.is_none()
    }
}
