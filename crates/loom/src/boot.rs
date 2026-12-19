//! The daemon's start sequence, in the order the TS `main()` runs it (`packages/daemon/src/index.ts`, line numbers in
//! `docs/boot-order.md`). `BOOT_ORDER` lists every step; a step that belongs to a subsystem not yet ported is `Later`
//! and names the step that adds it. `prepare` runs the ported steps and records them, so a test can hold the real
//! run to the list.

use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result};
use loom_contract::agent::Agent;
use loom_contract::atomic_write::DEFAULT_RETRY_LIMIT;
use loom_contract::config::{resolve_config, ResolvedConfig};
use loom_contract::session::Session;
use loom_engine::{claude_config_dir_unsafe_deny_root_boot_line, loom_home_unsafe_deny_root_boot_line, ClaudeUsageFile, EnvPlatform};
use loom_fspath::canonical_or_resolved;
use loom_gateway::project_validate::probe::RealProbe;
use loom_gateway::project_validate::PathProbe;
use loom_gateway::{observe_secret_key_health, LoopbackSecret, ProjectDirs};
use loom_skills::SkillStore;
use loom_store::{BootGuard, ClosePermit, FirstRunGate, GuardRefused, HomeLock, OpenedCheck, SeedReport, Store, StoreError, Ticker, Walks};
use tokio::net::TcpListener;

use crate::env::{sibling_of, Env};
use crate::gitignore;
use crate::home_guard::HomeGuard;
use crate::real_home::{self, HomePin, RealHomeRefused};
use crate::recover::{
    archive_recovered, derive_crash_orphaned_managers, derive_crash_orphaned_workers, reconcile_halted_recycle_early,
    reconcile_recycle_settles_early, CrashOrphanedWorker, HaltedEarly, SettleEarly,
};
use crate::resume::{FsProbes, Probes};
use crate::shutdown_marker::{self, Marker};
use crate::spawn::start_env::secret_key_path;
use crate::start::{claude_dirs, daemon_claude_config_dir};
use crate::stopping::BootProgress;
use crate::{backup, discover};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    ReadEnv,
    /// The first statement of the TS `main()`, before any write: an agent session may not boot on a real home (card 18ee9e32).
    RealHomePrecheck,
    CaptureBootContext,
    InstallStdioGuard,
    InstallShutdownHandlers,
    ClaimHome,
    InstallCrashHandlers,
    EnsureDirs,
    /// TS `index.ts` 174-179: tells the human at start, not only at the first refused spawn, that `LOOM_HOME` or `CLAUDE_CONFIG_DIR` would make a deny
    /// rule fail open. Never gates the boot.
    WarnUnsafeDenyRoots,
    SeedGlobalSkills,
    PreMigrationBackup,
    OpenStore,
    ObserveSecretKeyHealth,
    SeedAgentsAndProfiles,
    ResolveConfig,
    BackfillSessions,
    ReconcileRecycleEarly,
    ReconcileSessions,
    DeriveCrashOrphans,
    ArchiveRecovered,
    CreatePtyHost,
    CreateSessionService,
    ReadRestartIntent,
    ReadShutdownMarker,
    /// Started in `main` right after `prepare` (before the accept loop), from the crash-orphaned workers and the shutdown marker: the budgeted NUL scan
    /// of their worktrees (card 2fe0d8a9). It runs on a task of its own; the recovery pass awaits it once the gateway is accepting.
    ScanNulFilled,
    ConstructServices,
    BindListener,
    StartRemoteListener,
    WriteLoopbackSecret,
    StartDbBackupWatcher,
    StartWatchers,
    FirstRun,
    PrewarmClaudeVersion,
    Serve,
    /// Stage 1 of the recovery task of `main`, started once `Serve` is accepting: finishes the early recycle reconciles' lineages (card e004f55a). It
    /// fills the retired and consolidated sets the next step filters on, so it always runs first.
    FinishRecycleReconciles,
    /// Stage 2 of that task: resumes the crash-orphaned managers and workers (card 579bb935).
    RecoverCrashOrphans,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Port {
    Ported,
    /// Runs in `main` after `prepare`, with the state the step needs (the gateway's, or `start::build`'s); see docs/boot-order.md.
    InServe,
    Later(&'static str),
}

pub const BOOT_ORDER: [(Step, Port); 36] = [
    (Step::ReadEnv, Port::Ported),
    (Step::RealHomePrecheck, Port::Ported),
    (Step::CaptureBootContext, Port::Later("P8-11")),
    (Step::InstallStdioGuard, Port::Later("P8-11")),
    (Step::InstallShutdownHandlers, Port::Ported),
    (Step::ClaimHome, Port::Ported),
    (Step::InstallCrashHandlers, Port::Later("P8-11")),
    (Step::EnsureDirs, Port::Ported),
    (Step::WarnUnsafeDenyRoots, Port::Ported),
    (Step::SeedGlobalSkills, Port::Ported),
    (Step::PreMigrationBackup, Port::Ported),
    (Step::OpenStore, Port::Ported),
    (Step::ObserveSecretKeyHealth, Port::Ported),
    (Step::SeedAgentsAndProfiles, Port::Ported),
    (Step::ResolveConfig, Port::Ported),
    (Step::BackfillSessions, Port::Ported),
    (Step::ReconcileRecycleEarly, Port::Ported),
    (Step::ReconcileSessions, Port::Ported),
    (Step::DeriveCrashOrphans, Port::Ported),
    (Step::ArchiveRecovered, Port::Ported),
    (Step::CreatePtyHost, Port::Later("P8-4")),
    (Step::CreateSessionService, Port::Later("P8-5")),
    (Step::ReadRestartIntent, Port::Later("P8-11")),
    (Step::ReadShutdownMarker, Port::Ported),
    (Step::ScanNulFilled, Port::InServe),
    (Step::ConstructServices, Port::Later("P8-3")),
    (Step::BindListener, Port::Ported),
    (Step::StartRemoteListener, Port::InServe),
    (Step::WriteLoopbackSecret, Port::Ported),
    (Step::StartDbBackupWatcher, Port::Ported),
    (Step::StartWatchers, Port::Later("P8-5")),
    (Step::FirstRun, Port::Ported),
    (Step::PrewarmClaudeVersion, Port::InServe),
    (Step::Serve, Port::Ported),
    (Step::FinishRecycleReconciles, Port::InServe),
    (Step::RecoverCrashOrphans, Port::InServe),
];

/// What the first-run step did. TS: `maybeAutoLaunchSetup` (`setup/first-run.ts` 42 to 61).
#[derive(Debug, Clone, PartialEq)]
pub enum FirstRun {
    /// The marker is set, an ordinary project exists, or no operator agent resolves: nothing was stamped.
    NotNeeded,
    /// `LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1`: the marker is stamped and nothing launched, so the install's one attempt is spent.
    Suppressed,
    /// The Lead should start on this agent. Not yet launched and not stamped: P8-5 stamps first, then starts the session.
    Launch(Box<Agent>),
}

/// Decides the first-run step. The stamp comes before any launch, so a launch that fails still spends the attempt; the flag-off path cannot launch
/// until the session service exists (P8-5), and stamping without a launch would spend a real install's one attempt for nothing, so it stamps nothing.
pub async fn first_run(store: &Store, env: &Env) -> Result<FirstRun, StoreError> {
    let FirstRunGate::Ready(agent) = store.first_run_gate(env.dev).await? else { return Ok(FirstRun::NotNeeded) };
    if env.suppress_first_run_launch {
        store.first_run_stamp().await?;
        return Ok(FirstRun::Suppressed);
    }
    Ok(FirstRun::Launch(agent))
}

pub struct Prepared {
    pub store: Store,
    pub listener: TcpListener,
    pub secret: LoopbackSecret,
    pub config: ResolvedConfig,
    pub skills: SkillStore,
    /// The periodic db-backup ticker, `None` when it is off. It runs until this is dropped.
    pub backup_ticker: Option<Ticker>,
    /// Why the previous run stopped, when it left a usable record; the crash recovery that reads it is not ported yet.
    pub shutdown_marker: Option<Marker>,
    /// The sessions the previous run left `live` or `starting`, as they were before this boot marked them `exited` (TS `recovered`, busy included).
    /// The boot derived the crash-orphaned sessions from it; `main` only logs the count.
    pub recovered: Vec<Session>,
    /// The early recycle reconciles' decisions; stage 1 of the recovery task (`recover::late`, card e004f55a) finishes them, so their markers stay set until then.
    pub recycle_settle_early: SettleEarly,
    pub halted_recycle_early: HaltedEarly,
    /// The workers and the manager or platform sessions a crash recovery may resume (card 579bb935). Derived before the archive backstop ran.
    pub crash_orphaned_workers: Vec<CrashOrphanedWorker>,
    pub crash_orphaned_managers: Vec<String>,
    /// The pin the boot took, for the by-path writers that run after it (card 300fcdd7). It holds no pin of its own.
    pub home_guard: HomeGuard,
    /// The account's usage record, guarded by that pin (card c477750e): the one file the caps, the watcher and the human clear share.
    pub usage: Arc<ClaudeUsageFile>,
    pub trace: Vec<Step>,
}

/// The directories the TS `ensureDirs` creates. The worktrees and project work dirs sit beside the home, never inside it.
fn dirs(env: &Env) -> Vec<PathBuf> {
    let home = &env.home;
    vec![
        home.clone(),
        home.join("tmp").join("settings"),
        home.join("logs"),
        sibling_of(home, "-worktrees"),
        home.join("runs"),
        home.join("skills"),
        home.join("skill-base"),
        home.join("workspaces"),
        env.project_work_root.clone(),
    ]
}

/// Runs `job` on the blocking pool with a share of the home claim moved into it, so a job still writing when the boot is dropped keeps the home
/// claimed until it returns.
async fn held<T: Send + 'static>(lock: &HomeLock, job: impl FnOnce() -> T + Send + 'static) -> Result<T, tokio::task::JoinError> {
    let share = lock.clone();
    tokio::task::spawn_blocking(move || {
        let _share = share;
        job()
    })
    .await
}

