//! The boot seed: bundled skills into the Loom-owned store. TS: `skills/seed.ts` and `skills/store.ts` 428 to 679.
//!
//! A pristine bundled skill (`customized` false) advances to the shipped text at boot; a customized one never does until an explicit adopt.
//! The seed removes no store directory except the hardcoded retire allowlist, and only when it is pristine and no longer bundled.

use std::fs;

use crate::fs_guard::{copy_tree, read_text, remove_tree, rename, write_atomic, GuardError};
use crate::paths::{SkillStore, BASE, SKILLS};
use crate::provenance::Provenance;
use crate::store::AdoptOutcome;
use crate::text::{frontmatter_range, is_valid_skill_name, normalize_for_compare};

/// Store directories left behind by a bundled skill that was renamed (`pickup` to `loom-pickup`) or unbundled from the published set.
/// Hardcoded, never derived from "no matching asset": an absent asset cannot tell a retired bundled skill from a user's own skill.
pub const RETIRED_BUNDLED_SKILL_NAMES: [&str; 6] = ["pickup", "doc-hygiene", "session-end", "task-start", "codescape", "research"];

const AGENT_RENAME_SUFFIX: &str = "-agent-renamed";

#[derive(Debug, PartialEq, Eq)]
pub struct RenameAside {
    /// The name the agent content moved to; `None` when this call only finished a dangling stamp cleanup.
    pub new_name: Option<String>,
    /// False when the old name's stamp could not be cleared: the caller skips seeding that name this boot.
    pub stamp_cleared: bool,
}

/// `renameFrontmatterName`: the frontmatter `name:` becomes `new_name`; a BOM is kept; no `name:` line leaves the content unchanged.
pub fn rename_frontmatter_name(content: &str, new_name: &str) -> String {
    let (bom, body0) = match content.strip_prefix('\u{feff}') {
        Some(rest) => ("\u{feff}", rest),
        None => ("", content),
    };
    let Some(block) = frontmatter_range(body0) else { return content.to_owned() };
    let body = &body0[block.clone()];
    let mut out = String::new();
    let mut replaced = false;
    for (i, line) in body.split('\n').enumerate() {
        if i > 0 {
            out.push('\n');
        }
        let text = line.strip_suffix('\r').unwrap_or(line);
        if !replaced && text.starts_with("name:") {
            out.push_str(&format!("name: {new_name}"));
            replaced = true;
        } else {
            out.push_str(text);
        }
        if text.len() != line.len() {
            out.push('\r');
        }
    }
    if !replaced {
        return content.to_owned();
    }
    format!("{bom}{}{out}{}", &body0[..block.start], &body0[block.end..])
}

impl SkillStore {
    /// `seedBaseSnapshots`: base := shipped for every bundled skill that has none, seed-if-absent. A failed write is not caught, as in the
    /// reference: it ends the boot.
    pub fn seed_base_snapshots(&self) -> Result<Vec<String>, GuardError> {
        let mut seeded = Vec::new();
        for name in self.bundled_names() {
            if self.base_file(&name).exists() {
                continue;
            }
            let Some(shipped) = self.read_asset_md(&name) else { continue };
            self.write_base(&name, &shipped)?;
            seeded.push(name);
        }
        Ok(seeded)
    }

    /// `autoFastForwardPristineSkills`: only a skill whose `SKILL.md` is not customized and has a shipped update advances, taking shipped
    /// verbatim; a skill that cannot advance still gets its pristine extra files advanced, per file. Never throws.
    pub fn auto_fast_forward_pristine_skills(&self) -> Vec<String> {
        let mut advanced = Vec::new();
        for name in self.bundled_names() {
            let did = (|| -> Result<bool, GuardError> {
                let Some(v) = self.three_versions(&name) else { return Ok(false) };
                if !v.customized() && v.update_available() {
                    return Ok(self.adopt_skill_update(&name, &v.shipped)? != AdoptOutcome::NotBundled);
                }
                Ok(!self.advance_pristine_extra_files(&name)?.is_empty())
            })();
            match did {
                Ok(true) => advanced.push(name),
                Ok(false) => {}
                Err(e) => tracing::warn!("[skills] fast-forward of {name} failed: {e}"),
            }
        }
        advanced
    }

    /// `retireOrphanedBundledSkillDirs`: a name on the allowlist that is no longer bundled and whose store copy still equals its own base.
    /// A missing base is not proof of pristine, so that case is left alone. An unreadable bundled set retires nothing: it cannot say which
    /// names are still shipped, and deleting store content on a misread is worse than retiring late (the reference reads it as empty).
    pub fn retire_orphaned_bundled_skill_dirs(&self) -> Vec<String> {
        let Ok(bundled) = self.try_bundled_names() else {
            tracing::warn!("[skills] the bundled skill set could not be read — retiring no orphaned skill directory this boot");
            return Vec::new();
        };
        let mut retired = Vec::new();
        for name in RETIRED_BUNDLED_SKILL_NAMES {
            if bundled.contains(name) {
                continue;
            }
            let (Some(mine), Some(base)) = (read_text(&self.skill_md(name)), read_text(&self.base_file(name))) else { continue };
            if normalize_for_compare(&mine) != normalize_for_compare(&base) {
                continue;
            }
            match remove_tree(self.home(), &[SKILLS, name]) {
                Ok(()) => {
                    if let Err(e) = remove_tree(self.home(), &[BASE, &format!("{name}.md")]) {
                        tracing::warn!("[skills] removing the base snapshot of retired {name} failed: {e}");
                    }
                    retired.push(name.to_owned());
                }
                Err(e) => tracing::warn!("[skills] retiring {name} failed: {e}"),
            }
        }
        retired
    }

