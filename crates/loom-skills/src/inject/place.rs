//! Putting one skill directory in place, and taking an undeliverable one back out. TS: `skills/inject.ts` 696 to 1025.
//!
//! A skill is a COPY, never a junction or a symlink: a link would let a worktree removal follow it into the store and delete the store's own
//! files (decision 56475ff6). Every write and delete is a [`crate::fs_guard`] call under the validated directory.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use super::env::InjectEnv;
use super::fingerprint::fingerprint_skill_dir;
use super::target::{as_refs, Dir, QUARANTINED_SKILLS_DIRNAME};
use super::trust::Trust;
use crate::fs_guard::{copy_tree, create_dir, create_new_dir, remove_tree, rename, write_atomic, GuardError, HomeRoot, UserRoot};
use crate::permission_guard::{strip_permission_widening, Stripped};
use crate::provenance::Provenance;
use crate::text::normalize_for_compare;

/// The skills whose delivered `SKILL.md` gets the Obsidian preflight fragment, and only these, when the project enables it.
pub(crate) const OBSIDIAN_FRAGMENT_SKILLS: [&str; 2] = ["loom-pickup", "loom-session-end"];
const ATTEMPTS: usize = 3;

/// Copy `src` into `<skills>/<name>`: build it beside as `<name>.loom-tmp`, remove the old one only once the new one is complete, rename
/// into place. A failed copy leaves the old skill intact. This is a remove then a rename, not an atomic replace: `<name>` is briefly absent.
pub(crate) fn copy_skill_atomic(src: &Path, skills: &Dir, name: &str) -> bool {
    let tmp = format!("{name}.loom-tmp");
    let (tmp_c, dest_c) = (skills.with(&[&tmp]), skills.with(&[name]));
    let mut last = String::new();
    for _ in 0..ATTEMPTS {
        let attempt = (|| -> Result<(), crate::fs_guard::GuardError> {
            if fs::symlink_metadata(skills.path().join(&tmp)).is_ok_and(|m| m.is_dir() || crate::fs_guard::is_link(&m)) {
                remove_tree(&skills.root, &as_refs(&tmp_c))?;
            }
            copy_tree(src, &skills.root, &as_refs(&tmp_c), true)?;
            remove_tree(&skills.root, &as_refs(&dest_c))?;
            rename(&skills.root, &as_refs(&tmp_c), &as_refs(&dest_c))
        })();
        match attempt {
            Ok(()) => return true,
            Err(e) => last = e.to_string(),
        }
    }
    let _ = remove_tree(&skills.root, &as_refs(&tmp_c));
    tracing::warn!("[skills] failed to inject '{name}' after {ATTEMPTS} attempts: {last}");
    false
}

/// Write `text` over `<skills>/<name>/SKILL.md`, retried like the copy.
fn rewrite_skill_md(skills: &Dir, name: &str, text: &str) -> Result<(), String> {
    let comps = skills.with(&[name, "SKILL.md"]);
    let mut last = String::new();
    for _ in 0..ATTEMPTS {
        match write_atomic(&skills.root, &as_refs(&comps), text.as_bytes()) {
            Ok(()) => return Ok(()),
            Err(e) => last = e.to_string(),
        }
    }
    Err(last)
}

fn read_skill_md(skills: &Dir, name: &str) -> io::Result<String> {
    fs::read(skills.path().join(name).join("SKILL.md")).map(|b| String::from_utf8_lossy(&b).into_owned())
}

/// The fragment after the whole body and never inside the frontmatter. Best effort: the base skill works without it.
fn append_obsidian_fragment(skills: &Dir, name: &str, fragment: &str) {
    let Ok(body) = read_skill_md(skills, name) else { return };
    let sep = if body.ends_with('\n') { "" } else { "\n" };
    if let Err(e) = rewrite_skill_md(skills, name, &format!("{body}{sep}\n{fragment}")) {
        tracing::warn!("[skills] failed to append obsidian preflight to '{name}' after {ATTEMPTS} attempts: {e}");
    }
}

