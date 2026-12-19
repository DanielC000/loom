//! The daemon's gateway state: what `main` serves, built in one place so a test can serve the same wiring.

use std::sync::Arc;
use std::time::Instant;

use loom_gateway::{
    AppState, ClearGateOwed, ConfigContext, FleetHub, HookIngress, LoopbackSecret, NoGates, NoVaultRescan, OrchestrationContext,
    ProjectContext, ProjectDirs, SessionControl, SkillsContext, Stop, TokenSockets, UsageControl, WebDist,
};
use loom_mcp::{SessionLiveness, TokenCheck};
use loom_skills::SkillStore;
use loom_store::Store;

use crate::env::Env;
use crate::home_guard::HomeGuard;

/// What the gateway reports about the running daemon.
pub struct Facts {
    pub web: WebDist,
    pub version: String,
    pub started: Instant,
}

/// What `main` builds before the state, because the session start's signals reach into it: the hook route over the session runs, the one fleet hub the
/// signals and the `/ws/fleet` sockets share, and the resume and restore control.
pub struct Live {
    pub hooks: HookIngress,
    pub fleet: FleetHub,
    pub control: Arc<dyn SessionControl>,
    /// What the two usage-limit clear routes ask of the daemon.
    pub usage: Arc<dyn UsageControl>,
    /// What a manager's `recycle_me` asks of the session layer.
    pub recycler: Arc<dyn loom_mcp::ManagerRecycler>,
    /// Who may call `/mcp/:sessionId`: the running sessions' own tokens (`start::build`).
    pub tokens: Arc<dyn TokenCheck>,
    /// Whether a session has a live process behind it (`start::build`): a token that still verifies for a stopped session is refused.
    pub liveness: Arc<dyn SessionLiveness>,
    /// Where an authorized orchestration request is noted (`start::build`).
    pub mcp_seen: Arc<dyn loom_mcp::McpSeen>,
    /// The pause latch the daemon's other pause checks read too, and the scheduler's boot decision the status route reports beside it.
    pub orchestration: OrchestrationContext,
}

/// What the boot (`boot::Prepared`) hands the state: the open store and the parts built around it.
pub struct Held {
    pub store: Store,
    pub skills: SkillStore,
    pub secret: LoopbackSecret,
    pub home: HomeGuard,
}

pub fn app_state(env: &Env, held: Held, stop: Stop, facts: Facts, live: Live) -> AppState {
    let Held { store, skills, secret, home } = held;
    let Facts { web, version, started } = facts;
    let Live { hooks, fleet, control: sessions, usage, recycler, tokens, liveness, mcp_seen, orchestration } = live;
    orchestration.broadcast_changes_to(fleet.clone());
    let projects = ProjectDirs::under(&env.home, &env.project_work_root);
    AppState {
        skills: SkillsContext::new(skills, env.dev, projects.worktrees.clone()),
        store,
        tokens,
        liveness,
        mcp_seen,
        secret,
        stop,
        version: version.into(),
        web,
        test_routes: env.test,
        started,
        hooks,
        fleet,
        token_sockets: TokenSockets::new(),
        config: ConfigContext {
            validator_env: loom_contract::config::schema::Env {
                daemon_port: env.port,
                home: env.user_home.clone().unwrap_or_else(|| env.home.clone()).to_string_lossy().into_owned(),
                windows: cfg!(windows),
            },
            layer: env.layer.clone(),
            vault_roots: Arc::new(NoVaultRescan),
            gate_owed: Arc::new(ClearGateOwed),
        },
        projects: ProjectContext::new(projects, Arc::new(NoGates)),
        sessions,
        usage,
        recycler,
        supervised: env.supervised,
        orchestration,
        home: Arc::new(home),
    }
}
