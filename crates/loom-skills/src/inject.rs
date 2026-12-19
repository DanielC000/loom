//! Delivering the store's skills to a session: a COPY of each into `<cwd>/.claude/skills`, recorded per session so concurrent sessions that
//! share a working directory never strip one another's, and never touching a skill the repo owns. TS: `skills/inject.ts`.
//!
//! Synchronous and filesystem-only, like the store: a caller runs it on the blocking pool. Every public entry takes the store-wide
//! [`crate::StoreLock`] for its whole call, so no injection, readopt or release read can interleave with a store write; the inner functions
//! are private and never lock again.

mod env;
mod fingerprint;
mod git_exclude;
mod manifest;
mod ordered;
mod place;
mod reclaim;
mod released;
mod sidecar;
mod target;
#[cfg(test)]
mod testing;
mod trust;

use std::fmt;
use std::io;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub use env::{comparison_key, Clock, FailClosedTrackedCheck, FsGitDirs, GitDirs, InjectEnv, SystemClock, TrackedCheck};
pub use fingerprint::fingerprint_skill_dir;
pub use released::{
    ReAdoptCode, ReAdoptRefusal, ReAdoptResult, ReleasedDiffFile, ReleasedDiffFileContent, ReleasedDiffSummary, ReleasedSkill, Tracked,
};
pub use sidecar::ReleaseReason;
pub use target::is_worktree_cwd;

use fingerprint::matches_recorded;
use git_exclude::hide_from_git;
use manifest::{manifest_json, read_manifest, MANIFEST};
use place::{
    apply_placement_transforms, copy_skill_atomic, quarantine_undeliverable_dest, would_place_fingerprint, OBSIDIAN_FRAGMENT_SKILLS,
};
use reclaim::{settle_dead_claims, Claims, Shared};
use sidecar::{read_sidecar, FINGERPRINTS_FILE};
use target::{as_refs, locate, Placement};
use trust::Trust;

use loom_contract::profile::agent_guard::is_locked_profile_role;

use crate::fs_guard::{remove_tree, write_atomic_unique, UserRoot};
use crate::text::is_valid_skill_name;

/// Skills withheld from the deliver-all default unless the session was granted the named capability AND works in its own worktree. Delivery
/// hygiene, not a security boundary (decision 31f997e7).
pub const CAPABILITY_BOUND_SKILLS: &[(&str, &str)] = &[("loom-shadcn", "shadcn")];

/// `roleDoctrineSkillName`: the store skill carrying a role's operating doctrine. A role in this list always gets it, whatever the subset.
pub fn role_doctrine_skill_name(role: Option<&str>) -> Option<&'static str> {
    Some(match role? {
        "worker" => "worker",
        "manager" => "orchestrate",
        "platform" => "platform-lead",
        "auditor" => "platform-audit",
        "workspace-auditor" => "workspace-audit",
        "setup" => "setup-assistant",
        _ => return None,
    })
}

const MANIFEST_TMP_GLOB: &str = ".loom-skills.json.*.loom.tmp";
const FINGERPRINTS_TMP_GLOB: &str = ".loom-skills-fingerprints.json.*.loom.tmp";

pub struct InjectArgs<'a> {
    pub cwd: &'a Path,
    pub session_id: &'a str,
    /// A profile-pinned subset. Empty or absent delivers every store skill the role may have.
    pub subset: Option<&'a [String]>,
    pub role: Option<&'a str>,
    /// The project's Obsidian preflight is on: the fragment goes on the two skills that take it.
    pub obsidian_enabled: bool,
    /// Whether ANOTHER session id in the manifest is live or starting. Absent: no pruning at all. A panic for one id keeps that entry.
    pub is_session_live: Option<&'a dyn Fn(&str) -> bool>,
    pub granted_capabilities: &'a [String],
    pub capability_bindings: &'a [(&'a str, &'a str)],
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct InjectOutcome {
    /// Every name this call placed, or another live session sharing the cwd claims: everything in the directory that is Loom's own doing.
    pub claimed_names: Vec<String>,
    /// Name to the fingerprint THIS process recorded placing there. A name this process never placed is absent, so a forged sidecar entry is
    /// never believed (decision 015fdb23).
    pub claimed_fingerprints: Vec<(String, String)>,
}

