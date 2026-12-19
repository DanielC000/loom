//! The one check every AGENT-facing skill write makes before it touches the store: a bundled skill is never written by an agent, and an
//! unreadable bundled set is a refusal too, never an empty one. No TS counterpart: the reference reads an unreadable asset directory as
//! "nothing is bundled" and so lets `skill_write "worker"` overwrite the store copy sessions are injected from.
//!
//! The human REST writes never call this: they may replace a bundled skill's store copy on purpose.

use std::fmt;

use crate::paths::SkillStore;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentWriteRefusal {
    /// The asset directory, or an entry of it, could not be read, so no name can be checked against it.
    BundledUnreadable,
    Bundled(String),
}

impl fmt::Display for AgentWriteRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BundledUnreadable => f.write_str(
                "skill writes are refused: the bundled skill set could not be read, so the skill cannot be checked against it — set LOOM_ASSET_SKILLS to a readable directory",
            ),
            Self::Bundled(name) => write!(
                f,
                "\"{name}\" is a bundled Loom skill — skill_write is bounded to USER skills and cannot modify the bundled/dev skill set. Edit a bundled skill via the Skills UI."
            ),
        }
    }
}

impl SkillStore {
    /// `Ok` when `name` is not in the bundled set and the set was read in full. The match ignores ASCII case: on a case-insensitive
    /// filesystem a bundled `Worker` and a written `worker` are one store directory.
    /// @decision f0f65fc8 — ASCII only, never Unicode folding: an agent name is ASCII kebab, so no other case variant can reach here.
    pub fn agent_write_guard(&self, name: &str) -> Result<(), AgentWriteRefusal> {
        match self.try_bundled_names() {
            Err(_) => Err(AgentWriteRefusal::BundledUnreadable),
            Ok(bundled) => match bundled.iter().find(|b| b.eq_ignore_ascii_case(name)) {
                Some(found) => Err(AgentWriteRefusal::Bundled(found.clone())),
                None => Ok(()),
            },
        }
    }
}

#[cfg(test)]
mod tests;
