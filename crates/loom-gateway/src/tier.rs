//! Route registration. `route`, `service` and `fallback` are the only ways a route reaches the app, so every route has a tier and a row in the table.

use axum::handler::Handler;
use axum::middleware;
use axum::routing::{any, any_service, on, MethodFilter, MethodRouter};
use axum::Router;
use loom_authz::Tier;
use tower_service::Service;

use crate::{guard, AppState};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verb {
    Get,
    Head,
    Post,
    Put,
    Patch,
    Delete,
    Any,
}

impl Verb {
    fn filter(self) -> Option<MethodFilter> {
        Some(match self {
            Verb::Get => MethodFilter::GET,
            Verb::Head => MethodFilter::HEAD,
            Verb::Post => MethodFilter::POST,
            Verb::Put => MethodFilter::PUT,
            Verb::Patch => MethodFilter::PATCH,
            Verb::Delete => MethodFilter::DELETE,
            Verb::Any => return None,
        })
    }
}

fn handlers_for<H, T>(verb: Verb, handler: H) -> MethodRouter<AppState>
where
    H: Handler<T, AppState>,
    T: 'static,
{
    match verb.filter() {
        Some(filter) => on(filter, handler),
        None => any(handler),
    }
}

/// One row of the tier table: what the server answers at `pattern`, and what a caller must prove to get it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RouteEntry {
    pub verb: Verb,
    pub pattern: &'static str,
    pub tier: Tier,
    /// Present only when a runtime flag turned it on (the test routes).
    pub conditional: bool,
}

/// The app and the table it was built from.
pub struct Gateway {
    pub router: Router,
    pub routes: Vec<RouteEntry>,
}

/// A path's guarded handlers, waiting to be mounted once every method of the path has been registered. Each method carries its own tier.
struct Pending {
    pattern: &'static str,
    verb: Verb,
    handlers: MethodRouter<AppState>,
}

pub struct TieredRouter {
    router: Router<AppState>,
    state: AppState,
    routes: Vec<RouteEntry>,
    pending: Vec<Pending>,
}

/// An any-method route has only a fallback, which `route_layer` cannot wrap, and no method to miss, so it gets a plain layer.
fn wrap<L>(verb: Verb, router: MethodRouter<AppState>, layer: L) -> MethodRouter<AppState>
where
    L: tower_layer::Layer<axum::routing::Route> + Clone + Send + Sync + 'static,
    L::Service: tower_service::Service<axum::extract::Request, Error = std::convert::Infallible> + Clone + Send + Sync + 'static,
    <L::Service as tower_service::Service<axum::extract::Request>>::Response: axum::response::IntoResponse + 'static,
    <L::Service as tower_service::Service<axum::extract::Request>>::Future: Send + 'static,
{
    if verb == Verb::Any {
        router.layer(layer)
    } else {
        router.route_layer(layer)
    }
}

/// The guard a tier stands for. A new `Tier` variant does not compile until it has an arm here.
/// The guard is a `route_layer`, so it runs only for a method the route answers; any other method on the path goes to the app's 404 fallback
/// unguarded, as the reference's hooks skip a request that matched no route.
fn guarded(tier: Tier, verb: Verb, handlers: MethodRouter<AppState>, state: &AppState) -> MethodRouter<AppState> {
    match tier {
        Tier::Public => handlers,
        Tier::Human => wrap(verb, handlers, middleware::from_fn_with_state(state.clone(), guard::human)),
        Tier::McpSession => wrap(verb, handlers, middleware::from_fn_with_state(state.clone(), guard::mcp_session)),
        Tier::LoopbackHookToken => wrap(verb, handlers, middleware::from_fn(crate::hook::loopback_only)),
    }
}

/// TS `LOOPBACK_GUARD_KEY_AUTHED_EXEMPT` (gateway/server.ts 178, decision cda454c8): the only `/api/*` writes that may sit below `Tier::Human`;
/// they carry the run API key in the same Bearer header. Never widen.
const KEY_AUTHED_EXEMPT: [(Verb, &str); 2] = [(Verb::Post, "/api/runs"), (Verb::Post, "/api/runs/{id}/cancel")];

/// Default-deny (TS server.ts 813-814, decision 9ccedbee): every non-GET/HEAD `/api/*` route is human-guarded unless exempt, so a new write
/// route cannot ship open by omission.
fn must_be_human(verb: Verb, pattern: &str) -> bool {
    !matches!(verb, Verb::Get | Verb::Head)
        && pattern.starts_with("/api/")
        && !KEY_AUTHED_EXEMPT.iter().any(|(v, p)| *v == verb && *p == pattern)
}

