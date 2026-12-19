//! The remote wall: what stands between a remote-class request and a route. A remote request is refused unless its route is on the remote Tier-1
//! list and it carries a valid gateway token; a token holder is throttled by its own cap and an unverified caller only on the failure path.
//! TS: gateway/server.ts, the CSRF hook (633-689) and the trust-tier hook (720-821), gateway/remote-listener.ts for the listener marks.
//!
//! The wall is registered per listener, by putting an `Arc<RemoteWall>` and a `ListenerMark` into each request's extensions. Without one, a
//! remote-class request is refused (`guard::request_guard`), so a listener cannot serve remote traffic unguarded by forgetting the wall.

use std::sync::{Arc, Mutex, PoisonError};

use axum::extract::{ConnectInfo, MatchedPath, Query, Request};
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::config::RemoteAccessConfig;
use serde_json::{json, Value};
use url::Url;

use crate::bearer::{verified_gateway_token, AuthError, TokenRecords};
use crate::error::ApiError;
use crate::guard::{class_of, forwarded_refusal, refuse};
use crate::rate_limit::{Bucket, Clock, RemoteRateLimiter};
use crate::remote_tier::{is_ws_route, remote_tier, RemoteTier};
use crate::trust::{
    host_header_hostname, is_trust_tier_hook_active, proxy_origin_allowed, remote_host_allowlist, resolve_remote_trust,
    resolve_ws_subprotocol_token, trusted_proxy_entry_for_host, RemoteTrust, RequestClass, Via, WsToken,
};
use loom_contract::secret::Secret;

/// The scheme and port the remote listener really listens on: what a remote peer's `Origin` is matched against, in full.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RemoteEndpoint {
    pub https: bool,
    pub port: u16,
}

impl RemoteEndpoint {
    fn scheme(self) -> &'static str {
        if self.https {
            "https"
        } else {
            "http"
        }
    }
}

/// Put in a request's extensions by the wall once the request has passed it, so a route's own guard knows a remote caller was authenticated.
/// Private to the crate: nothing outside can forge it.
#[derive(Debug, Clone, Copy)]
pub(crate) struct WallPassed;

/// The gateway token a WebSocket upgrade authenticated with, put in the request's extensions for the three socket routes only (TS `server.ts`
/// 786-797), so the route can register its socket under the token. `generation` is the stored hash of the record the wall verified, which every
/// rotation replaces: the registration compares against it, never against a fresh read. It is a `Secret` (masked in `Debug`, never serialized).
/// Private to the crate, so nothing a client sends can forge it.
#[derive(Debug, Clone)]
pub(crate) struct VerifiedGatewayToken {
    pub id: String,
    pub generation: Secret,
}

/// The one 401 body a remote-class request without a valid gateway token gets. Absent and wrong tokens get the identical body (no oracle), and
/// the hint names no path, secret or `loom open` pointer: that pointer is the loopback guard's own credential, which must never arm here.
fn token_required() -> Value {
    json!({
        "error": "unauthorized",
        "code": "gateway-token-required",
        "hint": "This remote request needs a gateway token: send it as `Authorization: Bearer <token>`."
    })
}

fn too_many(retry_after_secs: u64, body: Value) -> Response {
    (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, retry_after_secs.to_string())], Json(body)).into_response()
}

pub struct RemoteWall {
    trust: RemoteTrust,
    /// The canonical hostnames a remote peer may present as Host; empty unless a non-loopback bind is configured.
    hosts: Vec<String>,
    endpoint: Option<RemoteEndpoint>,
    records: Arc<dyn TokenRecords>,
    clock: Arc<dyn Clock>,
    limiter: Mutex<RemoteRateLimiter>,
}

impl RemoteWall {
    pub fn new(cfg: &RemoteAccessConfig, endpoint: Option<RemoteEndpoint>, records: Arc<dyn TokenRecords>, clock: Arc<dyn Clock>) -> Self {
        let hosts = if is_trust_tier_hook_active(cfg) { remote_host_allowlist(cfg) } else { Vec::new() };
        let policy = cfg.rate_limit.clone().unwrap_or_default();
        Self { trust: resolve_remote_trust(cfg), hosts, endpoint, records, clock, limiter: Mutex::new(RemoteRateLimiter::new(&policy)) }
    }

    /// Does a remote-class request's `Host` name one of the configured hosts?
    pub(crate) fn host_allowed(&self, host_header: &str) -> bool {
        host_header_hostname(host_header).is_some_and(|h| self.hosts.contains(&h))
    }

    /// A remote peer may present only the remote listener's own full origin (scheme, host and port); a loopback-class request keeps the
    /// loopback-only rule. `None` when this wall has no opinion (no remote host is configured), so the caller falls back to the loopback rule.
    pub(crate) fn origin_allowed(&self, origin: &str) -> Option<bool> {
        if self.hosts.is_empty() {
            return None;
        }
        let allowed = (|| {
            let endpoint = self.endpoint?;
            let given = Url::parse(origin).ok()?.origin().ascii_serialization().to_lowercase();
            Some(self.hosts.iter().any(|host| {
                let host = if host.contains(':') { format!("[{host}]") } else { host.clone() };
                Url::parse(&format!("{}://{host}:{}", endpoint.scheme(), endpoint.port))
                    .is_ok_and(|u| u.origin().ascii_serialization().to_lowercase() == given)
            }))
        })();
        Some(allowed.unwrap_or(false))
    }

    /// The trusted-proxy listener's own Host and Origin rules. Trust follows the LISTENER, so this only decides whether the request's own headers
    /// are consistent with a configured entry. A funnel-fronted request is refused on every route.
    pub(crate) fn check_proxy_headers(&self, headers: &HeaderMap) -> Option<Response> {
        if headers.contains_key("tailscale-funnel-request") {
            return Some(refuse(StatusCode::FORBIDDEN, "funnel requests refused"));
        }
        let host = headers.get(header::HOST).and_then(|h| h.to_str().ok());
        let Some(entry) = trusted_proxy_entry_for_host(host, &self.trust.trusted_origins) else {
            return Some(refuse(StatusCode::FORBIDDEN, "host header not allowed"));
        };
        let origins: Vec<_> = headers.get_all(header::ORIGIN).iter().collect();
        (!proxy_origin_allowed(&origins, entry)).then(|| refuse(StatusCode::FORBIDDEN, "cross-origin request refused"))
    }

