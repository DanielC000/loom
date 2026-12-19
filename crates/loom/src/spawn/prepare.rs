//! The claude spawn prepare step: everything `createPty` (pty/host.ts:9647-9981) does before it creates the child, as one closure for the
//! registry's `start_with` to run on a blocking thread. It trusts the working directory, delivers skills, builds the permission policy and the
//! argv, writes the two secret-bearing files and builds the environment, in the reference's order. Every file it writes is tracked in the
//! `Written` guard BEFORE the write, so a step that fails (or a caller that goes away) leaves neither file behind.
//! @decision 62ab2499 — no token or file content reaches a log line or an error, and a path only where the reference logs one; see `docs/decisions/62ab2499-claude-spawn-prepare.md`.

use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc};

use loom_contract::enums::SessionRole;
use loom_engine::{
    build_spawn_args, canonical_or_resolved, compute_boot_mode, disallowed_tools_for_spawn, ensure_trusted_resilient, gated_session_name,
    mcp_config_has_secret, other_project_transcript_deny_rules, preflight_windows_command_line, session_mcp_config_path,
    session_settings_path, spawn_deny_list, spawn_transcript_bases, unlink_session_mcp_config, write_session_mcp_config,
    write_session_settings, CliPermissionMode, EnvPlatform, HookScripts, LockPlatform, McpConfig, Resume, SettingsError, SettingsRequest,
    SpawnArgsRequest, SpawnDenyInputs, SpawnDisallowInputs, TrustContext,
};
use loom_pty::SpawnSpec;
use loom_session::Written;
use loom_skills::inject::{InjectArgs, InjectError, CAPABILITY_BOUND_SKILLS};

use crate::spawn::attribution::pre_tool_use_attribution_matcher;
use crate::spawn::session_files::SessionFilePaths;
use crate::spawn_env::{build_session_env, ensure_project_work_dir, ensure_scratch_dir, Harness, SessionEnvInput};

mod model;
pub use model::{
    DisallowInput, PermissionInput, PrepareCtx, PrepareError, PrepareInput, PrepareOutcome, PrepareReport, ProjectRef, ResumeInput,
    TrustFailure, TrustLockDegraded,
};

const OBSIDIAN_AUTOSTART: &str = "LOOM_OBSIDIAN_AUTOSTART";
const OBSIDIAN_PREFLIGHT: &str = "LOOM_OBSIDIAN_PREFLIGHT";

/// The closure `start_with` runs, and the receiver the caller reads once it returns. The prepare runs on a blocking thread and the store is
/// async, so what it observed (the trust lock degrading, a skills failure, the two files the session now owns) comes back as one message sent
/// whether the prepare succeeded or failed; no message at all means the closure never ran or it panicked.
///
/// `on_files` runs on that thread once the prepare succeeded and before the child is spawned, with the two files the session will own: the one
/// place a start can register them so that an exit at any moment after the spawn finds them.
pub fn prepare_claude_spawn<P>(
    ctx: Arc<PrepareCtx<P>>,
    input: PrepareInput,
    on_files: impl FnOnce(&SessionFilePaths) + Send + 'static,
) -> (impl FnOnce(&mut Written) -> Result<SpawnSpec, PrepareError> + Send + 'static, mpsc::Receiver<PrepareOutcome>)
where
    P: LockPlatform + Send + Sync + 'static,
{
    let (sender, receiver) = mpsc::channel();
    let prepare = move |written: &mut Written| {
        let mut report = PrepareReport::default();
        let result = Prepare { ctx: &ctx, input: &input, written, report: &mut report }.run();
        let (outcome, files) = match result {
            Ok((spec, files)) => {
                on_files(&files);
                (Ok(spec), Some(files))
            }
            Err(error) => (Err(error), None),
        };
        // A closed receiver only means the caller stopped listening.
        let _ = sender.send(PrepareOutcome { files, report });
        outcome
    };
    (prepare, receiver)
}

struct Prepare<'a, P: LockPlatform> {
    ctx: &'a PrepareCtx<P>,
    input: &'a PrepareInput,
    written: &'a mut Written,
    report: &'a mut PrepareReport,
}

