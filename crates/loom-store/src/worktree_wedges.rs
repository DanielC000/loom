//! The worktree directories whose removal was force-killed on timeout, retried on a slow cadence until a long give-up bound parks them for a human.
//! TS: `Db.rawWedgedWorktrees`, `listWedgedWorktrees`, `getWedgedWorktree`, `recordWorktreeWedgeAttempt`, `markWorktreeNeedsHuman`,
//! `clearWedgedWorktree` and `collapseWedgedByIdentity` (db.ts 2158 and 6049 to 6134). One JSON array in `app_meta`; see `meta_blob.rs`.
//!
//! Pure bookkeeping: whether to give up is the caller's policy.
//!
//! @decision 40b63f1c: never compare these paths with `==`, and never drop the raw rows of an identity when only the first one matched.

use loom_contract::worktree_identity::worktree_identity_key;
use rusqlite::Connection;
use serde::Serialize;
use serde_json::Value;

use crate::meta_blob::{self, bool_field, count_field, str_field, BlobRow};
use crate::time::iso_now;
use crate::{Store, StoreError};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WedgedWorktree {
    pub worktree_path: String,
    /// The canonical repo path, carried so the background sweep can retry the removal without a session lookup.
    pub repo_path: String,
    pub first_wedged_at: String,
    pub last_attempt_at: String,
    pub attempts: u64,
    pub reason: String,
    pub needs_human: bool,
}

impl BlobRow for WedgedWorktree {
    const KEY: &'static str = "worktree_wedged";

    fn parse(row: &Value) -> Option<Self> {
        Some(Self {
            worktree_path: str_field(row, "worktreePath")?,
            repo_path: str_field(row, "repoPath")?,
            first_wedged_at: str_field(row, "firstWedgedAt")?,
            last_attempt_at: str_field(row, "lastAttemptAt")?,
            attempts: count_field(row, "attempts")?,
            reason: str_field(row, "reason")?,
            needs_human: bool_field(row, "needsHuman")?,
        })
    }
}

fn same_identity(entry: &WedgedWorktree, key: &str) -> bool {
    worktree_identity_key(&entry.worktree_path) == key
}

/// `collapseWedgedByIdentity`: one entry per identity, in order of first appearance. A group of more than one folds fail closed: `needs_human` is the
/// OR, `attempts` the MAX (never under-reported), `last_attempt_at` the latest, and everything else (path, repo, reason, `first_wedged_at`) is the
/// earliest entry's, so the provenance is one row's.
pub(crate) fn collapse_by_identity(entries: Vec<WedgedWorktree>) -> Vec<WedgedWorktree> {
    let mut groups: Vec<(String, WedgedWorktree)> = Vec::new();
    for entry in entries {
        let key = worktree_identity_key(&entry.worktree_path);
        match groups.iter_mut().find(|(k, _)| *k == key) {
            Some((_, folded)) => *folded = fold_pair(folded.clone(), entry),
            None => groups.push((key, entry)),
        }
    }
    groups.into_iter().map(|(_, entry)| entry).collect()
}

/// Folds one more entry of an identity into the running one; folding left to right gives the group rule above (an earlier or equal `first_wedged_at`
/// keeps the running entry's own fields).
fn fold_pair(running: WedgedWorktree, next: WedgedWorktree) -> WedgedWorktree {
    let needs_human = running.needs_human || next.needs_human;
    let attempts = running.attempts.max(next.attempts);
    let last_attempt_at = running.last_attempt_at.clone().max(next.last_attempt_at.clone());
    let earliest = if running.first_wedged_at <= next.first_wedged_at { running } else { next };
    WedgedWorktree { needs_human, attempts, last_attempt_at, ..earliest }
}

fn collapsed_entry(raw: &[WedgedWorktree], key: &str) -> Option<WedgedWorktree> {
    collapse_by_identity(raw.to_vec()).into_iter().find(|e| same_identity(e, key))
}

fn without_identity(raw: Vec<WedgedWorktree>, key: &str) -> Vec<WedgedWorktree> {
    raw.into_iter().filter(|e| !same_identity(e, key)).collect()
}