#[allow(clippy::disallowed_methods, reason = "runs on the blocking pool inside `held`")]
fn make_home(dirs: &[PathBuf], home: &Path) -> Result<()> {
    for dir in dirs {
        std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    gitignore::ensure_blocking(home).context("appending to the home .gitignore")
}

/// What the unsafe-deny-root boot lines read, taken once from the environment so the realpath I/O can run on the blocking pool.
struct DenyRoots {
    home: PathBuf,
    config_dir: Option<String>,
    platform: EnvPlatform,
    allow_unsafe: bool,
}

impl DenyRoots {
    fn of(env: &Env) -> Self {
        Self {
            home: env.home.clone(),
            config_dir: daemon_claude_config_dir(env),
            platform: EnvPlatform::current(),
            allow_unsafe: env.allow_unsafe_deny_roots,
        }
    }

    /// The home line first, then the config-dir line, each only when its root is unsafe. The home is judged raw and then by its unfolded realpath.
    fn boot_lines(&self) -> Vec<String> {
        let raw = self.home.to_string_lossy();
        let real = canonical_or_resolved(&self.home);
        let real = real.to_string_lossy();
        let home = loom_home_unsafe_deny_root_boot_line(&[&raw, &real], self.platform, self.allow_unsafe);
        let config = claude_config_dir_unsafe_deny_root_boot_line(self.config_dir.as_deref(), self.platform, self.allow_unsafe);
        home.into_iter().chain(config).collect()
    }
}

/// The `[boot]` lines `index.ts` prints for the seeders, one per step that did something, and a warning for each best-effort step that failed.
fn log_seed(report: &SeedReport) {
    let list = |names: &[String]| names.join(", ");
    if !report.profiles.is_empty() {
        tracing::info!("[boot] seeded default profile(s): {}", list(&report.profiles));
    }
    if !report.profile_bases.is_empty() {
        tracing::info!("[boot] seeded profile base snapshot(s): {}", list(&report.profile_bases));
    }
    if !report.capabilities.is_empty() {
        tracing::info!("[boot] seeded capability catalog row(s): {}", list(&report.capabilities));
    }
    if report.migrated_github_capability {
        tracing::info!("[boot] migrated the 'github' capability off the archived npx package to the Loom-managed github-mcp-server binary");
    }
    if report.migrated_image_gen_capability {
        tracing::info!(
            "[boot] migrated the 'image-gen' capability off the npx-resolved mcp-imagenate package to a Loom-managed npm-pinned install"
        );
    }
    if report.bumped_image_gen_pin {
        tracing::info!("[boot] bumped the 'image-gen' capability's pinned mcp-imagenate version to the current pin");
    }
    if let Some(name) = &report.renamed_setup_home {
        tracing::info!("[boot] rename: renamed legacy setup home -> {name}");
    }
    if !report.setup_home.is_empty() {
        tracing::info!("[boot] seeded setup home: {}", list(&report.setup_home));
    }
    if let Some(name) = &report.renamed_setup_agent {
        tracing::info!("[boot] rebrand: renamed legacy setup agent -> {name}");
    }
    if report.lead_upgrade.migrated {
        tracing::info!("[boot] upgraded the Platform home operator agent to a full Platform Lead");
    } else if report.lead_upgrade.offered {
        tracing::info!("[boot] filed the one-time Platform Lead upgrade-available card");
    }
    if report.credential_grant_notice_filed {
        tracing::info!("[boot] filed the one-time credential-grant fan-out notice card");
    }
    if let Some(name) = &report.auditor_agent {
        tracing::info!("[boot] seeded workspace auditor agent: {name}");
    }
    if let Some(name) = &report.companion_agent {
        tracing::info!("[boot] seeded companion agent: {name}");
    }
    if report.retired_operator.changed {
        let detail = serde_json::to_string(&report.retired_operator).unwrap_or_default();
        tracing::info!("[boot] retired the Operator role: {detail}");
    }
    if !report.refreshed_setup_prompts.is_empty() {
        tracing::info!("[boot] refreshed pristine setup-home prompt(s): {}", list(&report.refreshed_setup_prompts));
    }
    if !report.platform_home.is_empty() {
        tracing::info!("[boot] seeded platform home: {}", list(&report.platform_home));
    }
    if report.migrated_platform_prompts > 0 {
        tracing::info!("[boot] refreshed {} platform agent prompt(s) (stripped phase-gated NOTE)", report.migrated_platform_prompts);
    }
    if !report.refreshed_platform_prompts.is_empty() {
        tracing::info!("[boot] refreshed pristine platform prompt(s): {}", list(&report.refreshed_platform_prompts));
    }
    for warning in &report.warnings {
        tracing::warn!("[boot] {warning}");
    }
}

/// Runs the ported boot steps. `EnsureDirs` includes the home `.gitignore`, which must exist before the key file does. The loopback key file is the judge's readiness signal, so it is written only once the
/// port is bound; the TS writes it before it listens.
/// @decision 0fc40bfd — the home lock is claimed before ANY other write and moves, as one value, into the store; a refused boot writes nothing.
pub async fn prepare(env: &Env, progress: &BootProgress) -> Result<Prepared> {
    run(env, progress, || {}, || {}, StageHook::none()).await
}

/// `prepare` with two test seams: `between_check_and_claim` runs after the first home check and before the claim, `after_claim` right after the
/// claim and before the re-check. A test swaps the home there.
#[cfg(test)]
pub(crate) async fn prepare_with(
    env: &Env,
    progress: &BootProgress,
    between_check_and_claim: impl FnOnce(),
    after_claim: impl FnOnce(),
) -> Result<Prepared> {
    run(env, progress, between_check_and_claim, after_claim, StageHook::none()).await
}

/// `prepare_with` and a third seam: `at_stage` runs with the stage's name right before each pin assertion and right after it passed, on the thread of
/// the job it guards. A test swaps the home at the stage and moment it names.
#[cfg(test)]
pub(crate) async fn prepare_at_stages(
    env: &Env,
    progress: &BootProgress,
    after_claim: impl FnOnce(),
    at_stage: impl Fn(Moment, &'static str) + Send + Sync + 'static,
) -> Result<Prepared> {
    run(env, progress, || {}, after_claim, StageHook::new(at_stage)).await
}

/// The test seam of the pin assertions. A production build has no hook to call: the type is empty there.
#[derive(Clone, Default)]
struct StageHook {
    #[cfg(test)]
    hook: Option<Arc<dyn Fn(Moment, &'static str) + Send + Sync>>,
}

/// Whether the hook runs right before a stage's assertion or right after it passed (a swap there lands in the write that follows it).
#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Moment {
    Before,
    After,
}

impl StageHook {
    fn none() -> Self {
        Self::default()
    }

    #[cfg(test)]
    fn new(hook: impl Fn(Moment, &'static str) + Send + Sync + 'static) -> Self {
        Self { hook: Some(Arc::new(hook)) }
    }

    #[cfg(test)]
    fn run(&self, moment: Moment, stage: &'static str) {
        if let Some(hook) = &self.hook {
            hook(moment, stage);
        }
    }

    fn before(&self, _stage: &'static str) {
        #[cfg(test)]
        self.run(Moment::Before, _stage);
    }

    fn after(&self, _stage: &'static str) {
        #[cfg(test)]
        self.run(Moment::After, _stage);
    }
}

async fn check_home(env: &Env) -> Result<()> {
    let checked = env.clone();
    tokio::task::spawn_blocking(move || real_home::check(&checked)).await.context("checking the home against the agent session")??;
    Ok(())
}

/// The re-check, the lock identity and the pin, as one blocking job (see `real_home::claim_and_pin`).
async fn claim_and_pin(env: &Env, lock: &HomeLock, progress: &BootProgress) -> Result<HomePin> {
    let (checked, held, refused) = (env.clone(), lock.clone(), progress.clone());
    let pin = tokio::task::spawn_blocking(move || real_home::claim_and_pin(&checked, &held, Arc::new(move || refused.mark_home_refused())))
        .await
        .context("checking the home after the claim")??;
    Ok(pin)
}

const CLOSE_STAGE: &str = "the store close";
const MARKER_STAGE: &str = "the shutdown marker read";
const SECRET_STAGE: &str = "the loopback secret";

/// The guard every pre-store write stage calls first: the pin's assertion, with the test hook before it.
fn stage_guard(pin: HomePin, hook: StageHook) -> Arc<BootGuard> {
    Arc::new(move |stage| {
        hook.before(stage);
        let verdict = pin.assert(stage);
        hook.after(stage);
        verdict.map_err(|refused| GuardRefused(Box::new(refused)))
    })
}

/// The check every database open calls right after SQLite opened the file: the pin's assertion and the opened file's own compare, with the test hook
/// around both. @decision f7c02809 — never replace it by a path assertion after the open: that passes a home retargeted away and back during it.
fn opened_check(pin: HomePin, hook: StageHook) -> Arc<OpenedCheck> {
    Arc::new(move |stage, opened| {
        hook.before(stage);
        let verdict = pin.assert_opened(stage, opened);
        hook.after(stage);
        verdict.map_err(|refused| GuardRefused(Box::new(refused)))
    })
}

/// The store's last word before it closes its connection for good, on the DB thread: closed only if the boot never found the home swapped and the pin
/// still holds right now, so the answer is never an earlier one. The pin is released with it: nothing writes a stop marker after the store is closed.
/// @decision 070dec1a — a refusal leaves the handle open: closing the last connection of a WAL database checkpoints it and unlinks `-wal`/`-shm` by the
/// path it was opened at, which after a swap is the other home's.
fn close_permit(pin: HomePin, progress: &BootProgress) -> Arc<ClosePermit> {
    let progress = progress.clone();
    Arc::new(move || {
        let may_close = !progress.home_refused() && pin.assert(CLOSE_STAGE).is_ok();
        progress.release_pin();
        may_close
    })
}

/// A refusal the store or the backup carried back, as the `RealHomeRefused` `main` prints.
fn refused_error(refused: GuardRefused) -> anyhow::Error {
    match refused.0.downcast::<RealHomeRefused>() {
        Ok(refused) => anyhow::Error::new(*refused),
        Err(other) => anyhow::anyhow!("{other}"),
    }
}

async fn run(
    env: &Env,
    progress: &BootProgress,
    between_check_and_claim: impl FnOnce(),
    after_claim: impl FnOnce(),
    hook: StageHook,
) -> Result<Prepared> {
    check_home(env).await?;
    between_check_and_claim();
    let mut trace = vec![Step::ReadEnv, Step::RealHomePrecheck, Step::InstallShutdownHandlers];
    let lock = HomeLock::acquire(&env.home).await.context("claiming the home")?;
    progress.mark_home_locked();
    after_claim();
    // @decision 2886c540 — re-check once the claim has created the home, and clear the home for the shutdown marker only after it passes: never move it above the claim or below `make_home`.
    // @decision 9b812231 — the lock held must live in the home: same place, same rule. @decision 86dda757 — and the pin is taken in this same blocking job, never after an await.
    let pin = claim_and_pin(env, &lock, progress).await?;
    let clearance = progress.mark_home_cleared(pin.clone());
    let home_guard = HomeGuard::new(env, progress);
    trace.push(Step::ClaimHome);
    let permit = close_permit(pin.clone(), progress);
    let guard = stage_guard(pin.clone(), hook.clone());
    let opened = opened_check(pin, hook);

    let (to_make, home_dir, stage) = (dirs(env), env.home.clone(), guard.clone());
    held(&lock, move || {
        stage("EnsureDirs").map_err(refused_error)?;
        make_home(&to_make, &home_dir)
    })
    .await
    .context("making the home directories")??;
    trace.push(Step::EnsureDirs);

    let roots = DenyRoots::of(env);
    let lines = held(&lock, move || roots.boot_lines()).await.context("checking the deny roots")?;
    for line in lines {
        tracing::warn!("{line}");
    }
    trace.push(Step::WarnUnsafeDenyRoots);

    let skills = SkillStore::new(env.home.clone(), discover::asset_skills(env).await).with_package_assets(discover::hook_assets().await);
    let skills = home_guard.guard_skills(skills, &clearance);
    let (seeding, stage) = (skills.clone(), guard.clone());
    let seeded = held(&lock, move || {
        stage("SeedGlobalSkills").map_err(refused_error)?;
        seeding.lock().run(|| seeding.seed_global_skills()).context("copying a bundled skill or its base snapshot into the store")
    })
    .await
    .context("seeding the global skills")??;
    if !seeded.is_empty() {
        tracing::info!("[boot] seeded global skill(s): {}", seeded.join(", "));
    }
    trace.push(Step::SeedGlobalSkills);

    backup::before_migration(env, lock.clone(), guard.clone(), opened.clone()).await.map_err(refused_error)?;
    trace.push(Step::PreMigrationBackup);

    let share = lock.clone();
    let after_open = guard.clone();
    let store = match Store::boot_locked_guarded(lock, guard, permit, opened).await {
        Ok(store) => store,
        Err(StoreError::Refused(refused)) => return Err(refused_error(refused)),
        Err(error) => return Err(anyhow::Error::new(error).context("opening loom.db")),
    };
    clearance.hand_over();
    trace.push(Step::OpenStore);

    // A host restored from a database backup boots without secret.key; raise the missing-key episode now, not at the first spawn. Best effort: never fails boot.
    if let Err(error) = observe_secret_key_health(&store, &secret_key_path(&env.home)).await {
        tracing::error!("[boot] secret-key health check failed: {error}");
    }
    trace.push(Step::ObserveSecretKeyHealth);

    let home = env.home.to_string_lossy().into_owned();
    let walked = home.clone();
    let walks = held(&share, move || {
        let walk = RealProbe.trusted_toplevel(&walked);
        Walks::from([(walked, walk)])
    })
    .await
    .context("walking the home for its commondir pin")?;
    let report = store.seed_boot(env.dev, home, walks).await.context("seeding the bundled profiles and the reserved homes")?;
    log_seed(&report);
    trace.push(Step::SeedAgentsAndProfiles);

    let (_, platform) = store.platform_config_view().await.context("reading the platform config")?;
    let config = resolve_config(None, Some(&platform), &env.layer);
    trace.push(Step::ResolveConfig);

    // The archived_at backfill runs BEFORE the stale reconcile, so it only touches rows that were already exited, never the sessions about to be
    // recovered (index.ts:465-469).
    backfill_sessions(&store).await;
    trace.push(Step::BackfillSessions);

    let probes: Arc<dyn Probes> = Arc::new(FsProbes::new(claude_dirs(env).projects_root()));
    // @decision 08c81809 — the early recycle reconciles run BEFORE the stale reconcile and the derivations: afterwards a reparent moves zero rows
    // and is invisible to the derivation, which reads the rows the reconcile returns.
    let recycle_settle_early =
        reconcile_recycle_settles_early(&store, &probes).await.context("reconciling the recycle settles the last run lost")?;
    let halted_recycle_early =
        reconcile_halted_recycle_early(&store, &probes).await.context("reconciling the halted recycles the last run left")?;
    trace.push(Step::ReconcileRecycleEarly);

    // Runs before any session registry exists, so nothing live can be flipped. TS notifies the fleet feed per row, but its listeners are installed
    // only when the gateway is built (server.ts:958, 974), after this step, so there is nothing to notify.
    let recovered = store.session_recover_stale().await.context("marking the previous run's sessions exited")?;
    if !recovered.is_empty() {
        tracing::info!("[boot] reconciled {} stale session(s) -> exited", recovered.len());
    }
    trace.push(Step::ReconcileSessions);

    let crash_orphaned_workers =
        derive_crash_orphaned_workers(&store, &probes, &recovered).await.context("deriving the crash-orphaned workers")?;
    let crash_orphaned_managers = derive_crash_orphaned_managers(&store, &recovered, &crash_orphaned_workers)
        .await
        .context("deriving the crash-orphaned managers")?;
    trace.push(Step::DeriveCrashOrphans);

    archive_recovered(&store, &recovered, &claude_dirs(env), &ProjectDirs::under(&env.home, &env.project_work_root).archives).await;
    trace.push(Step::ArchiveRecovered);

    // @decision be79aea2 — read and delete the marker on every boot, whatever this boot does next; no marker means unclassified, not a crash.
    let stage = after_open.clone();
    let read_marker = shutdown_marker::read_and_clear_job(&env.home, move || stage(MARKER_STAGE).map_err(refused_error));
    let shutdown_marker = held(&share, read_marker).await.context("reading the shutdown marker")??;
    trace.push(Step::ReadShutdownMarker);

    let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, env.port))).await.context("binding the loopback port")?;
    trace.push(Step::BindListener);

    let (key_path, stage, retry_limit) = (env.home.join("gateway-loopback.key"), after_open, env.transient_fs_retry_limit as u32);
    let secret = held(&share, move || {
        stage(SECRET_STAGE).map_err(refused_error)?;
        LoopbackSecret::load_or_create(&key_path, retry_limit).context("writing the loopback secret")
    })
    .await
    .context("writing the loopback secret")??;
    trace.push(Step::WriteLoopbackSecret);

    let backup_ticker = backup::start_ticker(env, &config.backup, Arc::new(home_guard.clone()));
    trace.push(Step::StartDbBackupWatcher);
    let usage = Arc::new(ClaudeUsageFile::guarded(&env.home, DEFAULT_RETRY_LIMIT, home_guard.usage_check()));

    match first_run(&store, env).await {
        Ok(FirstRun::Suppressed) => tracing::info!("[boot] first-run: auto-launch suppressed (LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1)"),
        Ok(FirstRun::Launch(agent)) => tracing::warn!("[boot] first-run: Lead on {} not started, no session service until P8-5", agent.id),
        Ok(FirstRun::NotNeeded) => {}
        Err(e) => tracing::warn!("[boot] first-run setup auto-launch failed (continuing boot): {e}"),
    }
    trace.push(Step::FirstRun);

    Ok(Prepared {
        store,
        listener,
        secret,
        config,
        skills,
        backup_ticker,
        shutdown_marker,
        recovered,
        recycle_settle_early,
        halted_recycle_early,
        crash_orphaned_workers,
        crash_orphaned_managers,
        home_guard,
        usage,
        trace,
    })
}

