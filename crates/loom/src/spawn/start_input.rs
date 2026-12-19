//! The one place a claude start's `PrepareInput` is assembled around the token its start mints. A resume and a fresh session differ only in the
//! `StartShape`; everything else (mounts, paths, sources, geometry, the token threading) is common. TS: the `pty.spawn` options of `resume()`
//! (sessions/service.ts:5333-5360), `startNew` and `startManager` (:4647, :4743), and `createPty`'s own reads.

use std::path::PathBuf;

use loom_contract::config::ResolvedConfig;
use loom_contract::enums::SessionRole;
use loom_contract::project::Project;
use loom_contract::secret::Secret;
use loom_engine::{EnvPlatform, LandedMode};
use loom_session::ClaimKey;

use crate::env::Env;
use crate::session_recorder::session_config;
use crate::spawn::mcp_servers::{build_mcp_servers, McpBuildError, McpServersInput};
use crate::spawn::prepare::{DisallowInput, PermissionInput, PrepareInput, ProjectRef, ResumeInput};
use crate::spawn::sources::ResolvedSources;
use crate::spawn::world::SpawnWorld;
use crate::spawn_env::{token_rides_env, Harness};
use crate::start::ResolvedStart;

/// What differs between the starts that share this builder.
pub struct StartShape {
    pub resume: Option<ResumeInput>,
    pub resume_mode_target: Option<LandedMode>,
    pub startup_mode_cycles: Option<f64>,
    pub model: Option<String>,
    pub session_name: Option<String>,
    pub disallow: DisallowInput,
    pub extra_allow: Vec<String>,
}

/// The session a start is for and what it was resolved to.
pub struct StartRequest<'a> {
    pub session_id: String,
    pub role: Option<SessionRole>,
    pub cwd: PathBuf,
    pub parent_session_id: Option<String>,
    pub task_id: Option<String>,
    pub project: &'a Project,
    pub config: &'a ResolvedConfig,
    pub env: &'a Env,
    pub sources: ResolvedSources,
    pub claim: ClaimKey,
    pub hook_token: Secret,
    pub now_iso: String,
    pub skills: Option<Vec<String>>,
    pub granted_capabilities: Vec<String>,
    pub permission: PermissionInput,
    pub shape: StartShape,
    /// The startup prompt a fresh session is given as its first turn; a resume has none.
    pub kickoff: Option<String>,
}

/// Refuses an id the mounts cannot be built for before the start mints its token (the only refusals are about the session id, which the token does
/// not change), then returns the start whose `assemble` builds the input once the world and token are known.
pub fn resolved_start(request: StartRequest<'_>) -> Result<ResolvedStart, McpBuildError> {
    let StartRequest {
        session_id,
        role,
        cwd,
        parent_session_id,
        task_id,
        project,
        config,
        env,
        sources,
        claim,
        hook_token,
        now_iso,
        skills,
        granted_capabilities,
        permission,
        shape,
        kickoff,
    } = request;
    let rides_env = token_rides_env(Harness::Claude, EnvPlatform::current());
    let mounts = move |role: Option<&SessionRole>, id: &str, port: u16, token: Option<&str>| {
        build_mcp_servers(&McpServersInput {
            session_id: id,
            port,
            role,
            mcp_token: token,
            token_rides_env: rides_env,
            capabilities: &[],
            codescape: None,
            env_isolation: None,
        })
    };
    mounts(role.as_ref(), &session_id, env.port, None)?;
    let project_ref = ProjectRef { id: project.id.clone(), name: Some(project.name.clone()) };
    let vault_path = (config.doc_lint && !project.vault_path.is_empty()).then(|| PathBuf::from(&project.vault_path));
    let (doc_lint, port, scratch_dir) = (config.doc_lint, env.port, env.home.join("tmp").join("scratch").join(&session_id));
    let (cols, rows) = (config.pty.cols.0 as u16, config.pty.rows.0 as u16);
    let (id, task_role) = (session_id.clone(), role.clone());
    let (mounts_id, mounts_role) = (session_id.clone(), role.clone());
    let build = move |world: SpawnWorld, mcp_token: Secret, mcp_servers: serde_json::Value| PrepareInput {
        mcp_servers,
        session_id: id,
        role: task_role,
        cwd,
        project: Some(project_ref),
        vault_path,
        doc_lint,
        port,
        hook_token,
        mcp_token: Some(mcp_token),
        claude_bin: sources.claude_bin,
        claude_version: sources.claude_version,
        hook_assets: sources.hook_assets,
        skills,
        granted_capabilities,
        permission,
        extra_allow: shape.extra_allow,
        startup_mode_cycles: shape.startup_mode_cycles,
        resume_mode_target: shape.resume_mode_target,
        resume: shape.resume,
        model: shape.model,
        session_name: shape.session_name,
        disallow: shape.disallow,
        session_env: sources.session_env,
        credential_env: sources.credential_env,
        scratch_dir,
        now_iso,
        cols,
        rows,
        world,
    };
    let assemble = move |world: SpawnWorld, mcp_token: Secret| -> Result<PrepareInput, McpBuildError> {
        let servers = mounts(mounts_role.as_ref(), &mounts_id, port, Some(mcp_token.as_str()))?;
        Ok(build(world, mcp_token, servers))
    };
    Ok(ResolvedStart {
        session_id,
        role,
        project_id: Some(project.id.clone()),
        parent_session_id,
        task_id,
        claim,
        cfg: session_config(),
        kickoff,
        assemble: Box::new(assemble),
    })
}