    fn limiter(&self) -> std::sync::MutexGuard<'_, RemoteRateLimiter> {
        self.limiter.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// A valid token meets only its own cap. `Some` is the 429.
    fn refuse_over_token_cap(&self, token_id: &str) -> Option<Response> {
        let now = self.clock.now_ms();
        let mut limiter = self.limiter();
        if limiter.allow_token(token_id, now) {
            return None;
        }
        Some(too_many(limiter.retry_after_secs(Bucket::Token, token_id, now), json!({ "error": "rate limit exceeded" })))
    }

    /// The request did not verify: the pre-auth cap first, then, for a PRESENTED credential only, the failure throttle, then the 401. Direct
    /// callers are keyed by peer address; the proxy class and a forwarded request share one local address, so they share one bucket each.
    /// A refusal here never locks anything: a valid token never reaches this function.
    fn refuse_unverified(&self, shared: bool, ip: &str, presented: bool) -> Response {
        let now = self.clock.now_ms();
        let mut limiter = self.limiter();
        let (pre_ok, pre_bucket, fail_bucket, message) = if shared {
            (limiter.allow_proxy_pre_auth(now), Bucket::ProxyPreAuth, Bucket::ProxyFailed, "too many failed attempts — try again shortly")
        } else {
            (limiter.allow_ip_pre_auth(ip, now), Bucket::Ip, Bucket::IpFailed, "too many failed attempts — try again later")
        };
        if !pre_ok {
            return too_many(limiter.retry_after_secs(pre_bucket, ip, now), json!({ "error": "rate limit exceeded" }));
        }
        if presented {
            let failed_ok = if shared { limiter.allow_proxy_failed_auth(now) } else { limiter.allow_ip_failed_auth(ip, now) };
            if !failed_ok {
                let body = json!({ "error": message, "code": "gateway-token-required" });
                return too_many(limiter.retry_after_secs(fail_bucket, ip, now), body);
            }
        }
        (StatusCode::UNAUTHORIZED, Json(token_required())).into_response()
    }
}

/// The wall a listener registered, only while the trust-tier wall is on (a remote listener or proxy mode is configured). The one place that
/// reads `tier_wall`, so whoever attached a wall, with the wall off the request is treated as walled by nothing and `guard::request_guard`
/// refuses every remote-class request (the reference registers no wall hook then, `server.ts:645-647`).
pub(crate) fn live_wall(req: &Request) -> Option<Arc<RemoteWall>> {
    req.extensions().get::<Arc<RemoteWall>>().filter(|w| w.trust.tier_wall).cloned()
}

/// `?token=` for a websocket upgrade; a repeated key is no token, as with the reference's query parser.
fn query_token(req: &Request) -> Option<String> {
    let Query(pairs) = Query::<Vec<(String, String)>>::try_from_uri(req.uri()).ok()?;
    let mut tokens = pairs.into_iter().filter(|(k, _)| k == "token");
    match (tokens.next(), tokens.next()) {
        (Some((_, token)), None) => Some(token),
        _ => None,
    }
}

fn subprotocol_header(headers: &HeaderMap) -> Option<String> {
    let values: Vec<&str> = headers.get_all("sec-websocket-protocol").iter().filter_map(|v| v.to_str().ok()).collect();
    (!values.is_empty()).then(|| values.join(", "))
}

/// The wall itself, a layer inside `guard::request_guard` and outside every route's own guard.
pub async fn wall(mut req: Request, next: Next) -> Response {
    let class = class_of(&req);
    let RequestClass::Remote(via) = class else { return next.run(req).await };
    let Some(wall) = live_wall(&req) else { return next.run(req).await };

    let pattern = req.extensions().get::<MatchedPath>().map(|m| m.as_str().to_owned());
    let tier = pattern.as_deref().map_or(RemoteTier::Zero, |p| remote_tier(req.method().as_str(), p));
    if tier == RemoteTier::Zero {
        return if via == Via::Forwarded { forwarded_refusal(req.headers()) } else { refuse(StatusCode::FORBIDDEN, "forbidden") };
    }

    let headers = req.headers();
    let authorization = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok());
    let mut token = loom_mcp::bearer_token(authorization).map(str::to_owned);
    let mut ws_rejected = false;
    if token.is_none() && pattern.as_deref().is_some_and(is_ws_route) {
        match resolve_ws_subprotocol_token(subprotocol_header(headers).as_deref()) {
            WsToken::Rejected => ws_rejected = true,
            WsToken::Token(t) => token = Some(t),
            WsToken::NoToken => token = query_token(&req),
        }
    }
    token = token.filter(|t| !t.is_empty());

    let verified = if ws_rejected {
        None
    } else {
        match verified_gateway_token(wall.records.as_ref(), token.as_deref()).await {
            Ok(t) => Some(t),
            Err(AuthError::Store(e)) => return ApiError::from_error(&e).into_response(),
            Err(_) => None,
        }
    };
    if let Some((verified, generation)) = verified {
        if let Some(refusal) = wall.refuse_over_token_cap(&verified.id) {
            return refusal;
        }
        if pattern.as_deref().is_some_and(is_ws_route) {
            req.extensions_mut().insert(VerifiedGatewayToken { id: verified.id, generation });
        }
        req.extensions_mut().insert(WallPassed);
        return next.run(req).await;
    }
    let ip = crate::rate_limit::rate_limit_key_for_ip(req.extensions().get::<ConnectInfo<std::net::SocketAddr>>().map(|c| c.0.ip()));
    wall.refuse_unverified(class.is_shared_peer(), &ip, ws_rejected || token.is_some())
}

#[cfg(test)]
mod tests {
    use axum::http::HeaderMap;
    use axum::Router;
    use loom_authz::Tier;
    use loom_contract::config::{AuthFailLockout, RemoteRateLimit};
    use loom_contract::enums::KeyStatus;
    use loom_contract::number::JsNumber;
    use loom_keys::{mint_credential, TokenKind};

    use super::*;
    use crate::bearer::fake::Records;
    use crate::fixture::{fixture, send_with, Fixture, LOOPBACK};
    use crate::rate_limit::ManualClock;
    use crate::tier::{TieredRouter, Verb};
    use crate::trust::ListenerMark;