/// The two one-time backfills (index.ts:461-483). Best-effort: a failure is logged and the boot goes on.
async fn backfill_sessions(store: &Store) {
    match store.session_backfill_archived_at_once().await {
        Ok(ids) if !ids.is_empty() => tracing::info!("[boot] backfilled archived_at on {} pre-feature exited session(s)", ids.len()),
        Ok(_) => {}
        Err(e) => tracing::warn!("[boot] archived_at backfill failed (continuing boot): {e}"),
    }
    match store.tasks_backfill_held_from_titles_once().await {
        Ok(0) => {}
        Ok(count) => tracing::info!("[boot] backfilled held=true on {count} legacy HOLD/CONFIRM-titled card(s)"),
        Err(e) => tracing::warn!("[boot] held backfill failed (continuing boot): {e}"),
    }
}

#[cfg(test)]
mod pin_tests;

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::ffi::OsString;
    use std::time::Duration;

    use super::*;
    use crate::real_home::{LockProblem, RealHomeRefused, RefusalKind};

    pub(super) struct TempHome(pub(super) PathBuf);

    impl Drop for TempHome {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).unwrap_or_default();
        }
    }

    /// An agent-session boot whose home is `home` and whose protected (stamped) daemon home is `stamp`. The user home is a scratch directory, so
    /// the real account home is only ever read, never named by the test.
    pub(super) fn agent_env(scratch: &Path, home: &Path, stamp: &Path) -> Env {
        let user = scratch.join("user");
        let vars = [
            ("LOOM_WORKTREE", scratch.as_os_str()),
            ("LOOM_HOME", home.as_os_str()),
            ("LOOM_DAEMON_HOME", stamp.as_os_str()),
            ("LOOM_PORT", std::ffi::OsStr::new("0")),
            (if cfg!(windows) { "USERPROFILE" } else { "HOME" }, user.as_os_str()),
        ];
        Env::from_vars(vars.map(|(name, value)| (OsString::from(name), value.to_owned())), None).unwrap()
    }

    pub(super) fn names_in(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> =
            std::fs::read_dir(dir).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        names
    }

    /// Positive control, first on purpose: a plain home boots through the lock-identity check. A check that refused every home (a sharing
    /// violation on the second open of `daemon.lock` on Windows, a `dev` that differs between a handle and a path) would fail here, and the
    /// swap tests below would then pass for the wrong reason.
    #[tokio::test]
    async fn a_plain_home_boots_through_the_lock_identity_check() {
        let scratch = TempHome(std::env::temp_dir().join(format!("loom-lockid-plain-{}", std::process::id())));
        std::fs::remove_dir_all(&scratch.0).unwrap_or_default();
        let env = agent_env(&scratch.0, &scratch.0.join("home"), &scratch.0.join("real").join(".loom"));
        let progress = BootProgress::default();
        let prepared =
            prepare_with(&env, &progress, || {}, || {}).await.unwrap_or_else(|e| unreachable!("a plain home was refused: {e:#}"));
        assert!(prepared.trace.contains(&Step::OpenStore) && progress.home_cleared(), "the boot went through the check to an open store");
        prepared.store.close().await;
    }

    /// The key write is retried as often as the environment's `transient_fs_retry_limit` says, not as often as the library's default (12): a limit of 3
    /// means four renames. The rename is the production entry point's own, replaced for this one key path.
    #[tokio::test]
    async fn the_key_write_is_retried_as_often_as_the_environments_retry_limit() {
        let scratch = TempHome(std::env::temp_dir().join(format!("loom-secret-limit-{}", std::process::id())));
        std::fs::remove_dir_all(&scratch.0).unwrap_or_default();
        let mut env = agent_env(&scratch.0, &scratch.0.join("home"), &scratch.0.join("real").join(".loom"));
        env.transient_fs_retry_limit = 3.0;
        let renames = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = renames.clone();
        let _injected = loom_gateway::loopback_secret_hooks::inject_rename(&env.home.join("gateway-loopback.key"), move |_, _| {
            counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
        });
        let error = match prepare_with(&env, &BootProgress::default(), || {}, || {}).await {
            Ok(prepared) => {
                prepared.store.close().await;
                unreachable!("the boot went on although the key could not be written")
            }
            Err(error) => error,
        };
        assert!(format!("{error:#}").contains("loopback secret"), "{error:#}");
        assert_eq!(renames.load(std::sync::atomic::Ordering::SeqCst), 4, "the retry limit of the environment did not reach the key write");
    }

    /// Positive control for a home spelled through a link that STAYS: the held handle and the path both follow it, so they are one file.
    #[tokio::test]
    async fn a_home_reached_through_a_link_that_stays_boots() {
        let scratch = TempHome(std::env::temp_dir().join(format!("loom-lockid-link-{}", std::process::id())));
        std::fs::remove_dir_all(&scratch.0).unwrap_or_default();
        let (target, x) = (scratch.0.join("target"), scratch.0.join("x"));
        std::fs::create_dir_all(&target).unwrap();
        if !link(&target, &x) {
            return;
        }
        let env = agent_env(&scratch.0, &x.join(".loom"), &scratch.0.join("real").join(".loom"));
        let progress = BootProgress::default();
        let prepared =
            prepare_with(&env, &progress, || {}, || {}).await.unwrap_or_else(|e| unreachable!("a linked home was refused: {e:#}"));
        assert!(progress.home_cleared(), "a linked home that never changed is cleared");
        prepared.store.close().await;
        assert!(target.join(".loom").join("daemon.lock").is_file(), "the claim landed behind the link");
    }

    /// The first check sees a missing `x`; the first hook makes `x` a link to the stamped daemon home's parent, so the claim locks the stamped
    /// home's `daemon.lock`; the second hook swaps the link out for a plain `x/.loom` before either check reads. With `decoy` that directory
    /// holds its own `daemon.lock` file; without it, none. The re-check sees a clean path, so only the lock identity can refuse.
    async fn a_link_swapped_in_for_the_claim_and_out_before_the_checks(name: &str, decoy: bool) {
        const LOCK: &str = "daemon.lock";
        let scratch = TempHome(std::env::temp_dir().join(format!("loom-lockid-{name}-{}", std::process::id())));
        std::fs::remove_dir_all(&scratch.0).unwrap_or_default();
        let (real_parent, x) = (scratch.0.join("real"), scratch.0.join("x"));
        let (stamp, swapped_home) = (real_parent.join(".loom"), x.join(".loom"));
        std::fs::create_dir_all(&real_parent).unwrap();
        let env = agent_env(&scratch.0, &swapped_home, &stamp);
        assert!(env.home.starts_with(&scratch.0) && stamp.starts_with(&scratch.0), "the test never names a real home");
        let linked = Cell::new(None);
        let premise = Cell::new(None);
        let swap_out = || {
            if linked.get() != Some(true) {
                return;
            }
            // Reachability, on `std::fs` alone: the claim locked the stamped home's file through the link, and after the swap `x/.loom` is a
            // different place whose lock file is absent (or, with a decoy, a different file by size).
            let claimed_through_link = std::fs::metadata(stamp.join(LOCK)).is_ok() && std::fs::metadata(swapped_home.join(LOCK)).is_ok();
            loom_contract::test_support::unlink_dir(&x);
            std::fs::create_dir_all(&swapped_home).unwrap();
            if decoy {
                std::fs::write(swapped_home.join(LOCK), b"decoy").unwrap();
            }
            // Sizes, not contents: a byte-range lock on Windows refuses a read of the held file but not a metadata query.
            let different = if decoy {
                let size = |path: PathBuf| std::fs::metadata(path).map(|meta| meta.len());
                size(swapped_home.join(LOCK)).is_ok_and(|len| len == 5) && size(stamp.join(LOCK)).is_ok_and(|len| len == 0)
            } else {
                std::fs::metadata(swapped_home.join(LOCK)).is_err() && std::fs::metadata(stamp.join(LOCK)).is_ok()
            };
            premise.set(Some(claimed_through_link && different));
        };
        let progress = BootProgress::default();
        let outcome = prepare_with(&env, &progress, || linked.set(Some(link(&real_parent, &x))), swap_out).await;
        match linked.get() {
            None => panic!("the between-the-check-and-the-claim hook never ran: this test proved nothing"),
            Some(false) => return,
            Some(true) => {}
        }
        assert_eq!(premise.get(), Some(true), "the swap-out did not leave a different home behind the claim: this test proved nothing");
        let error = match outcome {
            Ok(prepared) => {
                prepared.store.close().await;
                unreachable!("the home whose lock lives elsewhere was not refused: the boot went on")
            }
            Err(error) => error,
        };
        assert_eq!(
            error.downcast_ref::<RealHomeRefused>().map(|refused| refused.kind),
            Some(RefusalKind::LockNotAtHome(LockProblem::Elsewhere)),
            "refused for the lock, not the path: {error:#}"
        );
        assert_eq!(names_in(&stamp), [LOCK], "only the claim's own lock file reached the home it locked");
        let written: &[&str] = if decoy { &[LOCK] } else { &[] };
        assert_eq!(names_in(&swapped_home), written, "nothing was written into the scratch home the boot would have used");
        let freed = HomeLock::acquire_once_released(&stamp, HomeLock::RELEASE_BOUND).await;
        assert!(freed.is_ok(), "the refused boot released its claim: {:?}", freed.err());
        assert!(progress.home_locked() && !progress.home_cleared(), "a refused home is never cleared for the shutdown marker");
    }

    #[tokio::test]
    async fn a_swap_in_and_out_around_the_claim_that_leaves_no_lock_file_is_refused() {
        a_link_swapped_in_for_the_claim_and_out_before_the_checks("none", false).await;
    }

    /// Pins that the HELD handle is what is compared: a path read against itself would match the decoy and let the boot go on.
    #[tokio::test]
    async fn a_swap_in_and_out_around_the_claim_that_leaves_another_lock_file_is_refused() {
        a_link_swapped_in_for_the_claim_and_out_before_the_checks("decoy", true).await;
    }

    pub(super) const LOCK: &str = "daemon.lock";

    /// A plain home `<scratch>/home` and a protected one (`<scratch>/real/.loom`, the stamped daemon home) that already holds its own lock file.
    /// The protected lock file is empty; the test names no real home.
    fn plain_home_and_protected_lock(name: &str) -> (TempHome, Env, PathBuf, PathBuf) {
        let scratch = TempHome(std::env::temp_dir().join(format!("loom-lockid-{name}-{}", std::process::id())));
        std::fs::remove_dir_all(&scratch.0).unwrap_or_default();
        let (home, stamp) = (scratch.0.join("home"), scratch.0.join("real").join(".loom"));
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&stamp).unwrap();
        std::fs::write(stamp.join(LOCK), b"").unwrap();
        let env = agent_env(&scratch.0, &home, &stamp);
        assert!(env.home.starts_with(&scratch.0) && stamp.starts_with(&scratch.0), "the test never names a real home");
        (scratch, env, home, stamp)
    }

    pub(super) fn refusal_kind(error: &anyhow::Error) -> Option<RefusalKind> {
        error.downcast_ref::<RealHomeRefused>().map(|refused| refused.kind)
    }

    async fn the_protected_lock_is_free_and_unwritten(stamp: &Path) {
        assert_eq!(std::fs::metadata(stamp.join(LOCK)).unwrap().len(), 0, "nothing was written through the link");
        let freed = HomeLock::acquire_once_released(stamp, HomeLock::RELEASE_BOUND).await;
        assert!(freed.is_ok(), "the refused boot left the protected lock held: {:?}", freed.err());
    }

    /// A plain home (no link in its path) whose own `daemon.lock` is a file symlink to the protected lock: `acquire` and a path stat both used to
    /// follow it, so the check agreed with itself. The claim now opens without following, so the boot is refused at the claim and nothing is locked.
    #[tokio::test]
    async fn a_lock_file_that_is_a_link_to_a_protected_lock_is_refused_at_the_claim() {
        let (scratch, env, home, stamp) = plain_home_and_protected_lock("leaf-link");
        if !loom_contract::test_support::link_file(&stamp.join(LOCK), &home.join(LOCK)) {
            return;
        }
        let reaches_the_protected_file = std::fs::symlink_metadata(home.join(LOCK)).is_ok_and(|meta| meta.file_type().is_symlink())
            && std::fs::metadata(home.join(LOCK)).is_ok_and(|meta| meta.len() == 0);
        assert!(reaches_the_protected_file, "the link was not made or does not reach the protected lock: this test proved nothing");
        let progress = BootProgress::default();
        let error = match prepare_with(&env, &progress, || {}, || {}).await {
            Ok(prepared) => {
                prepared.store.close().await;
                unreachable!("a lock file that is a link was not refused: the boot went on")
            }
            Err(error) => error,
        };
        assert!(matches!(error.downcast_ref::<loom_store::StoreError>(), Some(loom_store::StoreError::HomeLockLinked(_))), "{error:#}");
        assert!(!progress.home_locked() && !progress.home_cleared(), "nothing was claimed");
        the_protected_lock_is_free_and_unwritten(&stamp).await;
        drop(scratch);
    }

    /// A plain home whose `daemon.lock` is a HARD link to the protected lock: the claim locks that one file, and the held handle's identity equals the
    /// path's, so only the link count tells it apart.
    #[tokio::test]
    async fn a_lock_file_that_is_a_hard_link_to_a_protected_lock_is_refused() {
        let (scratch, env, home, stamp) = plain_home_and_protected_lock("hard-link");
        if std::fs::hard_link(stamp.join(LOCK), home.join(LOCK)).is_err() {
            loom_contract::test_support::skip("no hard link between two scratch files");
            return;
        }
        std::fs::write(stamp.join(LOCK), b"x").unwrap();
        assert_eq!(std::fs::metadata(home.join(LOCK)).unwrap().len(), 1, "the two names are one file: this test proved nothing");
        std::fs::write(stamp.join(LOCK), b"").unwrap();
        let progress = BootProgress::default();
        let error = match prepare_with(&env, &progress, || {}, || {}).await {
            Ok(prepared) => {
                prepared.store.close().await;
                unreachable!("a lock file with another hard link was not refused: the boot went on")
            }
            Err(error) => error,
        };
        assert_eq!(refusal_kind(&error), Some(RefusalKind::LockNotAtHome(LockProblem::OtherLinks)), "{error:#}");
        assert!(progress.home_locked() && !progress.home_cleared(), "a refused home is never cleared for the shutdown marker");
        the_protected_lock_is_free_and_unwritten(&stamp).await;
        drop(scratch);
    }

    /// The lock file is replaced by a link AFTER the claim holds its own file (Unix: an unlink of a held file is fine; Windows refuses a name that is
    /// pending delete, so this case is Unix-only). The path then names the protected lock, which is not the held file.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_lock_file_replaced_by_a_link_after_the_claim_is_refused() {
        let (scratch, env, home, stamp) = plain_home_and_protected_lock("leaf-swap");
        let swapped = Cell::new(None);
        let swap = || {
            std::fs::remove_file(home.join(LOCK)).unwrap();
            swapped.set(Some(loom_contract::test_support::link_file(&stamp.join(LOCK), &home.join(LOCK))));
        };
        let progress = BootProgress::default();
        let outcome = prepare_with(&env, &progress, || {}, swap).await;
        match swapped.get() {
            None => panic!("the after-the-claim hook never ran: this test proved nothing"),
            Some(false) => return,
            Some(true) => {}
        }
        let error = match outcome {
            Ok(prepared) => {
                prepared.store.close().await;
                unreachable!("a lock file swapped for a link was not refused: the boot went on")
            }
            Err(error) => error,
        };
        assert_eq!(refusal_kind(&error), Some(RefusalKind::LockNotAtHome(LockProblem::Link)), "{error:#}");
        the_protected_lock_is_free_and_unwritten(&stamp).await;
        drop(scratch);
    }

    /// The first check sees a missing `x`; the hook then makes `x` a link to the stamped daemon home's parent, and only the claim's own
    /// `create_dir_all` lands there. The re-check after the claim must refuse before anything else is written.
    #[tokio::test]
    async fn a_home_swapped_for_a_link_between_the_check_and_the_claim_is_refused_before_any_store_opens() {
        let scratch = TempHome(std::env::temp_dir().join(format!("loom-recheck-swap-{}", std::process::id())));
        std::fs::remove_dir_all(&scratch.0).unwrap_or_default();
        let (real_parent, x) = (scratch.0.join("real"), scratch.0.join("x"));
        let stamp = real_parent.join(".loom");
        std::fs::create_dir_all(&real_parent).unwrap();
        let env = agent_env(&scratch.0, &x.join(".loom"), &stamp);
        assert!(env.home.starts_with(&scratch.0) && stamp.starts_with(&scratch.0), "the test never names a real home");
        let linked = Cell::new(None);
        let progress = BootProgress::default();
        let outcome = prepare_with(&env, &progress, || linked.set(Some(link(&real_parent, &x))), || {}).await;
        match linked.get() {
            None => panic!("the between-the-check-and-the-claim hook never ran: this test proved nothing"),
            Some(false) => return,
            Some(true) => {}
        }
        let error = match outcome {
            Ok(prepared) => {
                prepared.store.close().await;
                unreachable!("the swapped home was not refused at the re-check: the boot went on")
            }
            Err(error) => error,
        };
        assert_eq!(
            error.downcast_ref::<RealHomeRefused>().map(|refused| refused.kind),
            Some(RefusalKind::RealHome),
            "the swapped home was refused at the re-check: {error}"
        );
        assert_eq!(
            names_in(&stamp),
            ["daemon.lock"],
            "only the claim's own lock file reached the swapped-to home: no store, skills or logs"
        );
        let freed = HomeLock::acquire_once_released(&stamp, HomeLock::RELEASE_BOUND).await;
        assert!(freed.is_ok(), "the refused boot released its claim: {:?}", freed.err());
        assert!(progress.home_locked() && !progress.home_cleared(), "a refused home is never cleared for the shutdown marker");
    }

    /// The same hook creates `x` as a plain directory: nothing is swapped, so the boot goes on past the re-check to an open store.
    #[tokio::test]
    async fn a_missing_home_created_between_the_check_and_the_claim_still_boots() {
        let scratch = TempHome(std::env::temp_dir().join(format!("loom-recheck-plain-{}", std::process::id())));
        std::fs::remove_dir_all(&scratch.0).unwrap_or_default();
        let (x, stamp) = (scratch.0.join("x"), scratch.0.join("real").join(".loom"));
        let env = agent_env(&scratch.0, &x.join(".loom"), &stamp);
        let progress = BootProgress::default();
        let prepared = prepare_with(&env, &progress, || std::fs::create_dir_all(&x).unwrap(), || {}).await.unwrap();
        assert!(prepared.trace.contains(&Step::OpenStore), "the boot reached the store open");
        assert!(progress.home_cleared(), "a home that passed the re-check is cleared");
        prepared.store.close().await;
    }

    pub(super) fn link(target: &Path, at: &Path) -> bool {
        loom_contract::test_support::link_dir(target, at)
    }

    /// The job's own thread is the gate: it parks on a channel the test holds, so "mid-job" is a state the test makes, not a delay it waits out.
    #[tokio::test]
    async fn a_held_job_keeps_the_home_claimed_after_its_caller_is_gone_until_it_returns() {
        let home = TempHome(std::env::temp_dir().join(format!("loom-held-{}", std::process::id())));
        let lock = HomeLock::acquire(&home.0).await.unwrap_or_else(|e| unreachable!("{e}"));
        let (started_tx, started) = tokio::sync::oneshot::channel();
        let (release, gate) = std::sync::mpsc::channel::<()>();
        let caller = {
            let lock = lock.clone();
            tokio::spawn(async move {
                held(&lock, move || {
                    started_tx.send(()).unwrap_or_default();
                    gate.recv().unwrap_or_default();
                })
                .await
            })
        };
        assert!(started.await.is_ok());
        caller.abort();
        assert!(caller.await.is_err_and(|e| e.is_cancelled()), "the caller was not cancelled");
        drop(lock);
        assert!(
            matches!(HomeLock::acquire(&home.0).await, Err(loom_store::StoreError::HomeLocked(_))),
            "the job's share did not hold the claim"
        );
        release.send(()).unwrap_or_default();
        let freed = HomeLock::acquire_once_released(&home.0, Duration::from_secs(30)).await;
        assert!(freed.is_ok(), "the claim was never released after the job returned: {:?}", freed.err());
    }
}
