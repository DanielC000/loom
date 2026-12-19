//! The scan of one worker worktree for NUL-filled files after a crash: after an unclean host stop, delayed writes can leave an uncommitted file at its
//! full size but entirely 0x00. Lists the modified and untracked files (`git status`, the canonical layer) and byte-samples each. Read-only: nothing is
//! restored, modified or logged but paths and counts. TS: `scanWorktreeForNulFilledFiles` (git/worktrees.ts:1186).
//! @decision 2fe0d8a9 — a scan that could not run (git failed or timed out, no `.git`, an unresolvable root) is `None`, never an empty finding: the
//! caller must be able to tell "clean" from "not looked at". See `docs/decisions/2fe0d8a9-nul-scan-at-boot.md`.

use std::path::{Path, PathBuf};
use std::time::Duration;

use loom_engine::{real_path, resolve};
use loom_setup_host::GIT_TIMEOUT;

use super::sample::{is_inside, judge, Verdict};
use super::status::work_entries;
use super::NulScan;
use crate::canonical_git::{CanonicalGit, EnvVars};

/// The caps on one scan (TS `NUL_SCAN_MAX_FILES`, `NUL_SCAN_MAX_FILE_BYTES`, `NUL_SCAN_SAMPLE_BYTES`, `NUL_SCAN_MAX_PATHS_NAMED`).
#[derive(Debug, Clone, Copy)]
pub struct ScanLimits {
    pub max_files: usize,
    pub max_file_bytes: u64,
    pub sample_bytes: u64,
    pub max_paths_named: usize,
}

impl Default for ScanLimits {
    fn default() -> Self {
        Self { max_files: 200, max_file_bytes: 256 * 1024 * 1024, sample_bytes: 4096, max_paths_named: 5 }
    }
}

/// The git call's bound: the reference's `GIT_OP_TIMEOUT_MS` (15 s), which is the shared runner's own default. The pre-pass's budget is what decides how
/// long boot waits.
const STATUS_TIMEOUT: Duration = GIT_TIMEOUT;

/// `None` when the scan could not run. Blocking: git runs to its bound and every file is read, so a caller runs it on the blocking pool.
pub fn scan_worktree(git: &CanonicalGit, worktree: &Path, limits: &ScanLimits) -> Option<NulScan> {
    let porcelain = git.worktree_status_z().ok()?;
    let files: Vec<(String, bool)> = work_entries(&porcelain)
        .into_iter()
        .filter(|e| !e.status.contains('D') && !e.path.ends_with('/'))
        .map(|e| (e.path, e.untracked || e.status.starts_with('A')))
        .collect();
    let root = real_path(worktree).ok()?;
    let mut found = NulScan::default();
    for (rel, no_head) in files.into_iter().take(limits.max_files) {
        let abs = resolve(&root.join(&rel));
        // The lexical check; `judge` repeats it on the REAL path.
        if !is_inside(&root, &abs) {
            continue;
        }
        if !matches!(judge(&abs, &root, limits.max_file_bytes, limits.sample_bytes), Ok(Verdict::Nul)) {
            continue;
        }
        found.count += 1;
        let (total, named) =
            if no_head { (&mut found.untracked_count, &mut found.untracked_paths) } else { (&mut found.tracked_count, &mut found.paths) };
        *total += 1;
        if named.len() < limits.max_paths_named {
            named.push(rel);
        }
    }
    Some(found)
}

/// What the pre-pass runs on a candidate's worktree; the real one is git plus the file samples. Blocking.
pub trait WorktreeScan: Send + Sync + 'static {
    fn scan(&self, worktree: &Path) -> Option<NulScan>;
}

pub struct GitWorktreeScan {
    base_env: EnvVars,
    sentinel_dir: PathBuf,
    timeout: Duration,
    limits: ScanLimits,
}

impl GitWorktreeScan {
    /// `base_env` is the daemon's environment as `loom::env` read it; `sentinel_dir` is the Loom-controlled `<LOOM_HOME>/tmp/git-sentinel`.
    pub fn new(base_env: EnvVars, sentinel_dir: PathBuf) -> Self {
        Self { base_env, sentinel_dir, timeout: STATUS_TIMEOUT, limits: ScanLimits::default() }
    }
}

impl WorktreeScan for GitWorktreeScan {
    fn scan(&self, worktree: &Path) -> Option<NulScan> {
        let git = CanonicalGit::new(worktree, self.timeout, self.base_env.clone(), self.sentinel_dir.clone(), None);
        scan_worktree(&git, worktree, &self.limits)
    }
}

#[cfg(test)]
mod tests;