impl<P: LockPlatform> Prepare<'_, P> {
    fn run(&mut self) -> Result<(SpawnSpec, SessionFilePaths), PrepareError> {
        let input = self.input;
        if input.world.role != input.role {
            return Err(PrepareError::WorldRoleMismatch);
        }
        let spawn_project = input.project.as_ref().map(|project| project.id.as_str()).filter(|id| !id.is_empty());
        if input.world.project_id.as_deref() != spawn_project {
            return Err(PrepareError::WorldProjectMismatch);
        }
        let bin = input.claude_bin.clone().ok_or(PrepareError::ClaudeBinMissing)?;
        let deny = self.deny_list()?;
        self.trust()?;
        self.deliver_skills();
        self.report.scan_point_reached = true;
        let allow = allow_list(input);
        let boot_mode = compute_boot_mode(&input.permission.mode, input.startup_mode_cycles, input.resume_mode_target);
        let disallowed = disallowed_tools_for_spawn(
            input.role.as_ref(),
            &SpawnDisallowInputs {
                restricted_tools: input.disallow.restricted_tools,
                codescape_mounted: input.disallow.codescape_mounted,
                playwright_mounted: input.disallow.playwright_mounted,
                image_gen_mount_keys: &input.disallow.image_gen_mount_keys,
            },
        );
        let session_name = gated_session_name(input.session_name.as_deref(), input.claude_version.as_deref());

        let settings_path = self.write_settings(&allow, &deny, boot_mode)?;
        let mcp_config_path = self.write_mcp_config()?;

        let settings_text = path_text("the settings path", &settings_path)?;
        let mcp_config_text = mcp_config_path.as_deref().map(|path| path_text("the mcp-config path", path)).transpose()?;
        let disallowed_refs: Vec<&str> = disallowed.iter().map(String::as_str).collect();
        let resume = input.resume.as_ref().map(|resume| match resume {
            ResumeInput::Same(id) => Resume::Same(id),
            ResumeInput::Fork { from, new_session_id } => Resume::Fork { from, new_session_id: new_session_id.as_deref() },
        });
        let args = build_spawn_args(&SpawnArgsRequest {
            resume,
            settings_path: settings_text,
            mode: boot_mode,
            mcp: match mcp_config_text {
                Some(path) => McpConfig::File(path),
                None => McpConfig::Inline(&input.mcp_servers),
            },
            model: input.model.as_deref(),
            disallowed_tools: &disallowed_refs,
            session_name,
        });
        if self.ctx.platform == EnvPlatform::Windows {
            preflight_windows_command_line(path_text("the claude executable", &bin)?, &args)?;
        }

        let env = self.session_env()?;
        let mut spec = SpawnSpec::new(bin, &input.cwd);
        spec.args = args;
        spec.env = env;
        spec.cols = input.cols;
        spec.rows = input.rows;
        let mcp_config = session_mcp_config_path(&self.ctx.settings_dir, &input.session_id).map_err(settings_refusal(&input.session_id))?;
        Ok((spec, SessionFilePaths { settings: settings_path, mcp_config }))
    }

    /// Pre-trusts the working directory in the engine's own config, with ONE whole-call retry after one jittered pause. The write happens even
    /// when the lock could not be taken; that is reported, not refused (decision 5b97da80).
    fn trust(&mut self) -> Result<(), PrepareError> {
        let ctx = self.ctx;
        let trust =
            TrustContext { dirs: &ctx.dirs, lock: &ctx.trust_lock, resolver: ctx.resolver.as_ref(), retry_limit: ctx.fs_retry_limit };
        let trusted = ensure_trusted_resilient(&trust, &self.input.cwd, &mut || ctx.trust_pause.pause()).map_err(|error| {
            let failure = TrustFailure::from(&error);
            tracing::warn!("[claude-config] ensureTrusted failed, so the spawn is refused: {failure}");
            PrepareError::TrustConfig(failure)
        })?;
        if trusted.retried_after.is_some() {
            tracing::warn!("[claude-config] ensureTrusted: the whole-call retry succeeded");
        }
        if !trusted.locked {
            self.report.trust_lock_degraded = Some(TrustLockDegraded { reason: trusted.reason.unwrap_or_else(|| "unknown".to_owned()) });
        }
        Ok(())
    }

    /// Mirrors the managed skills into the working directory. A hiccup never blocks a spawn (host.ts:9661-9665). The text names no path.
    fn deliver_skills(&mut self) {
        let input = self.input;
        let obsidian_enabled = lookup(&input.session_env, OBSIDIAN_AUTOSTART) == Some("1");
        let args = InjectArgs {
            cwd: &input.cwd,
            session_id: &input.session_id,
            subset: input.skills.as_deref(),
            role: input.role.as_ref().map(SessionRole::as_str),
            obsidian_enabled,
            is_session_live: Some(&*self.ctx.is_session_live),
            granted_capabilities: &input.granted_capabilities,
            capability_bindings: CAPABILITY_BOUND_SKILLS,
        };
        match self.ctx.injector.inject_skills(&args) {
            Ok(injected) => {
                self.report.claimed_names = injected.claimed_names;
                self.report.claimed_fingerprints = injected.claimed_fingerprints;
            }
            Err(error) => {
                let reason = match error {
                    InjectError::Io(e) => format!("skills could not be delivered ({:?})", e.kind()),
                    InjectError::Undelivered { names, .. } => format!("{} skill(s) could not be delivered", names.len()),
                };
                tracing::warn!("[pty] injectSkills failed (non-fatal): {reason}");
                self.report.skills_failed = Some(reason);
            }
        }
    }

    /// The project's deny list with the spawn's rules unioned in: other live projects' transcripts for a worker, the settings directory, and the
    /// home. The two realpaths are read now, for this spawn, so a junction made since boot is covered (decision f2bb9dbe).
    ///
    /// The FIRST fallible step: a configured root the engine would read as a glob refuses the spawn before anything is written (decision 4719181f).
    fn deny_list(&self) -> Result<Vec<String>, PrepareError> {
        let ctx = self.ctx;
        let others = &self.input.world.other_projects;
        let transcript_bases = spawn_transcript_bases(
            self.input.role.as_ref(),
            !others.is_empty(),
            &ctx.dirs,
            ctx.platform,
            &canonical_or_resolved,
            ctx.allow_unsafe_deny_roots,
        )?;
        let worker_project_rules: Vec<String> = others
            .iter()
            .flat_map(|project| {
                other_project_transcript_deny_rules(transcript_bases.as_deref(), ctx.platform, &project.id, &project.repo_path)
            })
            .collect();
        let list = spawn_deny_list(
            &self.input.permission.deny,
            &SpawnDenyInputs {
                role: self.input.role.as_ref(),
                transcript_bases: transcript_bases.as_deref(),
                platform: ctx.platform,
                worker_project_rules: &worker_project_rules,
                settings_dir: &ctx.settings_dir,
                settings_dir_real: &canonical_or_resolved(&ctx.settings_dir),
                loom_home_raw: &ctx.loom_home,
                loom_home_real: &canonical_or_resolved(&ctx.loom_home),
                platform_home: Some(&self.input.world.platform_home),
                canonicalize: &canonical_or_resolved,
                allow_unsafe_roots: ctx.allow_unsafe_deny_roots,
            },
        )?;
        Ok(list)
    }

    fn write_settings(&mut self, allow: &[String], deny: &[String], mode: CliPermissionMode) -> Result<PathBuf, PrepareError> {
        let (ctx, input) = (self.ctx, self.input);
        let assets = input.hook_assets.as_deref().ok_or(PrepareError::HookAssetsMissing)?;
        let scripts = hook_scripts(assets, &ctx.loom_home);
        let matcher = pre_tool_use_attribution_matcher();
        let driven = input.role.as_ref().is_some_and(SessionRole::is_loom_driven);
        let request = SettingsRequest {
            session_id: &input.session_id,
            port: input.port,
            hook_token: input.hook_token.as_str(),
            mode,
            allow,
            deny,
            vault_path: input.vault_path.as_deref(),
            repo_path: Some(&input.cwd),
            doc_lint: input.doc_lint,
            disable_skill_shell_execution: driven,
            guard_loom_home_from_bash: driven.then_some(ctx.loom_home.as_path()),
            pre_tool_use_matcher: &matcher,
            scripts: &scripts,
        };
        let refusal = settings_refusal(&input.session_id);
        self.written.track(session_settings_path(&ctx.settings_dir, &input.session_id).map_err(&refusal)?);
        let settings = write_session_settings(&ctx.settings_dir, &request, ctx.fs_retry_limit).map_err(&refusal)?;
        for dropped in &settings.dropped_hooks {
            tracing::warn!("[pty] the {} hook was left out of the settings of {}", dropped.hook, input.session_id);
        }
        self.report.dropped_hooks = settings.dropped_hooks;
        Ok(settings.path)
    }

    /// The MCP servers go in a `0600` file whenever the map carries a secret in an `env` or `headers` block (read from the map itself, as the
    /// reference does), and a real MCP token always counts as one (decision a50b8afd). With none, a stale file a prior spawn of this id left is
    /// removed and the servers ride the command line.
    fn write_mcp_config(&mut self) -> Result<Option<PathBuf>, PrepareError> {
        let (ctx, input) = (self.ctx, self.input);
        let has_token = input.mcp_token.as_ref().is_some_and(|token| !token.as_str().is_empty());
        if !(mcp_config_has_secret(&input.mcp_servers) || has_token) {
            unlink_session_mcp_config(&ctx.settings_dir, &input.session_id);
            return Ok(None);
        }
        let refusal = settings_refusal(&input.session_id);
        self.written.track(session_mcp_config_path(&ctx.settings_dir, &input.session_id).map_err(&refusal)?);
        write_session_mcp_config(&ctx.settings_dir, &input.session_id, &input.mcp_servers, ctx.fs_retry_limit).map(Some).map_err(refusal)
    }

    /// The child's environment, then what the daemon sets after the `sessionEnv` merge (decision ad41d0dc) and the Obsidian preflight script.
    fn session_env(&self) -> Result<Vec<(String, String)>, PrepareError> {
        let (ctx, input) = (self.ctx, self.input);
        let cwd = path_text("the working directory", &input.cwd)?;
        let scratch = path_text("the scratch directory", &input.scratch_dir)?;
        let loom_home = path_text("the Loom home", &ctx.loom_home)?;
        ensure_scratch_dir(&input.scratch_dir);
        let work_dir = match &input.project {
            Some(project) => Some(ensure_project_work_dir(&ctx.project_work_root, &project.id, project.name.as_deref(), &input.now_iso)?),
            None => None,
        };
        let work_dir_text = work_dir.as_deref().map(|dir| path_text("the project work directory", dir)).transpose()?;
        let mut spawn = build_session_env(&SessionEnvInput {
            process_env: &ctx.process_env,
            credential_env: &input.credential_env,
            session_env: &input.session_env,
            cwd,
            harness: Harness::Claude,
            platform: ctx.platform,
            mcp_token: input.mcp_token.as_ref(),
            scratch_dir: scratch,
            loom_home,
            project_work_dir: work_dir_text,
        });
        for line in ctx.env_warnings.lines(&spawn.notes, cwd) {
            tracing::warn!("{line}");
        }
        if let Some(assets) = input.hook_assets.as_deref() {
            apply_obsidian_preflight(&mut spawn.env, assets)?;
        }
        Ok(spawn.env)
    }
}

