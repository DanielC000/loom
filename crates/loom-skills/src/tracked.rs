//! What the store tracks per bundled skill: `SKILL.md` and every other file of the skill directory (references, scripts, a NOTICE), each
//! against its `base` (the shipped content as of the last sync) and the shipped asset. TS: `skills/store.ts` 43 to 336 and 722 to 937.
//!
//! `customized` is mine != base and `updateAvailable` is base != shipped, both under `normalize_for_compare`. For `SKILL.md` a missing base
//! reads as shipped (a seed outcome); for any other file it reads as `mine`, because no product surface can edit those files, so drift there
//! is an old seed and never a user edit.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::fs_guard::{read_text, walk_files, write_atomic, GuardError};
use crate::paths::{SkillStore, BASE, PRE_FF_BACKUPS, SKILLS};
use crate::text::{is_valid_skill_name, normalize_for_compare};

/// The three versions of one file. `base` is the shipped content as of the last sync.
pub struct Versions {
    pub base: String,
    pub mine: String,
    pub shipped: String,
}

impl Versions {
    pub fn customized(&self) -> bool {
        normalize_for_compare(&self.mine) != normalize_for_compare(&self.base)
    }

    pub fn update_available(&self) -> bool {
        normalize_for_compare(&self.base) != normalize_for_compare(&self.shipped)
    }
}

/// A NUL byte in the first 8000 bytes, the sniff git uses. A binary file is never tracked: a UTF-8 read would mangle it. Unreadable is false.
pub(crate) fn is_binary_file(p: &Path) -> bool {
    use std::io::Read;
    let Ok(mut f) = fs::File::open(p) else { return false };
    let mut buf = [0u8; 8000];
    let Ok(n) = f.read(&mut buf) else { return false };
    buf[..n].contains(&0)
}

/// The asset directory, or one of its entries, could not be read, so the bundled set is unknown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct BundledSetUnreadable;

/// The directory names of `entries` (name, is-a-directory); the first entry that failed makes the whole set unknown.
fn bundled_from(
    entries: impl Iterator<Item = std::io::Result<(std::ffi::OsString, bool)>>,
) -> Result<BTreeSet<String>, BundledSetUnreadable> {
    let mut names = BTreeSet::new();
    for entry in entries {
        let (name, is_dir) = entry.map_err(|_| BundledSetUnreadable)?;
        if let (true, Some(name)) = (is_dir, name.to_str()) {
            names.insert(name.to_owned());
        }
    }
    Ok(names)
}

fn rel_parts(rel: &str) -> Vec<&str> {
    rel.split('/').collect()
}

fn join_rel(mut base: PathBuf, rel: &str) -> PathBuf {
    for part in rel.split('/') {
        base.push(part);
    }
    base
}

impl SkillStore {
    pub(crate) fn skill_md(&self, name: &str) -> PathBuf {
        self.skills_dir().join(name).join("SKILL.md")
    }

    pub(crate) fn asset_md(&self, name: &str) -> Option<PathBuf> {
        self.bundled_root().map(|root| root.join(name).join("SKILL.md"))
    }

    /// The shipped `SKILL.md` text, `None` when the skill is not bundled or the bundled directory is missing.
    pub(crate) fn read_asset_md(&self, name: &str) -> Option<String> {
        self.asset_md(name).and_then(|path| read_text(&path))
    }

    pub(crate) fn base_file(&self, name: &str) -> PathBuf {
        self.base_dir().join(format!("{name}.md"))
    }

    fn store_extra(&self, name: &str, rel: &str) -> PathBuf {
        join_rel(self.skills_dir().join(name), rel)
    }

    pub(crate) fn asset_extra(&self, name: &str, rel: &str) -> Option<PathBuf> {
        self.bundled_root().map(|root| join_rel(root.join(name), rel))
    }

    fn file_base_path(&self, name: &str, rel: &str) -> PathBuf {
        join_rel(self.base_dir().join(name), rel)
    }

    fn backup_path(&self, name: &str, rel: &str) -> PathBuf {
        join_rel(self.base_dir().join(PRE_FF_BACKUPS).join(name), rel)
    }

    /// The names of the skills in the asset set: a directory each. An unreadable set reads as empty, which only the callers that fail safe
    /// on an empty set may use; a trust decision uses `try_bundled_names`.
    pub fn bundled_names(&self) -> BTreeSet<String> {
        self.try_bundled_names().unwrap_or_default()
    }

    /// As `bundled_names`, but an unreadable asset directory, or any entry that cannot be listed or typed, is an error: a partial
    /// set would let a bundled name through. Stricter than the reference, which reads either failure as an empty set.
    pub(crate) fn try_bundled_names(&self) -> Result<BTreeSet<String>, BundledSetUnreadable> {
        let root = self.bundled_root().ok_or(BundledSetUnreadable)?;
        let entries = fs::read_dir(root).map_err(|_| BundledSetUnreadable)?;
        bundled_from(entries.map(|e| e.and_then(|e| Ok((e.file_name(), e.file_type()?.is_dir())))))
    }

    /// Every non-`SKILL.md` file of the STORE copy as a `/` path, sorted. The shipped side is not walked: every caller reads `mine` first.
    pub(crate) fn extra_file_rel_paths(&self, name: &str) -> Vec<String> {
        let mut files: Vec<String> = walk_files(&self.skills_dir().join(name)).into_iter().filter(|p| p != "SKILL.md").collect();
        files.sort();
        files
    }

