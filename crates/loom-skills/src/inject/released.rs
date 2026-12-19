//! The released-skill library functions: list the copies Loom stopped managing, diff one against the current store, and re-adopt it after a
//! human reviewed it. The three `/api/projects/:id/skills/released*` routes are `loom-gateway`'s `released_skills_routes`. TS:
//! `skills/inject.ts` 1594 to 1909; decision 8b38b920.
//!
//! Each public method takes the store lock for its whole read-modify-write. The git-tracked check, which can take seconds, runs BEFORE the
//! lock is taken (never between the sidecar read and its write), exactly as the reference ran its one `await` first.

use std::path::Path;

use super::env::InjectEnv;
use super::fingerprint::fingerprint_skill_dir;
use super::place::{apply_placement_transforms, copy_skill_atomic, quarantine_undeliverable_dest};
use super::reclaim::{innermost_git_repo_root, pathspec_of};
use super::sidecar::{read_sidecar, Readopted, ReleaseReason, FINGERPRINTS_FILE};
use super::target::{locate, per_skill_dir_escapes, Located, Placement};
use super::trust::Trust;
use super::{persist, Injector};
use crate::fs_guard::{read_text_unlinked, walk_files, LinkRule, UserRoot};
use crate::text::is_valid_skill_name;

/// Whether a released copy has a git-tracked file under it. `Unknown` is a check that could not be answered, never folded into either answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tracked {
    Tracked,
    Untracked,
    Unknown,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ReleasedSkill {
    pub name: String,
    pub reason: ReleaseReason,
    pub first_seen_at: f64,
    pub tracked: Tracked,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleasedDiffFile {
    pub path: String,
    pub differs: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ReleasedDiffSummary {
    pub name: String,
    pub reason: ReleaseReason,
    pub first_seen_at: f64,
    /// The on-disk fingerprint right now, to hand back to [`Injector::readopt_released_skill`] so a hand edit made after the diff was read is
    /// refused. `None`: cannot verify, never readoptable.
    pub current_fingerprint: Option<String>,
    pub tracked: Tracked,
    pub files: Vec<ReleasedDiffFile>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleasedDiffFileContent {
    pub path: String,
    pub on_disk: Option<String>,
    pub store: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReAdoptCode {
    NotReleased,
    FingerprintMismatch,
    Tracked,
    TrackUnknown,
    CopyFailed,
}

impl ReAdoptCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotReleased => "not-released",
            Self::FingerprintMismatch => "fingerprint-mismatch",
            Self::Tracked => "tracked",
            Self::TrackUnknown => "track-unknown",
            Self::CopyFailed => "copy-failed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReAdoptRefusal {
    pub code: ReAdoptCode,
    pub message: String,
}

pub type ReAdoptResult = Result<(), ReAdoptRefusal>;

fn refuse(code: ReAdoptCode, message: impl Into<String>) -> ReAdoptResult {
    Err(ReAdoptRefusal { code, message: message.into() })
}

const UNRESOLVED: &str =
    "this project's skills directory could not be safely resolved (a symlink/junction escapes its working directory) — refusing";

fn escapes_message(name: &str) -> String {
    format!("'{name}' at this project is itself a symlink/junction escaping its working directory — refusing")
}

fn utf16_order(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

impl Injector {
    /// `gitTrackedState`: no repository up-tree is `Untracked`; an unanswerable check is `Unknown`, which every writer refuses on.
    fn tracked_state(&self, target: &Path) -> Tracked {
        let Some(root) = innermost_git_repo_root(target) else { return Tracked::Untracked };
        let spec = pathspec_of(&root, target);
        match self.env().tracked.tracked_files(&root, if spec.is_empty() { "." } else { &spec }) {
            Some(files) if files.is_empty() => Tracked::Untracked,
            Some(_) => Tracked::Tracked,
            None => {
                tracing::warn!(
                    "[skills] tracked-check failed for {} (treating as unknown, refusing a readopt until it can be verified)",
                    target.display()
                );
                Tracked::Unknown
            }
        }
    }

    /// `batchGitTrackedStates`: one listing for every name that shares the skills directory's own repository; a name inside a nested repository
    /// of its own gets its own check.
    fn tracked_states(&self, target_dir: &Path, names: &[String]) -> Vec<Tracked> {
        let Some(shared) = innermost_git_repo_root(target_dir) else { return vec![Tracked::Untracked; names.len()] };
        let spec = pathspec_of(&shared, target_dir);
        let listing = self.env().tracked.tracked_files(&shared, if spec.is_empty() { "." } else { &spec });
        names
            .iter()
            .map(|name| {
                let own = target_dir.join(name);
                if innermost_git_repo_root(&own).as_deref() != Some(shared.as_path()) {
                    return self.tracked_state(&own);
                }
                let Some(files) = &listing else { return Tracked::Unknown };
                let rel = if spec.is_empty() { name.clone() } else { format!("{spec}/{name}") };
                if files.iter().any(|f| *f == rel || f.starts_with(&format!("{rel}/"))) {
                    Tracked::Tracked
                } else {
                    Tracked::Untracked
                }
            })
            .collect()
    }

    /// `releasedSkillsAt`: every released copy at `cwd`, by name. A missing or corrupt sidecar, or an escaping `.claude`, reads as none.
    pub fn released_skills_at(&self, cwd: &Path) -> Vec<ReleasedSkill> {
        let listed = self.env().store.lock().run(|| {
            let located = locate(cwd, "released-skill list")?;
            let side = read_sidecar(&located.target_dir.join(FINGERPRINTS_FILE));
            let mut rows: Vec<(String, ReleaseReason, f64)> =
                side.released.iter().map(|(n, r)| (n.to_owned(), r.reason, r.first_seen_at)).collect();
            rows.sort_by(|a, b| utf16_order(&a.0, &b.0));
            Some((located, rows))
        });
        let Some((located, rows)) = listed else { return Vec::new() };
        let names: Vec<String> = rows.iter().map(|r| r.0.clone()).collect();
        let tracked = self.tracked_states(&located.target_dir, &names);
        rows.into_iter()
            .zip(tracked)
            .map(|((name, reason, first_seen_at), tracked)| ReleasedSkill { name, reason, first_seen_at, tracked })
            .collect()
    }

    /// The live released record of `name` and its per-skill directory, after the escape checks. Under the lock only.
    fn released_target(&self, cwd: &Path, name: &str, action: &str) -> Option<(Located, super::sidecar::Released)> {
        if !is_valid_skill_name(name) {
            return None;
        }
        let located = locate(cwd, action)?;
        let rec = *read_sidecar(&located.target_dir.join(FINGERPRINTS_FILE)).released.get(name)?;
        if per_skill_dir_escapes(cwd, &located.target_dir.join(name)) {
            tracing::warn!("[skills] refusing released-skill diff: '{name}' at {} is itself a symlink/junction escaping this working directory — skipped", cwd.display());
            return None;
        }
        Some((located, rec))
    }

    /// The two sides of one diff file, `(store, on disk)`: neither read follows a link below its skill directory, the store's under the
    /// store's rule and the project's copy under a user directory's.
    fn diff_sides(&self, name: &str, dest: &Path, rel: &str) -> (Option<String>, Option<String>) {
        let store_dir = self.env().store.skills_dir().join(name);
        (read_text_unlinked(&store_dir, LinkRule::AnyReparsePoint, rel), read_text_unlinked(dest, LinkRule::NameSurrogate, rel))
    }

    fn tracked_relative_paths(&self, name: &str, dest: &Path) -> Vec<String> {
        let mut rels = walk_files(&self.env().store.skills_dir().join(name));
        for rel in walk_files(dest) {
            if !rels.contains(&rel) {
                rels.push(rel);
            }
        }
        rels.sort_by(|a, b| utf16_order(a, b));
        rels
    }

    /// `releasedSkillDiffSummary`: `None` unless `name` is currently released at `cwd` and its directory does not escape.
    pub fn released_skill_diff_summary(&self, cwd: &Path, name: &str) -> Option<ReleasedDiffSummary> {
        let store = self.env().store.clone();
        let (located, rec, fp, files) = store.lock().run(|| {
            let (located, rec) = self.released_target(cwd, name, "released-skill diff")?;
            let dest = located.target_dir.join(name);
            let files: Vec<ReleasedDiffFile> = self
                .tracked_relative_paths(name, &dest)
                .into_iter()
                .map(|path| {
                    let (in_store, on_disk) = self.diff_sides(name, &dest, &path);
                    ReleasedDiffFile { path, differs: on_disk != in_store }
                })
                .collect();
            Some((located, rec, fingerprint_skill_dir(&UserRoot(dest)), files))
        })?;
        let tracked = self.tracked_state(&located.target_dir.join(name));
        Some(ReleasedDiffSummary {
            name: name.to_owned(),
            reason: rec.reason,
            first_seen_at: rec.first_seen_at,
            current_fingerprint: fp,
            tracked,
            files,
        })
    }

    /// `releasedSkillDiffFile`: one file's two sides. `rel` is validated by membership in the live file set, never used as a path itself.
    pub fn released_skill_diff_file(&self, cwd: &Path, name: &str, rel: &str) -> Option<ReleasedDiffFileContent> {
        let store = self.env().store.clone();
        store.lock().run(|| {
            let (located, _) = self.released_target(cwd, name, "released-skill diff")?;
            let dest = located.target_dir.join(name);
            self.tracked_relative_paths(name, &dest).iter().any(|p| p == rel).then_some(())?;
            let (in_store, on_disk) = self.diff_sides(name, &dest, rel);
            Some(ReleasedDiffFileContent { path: rel.to_owned(), on_disk, store: in_store })
        })
    }

    /// `reAdoptReleasedSkill`, the human-only re-adopt: overwrite a released copy with the current store copy and mark it for the next live
    /// session there to claim. Never automatic. It refuses unless `expected_fingerprint` still matches the copy on disk (a hand edit made since
    /// the diff was read is never discarded unseen), and refuses a copy with a git-tracked file or whose tracked state cannot be verified.
    pub fn readopt_released_skill(&self, cwd: &Path, name: &str, expected_fingerprint: &str, obsidian_enabled: bool) -> ReAdoptResult {
        if !is_valid_skill_name(name) {
            return refuse(ReAdoptCode::NotReleased, "invalid skill name");
        }
        let Some(located) = locate(cwd, "readopt") else { return refuse(ReAdoptCode::CopyFailed, UNRESOLVED) };
        let dest = located.target_dir.join(name);
        if per_skill_dir_escapes(cwd, &dest) {
            return refuse(ReAdoptCode::CopyFailed, escapes_message(name));
        }
        let tracked = self.tracked_state(&dest);
        let store = self.env().store.clone();
        store.lock().run(|| self.readopt_locked(cwd, name, expected_fingerprint, obsidian_enabled, tracked))
    }

    fn readopt_locked(&self, cwd: &Path, name: &str, expected: &str, obsidian_enabled: bool, tracked: Tracked) -> ReAdoptResult {
        let env: &InjectEnv = self.env();
        let Some(located) = locate(cwd, "readopt") else { return refuse(ReAdoptCode::CopyFailed, UNRESOLVED) };
        let dest = located.target_dir.join(name);
        if per_skill_dir_escapes(cwd, &dest) {
            return refuse(ReAdoptCode::CopyFailed, escapes_message(name));
        }
        let sidecar_path = located.target_dir.join(FINGERPRINTS_FILE);
        let mut side = read_sidecar(&sidecar_path);
        if !side.released.contains(name) {
            return refuse(ReAdoptCode::NotReleased, format!("'{name}' is not currently released from Loom management at this project"));
        }
        if fingerprint_skill_dir(&UserRoot(dest.clone())).as_deref() != Some(expected) {
            return refuse(
                ReAdoptCode::FingerprintMismatch,
                "the on-disk copy has changed since you reviewed it — re-open the diff and try again",
            );
        }
        match tracked {
            Tracked::Unknown => {
                return refuse(ReAdoptCode::TrackUnknown, format!("'{name}' at this project: could not verify whether the copy is git-tracked — re-open the diff and try again once that can be checked"));
            }
            Tracked::Tracked => {
                return refuse(
                    ReAdoptCode::Tracked,
                    format!(
                        "'{name}' at this project has at least one git-tracked file under it — refusing to overwrite repo-owned content"
                    ),
                );
            }
            Tracked::Untracked => {}
        }
        let src = env.store.skills_dir().join(name);
        if !src.exists() {
            return refuse(ReAdoptCode::CopyFailed, format!("'{name}' no longer exists in the skill store"));
        }
        let fragment = if obsidian_enabled {
            std::fs::read(&env.obsidian_fragment).ok().map(|b| String::from_utf8_lossy(&b).into_owned())
        } else {
            None
        };
        let placement = match Placement::resolve(cwd, &located) {
            Ok(Some(p)) => p,
            _ => return refuse(ReAdoptCode::CopyFailed, UNRESOLVED),
        };
        let (skills, claude) = (placement.skills(), placement.claude());
        if !copy_skill_atomic(&src, &skills, name) {
            return refuse(
                ReAdoptCode::CopyFailed,
                format!("failed to re-adopt '{name}' — the previous on-disk copy may be left in place"),
            );
        }
        let trust = Trust::load(&env.store);
        if !apply_placement_transforms(&trust, &env.store, &skills, name, fragment.as_deref(), false) {
            quarantine_undeliverable_dest(&skills, &claude, name);
            return refuse(
                ReAdoptCode::CopyFailed,
                format!("'{name}' could not be safely delivered (its permission-widening content could not be stripped) and was withheld"),
            );
        }
        let Some(fp) = fingerprint_skill_dir(&UserRoot(dest.clone())) else {
            tracing::warn!("[skills] '{name}' at {}: re-adopt copy succeeded but its fingerprint could not be computed afterward — keeping it released so a human can still see and retry it", cwd.display());
            return refuse(
                ReAdoptCode::CopyFailed,
                format!("'{name}' was copied but its content could not be verified afterward — left released so you can retry"),
            );
        };
        side.released.remove(name);
        side.last_placed.insert(name, vec![fp.clone()]);
        self.record_placed(cwd, name, &fp);
        side.readopted.insert(name, Readopted { first_seen_at: env.clock.now_ms() as f64 });
        side.bound_readopted();
        persist(&placement, &skills.with(&[FINGERPRINTS_FILE]), &side.to_json(), &sidecar_path);
        tracing::info!("[skills] '{name}' at {} was re-adopted by a human: overwritten with the current store copy, awaiting the next live session there to claim it", cwd.display());
        Ok(())
    }
}

#[cfg(test)]
mod tests;