/// The session's allow list: the project's, the role's own MCP server, then the capability and mounted-server entries (host.ts:9717-9769).
fn allow_list(input: &PrepareInput) -> Vec<String> {
    let role_allow = match input.role.as_ref() {
        Some(SessionRole::Manager | SessionRole::Worker | SessionRole::Assistant) => Some("mcp__loom-orchestration"),
        Some(SessionRole::Platform) => Some("mcp__loom-platform"),
        Some(SessionRole::Auditor) => Some("mcp__loom-audit"),
        Some(SessionRole::WorkspaceAuditor) => Some("mcp__loom-user-audit"),
        Some(SessionRole::Setup) => Some("mcp__loom-setup"),
        Some(SessionRole::Run) => Some("mcp__loom-run"),
        _ => None,
    };
    let own = role_allow.map(str::to_owned);
    input.permission.allow.iter().cloned().chain(own).chain(input.extra_allow.iter().cloned()).collect()
}

/// The shipped hook scripts, named by absolute path under the assets directory; the decision-records dedupe directory lives in the home.
fn hook_scripts(assets: &Path, loom_home: &Path) -> HookScripts {
    HookScripts {
        relay: assets.join("hook-relay.mjs"),
        vault_lint: assets.join("vault-lint.mjs"),
        decision_records: assets.join("decision-records.mjs"),
        decision_records_dedupe_dir: loom_home.join("tmp").join("decision-records"),
        comment_anchor_lint: assets.join("comment-anchor-lint.mjs"),
        bash_loom_home_guard: assets.join("bash-loom-home-guard.mjs"),
    }
}

