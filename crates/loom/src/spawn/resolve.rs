//! What an agent and its profile resolve a session spawn to: role, permission, skills, model, harness and the carry-overs a start files. TS:
//! `SessionService.resolveAgentSpawn` (sessions/service.ts:3971-4126), the chokepoint every start path routes through, so the role clamp, the grants
//! check and the harness rules live here and nowhere else.
//! @decision a2d7583f — the grants check is a `GrantCheck` value, never a bool; a final codex harness and the assistant role are refused, not run
//! on claude; see docs/decisions/a2d7583f-resolve-agent-spawn.md.

mod authority;
mod harness;
mod permission;

use loom_contract::agent::{Agent, CapabilityGrant, Profile};
use loom_contract::config::{resolve_harness_config, HarnessConfig, PermissionPolicy};
use loom_contract::enums::{Harness, SessionRole};
use loom_contract::error::{Classify, ErrorKind};
use loom_contract::profile::codex_compat::CodexIncompatibility;
use loom_contract::profile::resolve::{profile_spawn_role, resolve_profile, resolve_profile_capabilities, ResolvedProfile};
use loom_contract::profile::session_grants::{session_skills_for_role, AgentGrants, FanoutExempt};
use loom_store::{FanoutExemption, Store, StoreError};

use crate::spawn::grants::explicit_role_grant_carryover;
use crate::spawn::prepare::{DisallowInput, PermissionInput};

pub use authority::{ExistingRow, GrantCheck, HumanAuthority};
use harness::{choose_harness, harness_is_set, HarnessFacts};
pub use harness::{CodexProviderDropped, HarnessRoleForced};
pub use permission::role_pinned_permission;
use permission::session_permission;

