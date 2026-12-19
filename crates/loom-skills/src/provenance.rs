//! Who wrote a skill's current content: `<home>/skill-provenance.json`, a JSON object of name to `"agent"` or `"human"`. TS: `skills/store.ts`
//! 978 to 1149 (decisions 509176c8, 9a3dea30, 35099271).
//!
//! An absent entry is UNKNOWN, never "human". A corrupt file is renamed aside before anything is written over it, and only unambiguous
//! `"agent"` stamps are salvaged from its text, never a `"human"` one: a recovered "human" would vouch for content nobody reviewed.

use std::time::{SystemTime, UNIX_EPOCH};

use loom_contract::number::is_js_space;
use serde_json::{Map, Value};

use crate::fs_guard::{read_text, rename, write_atomic};
use crate::paths::{SkillStore, PROVENANCE};
use crate::text::is_valid_skill_name;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Provenance {
    Agent,
    Human,
}

impl Provenance {
    pub fn as_str(self) -> &'static str {
        match self {
            Provenance::Agent => "agent",
            Provenance::Human => "human",
        }
    }
}

/// Name to stamp in insertion order: removing a name and setting it again moves it to the end, as a JavaScript object does. A JavaScript
/// object lists integer-like keys (`"9"` and `"42"` are valid skill names) first, in numeric order; this map does not, so the byte order
/// of the file differs for such names. No reader depends on the order of the entries.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ProvenanceMap(Vec<(String, Provenance)>);

impl ProvenanceMap {
    pub fn get(&self, name: &str) -> Option<Provenance> {
        self.0.iter().find(|(n, _)| n == name).map(|(_, p)| *p)
    }

    pub fn set(&mut self, name: &str, p: Provenance) {
        match self.0.iter_mut().find(|(n, _)| n == name) {
            Some(slot) => slot.1 = p,
            None => self.0.push((name.to_owned(), p)),
        }
    }

    pub fn remove(&mut self, name: &str) -> bool {
        let before = self.0.len();
        self.0.retain(|(n, _)| n != name);
        self.0.len() != before
    }

    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.0.iter().map(|(n, _)| n.as_str())
    }

    fn to_json(&self) -> String {
        let obj: Map<String, Value> = self.0.iter().map(|(n, p)| (n.clone(), Value::String(p.as_str().into()))).collect();
        Value::Object(obj).to_string()
    }
}

/// `parseProvenanceMap`: only a JSON object parses; an entry whose value is neither stamp is dropped.
fn parse(text: &str) -> Option<ProvenanceMap> {
    let Value::Object(raw) = serde_json::from_str::<Value>(text).ok()? else { return None };
    let entries = raw
        .into_iter()
        .filter_map(|(n, v)| match v.as_str() {
            Some("agent") => Some((n, Provenance::Agent)),
            Some("human") => Some((n, Provenance::Human)),
            _ => None,
        })
        .collect();
    Some(ProvenanceMap(entries))
}

/// The names `text` binds to `"<stamp>"` as `"name" : "stamp"` anywhere in its bytes, with the reference's `\s` between the pieces.
fn names_stamped(text: &str, stamp: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut i = 0;
    while let Some(off) = text[i..].find('"') {
        let start = i + off + 1;
        let tail = &text[start..];
        let name_len = tail.bytes().take_while(|&c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-').count().min(64);
        let name = &tail[..name_len];
        let after_name = &tail[name_len..];
        let matched = (name_len > 0 && !name.starts_with('-'))
            .then(|| after_name.strip_prefix('"'))
            .flatten()
            .map(|r| r.trim_start_matches(is_js_space))
            .and_then(|r| r.strip_prefix(':'))
            .map(|r| r.trim_start_matches(is_js_space))
            .and_then(|r| r.strip_prefix('"'))
            .and_then(|r| r.strip_prefix(stamp))
            .and_then(|r| r.strip_prefix('"'));
        match matched {
            Some(rest) => {
                found.push(name.to_owned());
                i = text.len() - rest.len();
            }
            None => i = start,
        }
    }
    found
}

/// The `"agent"` entries of corrupt text, minus any name the same bytes also bind to `"human"` (a duplicate key or two glued generations).
fn salvage_agent_stamps(text: &str) -> ProvenanceMap {
    let human = names_stamped(text, "human");
    let mut out = ProvenanceMap::default();
    for name in names_stamped(text, "agent") {
        if is_valid_skill_name(&name) && !human.contains(&name) {
            out.set(&name, Provenance::Agent);
        }
    }
    out
}

fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis())
}

impl SkillStore {
    /// `readProvenanceMap`. A missing file is an empty map. A corrupt one is renamed to `<file>.corrupt-<ms>` first and what can be salvaged
    /// is persisted into the fresh file.
    pub fn read_provenance_map(&self) -> ProvenanceMap {
        let file = self.provenance_file();
        let Some(text) = read_text(&file) else { return ProvenanceMap::default() };
        if let Some(map) = parse(&text) {
            return map;
        }
        let backup_name = format!("{PROVENANCE}.corrupt-{}", now_ms());
        let backup = self.home().join(&backup_name).display().to_string();
        if let Err(e) = rename(self.home(), &[PROVENANCE], &[&backup_name]) {
            tracing::warn!("[skills] could not move the corrupt provenance map aside: {e}");
        }
        let salvaged = salvage_agent_stamps(&text);
        if !salvaged.0.is_empty() {
            self.write_provenance_map(&salvaged);
        }
        let names: Vec<&str> = salvaged.names().collect();
        tracing::warn!(
            "[skills] provenance map at {} is corrupt — moved aside to {backup}; every OTHER stamp reads unknown until a human re-saves; recovered {} \"agent\" stamp(s): {}",
            file.display(),
            names.len(),
            names.join(", ")
        );
        salvaged
    }

    /// `writeProvenanceMap`: false when the file on disk is still corrupt (an earlier rename-aside failed) or the write fails.
    pub fn write_provenance_map(&self, map: &ProvenanceMap) -> bool {
        let file = self.provenance_file();
        if read_text(&file).is_some_and(|t| parse(&t).is_none()) {
            tracing::warn!("[skills] refusing to write provenance map: {} is still corrupt on disk — leaving it untouched", file.display());
            return false;
        }
        match write_atomic(self.home(), &[PROVENANCE], map.to_json().as_bytes()) {
            Ok(()) => true,
            Err(e) => {
                tracing::warn!("[skills] failed to write provenance map {}: {e}", file.display());
                false
            }
        }
    }

    /// `skillProvenance`: `None` is unknown.
    pub fn skill_provenance(&self, name: &str) -> Option<Provenance> {
        self.read_provenance_map().get(name)
    }

    /// `clearSkillProvenance`: true when no stamp remains.
    pub fn clear_skill_provenance(&self, name: &str) -> bool {
        let mut map = self.read_provenance_map();
        if !map.remove(name) {
            return true;
        }
        self.write_provenance_map(&map)
    }

    /// `stampSkillProvenanceHuman`: true when it landed. Only after the content it vouches for has been written.
    pub fn stamp_skill_provenance_human(&self, name: &str) -> bool {
        let mut map = self.read_provenance_map();
        map.set(name, Provenance::Human);
        self.write_provenance_map(&map)
    }

    pub(crate) fn stamp_skill_provenance_agent(&self, name: &str) -> bool {
        let mut map = self.read_provenance_map();
        map.set(name, Provenance::Agent);
        self.write_provenance_map(&map)
    }
}

#[cfg(test)]
mod tests;