/// A settings failure as a refusal. A shape failure is logged here, with the violations (which name an event and an index, never a value) and
/// without the error's own context, which can name the settings file.
fn settings_refusal(session_id: &str) -> impl Fn(SettingsError) -> PrepareError + '_ {
    move |error| match error {
        SettingsError::InvalidHooks { violations, .. } => {
            tracing::error!(
                "[pty][settings-invalid] {session_id} — refusing: settings.hooks failed shape validation:\n  {}",
                violations.join("\n  ")
            );
            PrepareError::SettingsInvalid
        }
        SettingsError::NotAbsolute { .. } => PrepareError::SettingsRejected("a hook script path is not absolute"),
        SettingsError::NotUtf8 { .. } => PrepareError::SettingsRejected("a path is not valid UTF-8"),
        SettingsError::EmptySessionId => PrepareError::SettingsRejected("the session id is empty"),
        SettingsError::Unquotable(_) => PrepareError::SettingsRejected("a value cannot be put on a command line"),
        SettingsError::Json(_) => PrepareError::SettingsRejected("the settings could not be encoded or read back"),
        SettingsError::Io(e) => PrepareError::FileWrite(e.kind()),
    }
}

fn path_text<'a>(what: &'static str, path: &'a Path) -> Result<&'a str, PrepareError> {
    path.to_str().ok_or(PrepareError::NotUtf8 { what })
}

/// The last value `name` has, matched exactly (a JavaScript object key).
fn lookup<'a>(env: &'a [(String, String)], name: &str) -> Option<&'a str> {
    env.iter().rev().find(|(key, _)| key == name).map(|(_, value)| value.as_str())
}

/// With Obsidian auto-start on in the built environment, hands a vault skill the absolute path of the preflight helper. A non-empty value that
/// is already there is a deliberate override and wins; an empty one does not (`!env.LOOM_OBSIDIAN_PREFLIGHT`, host.ts:9931).
fn apply_obsidian_preflight(env: &mut Vec<(String, String)>, assets: &Path) -> Result<(), PrepareError> {
    if lookup(env, OBSIDIAN_AUTOSTART) != Some("1") || lookup(env, OBSIDIAN_PREFLIGHT).is_some_and(|value| !value.is_empty()) {
        return Ok(());
    }
    let script = assets.join("scripts").join("ensure-obsidian.mjs");
    let script = path_text("the hook assets directory", &script)?.to_owned();
    match env.iter_mut().find(|(key, _)| key == OBSIDIAN_PREFLIGHT) {
        Some(entry) => entry.1 = script,
        None => env.push((OBSIDIAN_PREFLIGHT.to_owned(), script)),
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests;