    const REMOTE_PEER: &str = "203.0.113.9:50000";
    const BOX: &str = "box.example.com:8443";
    const TOKEN_REQUIRED: &str = r#"{"error":"unauthorized","code":"gateway-token-required","hint":"This remote request needs a gateway token: send it as `Authorization: Bearer <token>`."}"#;
    const FORBIDDEN: &str = r#"{"error":"forbidden"}"#;

    /// How a request reaches the app: through which listener, and whether that listener put a wall in its extensions.
    #[derive(Clone, Copy, PartialEq)]
    enum Door {
        Remote,
        Proxy,
        /// A wall but no listener mark: the class comes from the peer.
        Direct,
        /// A listener mark but no wall (a listener that forgot it).
        Unwalled,
        Bare,
    }

    struct Rig {
        _f: Fixture,
        wall: Arc<RemoteWall>,
        records: Arc<Records>,
        clock: Arc<ManualClock>,
        token: String,
        app: Router,
        human_write: Router,
    }

    fn limits(per_ip: f64, per_token: f64, attempts: f64) -> RemoteRateLimit {
        RemoteRateLimit {
            per_ip_per_min: JsNumber(per_ip),
            per_token_per_min: JsNumber(per_token),
            auth_fail_lockout: AuthFailLockout {
                max_attempts: JsNumber(attempts),
                window_ms: JsNumber(600_000.0),
                lockout_ms: JsNumber(900_000.0),
            },
        }
    }

    fn remote_cfg(per_ip: f64, per_token: f64, attempts: f64) -> RemoteAccessConfig {
        RemoteAccessConfig {
            enabled: true,
            bind_host: "box.example.com".into(),
            rate_limit: Some(limits(per_ip, per_token, attempts)),
            ..Default::default()
        }
    }

    fn proxy_cfg() -> RemoteAccessConfig {
        RemoteAccessConfig {
            enabled: true,
            proxy_port: Some(JsNumber(9000.0)),
            trusted_proxy_origins: Some(vec!["https://box.ts.net".into()]),
            rate_limit: Some(limits(1000.0, 1000.0, 1000.0)),
            ..Default::default()
        }
    }

    const HTTPS_8443: Option<RemoteEndpoint> = Some(RemoteEndpoint { https: true, port: 8443 });

    fn rig_with(cfg: &RemoteAccessConfig, endpoint: Option<RemoteEndpoint>, mut records: Records) -> Rig {
        let (_, token) = records.add_gateway_token(KeyStatus::Active);
        let records = Arc::new(records);
        let clock = ManualClock::new();
        let wall = Arc::new(RemoteWall::new(cfg, endpoint, records.clone(), clock.clone()));
        let f = fixture(None, false);
        let app = crate::app(f.state.clone()).unwrap();
        let human_write = TieredRouter::new(f.state.clone())
            .route(Tier::Human, Verb::Post, "/api/sessions/{id}/input", crate::api::version)
            .finish(crate::web::fallback)
            .router;
        Rig { _f: f, wall, records, clock, token, app, human_write }
    }

    fn rig() -> Rig {
        rig_with(&remote_cfg(1000.0, 1000.0, 1000.0), HTTPS_8443, Records::default())
    }

    async fn call(
        rig: &Rig,
        router: &Router,
        door: Door,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        peer: Option<&str>,
    ) -> (StatusCode, HeaderMap, String) {
        let wall = rig.wall.clone();
        send_with(router, method, path, headers, "", peer, move |ext| {
            if matches!(door, Door::Remote | Door::Unwalled) {
                ext.insert(ListenerMark::Remote);
            }
            if door == Door::Proxy {
                ext.insert(ListenerMark::Proxy);
            }
            if matches!(door, Door::Remote | Door::Proxy | Door::Direct) {
                ext.insert(wall);
            }
        })
        .await
    }

    fn bearer(token: &str) -> String {
        format!("Bearer {token}")
    }

    /// A GET through the remote listener from a remote peer, `Host` the box's own, with the rig's valid token unless the caller sets its own.
    async fn remote(rig: &Rig, path: &str, extra: &[(&str, &str)]) -> (StatusCode, String) {
        let auth = bearer(&rig.token);
        let mut headers = vec![("host", BOX)];
        if !extra.iter().any(|(k, _)| *k == "authorization") {
            headers.push(("authorization", auth.as_str()));
        }
        for &(k, v) in extra {
            if k == "host" {
                headers[0] = (k, v);
            } else {
                headers.push((k, v));
            }
        }
        let (status, _, body) = call(rig, &rig.app, Door::Remote, "GET", path, &headers, Some(REMOTE_PEER)).await;
        (status, body)
    }

    /// A request with this bearer (or none) from this peer through the remote listener.
    async fn from_peer(rig: &Rig, peer: &str, token: Option<&str>, path: &str) -> (StatusCode, HeaderMap, String) {
        let auth = token.map(bearer);
        let mut headers = vec![("host", BOX)];
        if let Some(auth) = auth.as_deref() {
            headers.push(("authorization", auth));
        }
        call(rig, &rig.app, Door::Remote, "GET", path, &headers, Some(peer)).await
    }

    async fn probe(token: Option<axum::Extension<VerifiedGatewayToken>>) -> String {
        token.map_or_else(
            || "none".to_owned(),
            |axum::Extension(t)| format!("{}|{:?}|{}", t.id, t.generation, !t.generation.as_str().is_empty()),
        )
    }