/// A first sighting is `attempts: 1`, not parked; a repeat bumps the attempt count and keeps `first_wedged_at`. Returns the whole new list and the entry.
pub(crate) fn with_attempt(
    raw: Vec<WedgedWorktree>,
    worktree_path: &str,
    repo_path: &str,
    reason: &str,
    now: &str,
) -> (Vec<WedgedWorktree>, WedgedWorktree) {
    let key = worktree_identity_key(worktree_path);
    let updated = match collapsed_entry(&raw, &key) {
        Some(existing) => WedgedWorktree {
            repo_path: repo_path.to_owned(),
            last_attempt_at: now.to_owned(),
            attempts: existing.attempts + 1,
            reason: reason.to_owned(),
            ..existing
        },
        None => WedgedWorktree {
            worktree_path: worktree_path.to_owned(),
            repo_path: repo_path.to_owned(),
            first_wedged_at: now.to_owned(),
            last_attempt_at: now.to_owned(),
            attempts: 1,
            reason: reason.to_owned(),
            needs_human: false,
        },
    };
    let mut next = without_identity(raw, &key);
    next.push(updated.clone());
    (next, updated)
}

/// Parks the identity. Always answers a list once the entry exists, even when it was already parked, so a legacy duplicate pair is healed by the first
/// write. The flag is true when this call did the parking.
pub(crate) fn with_needs_human(raw: Vec<WedgedWorktree>, worktree_path: &str) -> (Option<Vec<WedgedWorktree>>, bool) {
    let key = worktree_identity_key(worktree_path);
    let Some(entry) = collapsed_entry(&raw, &key) else { return (None, false) };
    let flipped = !entry.needs_human;
    let mut next = without_identity(raw, &key);
    next.push(WedgedWorktree { needs_human: true, ..entry });
    (Some(next), flipped)
}

/// No list when the identity was not tracked: nothing to write.
pub(crate) fn without_worktree(raw: Vec<WedgedWorktree>, worktree_path: &str) -> Option<Vec<WedgedWorktree>> {
    let before = raw.len();
    let next = without_identity(raw, &worktree_identity_key(worktree_path));
    (next.len() != before).then_some(next)
}

pub(crate) fn list(conn: &Connection) -> Result<Vec<WedgedWorktree>, StoreError> {
    Ok(collapse_by_identity(meta_blob::load(conn)?))
}

pub(crate) fn get(conn: &Connection, worktree_path: &str) -> Result<Option<WedgedWorktree>, StoreError> {
    let key = worktree_identity_key(worktree_path);
    Ok(list(conn)?.into_iter().find(|e| same_identity(e, &key)))
}

pub(crate) fn record_attempt(conn: &Connection, worktree_path: &str, repo_path: &str, reason: &str) -> Result<WedgedWorktree, StoreError> {
    meta_blob::update(conn, |raw| {
        let (next, entry) = with_attempt(raw, worktree_path, repo_path, reason, &iso_now());
        (Some(next), entry)
    })
}

pub(crate) fn mark_needs_human(conn: &Connection, worktree_path: &str) -> Result<bool, StoreError> {
    meta_blob::update(conn, |raw| with_needs_human(raw, worktree_path))
}

pub(crate) fn clear(conn: &Connection, worktree_path: &str) -> Result<(), StoreError> {
    meta_blob::update::<WedgedWorktree, _>(conn, |raw| (without_worktree(raw, worktree_path), ()))
}

impl Store {
    /// Every tracked wedged worktree, one entry per real directory.
    pub async fn worktree_wedges(&self) -> Result<Vec<WedgedWorktree>, StoreError> {
        self.call(list).await
    }

    pub async fn worktree_wedge(&self, worktree_path: String) -> Result<Option<WedgedWorktree>, StoreError> {
        self.call(move |conn| get(conn, &worktree_path)).await
    }

    /// One more failed removal of `worktree_path`: creates the entry or bumps its attempts. Returns the entry as stored.
    pub async fn worktree_wedge_record_attempt(
        &self,
        worktree_path: String,
        repo_path: String,
        reason: String,
    ) -> Result<WedgedWorktree, StoreError> {
        self.call(move |conn| record_attempt(conn, &worktree_path, &repo_path, &reason)).await
    }

    /// Parks the directory for a human. True when this call parked it; false when it was not tracked or was already parked.
    pub async fn worktree_wedge_mark_needs_human(&self, worktree_path: String) -> Result<bool, StoreError> {
        self.call(move |conn| mark_needs_human(conn, &worktree_path)).await
    }

    /// Drops the directory, every spelling of it. A no-op when it was not tracked.
    pub async fn worktree_wedge_clear(&self, worktree_path: String) -> Result<(), StoreError> {
        self.call(move |conn| clear(conn, &worktree_path)).await
    }
}

#[cfg(test)]
mod tests;
