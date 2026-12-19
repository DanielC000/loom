//! What injection needs from outside the skill store, as seams: the git directories, a git-tracked check, a clock, and the paths. The crate
//! depends on neither `loom-pty` nor `loom-git`; the daemon fills these in.

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use loom_contract::number::js_trim;

use crate::fs_guard::HomeRoot;
use crate::paths::SkillStore;

/// `resolveGitDirsSync(cwd).commonDir`: the git directory `info/exclude` lives in, shared by every linked worktree.
pub trait GitDirs: Send + Sync {
    fn common_dir(&self, cwd: &Path) -> Option<PathBuf>;
}

/// The git-tracked question behind the shared-cwd dead-claim reclaim and the readopt refusal.
pub trait TrackedCheck: Send + Sync {
    /// The files `git ls-files -- <pathspec>` lists in `repo_root`, as `/` paths relative to it, unquoted. `None` means the answer could not
    /// be had (no git, a timeout, a refusal): every caller treats that as "not verified", never as "untracked".
    fn tracked_files(&self, repo_root: &Path, pathspec: &str) -> Option<Vec<String>>;
}

/// Answers "unknown" to everything, so nothing is ever reclaimed or readopted over a copy that might be tracked. The daemon's hardened git
/// call replaces it (P8-6); until then the shared-cwd reclaim is only exercised against a fake.
#[derive(Debug, Clone, Copy, Default)]
pub struct FailClosedTrackedCheck;

impl TrackedCheck for FailClosedTrackedCheck {
    fn tracked_files(&self, _repo_root: &Path, _pathspec: &str) -> Option<Vec<String>> {
        None
    }
}

/// Milliseconds since the Unix epoch (`Date.now()`).
pub trait Clock: Send + Sync {
    fn now_ms(&self) -> u64;
}

#[derive(Debug, Clone, Copy, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> u64 {
        SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
    }
}

/// `resolveGitDirsSync`, without a subprocess: a `.git` directory is its own common dir; a `.git` file points at a private dir, whose
/// `commondir` file points at the shared one (a submodule has none and keeps the private dir).
#[derive(Debug, Clone, Copy, Default)]
pub struct FsGitDirs;

impl GitDirs for FsGitDirs {
    fn common_dir(&self, cwd: &Path) -> Option<PathBuf> {
        let git = cwd.join(".git");
        let meta = fs::metadata(&git).ok()?;
        if meta.is_dir() {
            return Some(git);
        }
        let pointer = String::from_utf8_lossy(&fs::read(&git).ok()?).into_owned();
        let target = gitdir_target(&pointer)?;
        let private = resolve(cwd, &target);
        fs::metadata(private.join("HEAD")).ok()?;
        match fs::read(private.join("commondir")) {
            Ok(raw) => Some(resolve(&private, js_trim(&String::from_utf8_lossy(&raw)))),
            Err(_) => Some(private),
        }
    }
}

/// `/^gitdir:\s*(.+?)\s*$/m`: the first line that starts `gitdir:` and holds something after it.
fn gitdir_target(pointer: &str) -> Option<String> {
    pointer
        .split(['\n', '\r', '\u{2028}', '\u{2029}'])
        .find_map(|line| line.strip_prefix("gitdir:").map(js_trim).filter(|t| !t.is_empty()))
        .map(str::to_owned)
}

/// `path.resolve(base, rel)`: an absolute `rel` wins, and `.` and `..` are folded lexically.
pub fn resolve(base: &Path, rel: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for c in base.join(rel).components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// `comparisonKey`: a path as a cache key, case-folded where the file system is.
pub fn comparison_key(p: &str) -> String {
    if cfg!(windows) {
        p.to_lowercase()
    } else {
        p.to_owned()
    }
}

/// What a refusal under the probe's root names.
const PROBE_STAGE: &str = "the skill injection probe";

/// Everything injection reads or calls beyond the skill store itself. `store` is a clone of the daemon's one store, so it shares its lock.
#[derive(Clone)]
pub struct InjectEnv {
    pub store: SkillStore,
    /// The directory every worker's worktree lives under (`WORKTREES_DIR`): a cwd below it belongs to one session alone.
    pub worktrees_dir: PathBuf,
    /// The Obsidian preflight text appended to `loom-pickup` and `loom-session-end` when a project enables it.
    pub obsidian_fragment: PathBuf,
    /// The root whose `tmp` directory is where the "what would placement produce" probe builds its throwaway copy; never read from the process.
    /// The daemon's is the store's home, so the probe asks the boot's home pin and a link at `<home>/tmp` is refused by the guard.
    pub scratch_home: HomeRoot,
    pub git: Arc<dyn GitDirs>,
    pub tracked: Arc<dyn TrackedCheck>,
    pub clock: Arc<dyn Clock>,
}

impl InjectEnv {
    /// The production wiring every caller shares: the Obsidian fragment in the store's package assets (`<package assets>/skill-fragments/obsidian-preflight.md`,
    /// TS `OBSIDIAN_PREFLIGHT_FRAGMENT`, a `__dirname` path that `LOOM_ASSET_SKILLS` never moves) and the probe's scratch area under the store's home
    /// (`<home>/tmp`). With no package assets directory there is no fragment: the path is empty, which reads as a missing file (@decision f120b18f).
    pub fn for_home(store: SkillStore, worktrees_dir: PathBuf) -> Self {
        let fragment =
            store.package_assets().map_or_else(PathBuf::new, |assets| assets.join("skill-fragments").join("obsidian-preflight.md"));
        let scratch_home = store.home().staged(PROBE_STAGE);
        Self::new(store, worktrees_dir, fragment, scratch_home)
    }

    /// The production defaults: a file-system git resolver, the fail-closed tracked check and the system clock. The caller chooses the probe's root.
    pub fn new(store: SkillStore, worktrees_dir: PathBuf, obsidian_fragment: PathBuf, scratch_home: HomeRoot) -> Self {
        Self {
            store,
            worktrees_dir,
            obsidian_fragment,
            scratch_home,
            git: Arc::new(FsGitDirs),
            tracked: Arc::new(FailClosedTrackedCheck),
            clock: Arc::new(SystemClock),
        }
    }
}

#[cfg(test)]
mod tests;
