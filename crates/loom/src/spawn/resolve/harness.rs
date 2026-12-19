//! Which vendor CLI a session's spawn resolves to. TS: `resolveAgentSpawn` (sessions/service.ts:4024, 4056-4069), `defaultHarnessForSpawn` (:4141),
//! decisions 66b1b40d (the default layer), 961da6c6 (a default never lands on a codex-incompatible profile) and 7955458e (a transcript-root role
//! never runs on codex).

use loom_contract::agent::CodexProvider;
use loom_contract::config::{harness_default_for_role, HarnessConfig};
use loom_contract::enums::{Harness, SessionRole};
use loom_contract::profile::codex_compat::{
    codex_incompatibilities, codex_transcript_role_forced_claude_reason, is_transcript_root_deny_role, CodexCompatInput,
    CodexIncompatibility,
};
use loom_contract::profile::resolve::ResolvedProfile;

/// A resolved codex harness forced back to claude for a role that gets claude's transcript-root deny.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarnessRoleForced {
    pub role: SessionRole,
    pub agent_id: String,
    pub profile_id: Option<String>,
    pub reason: String,
}

/// A profile's codex provider that the session's final harness cannot carry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexProviderDropped {
    pub agent_id: String,
    pub profile_id: Option<String>,
    pub provider_id: String,
    pub connection_id: Option<String>,
    pub reason: String,
}

/// The outcome of choosing a harness. `harness` is `None` when neither the profile nor the default layer names one (claude), and `Some(Claude)` when
/// the profile pins claude itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarnessChoice {
    pub harness: Option<Harness>,
    pub default_skipped: Option<Vec<CodexIncompatibility>>,
    pub role_forced: Option<HarnessRoleForced>,
    pub provider_dropped: Option<CodexProviderDropped>,
}

/// What the choice reads from the spawn; `harness_config` is read only when the profile sets no harness of its own.
pub struct HarnessFacts<'a> {
    pub resolved: &'a ResolvedProfile,
    pub role: Option<&'a SessionRole>,
    pub harness_config: &'a HarnessConfig,
    pub permission_deny: usize,
    pub agent_id: &'a str,
    pub profile_id: Option<&'a str>,
}

/// TS reads `resolved.harness ||`, so an empty string is no harness.
pub fn harness_is_set(harness: Option<&Harness>) -> bool {
    harness.is_some_and(|harness| !harness.as_str().is_empty())
}

pub fn choose_harness(facts: &HarnessFacts<'_>) -> HarnessChoice {
    let own = facts.resolved.harness.clone().filter(|harness| harness_is_set(Some(harness)));
    let (default, default_skipped) = if own.is_some() { (None, None) } else { default_harness(facts) };
    let raw = own.or(default);
    let forced_role = facts.role.filter(|role| raw == Some(Harness::Codex) && is_transcript_root_deny_role(role.as_str()));
    let harness = if forced_role.is_some() { None } else { raw };
    let role_forced = forced_role.map(|role| HarnessRoleForced {
        role: role.clone(),
        agent_id: facts.agent_id.to_owned(),
        profile_id: facts.profile_id.map(str::to_owned),
        reason: codex_transcript_role_forced_claude_reason(role.as_str()),
    });
    let provider_dropped = facts
        .resolved
        .codex_provider
        .as_ref()
        .filter(|_| harness != Some(Harness::Codex))
        .map(|provider| provider_dropped(facts, provider, harness.as_ref()));
    HarnessChoice { harness, default_skipped, role_forced, provider_dropped }
}

/// The default layer for a profile that sets none (card 66b1b40d): applied to the roles the scope covers, and kept on claude, with the reasons,
/// when the spawn needs something codex cannot honour.
fn default_harness(facts: &HarnessFacts<'_>) -> (Option<Harness>, Option<Vec<CodexIncompatibility>>) {
    let candidate = harness_default_for_role(facts.harness_config, facts.role.map(SessionRole::as_str));
    if candidate != Some(Harness::Codex) {
        return (candidate, None);
    }
    let items = codex_incompatibilities(&CodexCompatInput {
        restricted_tools: facts.resolved.restricted_tools,
        browser_testing: facts.resolved.browser_testing,
        document_conversion: facts.resolved.document_conversion,
        capabilities: facts.resolved.capabilities.len(),
        permission_deny: facts.permission_deny,
    });
    if items.is_empty() {
        (candidate, None)
    } else {
        (None, Some(items))
    }
}

fn provider_dropped(facts: &HarnessFacts<'_>, provider: &CodexProvider, harness: Option<&Harness>) -> CodexProviderDropped {
    CodexProviderDropped {
        agent_id: facts.agent_id.to_owned(),
        profile_id: facts.profile_id.map(str::to_owned),
        provider_id: provider.id.clone(),
        connection_id: provider.connection_id.clone(),
        reason: format!(
            "the profile's codex model-provider \"{}\" was NOT applied: this session's final harness is {}, not codex",
            provider.id,
            harness.map_or("claude", Harness::as_str)
        ),
    }
}
