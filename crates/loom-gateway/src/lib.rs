//! The HTTP edge: every route is registered with a trust tier, and this is the only crate that depends on `axum`.

#![cfg_attr(test, allow(clippy::disallowed_methods, reason = "unit tests make and read their own temp files and spawn their own helpers"))]

mod agent_routes;
mod api;
mod archive_routes;
mod bearer;
mod config_routes;
mod connection_routes;
mod error;
mod event_routes;
mod fastify_json;
mod fleet;
mod gateway_token_routes;
mod guard;
mod home_routes;
mod hook;
mod hook_queue;
mod key_routes;
mod link_routes;
mod listener;
mod orchestration_mount;
mod orchestration_routes;
mod pause_latch;
mod preset_routes;
mod profile_routes;
mod project_dirs;
mod project_init_routes;
mod project_patch;
mod project_routes;
pub mod project_validate;
mod project_write_routes;
mod rate_limit;
mod released_skills_routes;
mod remote_guard;
mod remote_tier;
mod secret;
mod secret_key_health;
mod secret_key_routes;
mod session_control;
mod session_feed;
mod session_routes;
mod setup_mount;
mod skills_routes;
mod stop;
mod template_routes;
mod tier;
mod token_sockets;
mod trust;
mod usage_control;
mod usage_routes;
mod vault_guard;
mod vault_routes;
mod web;

use std::sync::Arc;
use std::time::Instant;

use axum::Router;
use loom_mcp::{SessionLiveness, TokenCheck};
use loom_store::Store;
use tokio::net::TcpListener;

pub use archive_routes::snapshots as archive_snapshots;
pub use bearer::{api_key_bearer, api_key_from_bearer, gateway_token_from_bearer, AuthError, Lookup, TokenRecords};
pub use config_routes::{ClearGateOwed, ConfigContext, MergeGateCadenceSink, NoVaultRescan, SharedVaultRoots};
pub use fleet::{Connection, FleetHub};
pub use guard::LogGate;
pub use hook::{tokens_match, Discarded, HookConsumer, HookEvent, HookIngress, HookTokens, Limits, NoSessions, HOOK_QUEUE_CAPACITY};
pub use hook_queue::{logged_session, Admission, MAX_SHRUNK_BYTES, WATCHED_TOOLS};
pub use listener::{serve_listening, serve_with_remote, Opened};
pub use loom_authz::Tier;
pub use orchestration_routes::OrchestrationContext;
pub use pause_latch::{PauseLatch, GLOBAL_SCOPE};
pub use project_dirs::{GateProbe, NoGates, NoNotifier, ProjectContext, ProjectDirs, RegistryNotifier};
pub use rate_limit::{Clock, SystemClock};
pub use remote_guard::{RemoteEndpoint, RemoteWall};
#[cfg(feature = "test-hooks")]
pub use secret::test_hooks as loopback_secret_hooks;
pub use secret::LoopbackSecret;
pub use secret_key_health::observe_secret_key_health;
pub use session_control::{ControlFuture, KillOutcome, NoSessionControl, ResumeFailure, SessionControl, StartFailure, StartKind, StopMode};
pub use session_feed::{SessionFeed, DIRTY_FLUSH};
pub use skills_routes::SkillsContext;
pub use stop::Stop;
pub use tier::{Gateway, RouteEntry, Verb, FALLBACK_PATTERN};
pub use token_sockets::{Refused, Registration, TokenChange, TokenSockets, CLOSE_POLICY_VIOLATION};
pub use trust::{is_trust_tier_hook_active, resolve_remote_trust, ListenerMark, RemoteTrust};
pub use usage_control::{HoldCleared, NoUsageControl, UsageControl};
pub use web::WebDist;

