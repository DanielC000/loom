//! The start a resume makes: the stored row, its project and the world the start reads, built into the `PrepareInput` of `claude --resume`.
//! TS: the `pty.spawn` call of `resume()` (sessions/service.ts:5333-5360) and `createPty`'s own reads.
//!
//! Everything about the session comes from its ROW, never from a re-resolution: role, capability pins and restricted-tools flag are carried as they
//! were minted, so a resumed manager keeps its role-gated tool surface, and a resumed worker is not given a profile that was reassigned since.

use std::path::PathBuf;

use loom_contract::agent::CapabilityGrant;
use loom_contract::config::ResolvedConfig;
use loom_contract::enums::SessionRole;
use loom_contract::profile::resolve::resolve_profile_capabilities;
use loom_contract::project::Project;
use loom_contract::secret::Secret;
use loom_contract::session::Session;
use loom_engine::mode_after_cycles_from_accept_edits;
use loom_session::ClaimKey;

use crate::env::Env;
use crate::resume::ResumeError;
use crate::spawn::prepare::{DisallowInput, PermissionInput, ResumeInput};
use crate::spawn::resolve::{role_pinned_permission, ResolvedSpawn};
use crate::spawn::sources::ResolvedSources;
use crate::spawn::start_input::{resolved_start as build_start, StartRequest, StartShape};
use crate::start::ResolvedStart;

/// What one resume's start is built from. `spawn` is `None` when the session's agent row is gone (decision e98877b1: the role pin still applies).
pub struct ResumeFacts<'a> {
    pub session: &'a Session,
    pub project: &'a Project,
    pub config: &'a ResolvedConfig,
    pub spawn: Option<&'a ResolvedSpawn>,
    pub sources: ResolvedSources,
    pub env: &'a Env,
    pub claim: ClaimKey,
    pub hook_token: Secret,
    pub now_iso: String,
}

/// The skills the session resumes with: the row's pinned subset, trust-checked against the agent's CURRENT profile role (decision 509176c8).
/// The pinned VALUE is never re-resolved (decision 547d5fc4).
pub fn resume_skills(session: &Session, profile_role: Option<&SessionRole>) -> loom_contract::profile::session_grants::SessionSkills {
    loom_contract::profile::session_grants::session_skills_for_role(
        session.role.as_deref(),
        profile_role.map(SessionRole::as_str),
        session.skills.as_deref(),
    )
}

pub fn resolved_start(facts: ResumeFacts<'_>) -> Result<ResolvedStart, ResumeError> {
    let ResumeFacts { session, project, config, spawn, sources, env, claim, hook_token, now_iso } = facts;
    let role = session.role.as_deref().map(SessionRole::from);
    let policy = match spawn {
        Some(spawn) => spawn.permission.clone(),
        None => role_pinned_permission(&config.permission, role.as_ref()),
    };
    let skills = resume_skills(session, spawn.and_then(|spawn| spawn.profile_role.as_ref())).skills;
    let grants: Vec<CapabilityGrant> =
        session.capabilities.iter().filter_map(|value| serde_json::from_value::<CapabilityGrant>(value.clone()).ok()).collect();
    let granted_capabilities = resolve_profile_capabilities(session.browser_testing, session.document_conversion, &grants)
        .into_iter()
        .map(|grant| grant.slug)
        .collect();
    let engine_session_id = session.engine_session_id.clone().ok_or(ResumeError::NoEngineId)?;
    let shape = StartShape {
        resume: Some(ResumeInput::Same(engine_session_id)),
        resume_mode_target: Some(mode_after_cycles_from_accept_edits(policy.startup_mode_cycles.0)),
        startup_mode_cycles: Some(0.0),
        model: None,
        session_name: None,
        disallow: DisallowInput { restricted_tools: session.restricted_tools, ..DisallowInput::default() },
        extra_allow: Vec::new(),
    };
    build_start(StartRequest {
        session_id: session.id.clone(),
        role,
        cwd: PathBuf::from(&session.cwd),
        parent_session_id: session.parent_session_id.clone(),
        task_id: session.task_id.clone(),
        project,
        config,
        env,
        sources,
        claim,
        hook_token,
        now_iso,
        skills,
        granted_capabilities,
        permission: PermissionInput { mode: policy.mode, allow: policy.allow, deny: policy.deny },
        shape,
        kickoff: None,
    })
    .map_err(ResumeError::Mounts)
}