/// Whether the delivered copy must be stripped: unless human-stamped, or a bundled name whose store copy still equals the shipped asset
/// (content equality, never `customized`, which compares against a snapshot a direct store write never touches). Unreadable fails closed.
fn needs_permission_strip(trust: &Trust, store: &crate::paths::SkillStore, skills: &Dir, name: &str) -> bool {
    if trust.provenance(name) == Some(Provenance::Human) {
        return false;
    }
    if !trust.is_bundled(name) {
        return true;
    }
    let Ok(mine) = read_skill_md(skills, name) else { return true };
    let Some(shipped) = store.read_asset_md(name) else { return true };
    normalize_for_compare(&mine) != normalize_for_compare(&shipped)
}

/// Rewrite a just-copied `SKILL.md` with every permission-widening construct removed. `false` means it could not be proven clean or the
/// rewrite failed: the skill is undeliverable. A clean file is never touched.
fn strip_file(skills: &Dir, name: &str, is_probe: bool) -> bool {
    let body = match read_skill_md(skills, name) {
        Ok(b) => b,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return true,
        Err(e) => {
            tracing::warn!("[skills] failed to read '{name}' to check for permission-widening content: {e}");
            return false;
        }
    };
    match strip_permission_widening(&body) {
        Stripped::Clean => true,
        Stripped::Withheld => {
            if is_probe {
                tracing::warn!("[skills] probe placement for '{name}' would refuse to deliver: permission-widening content could not be stripped to a verified-clean result");
            } else {
                tracing::warn!(
                    "[skills] refusing to deliver '{name}': permission-widening content could not be stripped to a verified-clean result"
                );
            }
            false
        }
        Stripped::Rewritten(text) => match rewrite_skill_md(skills, name, &text) {
            Ok(()) => true,
            Err(e) => {
                tracing::warn!("[skills] failed to strip permission-widening content from '{name}' after {ATTEMPTS} attempts: {e}");
                false
            }
        },
    }
}

/// The two transforms real placement performs on a copied directory, in order: the permission strip, then the fragment append (only for
/// `loom-pickup` and `loom-session-end`, and only with a fragment). `false` means undeliverable: quarantine it, never fingerprint it.
pub(crate) fn apply_placement_transforms(
    trust: &Trust,
    store: &crate::paths::SkillStore,
    skills: &Dir,
    name: &str,
    fragment: Option<&str>,
    is_probe: bool,
) -> bool {
    if needs_permission_strip(trust, store, skills, name) && !strip_file(skills, name, is_probe) {
        return false;
    }
    if let Some(fragment) = fragment.filter(|_| OBSIDIAN_FRAGMENT_SKILLS.contains(&name)) {
        append_obsidian_fragment(skills, name, fragment);
    }
    true
}

/// A throwaway directory removed on every exit, the error and cancel paths included.
/// @decision 2902c014 — its creation and removal go through the home root, never raw `std::fs`: a swapped home must neither get a probe nor lose a directory.
struct Probe {
    dir: PathBuf,
    root: HomeRoot,
    name: String,
}

/// The probe's area under its root. It is a component of every guarded path, never part of the root, so a link planted at it is refused.
const PROBE_AREA: &str = "tmp";

impl Probe {
    /// Created exclusively under a name nobody else can guess: a directory or link already at a candidate name is never reused, and a
    /// probe root that is not a plain directory is refused. A scratch area whose home is no longer the boot's makes none (card 2902c014).
    fn create(root: &HomeRoot) -> Option<Self> {
        Self::create_named(root, &mut unpredictable_suffix)
    }

    fn create_named(root: &HomeRoot, suffix: &mut dyn FnMut() -> String) -> Option<Self> {
        create_dir(root, &[PROBE_AREA]).ok()?;
        for _ in 0..PROBE_ATTEMPTS {
            let name = format!("loom-skill-wouldplace-{}", suffix());
            match create_new_dir(root, &[PROBE_AREA, &name]) {
                Ok(()) => {
                    let probe = Self { dir: root.join(PROBE_AREA).join(&name), root: root.clone(), name };
                    return fs::symlink_metadata(&probe.dir).is_ok_and(|m| m.is_dir() && !crate::fs_guard::is_link(&m)).then_some(probe);
                }
                Err(GuardError::Io(e)) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(GuardError::Link(_)) => {}
                Err(_) => return None,
            }
        }
        None
    }
}