#[derive(Clone)]
pub struct AppState {
    pub store: Store,
    pub tokens: Arc<dyn TokenCheck>,
    /// Whether a session has a live process; every `/mcp*` mount asks it through the one `mcp_session` guard.
    pub liveness: Arc<dyn SessionLiveness>,
    /// Where `/mcp-orch` notes an authorized request, before the role gate (TS `markMcpSeen`).
    pub mcp_seen: Arc<dyn loom_mcp::McpSeen>,
    pub secret: LoopbackSecret,
    pub stop: Stop,
    pub version: Arc<str>,
    pub web: WebDist,
    /// Registers the `/internal/test/*` routes.
    pub test_routes: bool,
    pub started: Instant,
    pub hooks: HookIngress,
    pub fleet: FleetHub,
    pub token_sockets: TokenSockets,
    pub config: ConfigContext,
    pub projects: ProjectContext,
    pub skills: SkillsContext,
    pub sessions: Arc<dyn SessionControl>,
    /// What the two usage-limit clear routes ask of the daemon.
    pub usage: Arc<dyn UsageControl>,
    /// What a manager's `recycle_me` asks of the session layer.
    pub recycler: Arc<dyn loom_mcp::ManagerRecycler>,
    /// The daemon runs under the supervisor (`LOOM_SUPERVISED` is `"1"`), which decides whether a manager's `daemon_restart` is registered.
    pub supervised: bool,
    /// The pause latch behind `/api/orchestration/*`, the same one every pause check in the daemon reads.
    pub orchestration: OrchestrationContext,
    /// The home pin the boot took, for the by-path writers of d13d92cd: the pre-purge backup asks it today.
    pub home: Arc<dyn loom_store::HomeAssert>,
}

