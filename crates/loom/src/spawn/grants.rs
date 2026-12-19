//! The session mint's grant-carryover check, over the slice of the bound profile the reference passes to it. TS: `resolveAgentSpawn`
//! (sessions/service.ts:3989-3993) builds the profile it hands to `explicitRoleGrantCarryoverError` from `vaultWrite`, `harness`,
//! `browserTesting`, `documentConversion` and the allow delta ONLY, so it never sees `codexProvider` and TS never refuses on it. Passing the bound
//! profile whole would refuse (and reword) spawns the reference allows, e.g. a worker profile on codex with a provider, minted as `manager`.

use loom_contract::agent::Profile;
use loom_contract::profile::session_grants::{explicit_role_grant_carryover_error, AgentGrants, FanoutExempt};

/// `bound` is the profile the agent resolves to; `None` is a forced-plain spawn or an agent with no profile, which resolve to a role-less profile
/// that carries nothing.
pub fn explicit_role_grant_carryover(
    bound: Option<&Profile>,
    explicit_role: Option<&str>,
    agent_grants: AgentGrants<'_>,
    fanout_exempt: FanoutExempt<'_>,
) -> Option<String> {
    let profile_role = bound.and_then(|profile| profile.role.as_ref()).map(|role| role.as_str());
    explicit_role_grant_carryover_error(profile_role, explicit_role, &projected(bound), agent_grants, fanout_exempt)
}

/// The reference's slice: everything else, `codex_provider` included, is left empty.
fn projected(bound: Option<&Profile>) -> Profile {
    let mut slice = Profile {
        id: String::new(),
        name: String::new(),
        role: None,
        description: String::new(),
        allow_delta: Vec::new(),
        skills: None,
        model: None,
        icon: None,
        browser_testing: false,
        document_conversion: false,
        vault_write: false,
        restricted_tools: false,
        no_commit: false,
        harness: None,
        codex_provider: None,
    };
    if let Some(bound) = bound {
        slice.vault_write = bound.vault_write;
        slice.harness = bound.harness.clone();
        slice.browser_testing = bound.browser_testing;
        slice.document_conversion = bound.document_conversion;
        slice.allow_delta = bound.allow_delta.clone();
    }
    slice
}

#[cfg(test)]
mod tests;
