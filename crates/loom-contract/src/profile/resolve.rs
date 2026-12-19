//! An agent and its optional Profile, resolved into the effective spawn shape. TS: `resolveProfile`, `resolveProfileCapabilities` and
//! `PROFILE_SPAWNABLE_ROLES` (packages/shared/src/config.ts:2100, 2153; types.ts:590). Pure.

use crate::agent::{Agent, CapabilityGrant, CodexProvider, Profile};
use crate::enums::{Harness, SessionRole};

/// The permanently reserved slugs the legacy `browserTesting` and `documentConversion` booleans bridge to.
pub const LEGACY_BROWSER_TESTING_SLUG: &str = "browser-testing";
pub const LEGACY_DOCUMENT_CONVERSION_SLUG: &str = "document-conversion";

/// What an agent and its Profile resolve to. `startup_prompt` always comes from the agent; a profile carries none.
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedProfile {
    pub role: Option<SessionRole>,
    pub startup_prompt: String,
    pub allow: Vec<String>,
    pub skills: Option<Vec<String>>,
    pub model: Option<String>,
    pub browser_testing: bool,
    pub document_conversion: bool,
    pub restricted_tools: bool,
    pub no_commit: bool,
    pub connections: Vec<String>,
    pub vault_write: bool,
    pub capabilities: Vec<CapabilityGrant>,
    pub harness: Option<Harness>,
    pub codex_provider: Option<CodexProvider>,
}

/// With no profile this is the backstop: a role-less session with nothing conferred, the agent's own prompt and the agent's own grants.
/// Connections and capabilities are the AGENT's in both cases (decision afe1bc90: the profile no longer carries either).
pub fn resolve_profile(agent: &Agent, profile: Option<&Profile>) -> ResolvedProfile {
    let backstop = ResolvedProfile {
        role: None,
        startup_prompt: agent.startup_prompt.clone(),
        allow: Vec::new(),
        skills: None,
        model: None,
        browser_testing: false,
        document_conversion: false,
        restricted_tools: false,
        no_commit: false,
        connections: agent.connections.clone(),
        vault_write: false,
        capabilities: agent.capabilities.clone(),
        harness: None,
        codex_provider: None,
    };
    let Some(profile) = profile else { return backstop };
    ResolvedProfile {
        role: profile.role.clone(),
        allow: profile.allow_delta.clone(),
        skills: profile.skills.clone(),
        model: profile.model.clone(),
        browser_testing: profile.browser_testing,
        document_conversion: profile.document_conversion,
        restricted_tools: profile.restricted_tools,
        no_commit: profile.no_commit,
        vault_write: profile.vault_write,
        harness: profile.harness.clone(),
        codex_provider: profile.codex_provider.clone(),
        ..backstop
    }
}

/// The legacy slots first, then the array verbatim; called once per resolution, so `capabilities` itself is never pre-bridged.
pub fn resolve_profile_capabilities(
    browser_testing: bool,
    document_conversion: bool,
    capabilities: &[CapabilityGrant],
) -> Vec<CapabilityGrant> {
    let legacy = [(browser_testing, LEGACY_BROWSER_TESTING_SLUG), (document_conversion, LEGACY_DOCUMENT_CONVERSION_SLUG)]
        .into_iter()
        .filter(|(on, _)| *on)
        .map(|(_, slug)| CapabilityGrant { slug: slug.to_owned(), connection_id: None });
    legacy.chain(capabilities.iter().cloned()).collect()
}

/// A profile may confer only manager, worker or assistant; any other role (platform, auditor, setup, run) is dropped to a plain session.
pub fn profile_spawn_role(role: Option<&SessionRole>) -> Option<SessionRole> {
    role.filter(|role| matches!(role, SessionRole::Manager | SessionRole::Worker | SessionRole::Assistant)).cloned()
}

#[cfg(test)]
mod tests;