/// The app and its tier table. Fails when the MCP tool definitions the build carries are not the tools it serves.
pub fn gateway(state: AppState) -> Result<Gateway, String> {
    let mcp = loom_mcp::task_service(state.store.clone())?;
    let test_routes = state.test_routes;
    let routes = tier::TieredRouter::new(state.clone())
        .route(Tier::Public, Verb::Get, "/api/version", api::version)
        .route(Tier::Public, Verb::Get, "/api/deploy-status", api::deploy_status)
        .route(Tier::Public, Verb::Get, "/api/web-bundle", api::web_bundle)
        .route(Tier::Public, Verb::Get, "/api/sessions", api::sessions)
        .route(Tier::Public, Verb::Get, "/api/projects/{id}/board", api::board)
        .route(Tier::Public, Verb::Get, "/ws/fleet", fleet::socket)
        .route(Tier::Public, Verb::Get, "/api/platform/home", home_routes::platform)
        .route(Tier::Public, Verb::Get, "/api/setup/home", home_routes::setup)
        .route(Tier::Public, Verb::Get, "/api/setup/templates", template_routes::list)
        .route(Tier::Human, Verb::Post, "/api/setup/templates/apply", template_routes::apply)
        .route(Tier::Human, Verb::Post, "/api/setup/project-init", project_init_routes::init)
        .route(Tier::Public, Verb::Get, "/api/projects", project_routes::list)
        .route(Tier::Public, Verb::Get, "/api/projects/archived", project_routes::archived)
        .route(Tier::Human, Verb::Post, "/api/projects", project_write_routes::create)
        .route(Tier::Human, Verb::Patch, "/api/projects/{id}", project_write_routes::update)
        .route(Tier::Human, Verb::Delete, "/api/projects/{id}", project_routes::archive)
        .route(Tier::Human, Verb::Post, "/api/projects/{id}/restore", project_routes::restore)
        .route(Tier::Human, Verb::Delete, "/api/projects/{id}/permanent", project_routes::permanent)
        .route(Tier::Public, Verb::Get, "/api/projects/{id}/purge-preview", project_routes::purge_preview)
        .route(Tier::Human, Verb::Post, "/api/projects/{id}/purge", project_routes::purge)
        .route(Tier::Public, Verb::Get, "/api/project-links", link_routes::list)
        .route(Tier::Human, Verb::Post, "/api/project-links", link_routes::create)
        .route(Tier::Human, Verb::Delete, "/api/project-links/{id}", link_routes::delete)
        .route(Tier::Public, Verb::Get, "/api/projects/{id}/vault", vault_routes::tree)
        .route(Tier::Public, Verb::Get, "/api/projects/{id}/vault/file", vault_routes::file)
        .route(Tier::Public, Verb::Get, "/api/projects/{id}/vault/raw", vault_routes::raw)
        .route(Tier::Public, Verb::Get, "/api/preset-prompts", preset_routes::list)
        .route(Tier::Human, Verb::Post, "/api/preset-prompts", preset_routes::create)
        .route(Tier::Human, Verb::Put, "/api/preset-prompts/{id}", preset_routes::update)
        .route(Tier::Human, Verb::Delete, "/api/preset-prompts/{id}", preset_routes::delete)
        .route(Tier::Public, Verb::Get, "/api/preset-prompt-suggestions", preset_routes::suggestions)
        .route(Tier::Human, Verb::Post, "/api/preset-prompt-suggestions", preset_routes::suggest)
        .route(Tier::Human, Verb::Post, "/api/preset-prompt-suggestions/{id}/adopt", preset_routes::adopt)
        .route(Tier::Human, Verb::Post, "/api/preset-prompt-suggestions/{id}/dismiss", preset_routes::dismiss)
        .route(Tier::Public, Verb::Get, "/api/profiles", profile_routes::list)
        .route(Tier::Human, Verb::Post, "/api/profiles", profile_routes::create)
        .route(Tier::Public, Verb::Get, "/api/profiles/{id}", profile_routes::get)
        .route(Tier::Human, Verb::Put, "/api/profiles/{id}", profile_routes::update)
        .route(Tier::Human, Verb::Delete, "/api/profiles/{id}", profile_routes::delete)
        .route(Tier::Human, Verb::Post, "/api/profiles/{id}/reset", profile_routes::reset)
        .route(Tier::Public, Verb::Get, "/api/profiles/{id}/update-diff", profile_routes::update_diff)
        .route(Tier::Public, Verb::Get, "/api/profiles/{id}/merge-preview", profile_routes::merge_preview)
        .route(Tier::Human, Verb::Post, "/api/profiles/{id}/adopt", profile_routes::adopt)
        .route(Tier::Public, Verb::Get, "/api/projects/{id}/agents", agent_routes::list)
        .route(Tier::Public, Verb::Get, "/api/agents", agent_routes::list_all)
        .route(Tier::Human, Verb::Post, "/api/projects/{id}/agents", agent_routes::create)
        .route(Tier::Human, Verb::Post, "/api/agents/{id}", agent_routes::edit)
        .route(Tier::Human, Verb::Post, "/api/agents/{id}/connections", agent_routes::grant_connection)
        .route(Tier::Human, Verb::Delete, "/api/agents/{id}", agent_routes::delete)
        .route(Tier::Human, Verb::Post, "/api/agents/{id}/sessions", session_routes::start)
        .route(Tier::Human, Verb::Post, "/api/sessions/{id}/stop", session_routes::stop)
        .route(Tier::Human, Verb::Post, "/api/sessions/{id}/resume", session_routes::resume)
        .route(Tier::Human, Verb::Post, "/api/sessions/{id}/restore", session_routes::restore)
        .route(Tier::Human, Verb::Post, "/api/sessions/{id}/rate-limit/clear", usage_routes::clear_session)
        .route(Tier::Human, Verb::Post, "/api/usage/clear-hold", usage_routes::clear_hold)
        .route(Tier::Public, Verb::Get, "/api/sessions/{id}/wakes", event_routes::wakes)
        .route(Tier::Public, Verb::Get, "/api/orchestration/events", event_routes::events)
        .route(Tier::Human, Verb::Post, "/api/orchestration/pause", orchestration_routes::pause)
        .route(Tier::Human, Verb::Post, "/api/orchestration/resume", orchestration_routes::resume)
        .route(Tier::Human, Verb::Post, "/api/orchestration/kill", orchestration_routes::kill)
        .route(Tier::Public, Verb::Get, "/api/orchestration/status", orchestration_routes::status)
        .route(Tier::Public, Verb::Get, "/api/archived-sessions", archive_routes::all_archived)
        .route(Tier::Public, Verb::Get, "/api/archived-sessions/{id}", archive_routes::one)
        .route(Tier::Public, Verb::Get, "/api/projects/{id}/archive", archive_routes::project_archive)
        .route(Tier::Public, Verb::Get, "/api/gateway-tokens", gateway_token_routes::list)
        .route(Tier::Human, Verb::Post, "/api/gateway-tokens", gateway_token_routes::create)
        .route(Tier::Human, Verb::Post, "/api/gateway-tokens/{token_id}", gateway_token_routes::edit)
        .route(Tier::Human, Verb::Post, "/api/gateway-tokens/{token_id}/rotate", gateway_token_routes::rotate)
        .route(Tier::Human, Verb::Delete, "/api/gateway-tokens/{token_id}", gateway_token_routes::delete)
        .route(Tier::Public, Verb::Get, "/api/projects/{id}/keys", key_routes::list)
        .route(Tier::Human, Verb::Post, "/api/projects/{id}/keys", key_routes::create)
        .route(Tier::Human, Verb::Post, "/api/keys/{key_id}", key_routes::edit)
        .route(Tier::Human, Verb::Post, "/api/keys/{key_id}/rotate", key_routes::rotate)
        .route(Tier::Human, Verb::Delete, "/api/keys/{key_id}", key_routes::delete)
        .route(Tier::Public, Verb::Get, "/api/secret-key", secret_key_routes::status)
        .route(Tier::Human, Verb::Post, "/api/secret-key/fresh", secret_key_routes::fresh)
        .route(Tier::Public, Verb::Get, "/api/connections", connection_routes::list)
        .route(Tier::Human, Verb::Post, "/api/connections", connection_routes::create)
        .route(Tier::Human, Verb::Patch, "/api/connections/{id}", connection_routes::edit)
        .route(Tier::Human, Verb::Delete, "/api/connections/{id}", connection_routes::delete)
        .route(Tier::Public, Verb::Get, "/api/platform/config", config_routes::platform_get)
        .route(Tier::Human, Verb::Patch, "/api/platform/config", config_routes::platform_patch)
        .route(Tier::Public, Verb::Get, "/api/platform/config/history", config_routes::platform_history)
        .route(Tier::Human, Verb::Patch, "/api/projects/{id}/config", config_routes::project_patch)
        .route(Tier::Public, Verb::Get, "/api/projects/{id}/config/history", config_routes::project_history)
        .route(Tier::Public, Verb::Get, "/api/skills", skills_routes::list)
        .route(Tier::Human, Verb::Post, "/api/skills", skills_routes::create)
        .route(Tier::Public, Verb::Get, "/api/skills/{name}", skills_routes::get)
        .route(Tier::Human, Verb::Put, "/api/skills/{name}", skills_routes::put)
        .route(Tier::Human, Verb::Delete, "/api/skills/{name}", skills_routes::delete)
        .route(Tier::Human, Verb::Post, "/api/skills/{name}/reset", skills_routes::reset)
        .route(Tier::Public, Verb::Get, "/api/skills/{name}/update-diff", skills_routes::update_diff)
        .route(Tier::Public, Verb::Get, "/api/skills/{name}/file-diff", skills_routes::file_diff)
        .route(Tier::Human, Verb::Post, "/api/skills/{name}/file-resolve", skills_routes::file_resolve)
        .route(Tier::Public, Verb::Get, "/api/skills/{name}/merge-preview", skills_routes::merge_preview)
        .route(Tier::Human, Verb::Post, "/api/skills/{name}/adopt", skills_routes::adopt)
        .route(Tier::Human, Verb::Post, "/api/skills/{name}/publish", skills_routes::publish)
        .route(Tier::Public, Verb::Get, "/api/projects/{id}/skills/released", released_skills_routes::list)
        .route(Tier::Public, Verb::Get, "/api/projects/{id}/skills/{name}/released-diff", released_skills_routes::diff)
        .route(Tier::Human, Verb::Post, "/api/projects/{id}/skills/{name}/readopt", released_skills_routes::readopt)
        .route(Tier::Human, Verb::Post, "/internal/shutdown", api::shutdown)
        .route(Tier::LoopbackHookToken, Verb::Post, "/internal/hook", hook::hook)
        .route_if(test_routes, Tier::Human, Verb::Post, "/internal/test/seed", api::test_seed)
        .service(Tier::McpSession, "/mcp/{session_id}", mcp);
    let routes = setup_mount::mount(routes, &state)?;
    Ok(orchestration_mount::mount(routes, &state)?.finish(web::fallback))
}