    fn pick_rename_aside_name(&self, base: &str) -> Option<String> {
        let bundled = self.bundled_names();
        (1..=999).find_map(|n| {
            let suffix = if n == 1 { AGENT_RENAME_SUFFIX.to_owned() } else { format!("{AGENT_RENAME_SUFFIX}-{n}") };
            let max_base = 64usize.checked_sub(suffix.len()).filter(|m| *m > 0)?;
            let truncated: String = base.chars().take(max_base).collect();
            let candidate = format!("{truncated}{suffix}");
            (is_valid_skill_name(&candidate) && !self.skills_dir().join(&candidate).exists() && !bundled.contains(&candidate))
                .then_some(candidate)
        })
    }

    /// `renameAsideAgentCollision`, gated purely on the provenance stamp reading "agent": the colliding directory moves to a fresh user-skill
    /// name, content intact, before the bundled seed lands on a clean slate. Stamp the new name, move the directory, then clear the old stamp:
    /// a crash at any point retries on the next boot instead of losing the content or re-admitting it as bundled.
    pub fn rename_aside_agent_collision(&self, name: &str) -> Option<RenameAside> {
        if self.skill_provenance(name) != Some(Provenance::Agent) {
            return None;
        }
        if !self.skill_md(name).exists() {
            let cleared = self.clear_skill_provenance(name);
            if !cleared {
                tracing::warn!("[skills] '{name}' has a dangling 'agent' provenance stamp with no directory to protect, and clearing it failed — a later boot will retry");
            }
            return Some(RenameAside { new_name: None, stamp_cleared: cleared });
        }
        let Some(new_name) = self.pick_rename_aside_name(name) else {
            tracing::warn!("[skills] could not find a free name to rename aside the agent-written '{name}' ahead of a colliding bundled seed — leaving it in place");
            return None;
        };
        if !self.stamp_skill_provenance_agent(&new_name) {
            tracing::warn!("[skills] failed to stamp '{new_name}' before renaming aside '{name}' — aborting this rename; '{name}' is untouched and a later boot will retry");
            return None;
        }
        if let Err(e) = rename(self.home(), &[SKILLS, name], &[SKILLS, &new_name]) {
            tracing::warn!("[skills] failed to rename aside '{name}' -> '{new_name}': {e} — '{name}' is untouched; its stamp still reads agent, so a later boot retries");
            return None;
        }
        if let Some(raw) = read_text(&self.skill_md(&new_name)) {
            let rewritten = rename_frontmatter_name(&raw, &new_name);
            if rewritten != raw {
                if let Err(e) = write_atomic(self.home(), &[SKILLS, &new_name, "SKILL.md"], rewritten.as_bytes()) {
                    tracing::warn!("[skills] renamed aside '{name}' -> '{new_name}' but failed to rewrite its frontmatter name: {e}");
                }
            }
        }
        let cleared = self.clear_skill_provenance(name);
        if cleared {
            tracing::info!("[skills] renamed aside agent-written user skill '{name}' -> '{new_name}' before seeding a newly-bundled skill of that name");
        } else {
            tracing::warn!("[skills] renamed aside agent-written user skill '{name}' -> '{new_name}' but failed to clear '{name}'s old provenance stamp — skipping this boot's fresh seed of '{name}'");
        }
        Some(RenameAside { new_name: Some(new_name), stamp_cleared: cleared })
    }

    /// `seedGlobalSkills`: returns the names freshly seeded. A present `SKILL.md` is never overwritten, but an asset entry the store lacks is
    /// backfilled; a missing or hollow directory is seeded whole. The two writes the reference does not catch, the whole-directory copy and
    /// the base snapshots, are errors here too: the caller ends the boot on them.
    pub fn seed_global_skills(&self) -> Result<Vec<String>, GuardError> {
        let Some(root) = self.bundled_root() else { return Ok(Vec::new()) };
        if fs::read_dir(root).is_err() {
            return Ok(Vec::new());
        }
        let mut seeded = Vec::new();
        for name in self.bundled_names() {
            let src = root.join(&name);
            if let Some(r) = self.rename_aside_agent_collision(&name) {
                if !r.stamp_cleared {
                    tracing::warn!(
                        "[skills] skipping this boot's seed of '{name}' — its old provenance stamp failed to clear; will retry next boot"
                    );
                    continue;
                }
            }
            if self.skill_md(&name).exists() {
                if let Err(e) = copy_tree(&src, self.home(), &[SKILLS, &name], false) {
                    tracing::warn!("[skills] backfill of {name} failed: {e}");
                }
                continue;
            }
            copy_tree(&src, self.home(), &[SKILLS, &name], true)?;
            seeded.push(name);
        }
        self.seed_base_snapshots()?;
        self.seed_file_base_snapshots();
        self.retire_orphaned_bundled_skill_dirs();
        self.auto_fast_forward_pristine_skills();
        Ok(seeded)
    }
}

#[cfg(test)]
mod tests;