    /// base, mine and shipped of one non-`SKILL.md` file. `None` for no store copy, no shipped counterpart (removed from the bundle: left
    /// alone), or either side binary.
    pub(crate) fn file_three_versions(&self, name: &str, rel: &str) -> Option<Versions> {
        let store_path = self.store_extra(name, rel);
        if is_binary_file(&store_path) {
            return None;
        }
        let mine = read_text(&store_path)?;
        let asset_path = self.asset_extra(name, rel)?;
        if is_binary_file(&asset_path) {
            return None;
        }
        let shipped = read_text(&asset_path)?;
        let base = read_text(&self.file_base_path(name, rel)).unwrap_or_else(|| mine.clone());
        Some(Versions { base, mine, shipped })
    }

    /// base, mine and shipped of `SKILL.md`; `None` when the skill is not bundled or has no store copy. A missing base reads as shipped.
    pub(crate) fn three_versions(&self, name: &str) -> Option<Versions> {
        let shipped = self.read_asset_md(name)?;
        let mine = read_text(&self.skill_md(name))?;
        let base = read_text(&self.base_file(name)).unwrap_or_else(|| shipped.clone());
        Some(Versions { base, mine, shipped })
    }

    /// Customization state of `SKILL.md` for a bundled skill; both false when it is not bundled.
    pub(crate) fn customization_state(&self, name: &str, store_content: &str) -> (bool, bool) {
        let Some(shipped) = self.read_asset_md(name) else { return (false, false) };
        let base = read_text(&self.base_file(name)).unwrap_or_else(|| shipped.clone());
        let (n_mine, n_base, n_shipped) =
            (normalize_for_compare(store_content), normalize_for_compare(&base), normalize_for_compare(&shipped));
        (n_mine != n_base, n_base != n_shipped)
    }

    /// OR over the tracked extra files.
    pub(crate) fn extra_files_state(&self, name: &str) -> (bool, bool) {
        let (mut customized, mut update) = (false, false);
        for rel in self.extra_file_rel_paths(name) {
            if let Some(v) = self.file_three_versions(name, &rel) {
                customized |= v.customized();
                update |= v.update_available();
            }
        }
        (customized, update)
    }

    pub(crate) fn write_base(&self, name: &str, content: &str) -> Result<(), GuardError> {
        write_atomic(self.home(), &[BASE, &format!("{name}.md")], content.as_bytes())
    }

    pub(crate) fn write_file_base(&self, name: &str, rel: &str, content: &str) -> Result<(), GuardError> {
        let mut comps = vec![BASE, name];
        comps.extend(rel_parts(rel));
        write_atomic(self.home(), &comps, content.as_bytes())
    }

    pub(crate) fn write_store_extra(&self, name: &str, rel: &str, content: &str) -> Result<(), GuardError> {
        let mut comps = vec![SKILLS, name];
        comps.extend(rel_parts(rel));
        write_atomic(self.home(), &comps, content.as_bytes())
    }

    /// Advance one extra file to `shipped`, first backing up what it overwrites once, ever, under `.pre-ff-backups`.
    pub(crate) fn advance_extra_file(&self, name: &str, rel: &str, shipped: &str) -> Result<(), GuardError> {
        let backup = self.backup_path(name, rel);
        if !backup.exists() {
            if let Some(current) = read_text(&self.store_extra(name, rel)) {
                let mut comps = vec![BASE, PRE_FF_BACKUPS, name];
                comps.extend(rel_parts(rel));
                write_atomic(self.home(), &comps, current.as_bytes())?;
            }
        }
        self.write_store_extra(name, rel, shipped)?;
        self.write_file_base(name, rel, shipped)
    }

    /// Advance every pristine, out-of-date extra file of a bundled skill, gated per file. A store file whose bundle counterpart is gone is
    /// never removed. The first failure stops the loop; callers treat the whole call as best effort.
    pub(crate) fn advance_pristine_extra_files(&self, name: &str) -> Result<Vec<String>, GuardError> {
        let mut advanced = Vec::new();
        for rel in self.extra_file_rel_paths(name) {
            let Some(v) = self.file_three_versions(name, &rel) else { continue };
            if v.customized() || !v.update_available() {
                continue;
            }
            self.advance_extra_file(name, &rel, &v.shipped)?;
            tracing::info!("[skills] fast-forwarded {name}/{rel}");
            advanced.push(rel);
        }
        Ok(advanced)
    }

    /// Backfill the per-file base of every bundled skill's extra files that has none, with MINE. Best effort per skill.
    pub fn seed_file_base_snapshots(&self) -> Vec<String> {
        let mut seeded = Vec::new();
        for name in self.bundled_names() {
            let result: Result<(), GuardError> = (|| {
                for rel in self.extra_file_rel_paths(&name) {
                    if self.file_base_path(&name, &rel).exists() {
                        continue;
                    }
                    let store_path = self.store_extra(&name, &rel);
                    if is_binary_file(&store_path) {
                        continue;
                    }
                    let Some(mine) = read_text(&store_path) else { continue };
                    if self.asset_extra(&name, &rel).and_then(|path| read_text(&path)).is_none() {
                        continue;
                    }
                    self.write_file_base(&name, &rel, &mine)?;
                    seeded.push(format!("{name}/{rel}"));
                }
                Ok(())
            })();
            if let Err(e) = result {
                tracing::warn!("[skills] per-file base backfill of {name} failed: {e}");
            }
        }
        seeded
    }

    /// Whether `rel` names a file of the skill that the live, non-following walk of the store directory finds. The caller picks from a
    /// server-derived set and never supplies a path, so traversal, absolute and untracked names all fail this one check.
    pub(crate) fn is_tracked_file(&self, name: &str, rel: &str) -> bool {
        is_valid_skill_name(name) && (rel == "SKILL.md" || self.extra_file_rel_paths(name).iter().any(|p| p == rel))
    }
}

#[cfg(test)]
mod tests;