pub fn app(state: AppState) -> Result<Router, String> {
    gateway(state).map(|g| g.router)
}

/// Serves the loopback listener alone until `/internal/shutdown` asks it to stop.
pub async fn serve(listener: TcpListener, state: AppState) -> std::io::Result<()> {
    serve_with_remote(listener, state, loom_contract::config::RemoteAccessConfig::default()).await
}

/// What the unit tests share: an app over a private copy of the committed fixture database, driven in process with a forged peer address.
#[cfg(test)]
pub(crate) mod fixture {
    use std::collections::HashMap;
    use std::net::SocketAddr;
    use std::path::{Path, PathBuf};

    use axum::body::Body;
    use axum::extract::ConnectInfo;
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt;

    use super::*;

    pub struct Fixture {
        pub dir: PathBuf,
        pub state: AppState,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// A private scratch directory, removed on drop.
    pub struct Scratch(pub PathBuf);

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    pub fn scratch(tag: &str) -> Scratch {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("loom-gw-{tag}-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Scratch(dir)
    }

    pub use loom_contract::test_support::skip;

    /// Makes `link` a directory link to `target`: a symlink, or a junction on Windows (`mklink` rejects a path that mixes `/` and `\`, so both are rebuilt from their components). False where the platform or account refuses.
    pub fn link_dir(target: &Path, link: &Path) -> bool {
        #[cfg(unix)]
        return std::os::unix::fs::symlink(target, link).is_ok();
        #[cfg(windows)]
        return std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link.components().collect::<PathBuf>())
            .arg(target.components().collect::<PathBuf>())
            .output()
            .is_ok_and(|o| o.status.success());
    }

