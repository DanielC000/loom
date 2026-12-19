//! Starting a claude session: the one place that reads the spawn world, runs the prepare step under the registry's claim, and then owns what the
//! run wrote. Built once at boot (`build`) and called by whatever starts a session; nothing in the daemon calls it yet (the resume service is the next
//! card). TS: `createPty` (pty/host.ts:9647-9981) with `SessionService`'s callers.
//! @decision f11011ce — the run's files and hook token are offered inside the prepare closure and bound to a run only from `Ok(Started)`, keyed by
//! the run token; the whole start runs on one task so no dropped caller can skip the bind or the withdrawal; see `spawn::runs`.
//! @decision 63f8207b — the start mints the MCP token and refuses an input that does not carry it; never let a caller mint it.

use std::path::Path;
use std::sync::{Arc, OnceLock};

use loom_contract::enums::SessionRole;
use loom_contract::secret::Secret;
use loom_engine::{collect_mcp_env_secrets, ClaudeDirs, ClaudeUsageFile, EnvPlatform, HostLockPlatform, TrustLock};
use loom_gateway::HookIngress;
use loom_pty::PtyBackend;
use loom_session::{
    ClaimKey, SessionConfig, SessionHandle, SessionRecorder, SessionRegistry, StartError, StartWithError, Started, Written,
};
use loom_skills::inject::{InjectEnv, Injector};
use loom_skills::SkillStore;
use loom_store::{EventInput, Store, StoreError};
use tokio::runtime::Handle;
use tokio_util::sync::CancellationToken;

use crate::env::Env;
use crate::mcp_liveness::McpLiveness;
use crate::mcp_tokens::{fixed_table, McpTokens};
use crate::rate_limit::{CapHandler, CapProducer, CapsInFlight, NoCapQueue, NoStatus, RegistryHost};
use crate::session_recorder::{RecorderSignals, StoreRecorder};
use crate::spawn::canonical_root::GitMainCheckoutRoot;
use crate::spawn::hook_consumer::SessionHooks;
use crate::spawn::kickoff::deliver_kickoff;
use crate::spawn::mcp_servers::{first_party_auth_matches, McpBuildError};
use crate::spawn::prepare::{prepare_claude_spawn, PrepareCtx, PrepareError, PrepareInput, PrepareReport};
use crate::spawn::run_end::{LateRegistry, RunEndRecorder};
use crate::spawn::runs::SessionRuns;
use crate::spawn::session_files::SessionFilePaths;
use crate::spawn::skill_scan::{scan_for_role, scan_log_lines};
use crate::spawn::skill_warning::{file_skill_warning, WarnedSession};
use crate::spawn::sources::SpawnSources;
use crate::spawn::spawn_log::spawn_log_line;
use crate::spawn::trust_pause::TrustPause;
use crate::spawn::world::{read_spawn_world, SpawnWorld};
use crate::spawn_env::{token_rides_env, Harness};

/// One claude start, as the async caller resolved it. `assemble` receives the world read for THIS spawn with this role and project, and builds the
/// whole prepare input around it, so no caller holds a world it did not read for the start.
pub struct ResolvedStart {
    /// The id the start registers; the caller's `assemble` builds its input for this id.
    pub session_id: String,
    pub role: Option<SessionRole>,
    pub project_id: Option<String>,
    /// The session's manager and task, for the events the start files.
    pub parent_session_id: Option<String>,
    pub task_id: Option<String>,
    pub claim: ClaimKey,
    pub cfg: SessionConfig,
    /// The startup prompt, delivered as the session's first turn once it is ready (never on argv, decision 0050a17e). `None` delivers nothing.
    pub kickoff: Option<String>,
    /// Receives this start's MCP token, minted by the start itself (TS mints one per spawn, host.ts:7258). A start whose input does not have that
    /// token as `mcp_token`, or whose first-party mounts do not all carry the authorization written for it, is refused (`McpTokenNotThreaded`; a
    /// Rust-only check). The caller builds the mounts and so can fail doing it.
    pub assemble: Box<dyn FnOnce(SpawnWorld, Secret) -> Result<PrepareInput, McpBuildError> + Send>,
}

