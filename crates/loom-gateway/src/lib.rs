//! The HTTP edge: every route is registered with a trust tier, and this is the only crate that depends on `axum`.

#![cfg_attr(test, allow(clippy::disallowed_methods, reason = "unit tests make and read their own temp files and spawn their own helpers"))]

mod api;
mod bearer;
mod config_routes;
mod error;
mod fastify_json;
mod fleet;
mod gateway_token_routes;
mod guard;
mod hook;
mod hook_queue;
mod link_routes;
mod listener;
mod project_dirs;
mod project_patch;
mod project_routes;
pub mod project_validate;
mod project_write_routes;
mod rate_limit;
mod remote_guard;
mod remote_tier;
mod secret;
mod tier;
mod token_sockets;
mod trust;
mod vault_guard;
mod vault_routes;
mod web;

use std::sync::Arc;
use std::time::Instant;

use axum::Router;
use loom_mcp::TokenCheck;
use loom_store::Store;
use tokio::net::TcpListener;
use tokio::sync::Notify;

pub use bearer::{api_key_bearer, api_key_from_bearer, gateway_token_from_bearer, AuthError, Lookup, TokenRecords};
pub use config_routes::{ClearGateOwed, ConfigContext, MergeGateCadenceSink, NoVaultRescan, SharedVaultRoots};
pub use fleet::FleetHub;
pub use hook::{tokens_match, Discarded, HookConsumer, HookEvent, HookIngress, HookTokens, Limits, NoSessions, HOOK_QUEUE_CAPACITY};
pub use hook_queue::Admission;
pub use listener::serve_with_remote;
pub use loom_authz::Tier;
pub use project_dirs::{GateProbe, NoGates, NoNotifier, ProjectContext, ProjectDirs, RegistryNotifier};
pub use rate_limit::{Clock, SystemClock};
pub use remote_guard::{RemoteEndpoint, RemoteWall};
pub use secret::LoopbackSecret;
pub use tier::{Gateway, RouteEntry, Verb, FALLBACK_PATTERN};
pub use token_sockets::{Refused, Registration, TokenChange, TokenSockets, CLOSE_POLICY_VIOLATION};
pub use trust::{is_trust_tier_hook_active, resolve_remote_trust, ListenerMark, RemoteTrust};
pub use web::WebDist;

#[derive(Clone)]
pub struct AppState {
    pub store: Store,
    pub tokens: Arc<dyn TokenCheck>,
    pub secret: LoopbackSecret,
    pub shutdown: Arc<Notify>,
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
}

/// The app and its tier table. Fails when the MCP tool definitions the build carries are not the two tools it serves.
pub fn gateway(state: AppState) -> Result<Gateway, String> {
    let mcp = loom_mcp::task_service(state.store.clone())?;
    let test_routes = state.test_routes;
    Ok(tier::TieredRouter::new(state)
        .route(Tier::Public, Verb::Get, "/api/version", api::version)
        .route(Tier::Public, Verb::Get, "/api/deploy-status", api::deploy_status)
        .route(Tier::Public, Verb::Get, "/api/web-bundle", api::web_bundle)
        .route(Tier::Public, Verb::Get, "/api/sessions", api::sessions)
        .route(Tier::Public, Verb::Get, "/api/projects/{id}/board", api::board)
        .route(Tier::Public, Verb::Get, "/ws/fleet", fleet::socket)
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
        .route(Tier::Public, Verb::Get, "/api/gateway-tokens", gateway_token_routes::list)
        .route(Tier::Human, Verb::Post, "/api/gateway-tokens", gateway_token_routes::create)
        .route(Tier::Human, Verb::Post, "/api/gateway-tokens/{token_id}", gateway_token_routes::edit)
        .route(Tier::Human, Verb::Post, "/api/gateway-tokens/{token_id}/rotate", gateway_token_routes::rotate)
        .route(Tier::Human, Verb::Delete, "/api/gateway-tokens/{token_id}", gateway_token_routes::delete)
        .route(Tier::Public, Verb::Get, "/api/platform/config", config_routes::platform_get)
        .route(Tier::Human, Verb::Patch, "/api/platform/config", config_routes::platform_patch)
        .route(Tier::Public, Verb::Get, "/api/platform/config/history", config_routes::platform_history)
        .route(Tier::Human, Verb::Patch, "/api/projects/{id}/config", config_routes::project_patch)
        .route(Tier::Public, Verb::Get, "/api/projects/{id}/config/history", config_routes::project_history)
        .route(Tier::Human, Verb::Post, "/internal/shutdown", api::shutdown)
        .route(Tier::LoopbackHookToken, Verb::Post, "/internal/hook", hook::hook)
        .route_if(test_routes, Tier::Human, Verb::Post, "/internal/test/seed", api::test_seed)
        .service(Tier::McpSession, "/mcp/{session_id}", mcp)
        .finish(web::fallback))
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

    /// A test that cannot run its case here says so and passes; with `LOOM_TEST_NO_SKIP=1` (the Windows CI job) it fails instead, so a skip never reads as `ok`.
    pub fn skip(reason: &str) {
        skip_with(std::env::var("LOOM_TEST_NO_SKIP").is_ok_and(|v| v == "1"), reason);
    }

    fn skip_with(no_skip: bool, reason: &str) {
        assert!(!no_skip, "LOOM_TEST_NO_SKIP=1: this case must run on this host, but it would skip: {reason}");
        eprintln!("SKIP: {reason}");
    }

    #[test]
    fn a_skip_passes_by_default_and_fails_when_skips_are_forbidden() {
        skip_with(false, "forced skip");
        let err = std::panic::catch_unwind(|| skip_with(true, "forced skip")).unwrap_err();
        let msg = err.downcast_ref::<String>().cloned().unwrap_or_default();
        assert!(msg.contains("LOOM_TEST_NO_SKIP=1") && msg.contains("forced skip"), "{msg}");
    }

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
            secret: LoopbackSecret::load_or_create(&dir.join("gateway-loopback.key")).unwrap(),
            shutdown: Arc::new(Notify::new()),
            version: "9.8.7".into(),
            web: WebDist { serve: web.is_some(), root: dist },
            test_routes,
            started: Instant::now(),
            hooks: HookIngress::new(Arc::new(NoSessions), Arc::new(NoSessions)),
            fleet: FleetHub::new(),
            token_sockets: TokenSockets::new(),
            config: test_config(),
            projects: test_projects(&dir),
        };
        Fixture { dir, state }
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