    /// Makes `link` a symlink to the file `target`. False where the platform or account refuses.
    pub fn link_file(target: &Path, link: &Path) -> bool {
        #[cfg(unix)]
        return std::os::unix::fs::symlink(target, link).is_ok();
        #[cfg(windows)]
        return std::os::windows::fs::symlink_file(target, link).is_ok();
    }

    /// The fixture on a booted (migrated, writable) store, with the loopback bearer a human caller would send.
    pub struct Rig {
        pub router: Router,
        pub bearer: String,
        pub state: AppState,
        _f: Fixture,
    }

    pub async fn rig() -> Rig {
        rig_with(|_| {}).await
    }

    /// `rig`, with the state open to the test before the app is built.
    pub async fn rig_with(change: impl FnOnce(&mut AppState)) -> Rig {
        let mut f = fixture(None, false);
        f.state.store = Store::boot(&f.dir).await.unwrap();
        change(&mut f.state);
        let router = crate::app(f.state.clone()).unwrap();
        let secret = std::fs::read_to_string(f.dir.join("gateway-loopback.key")).unwrap().trim().to_owned();
        let state = f.state.clone();
        Rig { router, bearer: format!("Bearer {secret}"), state, _f: f }
    }

    impl Rig {
        /// A loopback request carrying the bearer; the JSON answer, or its text when it is not JSON.
        pub async fn call(&self, method: &str, path: &str, body: &str) -> (StatusCode, serde_json::Value) {
            let (status, _, text) = self.call_full(method, path, &[], body).await;
            (status, serde_json::from_str(&text).unwrap_or(serde_json::Value::String(text)))
        }

