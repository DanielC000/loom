//! What becomes of a skill directory a dead session claimed. TS: `skills/inject.ts` 82 to 206 and 1216 to 1378; decisions 31f997e7 and f4e93dbf.
//!
//! In a worktree cwd (one session's alone) the directory is deleted, but only when its content still matches what Loom last placed there. In a
//! SHARED cwd it is never deleted: it is remembered as pending, a git-tracked check runs off the calling thread, and a LATER call that wants the
//! name replaces it by re-copying it. A directory whose content no longer matches is the owner's, and is released instead of touched.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;

use super::env::{Clock, InjectEnv, TrackedCheck};
use super::fingerprint::{fingerprint_skill_dir, matches_recorded};
use super::ordered::Ordered;
use super::sidecar::{drop_oldest, Pending, ReleaseReason, Sidecar, PENDING_MAX};
use super::target::{as_refs, Dir};
use crate::fs_guard::{remove_tree, UserRoot};

const CACHE_TTL_MS: u64 = 60_000;
const NEGATIVE_BACKOFF_MS: u64 = 60 * 60 * 1000;
const CACHE_MAX_ENTRIES: usize = 500;
const PENDING_MAX_AGE_MS: f64 = 30.0 * 24.0 * 60.0 * 60.0 * 1000.0;
const PLACED_MAX_CWDS: usize = 300;

/// The outcome of one git-tracked check for one (cwd, name): the content it was run for and until when it holds. `negative` is a confirmed
/// tracked copy or a check that failed; it backs off for an hour and is never a reclaim opportunity.
#[derive(Debug, Clone)]
struct CheckEntry {
    fingerprint: String,
    expires_at: u64,
    negative: bool,
}

