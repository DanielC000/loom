//! Who vouches for each store skill, read once per call: which names ship with Loom and who stamped the rest. Decisions 509176c8, 9a3dea30.

use std::collections::BTreeSet;

use crate::paths::SkillStore;
use crate::provenance::{Provenance, ProvenanceMap};

pub struct Trust {
    bundled: BTreeSet<String>,
    provenance: ProvenanceMap,
}

impl Trust {
    pub fn load(store: &SkillStore) -> Self {
        Self { bundled: store.bundled_names(), provenance: store.read_provenance_map() }
    }

    pub fn is_bundled(&self, name: &str) -> bool {
        self.bundled.contains(name)
    }

    pub fn provenance(&self, name: &str) -> Option<Provenance> {
        self.provenance.get(name)
    }

    /// `isTrustedForLockedRole`: bundled and not agent-stamped, or human-stamped. Provenance only, never content equality; an unstamped
    /// user skill is not trusted.
    pub fn trusted_for_locked_role(&self, name: &str) -> bool {
        (self.is_bundled(name) && self.provenance(name) != Some(Provenance::Agent)) || self.provenance(name) == Some(Provenance::Human)
    }
}
