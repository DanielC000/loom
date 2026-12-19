//! The operations the twelve `/api/skills` routes call. TS: `skills/store.ts` (listSkills 338, adopt 956, reset 1225, publish 1264).
//!
//! Every changing operation orders its writes as the reference does: content first, then the human stamp, then the base snapshot (decision
//! 35099271). A failed stamp leaves `updateAvailable` true, so the retry lands instead of answering "no update available".

use std::fs;

use serde_json::{json, Map, Value};

use crate::fs_guard::{copy_tree, read_text, remove_tree, write_atomic, GuardError, Root};
use crate::merge::{merge_skill_content, MergeResult};
use crate::paths::{SkillStore, SKILLS};
use crate::permission_widening::permission_widening_field;
use crate::provenance::Provenance;
use crate::text::{content_hash, description_of, is_valid_skill_name};
use crate::tracked::{is_binary_file, Versions};

/// `{name, content}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Skill {
    pub name: String,
    pub content: String,
}

impl Skill {
    pub fn to_json(&self) -> Value {
        json!({ "name": self.name, "content": self.content })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum AdoptOutcome {
    /// Invalid name, not bundled, or the write returned false.
    NotBundled,
    Adopted(Skill),
    /// The content landed and the human stamp did not.
    StampFailed,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ResetOutcome {
    NotBundled,
    Clean,
    StampFailed,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PublishOutcome {
    NotBundled,
    Published,
}

/// Why `resolve_skill_file` refused, and so which status the route answers.
#[derive(Debug, PartialEq, Eq)]
pub enum ResolveRefusal {
    Invalid(&'static str),
    NotFound(&'static str),
    NotDiverged(&'static str),
    Stale { message: &'static str, shipped_hash: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Take {
    Mine,
    Shipped,
}

impl Take {
    pub fn as_str(self) -> &'static str {
        match self {
            Take::Mine => "mine",
            Take::Shipped => "shipped",
        }
    }
}

fn file_state(path: &str, v: &Versions) -> Value {
    json!({ "path": path, "customized": v.customized(), "updateAvailable": v.update_available() })
}

impl SkillStore {
    /// `listSkills`: one summary per store directory that holds a `SKILL.md`, sorted by name.
    pub fn list_skills(&self) -> Vec<Value> {
        let Ok(entries) = fs::read_dir(self.skills_dir()) else { return Vec::new() };
        let bundled = self.bundled_names();
        let mut rows: Vec<(String, Value)> = Vec::new();
        for e in entries.flatten() {
            if !e.file_type().is_ok_and(|t| t.is_dir()) {
                continue;
            }
            let Some(name) = e.file_name().to_str().map(str::to_owned) else { continue };
            let Some(content) = read_text(&self.skill_md(&name)) else { continue };
            let is_bundled = bundled.contains(&name);
            let mut row = Map::new();
            row.insert("name".into(), json!(name));
            row.insert("description".into(), json!(description_of(&content)));
            row.insert("bundled".into(), json!(is_bundled));
            if is_bundled {
                let (md_customized, md_update) = self.customization_state(&name, &content);
                let (extra_customized, extra_update) = self.extra_files_state(&name);
                row.insert("customized".into(), json!(md_customized || extra_customized));
                row.insert("updateAvailable".into(), json!(md_update || extra_update));
                row.insert("mdCustomized".into(), json!(md_customized));
                row.insert("mdUpdateAvailable".into(), json!(md_update));
            } else {
                row.insert("provenance".into(), self.skill_provenance(&name).map_or(Value::Null, |p| json!(p.as_str())));
            }
            row.extend(permission_widening_field(&content));
            rows.push((name, Value::Object(row)));
        }
        rows.sort_by(|a, b| a.0.cmp(&b.0));
        rows.into_iter().map(|(_, v)| v).collect()
    }

    /// `readSkill`.
    pub fn read_skill(&self, name: &str) -> Option<Skill> {
        if !is_valid_skill_name(name) {
            return None;
        }
        read_text(&self.skill_md(name)).map(|content| Skill { name: name.to_owned(), content })
    }

    /// `writeSkill`: create or overwrite `SKILL.md`. `Ok(false)` for an invalid name or when an agent write cannot downgrade the stamp first.
    pub fn write_skill(&self, name: &str, content: &str, provenance: Option<Provenance>) -> Result<bool, GuardError> {
        self.home().admit()?;
        if !is_valid_skill_name(name) {
            return Ok(false);
        }
        if provenance == Some(Provenance::Agent) && !self.stamp_skill_provenance_agent(name) {
            return Ok(false);
        }
        crate::fs_guard::create_dir(self.home(), &[SKILLS, name])?;
        write_atomic(self.home(), &[SKILLS, name, "SKILL.md"], content.as_bytes())?;
        if provenance == Some(Provenance::Human) {
            self.stamp_skill_provenance_human(name);
        }
        Ok(true)
    }

    /// The hollow directory a refused write leaves behind (the reference creates it before the write fails).
    pub fn make_skill_dir(&self, name: &str) -> Result<(), GuardError> {
        crate::fs_guard::create_dir(self.home(), &[SKILLS, name])
    }

    /// `deleteSkill`: the whole directory and the stamp. A bundled skill's base snapshots stay.
    pub fn delete_skill(&self, name: &str) -> Result<bool, GuardError> {
        if !is_valid_skill_name(name) {
            return Ok(false);
        }
        remove_tree(self.home(), &[SKILLS, name])?;
        let mut map = self.read_provenance_map();
        if map.remove(name) {
            self.write_provenance_map(&map);
        }
        Ok(true)
    }

    pub fn skill_update_available(&self, name: &str) -> bool {
        if !is_valid_skill_name(name) {
            return false;
        }
        match self.three_versions(name) {
            Some(v) => v.update_available() || self.extra_files_state(name).1,
            None => false,
        }
    }

    pub fn preview_skill_merge(&self, name: &str) -> Option<MergeResult> {
        if !is_valid_skill_name(name) {
            return None;
        }
        let v = self.three_versions(name)?;
        Some(merge_skill_content(&v.base, &v.mine, &v.shipped))
    }

    /// `skillUpdateDiff`: `{base, shipped, files}`, `files` being the flag summary of every comparable tracked file, `SKILL.md` first.
    pub fn skill_update_diff(&self, name: &str) -> Option<Value> {
        if !is_valid_skill_name(name) {
            return None;
        }
        let v = self.three_versions(name)?;
        let mut files = vec![file_state("SKILL.md", &v)];
        for rel in self.extra_file_rel_paths(name) {
            if let Some(f) = self.file_three_versions(name, &rel) {
                files.push(file_state(&rel, &f));
            }
        }
        Some(json!({ "base": v.base, "shipped": v.shipped, "files": files }))
    }

    /// `skillFileDiff`: all three versions of one tracked file plus the hash `resolve_skill_file` wants back.
    pub fn skill_file_diff(&self, name: &str, rel: &str) -> Option<Value> {
        if !self.is_tracked_file(name, rel) {
            return None;
        }
        let v = if rel == "SKILL.md" { self.three_versions(name)? } else { self.file_three_versions(name, rel)? };
        Some(json!({
            "path": rel,
            "base": v.base,
            "mine": v.mine,
            "shipped": v.shipped,
            "customized": v.customized(),
            "updateAvailable": v.update_available(),
            "shippedHash": content_hash(&v.shipped),
        }))
    }

    /// `resolveSkillFile`: keep mine (base := shipped, the file untouched) or take shipped (the overwritten content backed up first), for one
    /// diverged reference or script file. `SKILL.md` has its own adopt and reset.
    pub fn resolve_skill_file(
        &self,
        name: &str,
        rel: &str,
        take: Take,
        expected_hash: &str,
    ) -> Result<Result<(), ResolveRefusal>, GuardError> {
        use ResolveRefusal::{Invalid, NotDiverged, NotFound, Stale};
        if !is_valid_skill_name(name) {
            return Ok(Err(Invalid("invalid skill name")));
        }
        if rel == "SKILL.md" {
            return Ok(Err(Invalid("SKILL.md resolves through adopt / reset, not per-file resolve")));
        }
        if !self.is_tracked_file(name, rel) {
            return Ok(Err(Invalid("not a tracked file of this skill")));
        }
        let Some(v) = self.file_three_versions(name, rel) else { return Ok(Err(NotFound("no comparable shipped version for this file"))) };
        if !v.customized() && !v.update_available() {
            return Ok(Err(NotDiverged("this file is already in sync — nothing to resolve")));
        }
        let current = content_hash(&v.shipped);
        if expected_hash != current {
            return Ok(Err(Stale {
                message: "the shipped version of this file changed since you opened the diff — re-open it to see the current change",
                shipped_hash: current,
            }));
        }
        match take {
            Take::Shipped => self.advance_extra_file(name, rel, &v.shipped)?,
            Take::Mine => self.write_file_base(name, rel, &v.shipped)?,
        }
        tracing::info!("[skills] resolved {name}/{rel} — took {}", take.as_str());
        Ok(Ok(()))
    }

    /// `adoptSkillUpdate`: write `resolved`, stamp it human, advance base to shipped, then advance the skill's pristine extra files (best
    /// effort: `SKILL.md` has already landed by then).
    pub fn adopt_skill_update(&self, name: &str, resolved: &str) -> Result<AdoptOutcome, GuardError> {
        if !is_valid_skill_name(name) {
            return Ok(AdoptOutcome::NotBundled);
        }
        let Some(v) = self.three_versions(name) else { return Ok(AdoptOutcome::NotBundled) };
        if !self.write_skill(name, resolved, None)? {
            return Ok(AdoptOutcome::NotBundled);
        }
        if !self.stamp_skill_provenance_human(name) {
            return Ok(AdoptOutcome::StampFailed);
        }
        self.write_base(name, &v.shipped)?;
        if let Err(e) = self.advance_pristine_extra_files(name) {
            tracing::warn!("[skills] advancing the extra files of {name} failed after its adopt: {e}");
        }
        Ok(self.read_skill(name).map_or(AdoptOutcome::NotBundled, AdoptOutcome::Adopted))
    }

    /// `resetSkillToBundled`: the store copy becomes the shipped one, every tracked file's base with it. The human stamp follows the content.
    pub fn reset_skill_to_bundled(&self, name: &str) -> Result<ResetOutcome, GuardError> {
        if !is_valid_skill_name(name) {
            return Ok(ResetOutcome::NotBundled);
        }
        let Some(root) = self.bundled_root() else { return Ok(ResetOutcome::NotBundled) };
        let src = root.join(name);
        if !fs::metadata(&src).is_ok_and(|m| m.is_dir()) {
            return Ok(ResetOutcome::NotBundled);
        }
        remove_tree(self.home(), &[SKILLS, name])?;
        copy_tree(&src, self.home(), &[SKILLS, name], true)?;
        let stamped = self.stamp_skill_provenance_human(name);
        if let Some(shipped) = self.read_asset_md(name) {
            self.write_base(name, &shipped)?;
        }
        let rebase = (|| -> Result<(), GuardError> {
            for rel in self.extra_file_rel_paths(name) {
                let Some(asset) = self.asset_extra(name, &rel) else { continue };
                if is_binary_file(&asset) {
                    continue;
                }
                if let Some(shipped) = read_text(&asset) {
                    self.write_file_base(name, &rel, &shipped)?;
                }
            }
            Ok(())
        })();
        if let Err(e) = rebase {
            tracing::warn!("[skills] re-syncing the per-file bases of {name} after its reset failed: {e}");
        }
        Ok(if stamped { ResetOutcome::Clean } else { ResetOutcome::StampFailed })
    }

    /// `publishSkillToBundled`: the store's `SKILL.md` over the bundled asset, which then becomes the base. Dev and self-host only; the
    /// gateway refuses it elsewhere. It never commits.
    pub fn publish_skill_to_bundled(&self, name: &str) -> Result<PublishOutcome, GuardError> {
        if !is_valid_skill_name(name) {
            return Ok(PublishOutcome::NotBundled);
        }
        let Some(root) = self.bundled_root() else { return Ok(PublishOutcome::NotBundled) };
        if !fs::metadata(root.join(name)).is_ok_and(|m| m.is_dir()) {
            return Ok(PublishOutcome::NotBundled);
        }
        self.home().admit()?;
        let Some(content) = read_text(&self.skill_md(name)) else { return Ok(PublishOutcome::NotBundled) };
        write_atomic(root, &[name, "SKILL.md"], content.as_bytes())?;
        self.write_base(name, &content)?;
        Ok(PublishOutcome::Published)
    }
}

#[cfg(test)]
mod tests;