impl TieredRouter {
    pub fn new(state: AppState) -> Self {
        Self { router: Router::new(), state, routes: Vec::new(), pending: Vec::new() }
    }

    /// Registers `handler` for `verb` at `pattern` behind `tier`. A `Get` row is followed by a `Head` row at the same tier: the server answers HEAD for every GET, and the table says so.
    #[must_use]
    pub fn route<H, T>(self, tier: Tier, verb: Verb, pattern: &'static str, handler: H) -> Self
    where
        H: Handler<T, AppState>,
        T: 'static,
    {
        self.mount(tier, pattern, handlers_for(verb, handler), verb, false)
    }

    /// `route` for a path that exists only when a flag turned it on; the table records that.
    #[must_use]
    pub fn route_if<H, T>(self, enabled: bool, tier: Tier, verb: Verb, pattern: &'static str, handler: H) -> Self
    where
        H: Handler<T, AppState>,
        T: 'static,
    {
        if !enabled {
            return self;
        }
        self.mount(tier, pattern, handlers_for(verb, handler), verb, true)
    }

    /// Mounts a tower service (the MCP endpoint) for every method.
    #[must_use]
    pub fn service<S>(self, tier: Tier, pattern: &'static str, service: S) -> Self
    where
        S: Service<axum::extract::Request, Error = std::convert::Infallible> + Clone + Send + Sync + 'static,
        S::Response: axum::response::IntoResponse + 'static,
        S::Future: Send + 'static,
    {
        self.mount(tier, pattern, any_service(service), Verb::Any, false)
    }

    /// `service` for a mount only one session role may reach: any other role gets the reference's 404 on every method, after the token check.
    #[must_use]
    pub(crate) fn gated_service<S>(self, pattern: &'static str, gate: guard::RoleGate, service: S) -> Self
    where
        S: Service<axum::extract::Request, Error = std::convert::Infallible> + Clone + Send + Sync + 'static,
        S::Response: axum::response::IntoResponse + 'static,
        S::Future: Send + 'static,
    {
        let gated = any_service(service).layer(middleware::from_fn_with_state(gate, guard::only_role));
        self.mount(Tier::McpSession, pattern, gated, Verb::Any, false)
    }

    /// The one place rows are made: a `Get` also lists the `Head` the server answers, for `route` and `route_if` alike.
    fn mount(mut self, tier: Tier, pattern: &'static str, handlers: MethodRouter<AppState>, verb: Verb, conditional: bool) -> Self {
        let rows: &[Verb] = if verb == Verb::Get { &[Verb::Get, Verb::Head] } else { &[verb] };
        self.routes.extend(rows.iter().map(|verb| RouteEntry { verb: *verb, pattern, tier, conditional }));
        // axum takes a path once only, so the methods of one path are each guarded at their own tier and merged here; the 404 fallback is
        // set once, when the app is finished.
        assert!(
            tier == Tier::Human || !must_be_human(verb, pattern),
            "{pattern}: a non-GET /api/ route must be Tier::Human (decision 9ccedbee)"
        );
        let handlers = guarded(tier, verb, handlers, &self.state);
        match self.pending.iter_mut().find(|p| p.pattern == pattern) {
            Some(existing) => {
                assert_eq!((existing.verb == Verb::Any), (verb == Verb::Any), "{pattern} mixes an any-method route with a method route");
                existing.handlers = std::mem::take(&mut existing.handlers).merge(handlers);
            }
            None => self.pending.push(Pending { pattern, verb, handlers }),
        }
        self
    }

    /// The finished app. `fallback` answers every path no route matched; it is a Public row of the table like any other.
    pub fn finish<H, T>(mut self, fallback: H) -> Gateway
    where
        H: Handler<T, AppState>,
        T: 'static,
    {
        self.routes.push(RouteEntry { verb: Verb::Any, pattern: FALLBACK_PATTERN, tier: Tier::Public, conditional: false });
        let mut mounted = self.router;
        for p in self.pending {
            let handlers = if p.verb == Verb::Any { p.handlers } else { p.handlers.fallback(crate::web::fallback) };
            mounted = mounted.route(p.pattern, handlers);
        }
        let router = mounted
            .fallback(fallback)
            .layer(middleware::from_fn(crate::remote_guard::wall))
            .layer(middleware::from_fn(guard::request_guard))
            .layer(middleware::from_fn(guard::json_charset))
            .with_state(self.state);
        let router = Router::new().fallback_service(router).layer(middleware::from_fn(guard::strip_allow_from_not_found));
        Gateway { router, routes: self.routes }
    }
}

/// The table's name for the handler that answers a path nothing else matched.
pub const FALLBACK_PATTERN: &str = "<fallback>";

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use axum::http::StatusCode;
    use axum::Router;

    use super::*;
    use crate::fixture::{fixture, send, LOOPBACK};

    fn rows(g: &Gateway) -> Vec<(Verb, &'static str, Tier, bool)> {
        g.routes.iter().map(|r| (r.verb, r.pattern, r.tier, r.conditional)).collect()
    }

    fn concrete(pattern: &str) -> String {
        let mut out = String::new();
        let mut rest = pattern;
        while let Some(open) = rest.find('{') {
            out.push_str(&rest[..open]);
            out.push('x');
            rest = &rest[rest.find('}').map_or(rest.len(), |c| c + 1)..];
        }
        out.push_str(rest);
        out
    }

    fn method(verb: Verb) -> &'static str {
        match verb {
            Verb::Get | Verb::Any => "GET",
            Verb::Head => "HEAD",
            Verb::Post => "POST",
            Verb::Put => "PUT",
            Verb::Patch => "PATCH",
            Verb::Delete => "DELETE",
        }
    }

    /// The table, written out. Adding, removing or re-tiering a route fails here until this list says so too.
    fn expected(test_routes: bool) -> Vec<(Verb, &'static str, Tier, bool)> {
        let mut out = vec![
            (Verb::Get, "/api/version", Tier::Public, false),
            (Verb::Head, "/api/version", Tier::Public, false),
            (Verb::Get, "/api/deploy-status", Tier::Public, false),
            (Verb::Head, "/api/deploy-status", Tier::Public, false),
            (Verb::Get, "/api/web-bundle", Tier::Public, false),
            (Verb::Head, "/api/web-bundle", Tier::Public, false),
            (Verb::Get, "/api/sessions", Tier::Public, false),
            (Verb::Head, "/api/sessions", Tier::Public, false),
            (Verb::Get, "/api/projects/{id}/board", Tier::Public, false),
            (Verb::Head, "/api/projects/{id}/board", Tier::Public, false),
            (Verb::Get, "/ws/fleet", Tier::Public, false),
            (Verb::Head, "/ws/fleet", Tier::Public, false),
            (Verb::Get, "/api/platform/home", Tier::Public, false),
            (Verb::Head, "/api/platform/home", Tier::Public, false),
            (Verb::Get, "/api/setup/home", Tier::Public, false),
            (Verb::Head, "/api/setup/home", Tier::Public, false),
            (Verb::Get, "/api/setup/templates", Tier::Public, false),
            (Verb::Head, "/api/setup/templates", Tier::Public, false),
            (Verb::Post, "/api/setup/templates/apply", Tier::Human, false),
            (Verb::Post, "/api/setup/project-init", Tier::Human, false),
            (Verb::Get, "/api/projects", Tier::Public, false),
            (Verb::Head, "/api/projects", Tier::Public, false),
            (Verb::Get, "/api/projects/archived", Tier::Public, false),
            (Verb::Head, "/api/projects/archived", Tier::Public, false),
            (Verb::Post, "/api/projects", Tier::Human, false),
            (Verb::Patch, "/api/projects/{id}", Tier::Human, false),
            (Verb::Delete, "/api/projects/{id}", Tier::Human, false),
            (Verb::Post, "/api/projects/{id}/restore", Tier::Human, false),
            (Verb::Delete, "/api/projects/{id}/permanent", Tier::Human, false),
            (Verb::Get, "/api/projects/{id}/purge-preview", Tier::Public, false),
            (Verb::Head, "/api/projects/{id}/purge-preview", Tier::Public, false),
            (Verb::Post, "/api/projects/{id}/purge", Tier::Human, false),
            (Verb::Get, "/api/project-links", Tier::Public, false),
            (Verb::Head, "/api/project-links", Tier::Public, false),
            (Verb::Post, "/api/project-links", Tier::Human, false),
            (Verb::Delete, "/api/project-links/{id}", Tier::Human, false),
            (Verb::Get, "/api/projects/{id}/vault", Tier::Public, false),
            (Verb::Head, "/api/projects/{id}/vault", Tier::Public, false),
            (Verb::Get, "/api/projects/{id}/vault/file", Tier::Public, false),
            (Verb::Head, "/api/projects/{id}/vault/file", Tier::Public, false),
            (Verb::Get, "/api/projects/{id}/vault/raw", Tier::Public, false),
            (Verb::Head, "/api/projects/{id}/vault/raw", Tier::Public, false),
            (Verb::Get, "/api/preset-prompts", Tier::Public, false),
            (Verb::Head, "/api/preset-prompts", Tier::Public, false),
            (Verb::Post, "/api/preset-prompts", Tier::Human, false),
            (Verb::Put, "/api/preset-prompts/{id}", Tier::Human, false),
            (Verb::Delete, "/api/preset-prompts/{id}", Tier::Human, false),
            (Verb::Get, "/api/preset-prompt-suggestions", Tier::Public, false),
            (Verb::Head, "/api/preset-prompt-suggestions", Tier::Public, false),
            (Verb::Post, "/api/preset-prompt-suggestions", Tier::Human, false),
            (Verb::Post, "/api/preset-prompt-suggestions/{id}/adopt", Tier::Human, false),
            (Verb::Post, "/api/preset-prompt-suggestions/{id}/dismiss", Tier::Human, false),
            (Verb::Get, "/api/profiles", Tier::Public, false),
            (Verb::Head, "/api/profiles", Tier::Public, false),
            (Verb::Post, "/api/profiles", Tier::Human, false),
            (Verb::Get, "/api/profiles/{id}", Tier::Public, false),
            (Verb::Head, "/api/profiles/{id}", Tier::Public, false),
            (Verb::Put, "/api/profiles/{id}", Tier::Human, false),
            (Verb::Delete, "/api/profiles/{id}", Tier::Human, false),
            (Verb::Post, "/api/profiles/{id}/reset", Tier::Human, false),
            (Verb::Get, "/api/profiles/{id}/update-diff", Tier::Public, false),
            (Verb::Head, "/api/profiles/{id}/update-diff", Tier::Public, false),
            (Verb::Get, "/api/profiles/{id}/merge-preview", Tier::Public, false),
            (Verb::Head, "/api/profiles/{id}/merge-preview", Tier::Public, false),
            (Verb::Post, "/api/profiles/{id}/adopt", Tier::Human, false),
            (Verb::Get, "/api/projects/{id}/agents", Tier::Public, false),
            (Verb::Head, "/api/projects/{id}/agents", Tier::Public, false),
            (Verb::Get, "/api/agents", Tier::Public, false),
            (Verb::Head, "/api/agents", Tier::Public, false),
            (Verb::Post, "/api/projects/{id}/agents", Tier::Human, false),
            (Verb::Post, "/api/agents/{id}", Tier::Human, false),
            (Verb::Post, "/api/agents/{id}/connections", Tier::Human, false),
            (Verb::Delete, "/api/agents/{id}", Tier::Human, false),
            (Verb::Post, "/api/agents/{id}/sessions", Tier::Human, false),
            (Verb::Post, "/api/sessions/{id}/stop", Tier::Human, false),
            (Verb::Post, "/api/sessions/{id}/resume", Tier::Human, false),
            (Verb::Post, "/api/sessions/{id}/restore", Tier::Human, false),
            (Verb::Post, "/api/sessions/{id}/rate-limit/clear", Tier::Human, false),
            (Verb::Post, "/api/usage/clear-hold", Tier::Human, false),
            (Verb::Get, "/api/sessions/{id}/wakes", Tier::Public, false),
            (Verb::Head, "/api/sessions/{id}/wakes", Tier::Public, false),
            (Verb::Get, "/api/orchestration/events", Tier::Public, false),
            (Verb::Head, "/api/orchestration/events", Tier::Public, false),
            (Verb::Post, "/api/orchestration/pause", Tier::Human, false),
            (Verb::Post, "/api/orchestration/resume", Tier::Human, false),
            (Verb::Post, "/api/orchestration/kill", Tier::Human, false),
            (Verb::Get, "/api/orchestration/status", Tier::Public, false),
            (Verb::Head, "/api/orchestration/status", Tier::Public, false),
            (Verb::Get, "/api/archived-sessions", Tier::Public, false),
            (Verb::Head, "/api/archived-sessions", Tier::Public, false),
            (Verb::Get, "/api/archived-sessions/{id}", Tier::Public, false),
            (Verb::Head, "/api/archived-sessions/{id}", Tier::Public, false),
            (Verb::Get, "/api/projects/{id}/archive", Tier::Public, false),
            (Verb::Head, "/api/projects/{id}/archive", Tier::Public, false),
            (Verb::Get, "/api/gateway-tokens", Tier::Public, false),
            (Verb::Head, "/api/gateway-tokens", Tier::Public, false),
            (Verb::Post, "/api/gateway-tokens", Tier::Human, false),
            (Verb::Post, "/api/gateway-tokens/{token_id}", Tier::Human, false),
            (Verb::Post, "/api/gateway-tokens/{token_id}/rotate", Tier::Human, false),
            (Verb::Delete, "/api/gateway-tokens/{token_id}", Tier::Human, false),
            (Verb::Get, "/api/projects/{id}/keys", Tier::Public, false),
            (Verb::Head, "/api/projects/{id}/keys", Tier::Public, false),
            (Verb::Post, "/api/projects/{id}/keys", Tier::Human, false),
            (Verb::Post, "/api/keys/{key_id}", Tier::Human, false),
            (Verb::Post, "/api/keys/{key_id}/rotate", Tier::Human, false),
            (Verb::Delete, "/api/keys/{key_id}", Tier::Human, false),
            (Verb::Get, "/api/secret-key", Tier::Public, false),
            (Verb::Head, "/api/secret-key", Tier::Public, false),
            (Verb::Post, "/api/secret-key/fresh", Tier::Human, false),
            (Verb::Get, "/api/connections", Tier::Public, false),
            (Verb::Head, "/api/connections", Tier::Public, false),
            (Verb::Post, "/api/connections", Tier::Human, false),
            (Verb::Patch, "/api/connections/{id}", Tier::Human, false),
            (Verb::Delete, "/api/connections/{id}", Tier::Human, false),
            (Verb::Get, "/api/platform/config", Tier::Public, false),
            (Verb::Head, "/api/platform/config", Tier::Public, false),
            (Verb::Patch, "/api/platform/config", Tier::Human, false),
            (Verb::Get, "/api/platform/config/history", Tier::Public, false),
            (Verb::Head, "/api/platform/config/history", Tier::Public, false),
            (Verb::Patch, "/api/projects/{id}/config", Tier::Human, false),
            (Verb::Get, "/api/projects/{id}/config/history", Tier::Public, false),
            (Verb::Head, "/api/projects/{id}/config/history", Tier::Public, false),
            (Verb::Get, "/api/skills", Tier::Public, false),
            (Verb::Head, "/api/skills", Tier::Public, false),
            (Verb::Post, "/api/skills", Tier::Human, false),
            (Verb::Get, "/api/skills/{name}", Tier::Public, false),
            (Verb::Head, "/api/skills/{name}", Tier::Public, false),
            (Verb::Put, "/api/skills/{name}", Tier::Human, false),
            (Verb::Delete, "/api/skills/{name}", Tier::Human, false),
            (Verb::Post, "/api/skills/{name}/reset", Tier::Human, false),
            (Verb::Get, "/api/skills/{name}/update-diff", Tier::Public, false),
            (Verb::Head, "/api/skills/{name}/update-diff", Tier::Public, false),
            (Verb::Get, "/api/skills/{name}/file-diff", Tier::Public, false),
            (Verb::Head, "/api/skills/{name}/file-diff", Tier::Public, false),
            (Verb::Post, "/api/skills/{name}/file-resolve", Tier::Human, false),
            (Verb::Get, "/api/skills/{name}/merge-preview", Tier::Public, false),
            (Verb::Head, "/api/skills/{name}/merge-preview", Tier::Public, false),
            (Verb::Post, "/api/skills/{name}/adopt", Tier::Human, false),
            (Verb::Post, "/api/skills/{name}/publish", Tier::Human, false),
            (Verb::Get, "/api/projects/{id}/skills/released", Tier::Public, false),
            (Verb::Head, "/api/projects/{id}/skills/released", Tier::Public, false),
            (Verb::Get, "/api/projects/{id}/skills/{name}/released-diff", Tier::Public, false),
            (Verb::Head, "/api/projects/{id}/skills/{name}/released-diff", Tier::Public, false),
            (Verb::Post, "/api/projects/{id}/skills/{name}/readopt", Tier::Human, false),
            (Verb::Post, "/internal/shutdown", Tier::Human, false),
            (Verb::Post, "/internal/hook", Tier::LoopbackHookToken, false),
        ];
        if test_routes {
            out.push((Verb::Post, "/internal/test/seed", Tier::Human, true));
        }
        out.push((Verb::Any, "/mcp/{session_id}", Tier::McpSession, false));
        out.push((Verb::Any, "/mcp-setup/{session_id}", Tier::McpSession, false));
        out.push((Verb::Any, "/mcp-orch/{session_id}", Tier::McpSession, false));
        out.push((Verb::Any, FALLBACK_PATTERN, Tier::Public, false));
        out
    }

    #[test]
    fn the_table_is_exactly_the_routes_registered_and_the_test_routes_exist_only_when_asked_for() {
        for test_routes in [false, true] {
            let f = fixture(None, test_routes);
            let g = crate::gateway(f.state.clone()).unwrap();
            assert_eq!(rows(&g), expected(test_routes), "test_routes={test_routes}");
        }
    }

    #[test]
    fn every_internal_route_but_the_hook_relay_is_human_tier_and_no_row_repeats() {
        let f = fixture(None, true);
        let g = crate::gateway(f.state.clone()).unwrap();
        for r in g.routes.iter().filter(|r| r.pattern.starts_with("/internal/")) {
            let tier = if r.pattern == "/internal/hook" { Tier::LoopbackHookToken } else { Tier::Human };
            assert_eq!(r.tier, tier, "{}", r.pattern);
        }
        let mut seen = std::collections::HashSet::new();
        for r in &g.routes {
            assert!(seen.insert((method(r.verb), r.pattern)), "{} {} is in the table twice", method(r.verb), r.pattern);
        }
    }

    #[test]
    fn every_non_get_api_row_is_human_tier_except_the_references_key_authed_run_writes() {
        let f = fixture(None, true);
        let g = crate::gateway(f.state.clone()).unwrap();
        for r in g.routes.iter().filter(|r| must_be_human(r.verb, r.pattern)) {
            assert_eq!(r.tier, Tier::Human, "{} {}", method(r.verb), r.pattern);
        }
        assert!(must_be_human(Verb::Patch, "/api/platform/config") && !must_be_human(Verb::Post, "/api/runs"));
        assert!(!must_be_human(Verb::Get, "/api/sessions") && !must_be_human(Verb::Post, "/mcp/{session_id}"));
    }

    #[test]
    #[should_panic(expected = "must be Tier::Human")]
    fn a_public_api_write_cannot_be_registered() {
        let f = fixture(None, false);
        let _ = TieredRouter::new(f.state.clone()).route(Tier::Public, Verb::Post, "/api/anything", crate::api::version);
    }

    async fn probe(router: &Router, r: &RouteEntry, peer: Option<&str>) -> (StatusCode, String) {
        let path = if r.pattern == FALLBACK_PATTERN { "/no-such-route".to_owned() } else { concrete(r.pattern) };
        send(router, method(r.verb), &path, &[], "", peer).await
    }

    #[tokio::test]
    async fn every_row_answers_what_its_tier_promises_to_a_caller_with_no_credential() {
        let f = fixture(None, true);
        let g = crate::gateway(f.state.clone()).unwrap();
        for r in &g.routes {
            let (status, body) = probe(&g.router, r, Some(LOOPBACK)).await;
            let label = format!("{} {} {:?}: {status} {body}", method(r.verb), r.pattern, r.tier);
            match r.tier {
                Tier::Human | Tier::McpSession => assert_eq!(status, StatusCode::UNAUTHORIZED, "{label}"),
                Tier::Public | Tier::LoopbackHookToken => {
                    assert!(status != StatusCode::UNAUTHORIZED && status != StatusCode::FORBIDDEN, "{label}")
                }
            }
        }
    }

    #[tokio::test]
    async fn a_head_probe_of_a_human_get_is_refused_like_the_get_and_a_public_head_answers() {
        let f = fixture(None, false);
        let state = f.state.clone();
        let g = TieredRouter::new(state.clone())
            .route(Tier::Human, Verb::Get, "/human-read", crate::api::version)
            .route(Tier::Public, Verb::Get, "/public-read", crate::api::version)
            .finish(crate::web::fallback);
        assert_eq!(
            g.routes.iter().filter(|r| r.pattern == "/human-read").map(|r| (r.verb, r.tier)).collect::<Vec<_>>(),
            [(Verb::Get, Tier::Human), (Verb::Head, Tier::Human)],
            "the table lists the HEAD the server answers, at the GET's tier"
        );
        for verb in ["GET", "HEAD"] {
            assert_eq!(send(&g.router, verb, "/human-read", &[], "", Some(LOOPBACK)).await.0, StatusCode::UNAUTHORIZED, "{verb}");
            assert_eq!(
                send(
                    &g.router,
                    verb,
                    "/human-read",
                    &[(
                        "authorization",
                        &format!("Bearer {}", std::fs::read_to_string(f.dir.join("gateway-loopback.key")).unwrap().trim())
                    )],
                    "",
                    Some(LOOPBACK)
                )
                .await
                .0,
                StatusCode::OK,
                "{verb} with the secret"
            );
        }
        assert_eq!(send(&g.router, "HEAD", "/public-read", &[], "", Some(LOOPBACK)).await.0, StatusCode::OK);
        assert_eq!(send(&g.router, "POST", "/public-read", &[], "", Some(LOOPBACK)).await.0, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn a_method_a_route_does_not_answer_is_the_apps_json_404_and_is_never_guarded_first() {
        for dist in [None, Some(&[("index.html", &b"<html>shell</html>"[..])][..])] {
            let f = fixture(dist, true);
            let router = crate::app(f.state.clone()).unwrap();
            for (method, path) in [
                ("POST", "/api/version"),
                ("OPTIONS", "/api/version"),
                ("PUT", "/api/sessions"),
                ("DELETE", "/api/web-bundle"),
                ("GET", "/internal/shutdown"),
                ("DELETE", "/internal/shutdown"),
                ("PATCH", "/internal/shutdown"),
                ("GET", "/internal/test/seed"),
                ("DELETE", "/api/platform/config"),
                ("POST", "/api/platform/config"),
                ("PUT", "/api/platform/config/history"),
                ("DELETE", "/api/projects/p1/config"),
                ("POST", "/api/projects/p1/config/history"),
            ] {
                let (status, body) = send(&router, method, path, &[], "", Some(LOOPBACK)).await;
                assert_eq!(
                    (status, body.as_str()),
                    (StatusCode::NOT_FOUND, r#"{"error":"not found"}"#),
                    "{method} {path} dist={}",
                    dist.is_some()
                );
            }
            let (_, headers, _) = crate::fixture::send_full(&router, "GET", "/api/version", &[], "", Some(LOOPBACK)).await;
            assert!(headers.get("allow").is_none());
            let (status, headers, _) = crate::fixture::send_full(&router, "POST", "/api/version", &[], "", Some(LOOPBACK)).await;
            assert!(status == StatusCode::NOT_FOUND && headers.get("allow").is_none(), "{headers:?}");
            assert_eq!(
                send(&router, "POST", "/internal/shutdown", &[], "", Some(LOOPBACK)).await.0,
                StatusCode::UNAUTHORIZED,
                "the method it answers is still guarded"
            );
            assert_eq!(send(&router, "HEAD", "/api/version", &[], "", Some(LOOPBACK)).await.0, StatusCode::OK);
        }
    }

    #[tokio::test]
    async fn json_answers_carry_the_charset_the_reference_sends() {
        let f = fixture(None, false);
        let router = crate::app(f.state.clone()).unwrap();
        for (method, path) in [("GET", "/api/version"), ("GET", "/api/nope"), ("POST", "/internal/shutdown")] {
            let (_, headers, _) = crate::fixture::send_full(&router, method, path, &[], "", Some(LOOPBACK)).await;
            assert_eq!(
                headers.get("content-type").and_then(|v| v.to_str().ok()),
                Some("application/json; charset=utf-8"),
                "{method} {path}"
            );
        }
    }

    #[tokio::test]
    async fn a_flag_gated_get_lists_its_head_and_both_are_refused_at_its_tier() {
        let f = fixture(None, false);
        let g = TieredRouter::new(f.state.clone())
            .route_if(true, Tier::Human, Verb::Get, "/cond", crate::api::version)
            .finish(crate::web::fallback);
        assert_eq!(rows(&g)[..2], [(Verb::Get, "/cond", Tier::Human, true), (Verb::Head, "/cond", Tier::Human, true)]);
        for verb in ["GET", "HEAD"] {
            assert_eq!(send(&g.router, verb, "/cond", &[], "", Some(LOOPBACK)).await.0, StatusCode::UNAUTHORIZED, "{verb}");
        }
        let off = TieredRouter::new(f.state.clone())
            .route_if(false, Tier::Human, Verb::Get, "/cond", crate::api::version)
            .finish(crate::web::fallback);
        assert_eq!(off.routes.len(), 1, "a disabled route adds no row");
    }

    #[tokio::test]
    async fn an_unlisted_path_under_the_daemons_prefixes_is_a_json_404_with_no_credential() {
        let f = fixture(Some(&[("index.html", b"<html>shell</html>")]), true);
        let g = crate::gateway(f.state.clone()).unwrap();
        for path in ["/api/nope", "/internal/nope", "/internal/hook", "/internal/update", "/internal/merge-quarantine/list", "/mcp"] {
            let (status, body) = send(&g.router, "GET", path, &[], "", Some(LOOPBACK)).await;
            assert_eq!((status, body.as_str()), (StatusCode::NOT_FOUND, r#"{"error":"not found"}"#), "{path}");
        }
        let (status, body) = send(&g.router, "GET", "/ws/fleet", &[], "", Some(LOOPBACK)).await;
        assert_eq!((status, body.as_str()), (StatusCode::NOT_FOUND, ""), "a plain GET of the websocket route is the plugin's empty 404");
    }

    /// Source files under `crates/*/src` that register a route or fallback, or import axum's routing, outside this module.
    fn registration_outside_tier(path: &Path, text: &str) -> Vec<String> {
        // best effort: a text scan with whitespace removed, so `.route (` and a split `axum::{ routing` are seen; a macro or an alias is not
        if path.file_name().is_some_and(|n| n == "tier.rs") && path.parent().is_some_and(|p| p.ends_with("loom-gateway/src")) {
            return Vec::new();
        }
        let text: String = text.chars().filter(|c| !c.is_whitespace()).collect();
        let mut hits = Vec::new();
        for needle in [
            ".route_service(",
            ".fallback(",
            ".fallback_service(",
            ".nest(",
            ".nest_service(",
            "axum::routing",
            "routing::{",
            "axum::{routing",
            "Router::route(",
        ] {
            if text.contains(needle) {
                hits.push(format!("{} uses {needle}", path.display()));
            }
        }
        // `TieredRouter::route` is the sanctioned `.route(`: it takes a tier first
        for (at, _) in text.match_indices(".route(") {
            if !text[at + ".route(".len()..].starts_with("Tier::") {
                hits.push(format!("{} uses a bare .route(", path.display()));
            }
        }
        hits
    }

    fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                rust_files(&path, out);
            } else if path.extension().is_some_and(|e| e == "rs") {
                out.push(path);
            }
        }
    }

    #[test]
    fn no_source_file_registers_a_route_outside_the_tier_module() {
        let crates = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let mut files = Vec::new();
        for krate in std::fs::read_dir(&crates).unwrap() {
            let src = krate.unwrap().path().join("src");
            if src.is_dir() {
                rust_files(&src, &mut files);
            }
        }
        assert!(files.len() > 10, "the scan found {} files", files.len());
        let mut hits = Vec::new();
        for file in &files {
            hits.extend(registration_outside_tier(file, &std::fs::read_to_string(file).unwrap()));
        }
        assert!(hits.is_empty(), "{hits:#?}");
    }

    #[test]
    fn the_scan_flags_a_direct_registration_and_ignores_the_tier_module() {
        let bad = Path::new("crates/loom-gateway/src/api.rs");
        assert_eq!(registration_outside_tier(bad, "let r = Router::new().route(\"/x\", get(h));").len(), 1);
        assert_eq!(registration_outside_tier(bad, "use axum::routing::get;").len(), 1);
        assert_eq!(registration_outside_tier(bad, "router.fallback(h)").len(), 1);
        assert!(registration_outside_tier(bad, "let x = tiered.route(Tier::Public, Verb::Get, \"/x\", h);").is_empty());
        assert_eq!(registration_outside_tier(bad, "let x = tiered.route(\"/x\", get(h));").len(), 1);
        assert!(registration_outside_tier(Path::new("crates/loom-gateway/src/tier.rs"), ".route(").is_empty());
        assert!(registration_outside_tier(bad, "plain code").is_empty());
        for sneaky in [
            "Router::new().route (\"/x\", h)",
            "Router::route(r, \"/x\", h)",
            "use axum::{routing, Router};",
            "use axum::routing::{get, post};",
            "x.route(
  \"/x\", h)",
        ] {
            assert!(!registration_outside_tier(bad, sneaky).is_empty(), "{sneaky}");
        }
    }
}