#[derive(Debug)]
pub enum InjectError {
    Io(io::Error),
    /// Some copy never landed. Everything that did land was recorded first.
    Undelivered {
        target: PathBuf,
        names: Vec<String>,
    },
}

impl fmt::Display for InjectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(e) => write!(f, "{e}"),
            Self::Undelivered { target, names } => {
                write!(f, "injectSkills: failed to deliver {} skill(s) to {}: {}", names.len(), target.display(), names.join(", "))
            }
        }
    }
}

impl std::error::Error for InjectError {}

#[derive(Clone)]
pub struct Injector {
    env: InjectEnv,
    shared: Arc<Shared>,
}

fn push_unique(v: &mut Vec<String>, n: &str) {
    if !v.iter().any(|x| x == n) {
        v.push(n.to_owned());
    }
}

/// The store's skill directories with a valid name, sorted. `None` when there is no store yet.
fn store_names(store: &crate::SkillStore) -> Option<Vec<String>> {
    let mut names: Vec<String> = std::fs::read_dir(store.skills_dir())
        .ok()?
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| is_valid_skill_name(n))
        .collect();
    names.sort();
    Some(names)
}

impl Injector {
    pub fn new(env: InjectEnv) -> Self {
        Self { env, shared: Arc::default() }
    }

    pub(crate) fn env(&self) -> &InjectEnv {
        &self.env
    }

    fn record_placed(&self, cwd: &Path, name: &str, fingerprint: &str) {
        self.shared.record_placed(&comparison_key(&cwd.to_string_lossy()), name, fingerprint);
    }

    /// Joins the git-tracked checks still running; a test's way to wait for one without a sleep.
    #[cfg(test)]
    pub(crate) fn wait_for_checks(&self) {
        self.shared.wait_for_checks();
    }

    /// `injectSkills`. Takes the store lock for the whole call.
    pub fn inject_skills(&self, args: &InjectArgs<'_>) -> Result<InjectOutcome, InjectError> {
        self.env.store.lock().run(|| self.inject_locked(args))
    }

