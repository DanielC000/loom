//! The daemon's gateway state: what `main` serves, built in one place so a test can serve the same wiring.

use std::sync::Arc;
use std::time::Instant;

use loom_gateway::{
    AppState, ClearGateOwed, ConfigContext, FleetHub, HookIngress, LoopbackSecret, NoGates, NoSessions, NoVaultRescan, ProjectContext,
    ProjectDirs, TokenSockets, WebDist,
};
use loom_mcp::StaticTokens;
use loom_store::Store;
use tokio::sync::Notify;

use crate::env::Env;

pub fn app_state(env: &Env, store: Store, secret: LoopbackSecret, web: WebDist, version: String, started: Instant) -> AppState {
    AppState {
        store,
        tokens: Arc::new(StaticTokens::from_file(&env.home.join("slice-mcp-tokens.json"))),
        secret,
        shutdown: Arc::new(Notify::new()),
        version: version.into(),
        web,
        test_routes: env.test,
        started,
        hooks: HookIngress::new(Arc::new(NoSessions), Arc::new(NoSessions)),
        fleet: FleetHub::new(),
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
        projects: ProjectContext::new(ProjectDirs::under(&env.home, &env.project_work_root), Arc::new(NoGates)),
    }
}