/// State shared by every call of one daemon: the check cache, the checks in flight, and the placement registry.
#[derive(Default)]
pub struct Shared {
    cache: Mutex<Ordered<CheckEntry>>,
    running: Mutex<Vec<(String, JoinHandle<()>)>>,
    /// The fingerprint Loom itself placed per (cwd, name), recorded only by a placement in this process and read only into the claim result
    /// the permission scan consumes, never into the overwrite or delete gate (decision 015fdb23).
    placed: Mutex<Ordered<Ordered<String>>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Shared {
    pub(crate) fn record_placed(&self, cwd_key: &str, name: &str, fingerprint: &str) {
        let mut placed = lock(&self.placed);
        let mut by_name = placed.remove(cwd_key).unwrap_or_default();
        by_name.insert(name, fingerprint.to_owned());
        placed.insert(cwd_key, by_name);
        if placed.len() > PLACED_MAX_CWDS {
            if let Some(oldest) = placed.keys().first().cloned() {
                placed.remove(&oldest);
            }
        }
    }

    pub(crate) fn placed_for(&self, cwd_key: &str, names: &[String]) -> Vec<(String, String)> {
        let placed = lock(&self.placed);
        let Some(by_name) = placed.get(cwd_key) else { return Vec::new() };
        names.iter().filter_map(|n| by_name.get(n).map(|fp| (n.clone(), fp.clone()))).collect()
    }

    fn put(&self, key: &str, entry: CheckEntry) {
        let mut cache = lock(&self.cache);
        if cache.len() >= CACHE_MAX_ENTRIES {
            if let Some(oldest) = cache.keys().first().cloned() {
                cache.remove(&oldest);
            }
        }
        cache.insert(key, entry);
    }

    /// Joins every check still running. Production never waits for one: a check runs beside the spawn and its answer is read by a later call.
    #[cfg(test)]
    pub(crate) fn wait_for_checks(&self) {
        let handles: Vec<_> = lock(&self.running).drain(..).collect();
        for (_, h) in handles {
            let _ = h.join();
        }
    }
}

fn cache_key(cwd: &Path, name: &str) -> String {
    format!("{}\0{name}", cwd.to_string_lossy())
}

/// The nearest ancestor of `dir` (inclusive) holding a `.git` entry: the innermost real repository containing it. A pure file-system walk,
/// started from the SKILL directory and never from `cwd`, since a nested repo can sit below it.
pub(crate) fn innermost_git_repo_root(dir: &Path) -> Option<PathBuf> {
    dir.ancestors().find(|a| a.join(".git").exists()).map(Path::to_path_buf)
}

pub(crate) fn pathspec_of(repo_root: &Path, target: &Path) -> String {
    target
        .strip_prefix(repo_root)
        .map(|r| r.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/"))
        .unwrap_or_default()
}

/// One git-tracked check, moved onto its own thread.
struct CheckJob {
    tracked: Arc<dyn TrackedCheck>,
    clock: Arc<dyn Clock>,
    shared: Arc<Shared>,
    key: String,
    fingerprint: String,
    repo_root: PathBuf,
    pathspec: String,
    name: String,
}

impl CheckJob {
    fn run(self) {
        let answer = if self.pathspec.is_empty() { None } else { self.tracked.tracked_files(&self.repo_root, &self.pathspec) };
        let now = self.clock.now_ms();
        let name = &self.name;
        let (expires_at, negative) = match answer {
            Some(files) if files.is_empty() => (now + CACHE_TTL_MS, false),
            Some(_) => {
                tracing::info!(
                    "[skills] dead-claim reclaim: '{name}' is git-tracked — backing off for {NEGATIVE_BACKOFF_MS}ms before checking again"
                );
                (now + NEGATIVE_BACKOFF_MS, true)
            }
            None => {
                tracing::warn!("[skills] dead-claim reclaim: git-tracked check failed for '{name}' (backing off for {NEGATIVE_BACKOFF_MS}ms before checking again)");
                (now + NEGATIVE_BACKOFF_MS, true)
            }
        };
        self.shared.put(&self.key, CheckEntry { fingerprint: self.fingerprint.clone(), expires_at, negative });
    }
}

/// Run the git-tracked check for (cwd, name) on its own thread and cache the verdict. Deduped per (cwd, name); never throws and caches nothing
/// when the thread cannot start, which is the fail-closed "never reclaim" default.
fn kick_untracked_check(env: &InjectEnv, shared: &Arc<Shared>, cwd: &Path, name: &str, fingerprint: &str, repo_root: &Path, target: &Path) {
    let key = cache_key(cwd, name);
    {
        let mut running = lock(&shared.running);
        running.retain(|(_, h)| !h.is_finished());
        if running.iter().any(|(k, _)| *k == key) {
            return;
        }
    }
    let job = CheckJob {
        tracked: env.tracked.clone(),
        clock: env.clock.clone(),
        shared: shared.clone(),
        key: key.clone(),
        fingerprint: fingerprint.to_owned(),
        repo_root: repo_root.to_path_buf(),
        pathspec: pathspec_of(repo_root, target),
        name: name.to_owned(),
    };
    match std::thread::Builder::new().name("skills-track-check".into()).spawn(move || job.run()) {
        Ok(handle) => lock(&shared.running).push((key, handle)),
        Err(e) => tracing::warn!("[skills] dead-claim reclaim: could not start the git-tracked check for '{name}': {e}"),
    }
}

pub(crate) struct Claims<'a> {
    pub env: &'a InjectEnv,
    pub shared: &'a Arc<Shared>,
    pub cwd: &'a Path,
    pub target_dir: &'a Path,
    pub skills: &'a Dir,
    /// Names this session wants.
    pub want: &'a [String],
    /// Names another session claimed that the liveness check says are gone, this call.
    pub dead_claimed: &'a [String],
    /// Names a still-live session claims.
    pub other_claimed: &'a [String],
    pub worktree_cwd: bool,
}

/// Delete or schedule the dead sessions' directories. Returns the names verified reclaimable now (shared cwd only): the caller re-copies them.
pub(crate) fn settle_dead_claims(c: &Claims<'_>, side: &mut Sidecar) -> Vec<String> {
    if c.worktree_cwd {
        delete_dead_worktree_claims(c, side);
        Vec::new()
    } else {
        reclaim_shared(c, side)
    }
}

fn delete_dead_worktree_claims(c: &Claims<'_>, side: &Sidecar) {
    for stale in c.dead_claimed {
        if c.other_claimed.contains(stale) {
            continue;
        }
        let recorded = side.last_placed.get(stale).filter(|r| !r.is_empty());
        let Some(recorded) = recorded else {
            tracing::info!("[skills] keeping dead-session claim '{stale}': no recorded content fingerprint (a legacy claim) — cannot verify it's still Loom's own, so not deleting");
            continue;
        };
        if !matches_recorded(fingerprint_skill_dir(&UserRoot(c.target_dir.join(stale))).as_deref(), Some(recorded), || None) {
            tracing::info!("[skills] keeping dead-session claim '{stale}': on-disk content doesn't match any recorded Loom placement (edited, or files added) — not deleting");
            continue;
        }
        let _ = remove_tree(&c.skills.root, &as_refs(&c.skills.with(&[stale])));
    }
}

fn reclaim_shared(c: &Claims<'_>, side: &mut Sidecar) -> Vec<String> {
    let now = c.env.clock.now_ms();
    let now_f = now as f64;
    let mut pending: Ordered<Pending> = side.pending.clone();
    for stale in c.dead_claimed {
        let Some(recorded) = side.last_placed.get(stale).filter(|r| !r.is_empty()).cloned() else {
            if !pending.contains(stale) {
                tracing::info!("[skills] keeping dead-session claim '{stale}' (shared cwd): no recorded content fingerprint (a legacy claim) — cannot verify it's still Loom's own, so not reclaiming");
            }
            side.record_released(stale, ReleaseReason::UnverifiableLegacy, now_f);
            continue;
        };
        match pending.get(stale).cloned() {
            Some(mut p) => {
                for fp in recorded {
                    if !p.dead_fingerprints.contains(&fp) {
                        p.dead_fingerprints.push(fp);
                    }
                }
                pending.insert(stale, p);
            }
            None => pending.insert(stale, Pending { dead_fingerprints: recorded, first_seen_at: now_f }),
        }
    }

    let mut reclaimable = Vec::new();
    for name in pending.keys() {
        let Some(rec) = pending.get(&name).cloned() else { continue };
        if c.other_claimed.contains(&name) {
            pending.remove(&name);
            continue;
        }
        let target = c.target_dir.join(&name);
        if !target.exists() {
            pending.remove(&name);
            continue;
        }
        let current = fingerprint_skill_dir(&UserRoot(target.clone()));
        if !matches_recorded(current.as_deref(), Some(&rec.dead_fingerprints), || None) {
            tracing::info!("[skills] keeping dead-session claim '{name}' (shared cwd): on-disk content doesn't match any recorded Loom placement (edited, or files added) — not reclaiming");
            pending.remove(&name);
            side.record_released(&name, ReleaseReason::Modified, now_f);
            continue;
        }
        let Some(current) = current else { continue };
        if now_f - rec.first_seen_at > PENDING_MAX_AGE_MS {
            tracing::info!("[skills] giving up on dead-session claim '{name}' (shared cwd): still unresolved after the age bound — dropping the pending-reclaim record, never acting on it again");
            pending.remove(&name);
            side.record_released(&name, ReleaseReason::Abandoned, now_f);
            continue;
        }
        let wanted = c.want.contains(&name);
        let Some(repo_root) = innermost_git_repo_root(&target) else {
            if wanted {
                reclaimable.push(name.clone());
                pending.remove(&name);
            }
            continue;
        };
        let key = cache_key(c.cwd, &name);
        let entry = lock(&c.shared.cache).get(&key).cloned();
        if let Some(entry) = entry {
            if entry.negative && entry.fingerprint == current && entry.expires_at > now {
                continue;
            }
            if entry.expires_at <= now || entry.fingerprint != current {
                lock(&c.shared.cache).remove(&key);
            } else if wanted {
                lock(&c.shared.cache).remove(&key);
                reclaimable.push(name.clone());
                pending.remove(&name);
                continue;
            } else {
                continue;
            }
        }
        kick_untracked_check(c.env, c.shared, c.cwd, &name, &current, &repo_root, &target);
    }

    for name in drop_oldest(&mut pending, PENDING_MAX, |p| p.first_seen_at) {
        tracing::info!("[skills] dropping pending-reclaim record for '{name}' (shared cwd): over the per-cwd cap — never acting on it");
        side.record_released(&name, ReleaseReason::Abandoned, now_f);
    }
    side.pending = pending;
    reclaimable
}

#[cfg(test)]
mod tests;