/// The facts only the capability registry knows (P8-9, which has no Rust owner yet): the allow entries of the granted capabilities and the mounted
/// servers, and the mount facts that widen the disallow list. The default is empty, which is what every start gets until that port exists.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CapabilityFacts {
    pub extra_allow: Vec<String>,
    pub codescape_mounted: bool,
    pub playwright_mounted: bool,
    pub image_gen_mount_keys: Vec<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum ResolveError {
    /// The explicit-role grants check's own text, which is what the reference throws.
    #[error("{0}")]
    GrantCarryover(String),
    /// A DEVIATION, on a fresh session mint only: the reference spawns codex; this daemon has no codex host, and running a codex pin on claude would
    /// misreport its sandbox and spend. A resume or a worker recycle takes its harness from the row, so it is never refused here: the resume service
    /// refuses a codex row itself, before it writes anything.
    #[error("the resolved harness is codex, which this daemon cannot start yet")]
    CodexNotSupported,
    /// A DEVIATION, on a fresh session mint only: the companion's startup prompt composer is not ported, and an un-composed prompt would drop its
    /// identity and untrusted-input posture.
    #[error("the assistant role cannot be started by this daemon yet")]
    AssistantNotPorted,
    /// A read the resolution needs failed; the spawn is refused rather than run on a guess. `Display` names no store text; the `source` and `Debug`
    /// DO carry it, so a caller logs `Display` only.
    #[error("what the spawn resolves from could not be read, so the spawn is refused")]
    Store(#[source] StoreError),
}

impl Classify for ResolveError {
    /// Each refusal has its own stable code; a failed read is a fault, whose text a route never shows.
    fn kind(&self) -> ErrorKind {
        match self {
            ResolveError::GrantCarryover(_) => ErrorKind::Refusal("grant_carryover"),
            ResolveError::CodexNotSupported => ErrorKind::Refusal("codex_not_supported"),
            ResolveError::AssistantNotPorted => ErrorKind::Refusal("assistant_not_ported"),
            ResolveError::Store(_) => ErrorKind::Fault,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillsDropped {
    pub session_role: SessionRole,
    pub agent_id: String,
    pub profile_id: Option<String>,
    pub profile_role: Option<SessionRole>,
}

/// TS `resolveAgentSpawn`'s result. `harness` is `None` when neither the profile nor the default layer names one (claude) and `Some(Claude)` when the
/// profile pins it. A fresh mint is never given codex (it is refused); a resume or a recycle can carry one, and its caller reads the row's harness.
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedSpawn {
    pub role: Option<SessionRole>,
    pub startup_prompt: Option<String>,
    pub permission: PermissionPolicy,
    pub browser_testing: bool,
    pub document_conversion: bool,
    pub capabilities: Vec<CapabilityGrant>,
    pub restricted_tools: bool,
    pub no_commit: bool,
    pub model: Option<String>,
    pub skills: Option<Vec<String>>,
    /// The profile's own raw role, for a carry-forward caller to re-apply the skills rule against a pinned subset.
    pub profile_role: Option<SessionRole>,
    pub connections: Vec<String>,
    pub vault_write: bool,
    pub harness: Option<Harness>,
    pub harness_default_skipped: Option<Vec<CodexIncompatibility>>,
    pub harness_role_forced: Option<HarnessRoleForced>,
    pub codex_provider_dropped: Option<CodexProviderDropped>,
    pub skills_dropped: Option<SkillsDropped>,
}

/// The parts of a resolved spawn the claude prepare step is given (`PrepareInput`); the caller adds the rest.
#[derive(Debug, Clone)]
pub struct PrepareParts {
    pub role: Option<SessionRole>,
    pub skills: Option<Vec<String>>,
    pub model: Option<String>,
    pub permission: PermissionInput,
    pub startup_mode_cycles: Option<f64>,
    pub disallow: DisallowInput,
    pub granted_capabilities: Vec<String>,
    pub extra_allow: Vec<String>,
}

impl ResolvedSpawn {
    pub fn prepare_parts(&self, caps: &CapabilityFacts) -> PrepareParts {
        PrepareParts {
            role: self.role.clone(),
            skills: self.skills.clone(),
            model: self.model.clone(),
            permission: PermissionInput {
                mode: self.permission.mode.clone(),
                allow: self.permission.allow.clone(),
                deny: self.permission.deny.clone(),
            },
            startup_mode_cycles: Some(self.permission.startup_mode_cycles.0),
            disallow: DisallowInput {
                restricted_tools: self.restricted_tools,
                codescape_mounted: caps.codescape_mounted,
                playwright_mounted: caps.playwright_mounted,
                image_gen_mount_keys: caps.image_gen_mount_keys.clone(),
            },
            granted_capabilities: resolve_profile_capabilities(self.browser_testing, self.document_conversion, &self.capabilities)
                .into_iter()
                .map(|grant| grant.slug)
                .collect(),
            extra_allow: caps.extra_allow.clone(),
        }
    }
}

/// What the pure resolution reads. `profile` is the profile the agent is bound to; `check_spawn` ignores it under `force_plain`. The same rule is
/// encoded by `bound_profile_id`, which the store read uses, so a profile is neither read nor applied for a forced-plain spawn.
pub struct SpawnRequest<'a> {
    pub agent: &'a Agent,
    pub profile: Option<&'a Profile>,
    pub permission: &'a PermissionPolicy,
    pub explicit_role: Option<&'a SessionRole>,
    pub force_plain: bool,
    pub check: GrantCheck,
    pub fanout: &'a FanoutExemption,
}

/// A forced-plain spawn drops the profile lookup, so it never reads the row (TS service.ts:3980); `check_spawn` ignores a profile it is handed under
/// `force_plain` as well, so the rule holds for a caller of the pure core too.
pub fn bound_profile_id(agent: &Agent, force_plain: bool) -> Option<&str> {
    agent.profile_id.as_deref().filter(|_| !force_plain)
}

/// A truthy string, as the reference's `|| undefined` coercion reads one.
fn non_empty(text: &str) -> Option<String> {
    (!text.is_empty()).then(|| text.to_owned())
}

/// A spawn that passed the grants check and has its role, awaiting the harness default layers (which TS reads only after the check, and only when the
/// profile sets no harness).
pub struct CheckedSpawn<'a> {
    agent: &'a Agent,
    profile: Option<&'a Profile>,
    permission: &'a PermissionPolicy,
    resolved: ResolvedProfile,
    role: Option<SessionRole>,
    fresh_mint: bool,
}

pub fn resolve_spawn(request: SpawnRequest<'_>, harness_config: &HarnessConfig) -> Result<ResolvedSpawn, ResolveError> {
    check_spawn(request)?.finish(harness_config)
}

pub fn check_spawn(request: SpawnRequest<'_>) -> Result<CheckedSpawn<'_>, ResolveError> {
    let SpawnRequest { agent, profile, permission, explicit_role, force_plain, check, fanout } = request;
    let profile = profile.filter(|_| !force_plain);
    let mut resolved: ResolvedProfile = resolve_profile(agent, profile);
    if force_plain {
        // A plain spawn is role-less and unrestricted, so it drops BOTH grant sources (decision caca806c, round 4).
        resolved.connections.clear();
        resolved.capabilities.clear();
    }
    if check.is_enforced() {
        let agent_grants = AgentGrants { connections: &agent.connections, capabilities: &agent.capabilities };
        let exempt = FanoutExempt { connections: &fanout.connections, capabilities: &fanout.capabilities };
        if let Some(refusal) = explicit_role_grant_carryover(profile, explicit_role.map(SessionRole::as_str), agent_grants, exempt) {
            return Err(ResolveError::GrantCarryover(refusal));
        }
    }
    let profile_role = profile_spawn_role(resolved.role.as_ref());
    let role = explicit_role.cloned().or(profile_role);
    let fresh_mint = check.is_fresh_mint();
    if fresh_mint && role == Some(SessionRole::Assistant) {
        return Err(ResolveError::AssistantNotPorted);
    }
    Ok(CheckedSpawn { agent, profile, permission, resolved, role, fresh_mint })
}

impl CheckedSpawn<'_> {
    /// Whether `finish` reads the default-harness layers: only a profile that sets no harness takes the default.
    pub fn needs_harness_default(&self) -> bool {
        !harness_is_set(self.resolved.harness.as_ref())
    }

    pub fn finish(self, harness_config: &HarnessConfig) -> Result<ResolvedSpawn, ResolveError> {
        let CheckedSpawn { agent, profile, permission, resolved, role, fresh_mint } = self;
        let session_permission = session_permission(permission, &resolved.allow, role.as_ref());
        let profile_id = profile.map(|profile| profile.id.as_str());
        let choice = choose_harness(&HarnessFacts {
            resolved: &resolved,
            role: role.as_ref(),
            harness_config,
            permission_deny: permission.deny.len(),
            agent_id: &agent.id,
            profile_id,
        });
        if fresh_mint && choice.harness == Some(Harness::Codex) {
            return Err(ResolveError::CodexNotSupported);
        }
        let pinned_skills = resolved.skills.as_deref().filter(|skills| !skills.is_empty());
        let trusted =
            session_skills_for_role(role.as_ref().map(SessionRole::as_str), resolved.role.as_ref().map(SessionRole::as_str), pinned_skills);
        let skills_dropped = role.clone().filter(|_| trusted.dropped).map(|session_role| SkillsDropped {
            session_role,
            agent_id: agent.id.clone(),
            profile_id: profile_id.map(str::to_owned),
            profile_role: resolved.role.clone(),
        });
        Ok(ResolvedSpawn {
            role,
            startup_prompt: non_empty(&resolved.startup_prompt),
            permission: session_permission,
            browser_testing: resolved.browser_testing,
            document_conversion: resolved.document_conversion,
            capabilities: resolved.capabilities,
            restricted_tools: resolved.restricted_tools,
            no_commit: resolved.no_commit,
            model: resolved.model.as_deref().and_then(non_empty),
            skills: trusted.skills,
            profile_role: resolved.role,
            connections: resolved.connections,
            vault_write: resolved.vault_write,
            harness: choice.harness,
            harness_default_skipped: choice.default_skipped,
            harness_role_forced: choice.role_forced,
            codex_provider_dropped: choice.provider_dropped,
            skills_dropped,
        })
    }
}

/// Reads what the resolution needs from the store, then resolves. A read that fails refuses the spawn. The fan-out exemption is read only when the
/// grants check runs, and the harness default layers only when the profile sets no harness, as the reference reads them.
pub async fn resolve_agent_spawn(
    store: &Store,
    agent: &Agent,
    permission: &PermissionPolicy,
    explicit_role: Option<&SessionRole>,
    force_plain: bool,
    check: GrantCheck,
) -> Result<ResolvedSpawn, ResolveError> {
    let profile = match bound_profile_id(agent, force_plain) {
        Some(id) => store.profile_get(id.to_owned()).await.map_err(ResolveError::Store)?,
        None => None,
    };
    let fanout = if check.is_enforced() {
        store.fanout_exemption(agent.id.clone()).await.map_err(ResolveError::Store)?
    } else {
        FanoutExemption::default()
    };
    let request = SpawnRequest { agent, profile: profile.as_ref(), permission, explicit_role, force_plain, check, fanout: &fanout };
    let checked = check_spawn(request)?;
    let harness_config = if checked.needs_harness_default() {
        read_harness_config(store, &agent.project_id).await.map_err(ResolveError::Store)?
    } else {
        HarnessConfig::default()
    };
    let resolved = checked.finish(&harness_config)?;
    if let Some(dropped) = &resolved.codex_provider_dropped {
        tracing::warn!(
            "[codex-provider-dropped] agent {} profile {}: provider \"{}\" (connection {}) dropped — final harness is not codex",
            dropped.agent_id,
            dropped.profile_id.as_deref().unwrap_or("(none)"),
            dropped.provider_id,
            dropped.connection_id.as_deref().unwrap_or("(none)")
        );
    }
    Ok(resolved)
}

/// Project override over platform override over the built-in default, the project read being `None` for an unknown project.
async fn read_harness_config(store: &Store, project_id: &str) -> Result<HarnessConfig, StoreError> {
    let project = store.project_config_override(project_id.to_owned()).await?;
    let platform = store.platform_config_override().await?;
    Ok(resolve_harness_config(project.as_ref().and_then(|read| read.typed.harness.as_ref()), platform.typed.harness.as_ref()))
}

#[cfg(test)]
mod tests;