        pub async fn call_full(
            &self,
            method: &str,
            path: &str,
            extra: &[(&str, &str)],
            body: &str,
        ) -> (StatusCode, axum::http::HeaderMap, String) {
            let mut headers = vec![("authorization", self.bearer.as_str())];
            if !body.is_empty() {
                headers.push(("content-type", "application/json"));
            }
            headers.extend_from_slice(extra);
            send_full(&self.router, method, path, &headers, body, Some(LOOPBACK)).await
        }

        /// What the reference answers to a body Fastify refuses, on a route that never reads one: a malformed JSON body, an empty one
        /// that says it is JSON, and an unsupported content type. Each is the whole answer, and none of them reaches the handler.
        pub async fn refuses_a_bad_body(&self, method: &str, path: &str) {
            let json = [("authorization", self.bearer.as_str()), ("content-type", "application/json")];
            let xml = [("authorization", self.bearer.as_str()), ("content-type", "text/xml")];
            let answer = |status: u16, code: &str, error: &str, message: &str| serde_json::json!({ "statusCode": status, "code": code, "error": error, "message": message });
            let cases = [
                (
                    &json,
                    "{nope",
                    answer(
                        400,
                        "FST_ERR_CTP_INVALID_JSON_BODY",
                        "Bad Request",
                        "Body is not valid JSON but content-type is set to 'application/json'",
                    ),
                ),
                (
                    &json,
                    "",
                    answer(
                        400,
                        "FST_ERR_CTP_EMPTY_JSON_BODY",
                        "Bad Request",
                        "Body cannot be empty when content-type is set to 'application/json'",
                    ),
                ),
                (&xml, "<a/>", answer(415, "FST_ERR_CTP_INVALID_MEDIA_TYPE", "Unsupported Media Type", "Unsupported Media Type")),
            ];
            for (headers, body, expected) in cases {
                let (status, _, text) = send_full(&self.router, method, path, headers, body, Some(LOOPBACK)).await;
                let got: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
                assert_eq!(
                    (status.as_u16(), got),
                    (expected["statusCode"].as_u64().unwrap() as u16, expected),
                    "{method} {path} with {body:?}"
                );
            }
        }

        /// A project row with every optional field at its default.
        pub async fn add_project(&self, id: &str, name: &str, vault_path: &str) {
            let project = loom_contract::project::Project {
                id: id.into(),
                name: name.into(),
                repo_path: "/repo".into(),
                vault_path: vault_path.into(),
                config: serde_json::json!({}),
                created_at: "2026-01-01T00:00:00.000Z".into(),
                archived_at: None,
                reserved: false,
                reference_repos: vec![],
                no_gate_by_design: false,
                deny_globs: vec![],
                repos: vec![],
                vault_only: false,
            };
            let done = self.state.store.project_insert(project, loom_store::Walks::new()).await.unwrap();
            assert_eq!(done, loom_store::PinWrite::Done);
        }

        /// Runs SQL against the same database file, for state no route can produce.
        pub async fn sql(&self, statement: &'static str) {
            self.state.store.call(move |c| Ok(c.execute_batch(statement)?)).await.unwrap();
        }
    }

    pub const LOOPBACK: &str = "127.0.0.1:50000";

    /// A test-only home guard (never wired in production): every assertion passes, and a claim is a dummy share.
    struct AnyHome;

    impl loom_store::HomeAssert for AnyHome {
        fn claim(&self) -> Option<loom_store::HomeClaim> {
            Some(Box::new(()))
        }

        fn assert(&self, _stage: &'static str) -> Result<(), loom_store::GuardRefused> {
            Ok(())
        }

        fn assert_opened(&self, _stage: &'static str, _opened: &loom_store::OpenedDb<'_>) -> Result<(), loom_store::GuardRefused> {
            Ok(())
        }
    }