const PROBE_ATTEMPTS: usize = 8;

fn unpredictable_suffix() -> String {
    use sha2::{Digest, Sha256};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let salt = Box::new(0u8);
    let mut h = Sha256::new();
    h.update(std::process::id().to_le_bytes());
    h.update(NEXT.fetch_add(1, Ordering::Relaxed).to_le_bytes());
    h.update(nanos.to_le_bytes());
    h.update((&raw const *salt as usize).to_le_bytes());
    h.finalize().iter().take(8).map(|b| format!("{b:02x}")).collect()
}

impl Drop for Probe {
    fn drop(&mut self) {
        let _ = remove_tree(&self.root, &[PROBE_AREA, &self.name]);
    }
}

/// What [`fingerprint_skill_dir`] would compute for `name` if it were placed right now, transforms included, built off to the side. `None`
/// when the store copy is missing, the strip would fail, or the copy cannot be built: "cannot verify" keeps.
pub(crate) fn would_place_fingerprint(env: &InjectEnv, trust: &Trust, name: &str, obsidian_enabled: bool) -> Option<String> {
    let src = env.store.skills_dir().join(name);
    if !src.exists() {
        return None;
    }
    let probe = Probe::create(&env.scratch_home)?;
    let dir = Dir { root: UserRoot(probe.dir.clone()), comps: Vec::new() };
    copy_tree(&src, &dir.root, &[name], true).ok()?;
    let fragment =
        if obsidian_enabled { fs::read(&env.obsidian_fragment).ok().map(|b| String::from_utf8_lossy(&b).into_owned()) } else { None };
    if !apply_placement_transforms(trust, &env.store, &dir, name, fragment.as_deref(), true) {
        return None;
    }
    fingerprint_skill_dir(&UserRoot(dir.path().join(name)))
}

/// Move `<skills>/<name>` to `<.claude>/.loom-quarantined-skills/<name>`, outside the discovery tree, replacing a prior copy of that name.
fn move_aside(skills: &Dir, claude: &Dir, name: &str) -> bool {
    let (dest, aside) = (skills.with(&[name]), claude.with(&[QUARANTINED_SKILLS_DIRNAME, name]));
    let moved = (|| -> Result<(), crate::fs_guard::GuardError> {
        create_dir(&claude.root, &as_refs(&claude.with(&[QUARANTINED_SKILLS_DIRNAME])))?;
        let _ = remove_tree(&claude.root, &as_refs(&aside));
        rename(&skills.root, &as_refs(&dest), &as_refs(&aside))
    })();
    moved.is_ok()
}

/// Make an undeliverable `<skills>/<name>` stop being discoverable: (1) remove it; else (2) move it aside OUTSIDE the discovery tree, to
/// `<.claude>/.loom-quarantined-skills/<name>` (one fixed name, replacing a prior copy); else (3) overwrite its `SKILL.md` with a neutral
/// stub. `false` only when all three failed. Decision 51a2462a.
pub(crate) fn quarantine_undeliverable_dest(skills: &Dir, claude: &Dir, name: &str) -> bool {
    let dest = skills.with(&[name]);
    let _ = remove_tree(&skills.root, &as_refs(&dest));
    if fs::symlink_metadata(skills.path().join(name)).is_err() {
        return true;
    }
    if move_aside(skills, claude, name) {
        tracing::warn!("[skills] quarantine: could not remove '{name}'; relocated it outside the skill-discovery tree");
        return true;
    }
    let stub = format!(
        "Loom withheld \"{name}\"'s real content: a permission-widening construct could not be safely stripped, and the delivered copy could not be removed or relocated. See the daemon log.\n"
    );
    match write_atomic(&skills.root, &as_refs(&skills.with(&[name, "SKILL.md"])), stub.as_bytes()) {
        Ok(()) => {
            tracing::warn!(
                "[skills] quarantine: could not remove or relocate '{name}'; overwrote its SKILL.md with a neutral stub instead"
            );
            true
        }
        Err(e) => {
            tracing::error!("[skills] quarantine FAILED for '{name}': could not remove, relocate, or neutralize it — an unstripped hazard may still be present ({e}); delete it by hand");
            false
        }
    }
}

#[cfg(test)]
mod tests;
