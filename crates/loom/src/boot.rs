//! The daemon's start sequence, in the order the TS `main()` runs it (`packages/daemon/src/index.ts`, line numbers in
//! `docs/boot-order.md`). `BOOT_ORDER` lists every step; a step that belongs to a subsystem not yet ported is `Later`
//! and names the step that adds it. `prepare` runs the ported steps and records them, so a test can hold the real
//! run to the list.

use std::net::{Ipv4Addr, SocketAddr};
use std::path::PathBuf;

use anyhow::{Context, Result};
use loom_contract::config::{resolve_config, ResolvedConfig};
use loom_gateway::LoopbackSecret;
use loom_store::Store;
use tokio::net::TcpListener;

use crate::env::{sibling_of, Env};
use crate::gitignore;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    ReadEnv,
    CaptureBootContext,
    InstallCrashHandlers,
    InstallShutdownHandlers,
    EnsureDirs,
    SeedGlobalSkills,
    PreMigrationBackup,
    OpenStore,
    SeedAgentsAndProfiles,
    ResolveConfig,
    ReconcileSessions,
    CreatePtyHost,
    CreateSessionService,
    ReadRestartIntent,
    ConstructServices,
    BindListener,
    StartRemoteListener,
    WriteLoopbackSecret,
    StartWatchers,
    Serve,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Port {
    Ported,
    /// Runs inside `Serve`, which owns the state the step needs; see docs/boot-order.md.
    InServe,
    Later(&'static str),
}

pub const BOOT_ORDER: [(Step, Port); 20] = [
    (Step::ReadEnv, Port::Ported),
    (Step::CaptureBootContext, Port::Later("P8-11")),
    (Step::InstallCrashHandlers, Port::Later("P8-11")),
    (Step::InstallShutdownHandlers, Port::Later("P8-2")),
    (Step::EnsureDirs, Port::Ported),
    (Step::SeedGlobalSkills, Port::Later("P8-2")),
    (Step::PreMigrationBackup, Port::Later("P8-2")),
    (Step::OpenStore, Port::Ported),
    (Step::SeedAgentsAndProfiles, Port::Later("P8-2")),
    (Step::ResolveConfig, Port::Ported),
    (Step::ReconcileSessions, Port::Later("P8-5")),
    (Step::CreatePtyHost, Port::Later("P8-4")),
    (Step::CreateSessionService, Port::Later("P8-5")),
    (Step::ReadRestartIntent, Port::Later("P8-11")),
    (Step::ConstructServices, Port::Later("P8-3")),
    (Step::BindListener, Port::Ported),
    (Step::StartRemoteListener, Port::InServe),
    (Step::WriteLoopbackSecret, Port::Ported),
    (Step::StartWatchers, Port::Later("P8-5")),
    (Step::Serve, Port::Ported),
];

pub struct Prepared {
    pub store: Store,
    pub listener: TcpListener,
    pub secret: LoopbackSecret,
    pub config: ResolvedConfig,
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

/// Runs the ported boot steps. `EnsureDirs` includes the home `.gitignore`, which must exist before the key file does. The loopback key file is the judge's readiness signal, so it is written only once the
/// port is bound; the TS writes it before it listens.
pub async fn prepare(env: &Env) -> Result<Prepared> {
    let mut trace = vec![Step::ReadEnv];
    for dir in dirs(env) {
        tokio::fs::create_dir_all(&dir).await.with_context(|| format!("creating {}", dir.display()))?;
    }
    gitignore::ensure(&env.home).await.context("appending to the home .gitignore")?;
    trace.push(Step::EnsureDirs);

    let store = Store::boot(&env.home).await.context("opening loom.db")?;
    trace.push(Step::OpenStore);

    let (_, platform) = store.platform_config_view().await.context("reading the platform config")?;
    let config = resolve_config(None, Some(&platform), &env.layer);
    trace.push(Step::ResolveConfig);

    let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, env.port))).await.context("binding the loopback port")?;
    trace.push(Step::BindListener);

    let secret = LoopbackSecret::load_or_create(&env.home.join("gateway-loopback.key")).context("writing the loopback secret")?;
    trace.push(Step::WriteLoopbackSecret);

    Ok(Prepared { store, listener, secret, config, trace })
}