/// A fresh per-start credential (TS `randomUUID()`).
fn mint_mcp_token() -> Secret {
    Secret::from(uuid::Uuid::new_v4().to_string())
}

#[derive(Debug, thiserror::Error)]
pub enum ClaudeStartError {
    /// What the deny union reads could not be read, so no deny rule can be trusted and the spawn is refused (the reference's reads throw out of `createPty`).
    #[error("the spawn world could not be read, so the spawn is refused")]
    World(#[source] StoreError),
    /// The session's row could not be read, so whether it is parked is unknown, and a session that might be parked must not start unheld.
    #[error("the session's record could not be read, so the start is refused")]
    Row(#[source] StoreError),
    #[error(transparent)]
    Start(StartError),
    #[error(transparent)]
    Prepare(PrepareError),
    /// The assembled input, or its mounts, did not carry the token the start minted, so the session's MCP calls could not authenticate.
    #[error("the assembled spawn does not carry the MCP token the start minted, so the spawn is refused")]
    McpTokenNotThreaded,
    #[error("the session's tool servers could not be assembled")]
    Mounts(#[source] McpBuildError),
}

impl ClaudeStartError {
    pub fn is_transient(&self) -> bool {
        matches!(self, ClaudeStartError::Start(error) if error.is_transient())
    }
}

#[derive(Clone)]
pub struct StartCtx {
    registry: SessionRegistry,
    backend: Arc<dyn PtyBackend>,
    prepare: Arc<PrepareCtx<HostLockPlatform>>,
    runs: Arc<SessionRuns>,
    store: Store,
    /// The stops a human asked for and was answered before they finished: `end_sessions` waits for them.
    stops: tokio_util::task::TaskTracker,
    /// A test's way to fail the start task after `Started`, where no real step can be made to.
    #[cfg(test)]
    after_started: Option<fn()>,
}

impl StartCtx {
    pub fn new(
        registry: SessionRegistry,
        backend: Arc<dyn PtyBackend>,
        prepare: Arc<PrepareCtx<HostLockPlatform>>,
        runs: Arc<SessionRuns>,
        store: Store,
    ) -> Self {
        Self {
            registry,
            backend,
            prepare,
            runs,
            store,
            stops: tokio_util::task::TaskTracker::new(),
            #[cfg(test)]
            after_started: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn failing_after_started(mut self, hook: fn()) -> Self {
        self.after_started = Some(hook);
        self
    }

    pub fn registry(&self) -> &SessionRegistry {
        &self.registry
    }

    /// Ends every session this context started and waits, up to `bound`, for each exit row to be written and each run's files removed. A hard stop:
    /// a session is resumable either way, and the stop has its own bound to keep. Both waits share the one `bound`.
    pub async fn end_sessions(&self, bound: std::time::Duration) -> bool {
        let deadline = tokio::time::Instant::now() + bound;
        let ended = self.registry.end_all(loom_pty::KillMode::Hard, bound).await;
        self.stops.close();
        let stops_finished = tokio::time::timeout_at(deadline, self.stops.wait()).await.is_ok();
        ended && stops_finished
    }

    /// Runs a human-requested stop to its end on a task of its own: the caller answers at once, and `end_sessions` still waits for it.
    pub fn spawn_stop(&self, stop: impl std::future::Future<Output = ()> + Send + 'static) {
        self.stops.spawn(stop);
    }

    /// Where the engine keeps its files, as the prepare step reads them: the resume service looks for a transcript under the same root.
    pub fn claude_dirs(&self) -> &ClaudeDirs {
        &self.prepare.dirs
    }

    /// Runs the whole start on a task of its own, so a caller that stops waiting (a dropped request) cannot leave a started session without its
    /// owner or an offer without its withdrawal: the task finishes `start_with` and then binds or withdraws, whoever is still listening.
    ///
    /// @decision 5e4b0230 — a join error does not prove nothing started: the task can fail AFTER `Started`, with a live claude running. The
    /// registry is asked, and a live session is reported as started, so a caller never retries into `Duplicate` over a session it was told failed.
    pub async fn start_claude_session(&self, start: ResolvedStart) -> Result<SessionHandle, ClaudeStartError> {
        let session_id = start.session_id.clone();
        let ctx = self.clone();
        let registered = Arc::new(OnceLock::new());
        let cell = Arc::clone(&registered);
        match tokio::spawn(async move { ctx.run_start(start, cell).await }).await {
            Ok(result) => result,
            Err(error) => match registered.get() {
                Some(handle) => {
                    tracing::error!("the start task of session {session_id} failed after the session started; reporting it started");
                    Ok(handle.clone())
                }
                None => Err(ClaudeStartError::Start(StartError::Join { panicked: error.is_panic() })),
            },
        }
    }

    /// `registered` receives the handle of the run THIS start registered, the moment `start_with` returns it: a join error reports only that run
    /// as started, never another start's or a previous run's slot for the same id.
    async fn run_start(&self, start: ResolvedStart, registered: Arc<OnceLock<SessionHandle>>) -> Result<SessionHandle, ClaudeStartError> {
        let ResolvedStart { session_id: start_id, role, project_id, parent_session_id, task_id, claim, mut cfg, kickoff, assemble } = start;
        let seeded_hold = self.is_parked(&start_id).await?;
        cfg.initial_rate_limit_hold = seeded_hold;
        let kickoff_first = seeded_hold && kickoff.as_deref().is_some_and(|text| !text.is_empty());
        cfg.kickoff_pending = kickoff_first;
        let world = read_spawn_world(&self.store, role.as_ref(), project_id.as_deref()).await.map_err(ClaudeStartError::World)?;
        let mcp_token = mint_mcp_token();
        let input = assemble(world, mcp_token.clone()).map_err(ClaudeStartError::Mounts)?;
        debug_assert_eq!(start_id, input.session_id, "the id a start is resolved for is the id its input is built for");
        let rides_env = token_rides_env(Harness::Claude, self.prepare.platform);
        let mounts_carry_it = first_party_auth_matches(&input.mcp_servers, mcp_token.as_str(), rides_env);
        if input.mcp_token.as_ref() != Some(&mcp_token) || !mounts_carry_it {
            return Err(ClaudeStartError::McpTokenNotThreaded);
        }
        let (session_id, cwd, hook_token) = (input.session_id.clone(), input.cwd.clone(), input.hook_token.clone());
        let resume_id = input.resume.as_ref().map(|resume| match resume {
            crate::spawn::prepare::ResumeInput::Same(id) => id.clone(),
            crate::spawn::prepare::ResumeInput::Fork { from, .. } => from.clone(),
        });
        let secrets = collect_mcp_env_secrets(&input.mcp_servers);
        let offered = {
            let (runs, id, token) = (Arc::clone(&self.runs), session_id.clone(), hook_token.clone());
            move |files: &SessionFilePaths| runs.offer(&id, &token, &mcp_token, files.clone())
        };
        let (prepare, outcome) = prepare_claude_spawn(Arc::clone(&self.prepare), input, offered);
        let prepare = {
            let id = session_id.clone();
            move |written: &mut Written| {
                let spec = prepare(written)?;
                tracing::info!("{}", spawn_log_line(&id, resume_id.as_deref(), &spec.args, &secrets));
                Ok(spec)
            }
        };
        let started = self.registry.start_with(&session_id, claim, Arc::clone(&self.backend), cfg, prepare).await;
        let result = match started {
            Ok(Started { handle, .. }) => {
                let _ = registered.set(handle.clone());
                let (runs, run, id, token) = (Arc::clone(&self.runs), handle.token(), session_id.clone(), hook_token);
                if tokio::task::spawn_blocking(move || runs.own(run, &id, &token)).await.is_err() {
                    tracing::error!("owning a started run's files failed; its exit still removes them");
                }
                if let Some(text) = kickoff.filter(|text| !text.is_empty()) {
                    tokio::spawn(deliver_kickoff(handle.clone(), text, kickoff_first));
                }
                if seeded_hold {
                    self.lift_cleared_hold(&handle, &session_id).await;
                }
                #[cfg(test)]
                if let Some(hook) = self.after_started {
                    hook();
                }
                Ok(handle)
            }
            Err(error) => {
                self.runs.withdraw(&session_id, &hook_token);
                Err(match error {
                    StartWithError::Start(error) => ClaudeStartError::Start(error),
                    StartWithError::Prepare(error) => ClaudeStartError::Prepare(error),
                })
            }
        };
        if let Ok(outcome) = outcome.try_recv() {
            let owner = Owner { session_id: &session_id, parent_session_id: parent_session_id.as_deref(), task_id: task_id.as_deref() };
            self.record(&owner, &outcome.report).await;
            if outcome.report.scan_point_reached {
                self.scan_skills(&owner, role.as_ref(), &cwd, &outcome.report).await;
            }
        }
        result
    }

    /// Whether the row says a usage-limit park is still in force (`rate_limited_until` set, past or future: only the watcher lifts it), read after any
    /// live flip so it is the state the actor will live with. A row that is gone is not parked. A failed read refuses the start: the watcher lifts
    /// only parked rows, so a hold taken on a guess could strand the session, and a refusal is visible and retryable (@decision 743b1d7c).
    async fn is_parked(&self, session_id: &str) -> Result<bool, ClaudeStartError> {
        let row = self.store.session_get(session_id.to_owned()).await.map_err(ClaudeStartError::Row)?;
        Ok(row.is_some_and(|row| row.rate_limited_until.is_some()))
    }

    /// A human clear that lands while the session is still starting lifts the park in the row but cannot reach the actor (the registry answers none for
    /// a start in progress), so the actor would stay held over a clean row, with nothing left to lift it. Both clears write the row before they look the
    /// session up, so a clear that missed the actor is already in the row once the session is live: read it again, and lift the hold if the park is gone.
    /// The replay finds no last prompt after a start, so this only lifts and drains. A failed read keeps the hold (fail closed on spend) and says so
    /// (@decision 743b1d7c).
    /// A row that is bailed (`rate_limit_bailed_at` set: the watcher's bail clears the park and stamps it in the same breath) is lifted WITHOUT the
    /// no-replay note: its auto-resume was abandoned, so the session must be freed but not told to carry on into a capped account. The marker is the
    /// signal because a human clear never sets it and a bail always does (@decision 39df0ffa).
    /// @decision 9a9e6249 — a lift of a session that is not held answers false and drains nothing, so this drains explicitly.
    async fn lift_cleared_hold(&self, handle: &SessionHandle, session_id: &str) {
        let lifted = match self.store.session_get(session_id.to_owned()).await {
            Ok(Some(row)) if row.rate_limited_until.is_some() => return,
            Ok(row) if row.as_ref().is_some_and(|row| row.rate_limit_bailed_at.is_some()) => handle.lift_rate_limit_hold().await,
            Ok(_) => handle.resume_after_rate_limit().await,
            Err(error) => {
                tracing::error!(session = session_id, %error, "[rate-limit] the session's park could not be re-read after its start, so the hold it started with stays");
                return;
            }
        };
        match lifted {
            Ok(true) => {}
            // Nothing was held: another lift already took the hold and drained, so this drain is redundant and harmless.
            Ok(false) => {
                if let Err(error) = handle.drain().await {
                    tracing::error!(session = session_id, %error, "[rate-limit] the queue of a session whose park was cleared during its start could not be drained");
                }
            }
            Err(error) => {
                tracing::error!(session = session_id, %error, "[rate-limit] a clear that landed during the start could not lift the hold the session started with");
            }
        }
    }

    /// What the prepare observed that this side files: the degraded trust lock as a durable event, the rest as log lines.
    async fn record(&self, owner: &Owner<'_>, report: &PrepareReport) {
        if let Some(degraded) = &report.trust_lock_degraded {
            let event = EventInput {
                manager_session_id: owner.parent_session_id.unwrap_or(owner.session_id).to_owned(),
                kind: "trust_lock_degraded".to_owned(),
                detail: serde_json::json!({ "reason": degraded.reason }),
                worker_session_id: Some(owner.session_id.to_owned()),
                task_id: owner.task_id.map(str::to_owned),
            };
            if let Err(error) = self.store.event_append(event).await {
                tracing::warn!(%error, "the trust_lock_degraded event could not be filed");
            }
        }
        if let Some(failed) = &report.skills_failed {
            tracing::warn!("[skills] {}: skill delivery failed, the spawn went on: {failed}", owner.session_id);
        }
        if !report.dropped_hooks.is_empty() {
            tracing::warn!(
                "[settings] {}: {} advisory hook(s) were left out of the settings file",
                owner.session_id,
                report.dropped_hooks.len()
            );
        }
    }

    /// The cwd skill permission scan (decision 015fdb23): a log line per finding and one durable event when there is something to report. A failed
    /// scan task or event write is logged and never refuses the start.
    async fn scan_skills(&self, owner: &Owner<'_>, role: Option<&SessionRole>, cwd: &Path, report: &PrepareReport) {
        let (scan_role, scan_cwd, scan_report) = (
            role.cloned(),
            cwd.to_path_buf(),
            PrepareReport {
                claimed_names: report.claimed_names.clone(),
                claimed_fingerprints: report.claimed_fingerprints.clone(),
                ..PrepareReport::default()
            },
        );
        let Ok(Some(scan)) = tokio::task::spawn_blocking(move || scan_for_role(scan_role.as_ref(), &scan_cwd, &scan_report)).await else {
            return;
        };
        for line in scan_log_lines(owner.session_id, &scan) {
            tracing::warn!("{line}");
        }
        if !scan.needs_warning(role) {
            return;
        }
        let cwd_text = cwd.to_string_lossy();
        let session = WarnedSession {
            id: owner.session_id,
            parent_session_id: owner.parent_session_id,
            task_id: owner.task_id,
            cwd: &cwd_text,
            role,
        };
        if let Err(error) = file_skill_warning(&self.store, &session, &scan).await {
            tracing::warn!(%error, "the skill permission warning could not be filed");
        }
    }
}

struct Owner<'a> {
    session_id: &'a str,
    parent_session_id: Option<&'a str>,
    task_id: Option<&'a str>,
}

/// The real pty backend of this platform.
pub fn real_backend() -> Arc<dyn PtyBackend> {
    #[cfg(windows)]
    {
        Arc::new(loom_pty::ConPty::new())
    }
    #[cfg(not(windows))]
    {
        Arc::new(loom_pty::PosixPty::new())
    }
}

/// What the daemon holds for starting sessions: the start context, and the hook route's state, which verifies against and delivers to the same runs.
pub struct StartParts {
    pub ctx: Arc<StartCtx>,
    pub hooks: HookIngress,
    /// What a caller resolves before it builds a `ResolvedStart`; its version cache is what the boot-time prewarm fills.
    pub sources: Arc<SpawnSources>,
    /// What the MCP mounts verify against: the sessions this context starts, and in test mode the judge's fixed table.
    pub tokens: Arc<dyn loom_mcp::TokenCheck>,
    /// Which sessions may call them at all: the registry's live ones, and in test mode the judge's fixed table (`mcp_liveness`).
    pub liveness: Arc<dyn loom_mcp::SessionLiveness>,
    /// Where an authorized orchestration request is noted for the registry's MCP-seen wait (the same value as `liveness`).
    pub mcp_seen: Arc<dyn loom_mcp::McpSeen>,
    /// The sessions whose usage-limit cap is being handled: the hook consumer marks them, the rate-limit watcher leaves them alone.
    pub caps_in_flight: CapsInFlight,
}

/// The one boot-time construction, on the running tokio runtime (it runs a `SessionStart`'s effects). `signals` is what a committed session end tells the
/// rest of the daemon; `draining` is the daemon's stop token, after which no exit is a crash. `usage` is the account's usage record the caps arm: the daemon
/// builds ONE, guarded by the boot's home pin, and shares it with the watcher and the human clear.
pub fn build(
    env: &Env,
    store: &Store,
    skills: &SkillStore,
    signals: Arc<dyn RecorderSignals>,
    backend: Arc<dyn PtyBackend>,
    draining: CancellationToken,
    usage: Arc<ClaudeUsageFile>,
) -> StartParts {
    let runtime = Handle::current();
    let runs = Arc::new(SessionRuns::default());
    let late: LateRegistry = Arc::new(OnceLock::new());
    let exits = StoreRecorder::with_signals(store.clone(), Arc::clone(&signals)).with_crash_filing(draining);
    let recorder: Arc<dyn SessionRecorder> = Arc::new(RunEndRecorder::new(Arc::new(exits), Arc::clone(&runs), Arc::clone(&late)));
    let registry = SessionRegistry::new(recorder);
    let _ = late.set(registry.downgrade());
    let prepare = Arc::new(prepare_ctx(env, skills, registry.clone()));
    let cap_host = RegistryHost::new(&registry, Arc::new(NoCapQueue));
    let caps = CapHandler::new(store.clone(), cap_host, usage, Arc::new(NoStatus), env.layer.clone());
    let caps_in_flight = CapsInFlight::default();
    let caps = Arc::new(CapProducer::start(caps, &runtime, caps_in_flight.clone()));
    let hooks = SessionHooks::new(registry.clone(), Arc::clone(&runs), runtime, store.clone(), signals).with_caps(caps);
    let fixed = fixed_table(env.test, &env.home.join("slice-mcp-tokens.json"));
    let tokens = Arc::new(McpTokens::sharing(Arc::clone(&runs), fixed.clone()));
    let liveness = Arc::new(McpLiveness::new(registry.clone(), fixed));
    StartParts {
        tokens,
        mcp_seen: liveness.clone(),
        liveness,
        ctx: Arc::new(StartCtx::new(registry, backend, prepare, Arc::clone(&runs), store.clone())),
        hooks: HookIngress::new(runs, Arc::new(hooks)),
        sources: Arc::new(SpawnSources::new(env, store)),
        caps_in_flight,
    }
}

/// The inherited environment as text: an entry whose name or value is not valid Unicode is left out.
fn utf8_env(env: &Env) -> Vec<(String, String)> {
    env.inherited.0.iter().filter_map(|(name, value)| Some((name.to_str()?.to_owned(), value.to_str()?.to_owned()))).collect()
}

/// `CLAUDE_CONFIG_DIR` as the daemon's environment spells it: the exact name only, no case folding.
fn raw_claude_config_dir(process_env: &[(String, String)]) -> Option<&str> {
    process_env.iter().find(|(name, _)| name == "CLAUDE_CONFIG_DIR").map(|(_, value)| value.as_str())
}

/// The raw `CLAUDE_CONFIG_DIR` text, read the way the spawn's [`claude_dirs`] reads it, so the boot and the spawn agree on which spelling counts.
pub(crate) fn daemon_claude_config_dir(env: &Env) -> Option<String> {
    raw_claude_config_dir(&utf8_env(env)).map(str::to_owned)
}

fn claude_dirs_in(env: &Env, process_env: &[(String, String)]) -> ClaudeDirs {
    ClaudeDirs::new(raw_claude_config_dir(process_env), env.user_home.clone().unwrap_or_else(|| env.home.clone()))
}

/// Where the engine keeps its files for this daemon: the one answer the spawn and the boot's transcript probes both read.
pub fn claude_dirs(env: &Env) -> ClaudeDirs {
    claude_dirs_in(env, &utf8_env(env))
}

pub(crate) fn prepare_ctx(env: &Env, skills: &SkillStore, registry: SessionRegistry) -> PrepareCtx<HostLockPlatform> {
    let process_env = utf8_env(env);
    let worktrees = loom_gateway::ProjectDirs::under(&env.home, &env.project_work_root).worktrees;
    let retry_limit = env.transient_fs_retry_limit as u32;
    PrepareCtx {
        platform: EnvPlatform::current(),
        dirs: claude_dirs_in(env, &process_env),
        trust_lock: TrustLock::new(HostLockPlatform, env.trust_lock_ms as u64, retry_limit),
        trust_pause: TrustPause::system(),
        resolver: Box::new(GitMainCheckoutRoot),
        injector: Injector::new(InjectEnv::for_home(skills.clone(), worktrees)),
        is_session_live: Box::new(move |id| registry.is_live_or_starting(id)),
        env_warnings: Default::default(),
        process_env,
        settings_dir: env.home.join("tmp").join("settings"),
        loom_home: env.home.clone(),
        project_work_root: env.project_work_root.clone(),
        fs_retry_limit: retry_limit,
        allow_unsafe_deny_roots: env.allow_unsafe_deny_roots,
    }
}

#[cfg(test)]
mod tests;