    fn inject_locked(&self, args: &InjectArgs<'_>) -> Result<InjectOutcome, InjectError> {
        let (env, cwd) = (&self.env, args.cwd);
        let Some(store_names) = store_names(&env.store) else { return Ok(InjectOutcome::default()) };
        let Some(located) = locate(cwd, "injection") else { return Ok(InjectOutcome::default()) };
        let Some(placement) = Placement::create(cwd, &located).map_err(InjectError::Io)? else {
            tracing::warn!(
                "[skills] refusing injection: {} does not resolve inside {} — injection skipped",
                located.target_dir.display(),
                cwd.display()
            );
            return Ok(InjectOutcome::default());
        };
        let (skills, claude) = (placement.skills(), placement.claude());
        let trust = Trust::load(&env.store);
        let worktree_cwd = is_worktree_cwd(&env.worktrees_dir, cwd);
        let locked_role = args.role.is_some_and(is_locked_profile_role);

        let passes_capability_gate = |n: &str| match args.capability_bindings.iter().find(|(skill, _)| *skill == n) {
            None => true,
            Some((_, slug)) => worktree_cwd && args.granted_capabilities.iter().any(|g| g == slug),
        };
        let mut want: Vec<String> = match args.subset.filter(|s| !s.is_empty()) {
            Some(subset) => store_names.iter().filter(|n| subset.contains(n)).cloned().collect(),
            None => store_names
                .iter()
                .filter(|n| (!locked_role || trust.trusted_for_locked_role(n)) && passes_capability_gate(n))
                .cloned()
                .collect(),
        };
        if let Some(doctrine) =
            role_doctrine_skill_name(args.role).filter(|d| store_names.iter().any(|n| n == d) && !want.iter().any(|w| w == d))
        {
            if !locked_role || trust.trusted_for_locked_role(doctrine) {
                want.push(doctrine.to_owned());
            } else {
                tracing::warn!("[skills] withholding role-doctrine skill '{doctrine}' from a locked role's session: its store copy is agent-written, not human/bundled-trusted");
            }
        }

        let manifest_path = located.target_dir.join(MANIFEST);
        let mut manifest = read_manifest(&manifest_path, args.session_id);
        let sidecar_path = located.target_dir.join(FINGERPRINTS_FILE);
        let mut side = read_sidecar(&sidecar_path);
        if worktree_cwd {
            // A worktree is one session's alone: its dead claims are deleted at once, so no pending record is ever kept there.
            side.pending = Default::default();
        }
        let now = env.clock.now_ms() as f64;

        let mut dead_claimed: Vec<String> = Vec::new();
        if let Some(is_live) = args.is_session_live {
            for sid in manifest.keys() {
                if sid == args.session_id {
                    continue;
                }
                if catch_unwind(AssertUnwindSafe(|| is_live(&sid))).unwrap_or(true) {
                    continue;
                }
                for n in manifest.get(&sid).into_iter().flatten() {
                    push_unique(&mut dead_claimed, n);
                }
                manifest.remove(&sid);
            }
        }
        let my_prev: Vec<String> = manifest.get(args.session_id).cloned().unwrap_or_default();
        let mut other_claimed: Vec<String> = Vec::new();
        for n in manifest.iter().filter(|(sid, _)| *sid != args.session_id).flat_map(|(_, names)| names) {
            push_unique(&mut other_claimed, n);
        }

        let reclaimable_now = settle_dead_claims(
            &Claims {
                env,
                shared: &self.shared,
                cwd,
                target_dir: &located.target_dir,
                skills: &skills,
                want: &want,
                dead_claimed: &dead_claimed,
                other_claimed: &other_claimed,
                worktree_cwd,
            },
            &mut side,
        );

        let mut fragment: Option<String> = None;
        if args.obsidian_enabled && want.iter().any(|n| OBSIDIAN_FRAGMENT_SKILLS.contains(&n.as_str())) {
            match std::fs::read(&env.obsidian_fragment) {
                Ok(b) => fragment = Some(String::from_utf8_lossy(&b).into_owned()),
                Err(_) if env.obsidian_fragment.as_os_str().is_empty() => {
                    tracing::warn!("[skills] obsidian preflight fragment unavailable: no package assets directory was found");
                }
                Err(e) => tracing::warn!("[skills] obsidian preflight fragment unavailable at {}: {e}", env.obsidian_fragment.display()),
            }
        }

        let cwd_key = comparison_key(&cwd.to_string_lossy());
        let (mut placed, mut failed): (Vec<String>, Vec<String>) = (Vec::new(), Vec::new());
        for name in &want {
            let dest = skills.path().join(name);
            let exists = dest.exists();
            let claimed_by_me_or_other = my_prev.contains(name) || other_claimed.contains(name);
            // A directory nobody claims is the repo's own project-local skill of that name, and is never touched.
            if exists && !claimed_by_me_or_other && !reclaimable_now.contains(name) && !side.readopted.contains(name) {
                continue;
            }
            // A claimed directory, or a re-adopted one (decision 8b38b920: it has a recorded fingerprint like any other), is re-copied only
            // while it still matches what some Loom placement last wrote or what placement would write now.
            if exists && (claimed_by_me_or_other || side.readopted.contains(name)) {
                let recorded = side.last_placed.get(name).cloned();
                let current = fingerprint_skill_dir(&UserRoot(dest.clone()));
                if !matches_recorded(current.as_deref(), recorded.as_deref(), || {
                    would_place_fingerprint(env, &trust, name, args.obsidian_enabled)
                }) {
                    tracing::info!("[skills] keeping hand-modified copy of '{name}' at {}: on-disk content doesn't match any current claimant's last placement (edited, or files added) — not overwriting", dest.display());
                    side.record_released(name, ReleaseReason::Modified, now);
                    if side.readopted.remove(name).is_some() {
                        tracing::info!("[skills] '{name}' at {} was re-adopted but has since been hand-edited again — dropping its stale re-adopted marker", cwd.display());
                    }
                    continue;
                }
            }
            if !copy_skill_atomic(&env.store.skills_dir().join(name), &skills, name) {
                failed.push(name.clone());
                continue;
            }
            if !apply_placement_transforms(&trust, &env.store, &skills, name, fragment.as_deref(), false) {
                quarantine_undeliverable_dest(&skills, &claude, name);
                failed.push(name.clone());
                continue;
            }
            placed.push(name.clone());
            if let Some(fp) = fingerprint_skill_dir(&UserRoot(dest.clone())) {
                side.last_placed.insert(name, vec![fp.clone()]);
                self.shared.record_placed(&cwd_key, name, &fp);
            }
            side.clear_released(name, cwd, "re-placed by a live session");
            if side.readopted.remove(name).is_some() {
                tracing::info!(
                    "[skills] '{name}' at {} was claimed by a live session — its re-adopted marker is no longer needed",
                    cwd.display()
                );
            }
        }

        for stale in &my_prev {
            if want.contains(stale) || other_claimed.contains(stale) {
                continue;
            }
            let target = skills.path().join(stale);
            let recorded = side.last_placed.get(stale).cloned();
            let current = fingerprint_skill_dir(&UserRoot(target.clone()));
            if !matches_recorded(current.as_deref(), recorded.as_deref(), || {
                would_place_fingerprint(env, &trust, stale, args.obsidian_enabled)
            }) {
                tracing::info!("[skills] keeping hand-modified copy of '{stale}' at {}: on-disk content doesn't match any current claimant's last placement (edited, or files added) — not pruning", target.display());
                side.record_released(stale, ReleaseReason::Modified, now);
                continue;
            }
            let _ = remove_tree(&skills.root, &as_refs(&skills.with(&[stale])));
            side.clear_released(stale, cwd, "pruned after its content matched Loom's last placement again");
        }

        manifest.insert(args.session_id, placed.clone());
        persist(&placement, &skills.with(&[MANIFEST]), &manifest_json(&manifest), &manifest_path);
        side.bound_released();
        side.bound_readopted();
        persist(&placement, &skills.with(&[FINGERPRINTS_FILE]), &side.to_json(), &sidecar_path);
        if let Some(common) = env.git.common_dir(cwd) {
            let mut hidden = placed.clone();
            hidden.extend([MANIFEST, FINGERPRINTS_FILE, MANIFEST_TMP_GLOB, FINGERPRINTS_TMP_GLOB].map(str::to_owned));
            hide_from_git(&common, &hidden);
        }

        if !failed.is_empty() {
            return Err(InjectError::Undelivered { target: located.target_dir, names: failed });
        }
        let mut claimed_names = placed;
        for n in &other_claimed {
            push_unique(&mut claimed_names, n);
        }
        let claimed_fingerprints = self.shared.placed_for(&cwd_key, &claimed_names);
        Ok(InjectOutcome { claimed_names, claimed_fingerprints })
    }
}

/// `JSON.stringify(value, null, 2)`: two-space indent, keys in insertion order, no trailing newline.
fn pretty_bytes(value: &serde_json::Value) -> Vec<u8> {
    serde_json::to_vec_pretty(value).unwrap_or_default()
}

/// Write one of the two JSON files atomically. A failure is non-fatal: the copies that landed stay, and the next call re-derives.
fn persist(placement: &Placement, comps: &[String], value: &serde_json::Value, shown: &Path) {
    let bytes = pretty_bytes(value);
    if let Err(e) = write_atomic_unique(&placement.root, &as_refs(comps), &bytes) {
        tracing::warn!("[skills] failed to write {}: {e}", shown.display());
    }
}

#[cfg(test)]
mod tests;