    /// `web` is the dist directory the viewport is served from, if any.
    pub fn fixture(web: Option<&[(&str, &[u8])]>, test_routes: bool) -> Fixture {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("loom-gw-unit-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../judge/fixtures/slice/loom.db");
        std::fs::copy(source, dir.join("loom.db")).unwrap();
        let dist = dir.join("web");
        for (name, bytes) in web.unwrap_or_default() {
            let file = dist.join(name);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, bytes).unwrap();
        }
        let state = AppState {
            // `Store::open` is read-only and this helper is sync, so the old-shape fixture is not migrated here: a test reading task rows must use `Store::boot` as tests/gateway.rs does.
            store: Store::open(&dir.join("loom.db")).unwrap(),
            tokens: Arc::new(loom_mcp::StaticTokens::new(HashMap::new())),
            liveness: Arc::new(loom_mcp::AlwaysReachable),
            mcp_seen: Arc::new(loom_mcp::NoMcpSeen),
            secret: LoopbackSecret::load_or_create(&dir.join("gateway-loopback.key"), loom_contract::atomic_write::DEFAULT_RETRY_LIMIT)
                .unwrap(),
            stop: Stop::default(),
            version: "9.8.7".into(),
            web: WebDist { serve: web.is_some(), root: dist },
            test_routes,
            started: Instant::now(),
            hooks: HookIngress::new(Arc::new(NoSessions), Arc::new(NoSessions)),
            fleet: FleetHub::new(),
            token_sockets: TokenSockets::new(),
            config: test_config(),
            projects: test_projects(&dir),
            skills: test_skills(&dir),
            sessions: Arc::new(NoSessionControl),
            usage: Arc::new(NoUsageControl),
            recycler: Arc::new(loom_mcp::NoRecycler),
            supervised: false,
            orchestration: OrchestrationContext { pause: Arc::new(PauseLatch::new()), scheduler_enabled: false },
            home: Arc::new(AnyHome),
        };
        Fixture { dir, state }
    }

    pub fn test_skills(dir: &Path) -> SkillsContext {
        let store = loom_skills::SkillStore::new(dir.join("home"), dir.join("assets")).with_package_assets(Some(dir.to_path_buf()));
        SkillsContext::new(store, true, dir.join("worktrees"))
    }

    pub fn test_projects(dir: &Path) -> ProjectContext {
        ProjectContext::new(ProjectDirs::under(dir, &dir.join("work")), Arc::new(NoGates))
    }

    pub fn test_config() -> ConfigContext {
        ConfigContext {
            validator_env: loom_contract::config::schema::Env { daemon_port: 4317, home: "/home/u".into(), windows: false },
            layer: loom_contract::config::EnvLayer::default(),
            vault_roots: Arc::new(NoVaultRescan),
            gate_owed: Arc::new(ClearGateOwed),
        }
    }

    /// One request through the whole app, as if it came from `peer` (`None`: no peer address at all).
    pub async fn send(
        router: &Router,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: &str,
        peer: Option<&str>,
    ) -> (StatusCode, String) {
        let (status, _, text) = send_full(router, method, path, headers, body, peer).await;
        (status, text)
    }

    /// `send`, with the response headers.
    pub async fn send_full(
        router: &Router,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: &str,
        peer: Option<&str>,
    ) -> (StatusCode, axum::http::HeaderMap, String) {
        send_with(router, method, path, headers, body, peer, |_| {}).await
    }

    /// `send_full`, with the request's extensions open to the test: the listener mark and the remote wall a listener would put there.
    pub async fn send_with(
        router: &Router,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: &str,
        peer: Option<&str>,
        extend: impl FnOnce(&mut axum::http::Extensions),
    ) -> (StatusCode, axum::http::HeaderMap, String) {
        let mut req = Request::builder().method(method).uri(path);
        if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) {
            req = req.header("host", "127.0.0.1:4317");
        }
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        let mut req = req.body(Body::from(body.to_owned())).unwrap();
        if let Some(peer) = peer {
            req.extensions_mut().insert(ConnectInfo(peer.parse::<SocketAddr>().unwrap()));
        }
        extend(req.extensions_mut());
        let res = router.clone().oneshot(req).await.unwrap();
        let (status, response_headers) = (res.status(), res.headers().clone());
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
        (status, response_headers, String::from_utf8_lossy(&bytes).into_owned())
    }
}