    #[tokio::test]
    async fn only_a_websocket_route_hands_the_verified_token_id_and_generation_to_the_handler() {
        let r = rig();
        let router = TieredRouter::new(r._f.state.clone())
            .route(Tier::Public, Verb::Get, "/api/version", probe)
            .route(Tier::Public, Verb::Get, "/ws/fleet", probe)
            .finish(crate::web::fallback)
            .router;
        let id = loom_keys::parse_gateway_token(&r.token).unwrap().id;
        let auth = bearer(&r.token);
        let remote = [("host", BOX), ("authorization", auth.as_str())];
        let (status, _, body) = call(&r, &router, Door::Remote, "GET", "/api/version", &remote, Some(REMOTE_PEER)).await;
        assert_eq!((status, body.as_str()), (StatusCode::OK, "none"), "a non-websocket route gets no token");
        let (status, _, body) = call(&r, &router, Door::Remote, "GET", "/ws/fleet", &remote, Some(REMOTE_PEER)).await;
        assert_eq!(
            (status, body),
            (StatusCode::OK, format!("{id}|<redacted>|true")),
            "a websocket route gets the id and the stored hash the wall verified, masked in Debug"
        );
        let (status, _, body) =
            call(&r, &router, Door::Bare, "GET", "/ws/fleet", &[("authorization", auth.as_str())], Some(LOOPBACK)).await;
        assert_eq!((status, body.as_str()), (StatusCode::OK, "none"), "a loopback request passes no wall and carries no token");
        let api_key = format!("Bearer {}", mint_credential(TokenKind::ApiKey, None).unwrap().plaintext.as_str());
        let as_key = [("host", BOX), ("authorization", api_key.as_str())];
        let (status, _, body) = call(&r, &router, Door::Remote, "GET", "/ws/fleet", &as_key, Some(REMOTE_PEER)).await;
        assert_eq!((status, body), (StatusCode::UNAUTHORIZED, TOKEN_REQUIRED.to_owned()), "an api-key bearer is no gateway token");
    }

    fn retry_after(headers: &HeaderMap) -> Option<&str> {
        headers.get("retry-after").and_then(|v| v.to_str().ok())
    }

    fn unknown_token() -> String {
        mint_credential(TokenKind::Gateway, None).unwrap().plaintext.as_str().to_owned()
    }

    #[tokio::test]
    async fn a_tier_one_route_needs_a_valid_gateway_token_and_every_failure_is_the_same_401() {
        let mut records = Records::default();
        let (id, _) = records.add_gateway_token(KeyStatus::Active);
        let (_, paused) = records.add_gateway_token(KeyStatus::Paused);
        let (_, revoked) = records.add_gateway_token(KeyStatus::Revoked);
        let r = rig_with(&remote_cfg(1000.0, 1000.0, 1000.0), HTTPS_8443, records);
        let wrong_secret = format!("lgw_{id}.not-the-secret");
        let mut seen = Vec::new();
        for presented in [
            None,
            Some(unknown_token()),
            Some(wrong_secret),
            Some(paused),
            Some(revoked),
            Some("lrk_a.b".to_owned()),
            Some("garbage".into()),
        ] {
            let (status, _, body) = from_peer(&r, REMOTE_PEER, presented.as_deref(), "/api/version").await;
            seen.push((status, body));
        }
        assert!(seen.iter().all(|s| *s == (StatusCode::UNAUTHORIZED, TOKEN_REQUIRED.to_owned())), "{seen:#?}");
        let (status, body) = remote(&r, "/api/version", &[]).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body.contains("9.8.7"));
    }

    #[tokio::test]
    async fn a_route_not_on_the_remote_tier_list_is_refused_before_any_token_is_read_whatever_its_loopback_tier() {
        let r = rig();
        let before = r.records.asked.lock().unwrap().len();
        for (method, path) in [
            ("GET", "/api/platform/config"),
            ("GET", "/api/platform/config/history"),
            ("GET", "/api/projects/p1/config/history"),
            ("HEAD", "/api/version"),
            ("GET", "/api/deploy-status"),
            ("PATCH", "/api/platform/config"),
            ("POST", "/internal/shutdown"),
            ("POST", "/internal/hook"),
            ("GET", "/mcp/s1"),
            ("GET", "/nothing-registered-here"),
        ] {
            for token in [Some(r.token.as_str()), None] {
                let auth = token.map(bearer);
                let mut headers = vec![("host", BOX)];
                if let Some(a) = auth.as_deref() {
                    headers.push(("authorization", a));
                }
                let (status, _, body) = call(&r, &r.app, Door::Remote, method, path, &headers, Some(REMOTE_PEER)).await;
                assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path} {token:?}");
                if method != "HEAD" {
                    assert_eq!(body, FORBIDDEN, "{method} {path} {token:?}");
                }
            }
        }
        assert_eq!(r.records.asked.lock().unwrap().len(), before, "a Tier-0 route never reads the token's row");
        assert_eq!(
            call(&r, &r.app, Door::Bare, "GET", "/api/platform/config", &[], Some(LOOPBACK)).await.0,
            StatusCode::OK,
            "the same route is public on loopback"
        );
    }

    #[tokio::test]
    async fn a_head_never_inherits_its_gets_remote_tier() {
        let r = rig();
        for path in ["/api/version", "/api/web-bundle", "/api/sessions"] {
            assert_eq!(remote(&r, path, &[]).await.0, StatusCode::OK, "GET {path}");
            let auth = bearer(&r.token);
            let (head, _, _) =
                call(&r, &r.app, Door::Remote, "HEAD", path, &[("host", BOX), ("authorization", auth.as_str())], Some(REMOTE_PEER)).await;
            assert_eq!(head, StatusCode::FORBIDDEN, "HEAD {path}");
        }
    }

    #[tokio::test]
    async fn a_forwarded_request_refused_at_tier_zero_gets_the_proxy_header_body() {
        let r = rig();
        let auth = bearer(&r.token);
        let headers = [("host", BOX), ("x-forwarded-for", "1.2.3.4"), ("authorization", auth.as_str())];
        let (status, _, body) = call(&r, &r.app, Door::Direct, "GET", "/api/platform/config", &headers, Some(LOOPBACK)).await;
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            (status, v["code"].as_str(), v["header"].as_str()),
            (StatusCode::FORBIDDEN, Some("proxy-shaped-header"), Some("x-forwarded-for"))
        );
        let (status, _, _) = call(&r, &r.app, Door::Direct, "GET", "/api/version", &headers, Some(LOOPBACK)).await;
        assert_eq!(status, StatusCode::OK, "a forwarded request is held to the same wall, and a valid token passes it on Tier 1");
    }

    #[tokio::test]
    async fn a_tier_one_write_passes_a_remote_caller_with_a_token_and_needs_the_loopback_secret_otherwise() {
        let r = rig();
        let auth = bearer(&r.token);
        let path = "/api/sessions/s1/input";
        let (status, _, body) =
            call(&r, &r.human_write, Door::Remote, "POST", path, &[("host", BOX), ("authorization", auth.as_str())], Some(REMOTE_PEER))
                .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, _, body) = call(&r, &r.human_write, Door::Remote, "POST", path, &[("host", BOX)], Some(REMOTE_PEER)).await;
        assert_eq!((status, body.as_str()), (StatusCode::UNAUTHORIZED, TOKEN_REQUIRED));
        let (status, _, _) = call(&r, &r.human_write, Door::Bare, "POST", path, &[], Some(LOOPBACK)).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "from loopback the secret is still required");
        let (status, _, body) = call(&r, &r.human_write, Door::Bare, "POST", path, &[("authorization", "Bearer no")], Some(LOOPBACK)).await;
        assert!(status == StatusCode::UNAUTHORIZED && body.contains("loom open"), "{body}");
    }

    #[tokio::test]
    async fn a_remote_class_request_with_no_wall_is_refused_and_an_undeterminable_peer_keeps_its_old_answer() {
        let r = rig();
        let (status, _, body) = call(&r, &r.app, Door::Bare, "GET", "/api/version", &[], Some(REMOTE_PEER)).await;
        assert_eq!((status, body.as_str()), (StatusCode::FORBIDDEN, FORBIDDEN));
        let (status, _, body) = call(&r, &r.app, Door::Unwalled, "GET", "/api/version", &[], Some(LOOPBACK)).await;
        assert_eq!((status, body.as_str()), (StatusCode::FORBIDDEN, FORBIDDEN), "a loopback peer on a listener that registered no wall");
        let (status, _, body) =
            call(&r, &r.app, Door::Bare, "GET", "/api/version", &[("x-forwarded-for", "1.2.3.4")], Some(LOOPBACK)).await;
        assert!(status == StatusCode::FORBIDDEN && body.contains("proxy-shaped-header"), "{body}");
        assert_eq!(
            call(&r, &r.app, Door::Bare, "GET", "/api/version", &[], None).await.0,
            StatusCode::OK,
            "no peer at all: the pre-existing test seam"
        );
        assert_eq!(call(&r, &r.app, Door::Bare, "GET", "/api/version", &[], Some(LOOPBACK)).await.0, StatusCode::OK);
    }

    #[tokio::test]
    async fn a_remote_peer_may_present_only_a_configured_host_and_the_listeners_own_full_origin() {
        let cfg = RemoteAccessConfig {
            allowed_hosts: Some(vec!["alt.example.com".into(), "2001:db8::1".into()]),
            ..remote_cfg(1000.0, 1000.0, 1000.0)
        };
        let r = rig_with(&cfg, HTTPS_8443, Records::default());
        for host in ["box.example.com:8443", "BOX.example.com", "alt.example.com:1", "[2001:db8:0:0:0:0:0:1]:8443", "127.0.0.1:4317"] {
            assert_eq!(remote(&r, "/api/version", &[("host", host)]).await.0, StatusCode::OK, "Host {host}");
        }
        for host in ["evil.example.com", "0.0.0.0:8443", "box.example.com.evil.com", "user@evil.com", "10.0.0.5"] {
            let (status, body) = remote(&r, "/api/version", &[("host", host)]).await;
            assert_eq!((status, body.as_str()), (StatusCode::FORBIDDEN, r#"{"error":"host header not allowed"}"#), "Host {host}");
        }
        for origin in
            ["https://box.example.com:8443", "https://BOX.example.com:8443", "https://alt.example.com:8443", "https://[2001:db8::1]:8443"]
        {
            assert_eq!(remote(&r, "/api/version", &[("origin", origin)]).await.0, StatusCode::OK, "Origin {origin}");
        }
        for origin in [
            "http://box.example.com:8443",
            "https://box.example.com:9443",
            "https://box.example.com",
            "http://127.0.0.1:5317",
            "http://localhost:5317",
            "null",
            "https://evil.example.com:8443",
        ] {
            let (status, body) = remote(&r, "/api/version", &[("origin", origin)]).await;
            assert_eq!((status, body.as_str()), (StatusCode::FORBIDDEN, r#"{"error":"cross-origin request refused"}"#), "Origin {origin}");
        }
        let (status, body) = remote(&r, "/api/version", &[("sec-fetch-site", "cross-site")]).await;
        assert_eq!((status, body.as_str()), (StatusCode::FORBIDDEN, r#"{"error":"cross-origin request refused"}"#));
        let (status, _, body) = call(
            &r,
            &r.app,
            Door::Direct,
            "GET",
            "/api/version",
            &[("origin", "https://box.example.com:8443"), ("host", "127.0.0.1:4317")],
            Some(LOOPBACK),
        )
        .await;
        assert_eq!(
            (status, body.as_str()),
            (StatusCode::FORBIDDEN, r#"{"error":"cross-origin request refused"}"#),
            "a loopback-class caller keeps the loopback-only Origin rule even with a wall registered"
        );
    }

    #[tokio::test]
    async fn a_listener_marked_request_with_no_peer_and_no_wall_fails_closed() {
        let r = rig();
        let (status, _, body) = call(&r, &r.app, Door::Unwalled, "GET", "/api/version", &[], None).await;
        assert_eq!((status, body.as_str()), (StatusCode::FORBIDDEN, FORBIDDEN));
    }

    #[tokio::test]
    async fn with_the_trust_tier_wall_off_every_remote_class_request_is_refused_even_through_a_wall_and_with_a_valid_token() {
        let r = rig_with(&RemoteAccessConfig::default(), None, Records::default());
        let auth = bearer(&r.token);
        let forwarded = [("host", BOX), ("x-forwarded-for", "1.2.3.4"), ("authorization", auth.as_str())];
        let (status, _, body) = call(&r, &r.app, Door::Direct, "GET", "/api/version", &forwarded, Some(LOOPBACK)).await;
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!((status, v["code"].as_str()), (StatusCode::FORBIDDEN, Some("proxy-shaped-header")), "{body}");
        for door in [Door::Remote, Door::Direct] {
            let headers = [("host", BOX), ("authorization", auth.as_str())];
            let (status, _, body) = call(&r, &r.app, door, "GET", "/api/version", &headers, Some(REMOTE_PEER)).await;
            assert_eq!((status, body.as_str()), (StatusCode::FORBIDDEN, FORBIDDEN));
        }
        assert_eq!(r.records.asked.lock().unwrap().len(), 0, "the token's row is never read");
        let (status, _, _) = call(&r, &r.app, Door::Direct, "GET", "/api/version", &[], Some(LOOPBACK)).await;
        assert_eq!(status, StatusCode::OK, "loopback is untouched");
    }

    #[tokio::test]
    async fn a_valid_bearer_never_rescues_an_undeterminable_peer_on_a_human_route() {
        let r = rig();
        let auth = bearer(&r.token);
        let (status, _, body) = call(
            &r,
            &r.human_write,
            Door::Remote,
            "POST",
            "/api/sessions/s1/input",
            &[("host", BOX), ("authorization", auth.as_str())],
            None,
        )
        .await;
        assert_eq!((status, body.as_str()), (StatusCode::UNAUTHORIZED, r#"{"error":"unauthorized — peer address undeterminable"}"#));
    }

    #[tokio::test]
    async fn forwarded_requests_share_one_failure_bucket_whatever_their_peer_address() {
        let r = rig_with(&remote_cfg(1000.0, 1000.0, 2.0), HTTPS_8443, Records::default());
        let attempt = |peer: String| {
            let r = &r;
            async move {
                let auth = bearer(&unknown_token());
                let headers = [("host", BOX), ("x-forwarded-for", "1.2.3.4"), ("authorization", auth.as_str())];
                call(r, &r.app, Door::Direct, "GET", "/api/version", &headers, Some(peer.as_str())).await
            }
        };
        // the shared bucket holds 30 failures; keyed by address, two alternating peers would each hit the 2-attempt cap long before
        for i in 0..30 {
            let peer = if i % 2 == 0 { "127.0.0.1" } else { "[::1]" };
            assert_eq!(attempt(format!("{peer}:{}", 40_000 + i)).await.0, StatusCode::UNAUTHORIZED, "failure {i}");
        }
        let (status, _, body) = attempt("127.0.0.1:50000".into()).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(body, r#"{"error":"too many failed attempts — try again shortly","code":"gateway-token-required"}"#);
    }

    #[tokio::test]
    async fn an_empty_query_token_is_no_credential_and_counts_no_failure() {
        let r = rig_with(&remote_cfg(1000.0, 1000.0, 2.0), HTTPS_8443, Records::default());
        let peer = "198.51.100.7:1";
        for _ in 0..5 {
            let (status, _, _) = call(&r, &r.app, Door::Remote, "GET", "/ws/fleet?token=", &[("host", BOX)], Some(peer)).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
        for _ in 0..2 {
            assert_eq!(
                from_peer(&r, peer, Some(&unknown_token()), "/api/version").await.0,
                StatusCode::UNAUTHORIZED,
                "no failure was spent"
            );
        }
        assert_eq!(from_peer(&r, peer, Some(&unknown_token()), "/api/version").await.0, StatusCode::TOO_MANY_REQUESTS);
    }

    #[tokio::test]
    async fn without_a_bound_endpoint_no_remote_origin_matches_and_a_wildcard_bind_never_admits_its_own_literal() {
        let none = rig_with(&remote_cfg(1000.0, 1000.0, 1000.0), None, Records::default());
        assert_eq!(remote(&none, "/api/version", &[]).await.0, StatusCode::OK, "an absent Origin is still fine");
        assert_eq!(remote(&none, "/api/version", &[("origin", "https://box.example.com:8443")]).await.0, StatusCode::FORBIDDEN);
        let wild = RemoteAccessConfig {
            bind_host: "0.0.0.0".into(),
            allowed_hosts: Some(vec!["a.example.com".into()]),
            ..remote_cfg(1000.0, 1000.0, 1000.0)
        };
        let r = rig_with(&wild, HTTPS_8443, Records::default());
        assert_eq!(remote(&r, "/api/version", &[("host", "a.example.com")]).await.0, StatusCode::OK);
        assert_eq!(remote(&r, "/api/version", &[("host", "0.0.0.0:8443")]).await.0, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn the_proxy_listener_checks_its_own_host_and_origin_and_refuses_funnel_and_tier_zero() {
        let r = rig_with(&proxy_cfg(), None, Records::default());
        let auth = bearer(&r.token);
        let get = |path: &str, headers: &[(&str, &str)]| {
            let mut owned = vec![("authorization".to_owned(), auth.clone())];
            owned.extend(headers.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())));
            let (r, path) = (&r, path.to_owned());
            async move {
                let all: Vec<(&str, &str)> = owned.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
                let (status, _, body) = call(r, &r.app, Door::Proxy, "GET", &path, &all, Some(LOOPBACK)).await;
                (status, body)
            }
        };
        let host = ("host", "box.ts.net");
        assert_eq!(get("/api/version", &[host]).await.0, StatusCode::OK);
        assert_eq!(get("/api/version", &[("host", "box.ts.net:443"), ("origin", "https://box.ts.net")]).await.0, StatusCode::OK);
        let refused: [(&[(&str, &str)], &str); 7] = [
            (&[host, ("tailscale-funnel-request", "?1")], "funnel requests refused"),
            (&[("host", "evil.example.com")], "host header not allowed"),
            (&[("host", "127.0.0.1:4317")], "host header not allowed"),
            (&[("host", "box.ts.net.")], "host header not allowed"),
            (&[host, ("origin", "https://evil.example.com")], "cross-origin request refused"),
            (&[host, ("origin", "http://127.0.0.1:5317")], "cross-origin request refused"),
            (&[host, ("origin", "null")], "cross-origin request refused"),
        ];
        for (headers, message) in refused {
            let (status, body) = get("/api/version", headers).await;
            assert_eq!((status, body), (StatusCode::FORBIDDEN, format!(r#"{{"error":"{message}"}}"#)), "{headers:?}");
        }
        let (status, body) = get("/api/platform/config", &[host]).await;
        assert_eq!((status, body.as_str()), (StatusCode::FORBIDDEN, FORBIDDEN), "the proxy class is held to the same Tier-1 list");
    }

    #[tokio::test]
    async fn the_proxy_class_shares_one_failure_bucket_so_no_address_is_keyed_and_a_valid_token_is_never_throttled() {
        let r = rig_with(&proxy_cfg(), None, Records::default());
        let proxied = |token: Option<String>, peer: String| {
            let r = &r;
            async move {
                let auth = token.as_deref().map(bearer);
                let mut headers = vec![("host", "box.ts.net")];
                if let Some(a) = auth.as_deref() {
                    headers.push(("authorization", a));
                }
                call(r, &r.app, Door::Proxy, "GET", "/api/version", &headers, Some(peer.as_str())).await
            }
        };
        for i in 0..30 {
            let (status, _, _) = proxied(Some(unknown_token()), format!("127.0.0.1:{}", 40_000 + i)).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "failure {i}");
        }
        let (status, headers, body) = proxied(Some(unknown_token()), "127.0.0.1:50000".into()).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(body, r#"{"error":"too many failed attempts — try again shortly","code":"gateway-token-required"}"#);
        assert_eq!(retry_after(&headers), Some("60"));
        assert_eq!(
            proxied(Some(r.token.clone()), "127.0.0.1:50001".into()).await.0,
            StatusCode::OK,
            "a valid token never meets the failure bucket"
        );
    }

    #[tokio::test]
    async fn a_token_past_its_per_minute_cap_gets_a_429_with_the_seconds_to_wait_while_others_and_loopback_are_untouched() {
        let r = rig_with(&remote_cfg(1000.0, 5.0, 1000.0), HTTPS_8443, Records::default());
        let mut burst = Vec::new();
        for _ in 0..8 {
            burst.push(remote(&r, "/api/version", &[]).await.0.as_u16());
        }
        assert_eq!(burst, [200, 200, 200, 200, 200, 429, 429, 429]);
        let (status, headers, body) = from_peer(&r, REMOTE_PEER, Some(&r.token), "/api/version").await;
        assert_eq!(
            (status, body.as_str(), retry_after(&headers)),
            (StatusCode::TOO_MANY_REQUESTS, r#"{"error":"rate limit exceeded"}"#, Some("60"))
        );
        assert_eq!(call(&r, &r.app, Door::Bare, "GET", "/api/version", &[], Some(LOOPBACK)).await.0, StatusCode::OK, "loopback is exempt");
        let (status, _, _) = from_peer(&r, REMOTE_PEER, Some(&r.token), "/ws/fleet").await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "a websocket upgrade on the exhausted token is refused the same way");
        r.clock.set(59_999);
        let (status, headers, _) = from_peer(&r, REMOTE_PEER, Some(&r.token), "/api/version").await;
        assert_eq!((status, retry_after(&headers)), (StatusCode::TOO_MANY_REQUESTS, Some("1")), "one millisecond before the window slides");
        r.clock.set(60_000);
        assert_eq!(remote(&r, "/api/version", &[]).await.0, StatusCode::OK, "the window has slid");
    }

    #[tokio::test]
    async fn a_second_token_of_the_same_wall_has_its_own_budget() {
        let mut records = Records::default();
        let (_, second) = records.add_gateway_token(KeyStatus::Active);
        let r = rig_with(&remote_cfg(1000.0, 2.0, 1000.0), HTTPS_8443, records);
        for _ in 0..2 {
            assert_eq!(from_peer(&r, REMOTE_PEER, Some(&r.token), "/api/version").await.0, StatusCode::OK);
        }
        assert_eq!(from_peer(&r, REMOTE_PEER, Some(&r.token), "/api/version").await.0, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(from_peer(&r, REMOTE_PEER, Some(&second), "/api/version").await.0, StatusCode::OK);
    }

    #[tokio::test]
    async fn a_verified_request_never_spends_the_ip_pre_auth_cap() {
        let r = rig_with(&remote_cfg(2.0, 1000.0, 100.0), HTTPS_8443, Records::default());
        let peer = "198.51.100.5:1";
        for _ in 0..6 {
            assert_eq!(from_peer(&r, peer, Some(&r.token), "/api/version").await.0, StatusCode::OK);
        }
        for _ in 0..2 {
            assert_eq!(
                from_peer(&r, peer, Some(&unknown_token()), "/api/version").await.0,
                StatusCode::UNAUTHORIZED,
                "the owner's six requests left the guesser's two"
            );
        }
        assert_eq!(from_peer(&r, peer, Some(&unknown_token()), "/api/version").await.0, StatusCode::TOO_MANY_REQUESTS);
    }

    #[tokio::test]
    async fn only_a_presented_credential_that_fails_is_throttled_never_a_valid_one_and_a_success_resets_nothing() {
        let r = rig_with(&remote_cfg(3.0, 1000.0, 2.0), HTTPS_8443, Records::default());
        let peer = "198.51.100.1:1";
        for _ in 0..2 {
            assert_eq!(from_peer(&r, peer, Some(&unknown_token()), "/api/version").await.0, StatusCode::UNAUTHORIZED);
        }
        let (status, headers, body) = from_peer(&r, peer, Some(&unknown_token()), "/api/version").await;
        assert_eq!((status, retry_after(&headers)), (StatusCode::TOO_MANY_REQUESTS, Some("600")));
        assert_eq!(body, r#"{"error":"too many failed attempts — try again later","code":"gateway-token-required"}"#);
        for _ in 0..10 {
            assert_eq!(
                from_peer(&r, peer, Some(&r.token), "/api/version").await.0,
                StatusCode::OK,
                "the owner behind the same address is never locked out"
            );
        }
        let (status, headers, body) = from_peer(&r, peer, Some(&unknown_token()), "/api/version").await;
        assert_eq!(
            (status, body.as_str(), retry_after(&headers)),
            (StatusCode::TOO_MANY_REQUESTS, r#"{"error":"rate limit exceeded"}"#, Some("60")),
            "the pre-auth cap"
        );
    }

    #[tokio::test]
    async fn an_absent_token_is_not_a_failure_a_success_does_not_reset_the_count_and_a_lone_bearer_subprotocol_is_one() {
        let r = rig_with(&remote_cfg(1000.0, 1000.0, 2.0), HTTPS_8443, Records::default());
        let absent = "198.51.100.2:1";
        for _ in 0..5 {
            assert_eq!(from_peer(&r, absent, None, "/api/version").await.0, StatusCode::UNAUTHORIZED);
        }
        for _ in 0..2 {
            assert_eq!(
                from_peer(&r, absent, Some(&unknown_token()), "/api/version").await.0,
                StatusCode::UNAUTHORIZED,
                "five absent tokens used none of the two failures"
            );
        }
        assert_eq!(from_peer(&r, absent, Some(&unknown_token()), "/api/version").await.0, StatusCode::TOO_MANY_REQUESTS);
        let mixed = "198.51.100.3:1";
        assert_eq!(from_peer(&r, mixed, Some(&unknown_token()), "/api/version").await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(from_peer(&r, mixed, Some(&r.token), "/api/version").await.0, StatusCode::OK);
        assert_eq!(from_peer(&r, mixed, Some(&unknown_token()), "/api/version").await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(
            from_peer(&r, mixed, Some(&unknown_token()), "/api/version").await.0,
            StatusCode::TOO_MANY_REQUESTS,
            "the success in between reset nothing"
        );
        let ws = "198.51.100.4:1";
        let lone = [("host", BOX), ("sec-websocket-protocol", "loom.bearer.x")];
        for _ in 0..2 {
            assert_eq!(call(&r, &r.app, Door::Remote, "GET", "/ws/fleet", &lone, Some(ws)).await.0, StatusCode::UNAUTHORIZED);
        }
        assert_eq!(
            call(&r, &r.app, Door::Remote, "GET", "/ws/fleet", &lone, Some(ws)).await.0,
            StatusCode::TOO_MANY_REQUESTS,
            "a rejected offer is a presented credential"
        );
    }

    #[tokio::test]
    async fn an_ipv6_peer_is_throttled_by_its_64_and_a_neighbouring_64_is_not() {
        let r = rig_with(&remote_cfg(1000.0, 1000.0, 2.0), HTTPS_8443, Records::default());
        for peer in ["[2001:db8:1:2::1]:1", "[2001:db8:1:2::2]:1"] {
            assert_eq!(from_peer(&r, peer, Some(&unknown_token()), "/api/version").await.0, StatusCode::UNAUTHORIZED, "{peer}");
        }
        assert_eq!(
            from_peer(&r, "[2001:db8:1:2:ffff::3]:1", Some(&unknown_token()), "/api/version").await.0,
            StatusCode::TOO_MANY_REQUESTS
        );
        assert_eq!(from_peer(&r, "[2001:db8:1:3::1]:1", Some(&unknown_token()), "/api/version").await.0, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn a_websocket_token_rides_the_subprotocol_or_the_query_and_the_bearer_header_wins_when_present() {
        let r = rig();
        let t = r.token.clone();
        // a plain GET of the websocket route that gets past the wall is the plugin's empty 404; refused by the wall it is a 401
        let ws = |headers: &[(&str, &str)], query: &str| {
            let (r, path) = (&r, format!("/ws/fleet{query}"));
            let mut owned = vec![("host".to_owned(), BOX.to_owned())];
            owned.extend(headers.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())));
            async move {
                let all: Vec<(&str, &str)> = owned.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
                let (status, _, body) = call(r, &r.app, Door::Remote, "GET", &path, &all, Some(REMOTE_PEER)).await;
                (status, body)
            }
        };
        let reached = (StatusCode::NOT_FOUND, String::new());
        let both = format!("loom.v1, loom.bearer.{t}");
        let reversed = format!("loom.bearer.{t},loom.v1");
        let lone = format!("loom.bearer.{t}");
        assert_eq!(ws(&[("sec-websocket-protocol", both.as_str())], "").await, reached);
        assert_eq!(ws(&[("sec-websocket-protocol", reversed.as_str())], "").await, reached, "order does not matter");
        assert_eq!(ws(&[], &format!("?token={t}")).await, reached);
        assert_eq!(ws(&[("authorization", bearer(&t).as_str())], "").await, reached);
        let refused = ws(&[("sec-websocket-protocol", lone.as_str())], &format!("?token={t}")).await;
        assert_eq!(refused.0, StatusCode::UNAUTHORIZED, "a lone bearer entry is refused and never falls back to ?token=");
        assert_eq!(ws(&[], &format!("?token={t}&token={t}")).await.0, StatusCode::UNAUTHORIZED, "a repeated key is no token");
        assert_eq!(ws(&[], "?token=").await.0, StatusCode::UNAUTHORIZED);
        let bad_header = ws(&[("authorization", "Bearer lgw_x.y"), ("sec-websocket-protocol", both.as_str())], "").await;
        assert_eq!(bad_header.0, StatusCode::UNAUTHORIZED, "a presented header is not second-guessed by the subprotocol");
        let (status, body) = remote(&r, &format!("/api/version?token={t}"), &[("authorization", "Basic x")]).await;
        assert_eq!((status, body.as_str()), (StatusCode::UNAUTHORIZED, TOKEN_REQUIRED), "?token= is for the three websocket routes only");
    }

    #[tokio::test]
    async fn a_store_error_is_a_500_that_counts_as_no_failure_and_a_missing_token_never_reads_the_store() {
        let r = rig_with(&remote_cfg(1000.0, 1000.0, 2.0), HTTPS_8443, Records::default());
        r.records.fail.store(true, std::sync::atomic::Ordering::SeqCst);
        for _ in 0..3 {
            let (status, _, body) = from_peer(&r, REMOTE_PEER, Some(&r.token), "/api/version").await;
            assert_eq!((status, body.as_str()), (StatusCode::INTERNAL_SERVER_ERROR, r#"{"error":"internal error"}"#));
        }
        let asked = r.records.asked.lock().unwrap().len();
        assert_eq!(from_peer(&r, REMOTE_PEER, None, "/api/version").await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(
            from_peer(&r, REMOTE_PEER, Some("garbage"), "/api/version").await.0,
            StatusCode::UNAUTHORIZED,
            "malformed: no read, so a 401 even though the store is down"
        );
        assert_eq!(r.records.asked.lock().unwrap().len(), asked);
        r.records.fail.store(false, std::sync::atomic::Ordering::SeqCst);
        let (status, _, _) = from_peer(&r, REMOTE_PEER, Some(&unknown_token()), "/api/version").await;
        assert_eq!(
            status,
            StatusCode::UNAUTHORIZED,
            "'garbage' was failure one of two; the three 500s counted none, or this would already be the 429"
        );
        assert_eq!(from_peer(&r, REMOTE_PEER, Some(&unknown_token()), "/api/version").await.0, StatusCode::TOO_MANY_REQUESTS);
    }
}
