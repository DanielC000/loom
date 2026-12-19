//! The request guards each trust tier and the whole app apply before a handler runs. Each denies by default.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, MatchedPath, Path, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::enums::SessionRole;
use loom_mcp::McpCaller;
use serde_json::json;

use crate::error::ApiError;
use crate::remote_guard::{live_wall, WallPassed};
use crate::trust::{is_loopback_peer, proxy_shaped_header, request_class, ListenerMark, RequestClass, Via};
use crate::AppState;

pub(crate) fn refuse(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": message }))).into_response()
}

/// The request's class: the listener it came in on, else its peer, else a proxy-shaped header (`trust::request_class`).
pub(crate) fn class_of(req: &Request) -> RequestClass {
    let peer = req.extensions().get::<ConnectInfo<SocketAddr>>().map(|c| c.0);
    request_class(peer, req.extensions().get::<ListenerMark>().copied(), req.headers())
}

/// The 403 a request treated as remote only because of a proxy-shaped header gets where it is refused. The body names the header, never its value.
pub(crate) fn forwarded_refusal(headers: &HeaderMap) -> Response {
    let name = proxy_shaped_header(headers).unwrap_or_else(|| "unknown".to_owned());
    let body = json!({ "error": "forbidden", "code": "proxy-shaped-header", "header": name, "hint": FORWARDED_HINT });
    (StatusCode::FORBIDDEN, Json(body)).into_response()
}

const FORWARDED_HINT: &str = "This request reached the daemon's own port carrying a proxy-shaped header, so it is treated as remote, not local. \
If a reverse proxy is in front of Loom, point it at remoteAccess.proxyPort. If a local HTTP proxy (HTTP_PROXY/HTTPS_PROXY: Fiddler, Charles, \
mitmproxy, a corporate agent) is relaying a local client, exclude 127.0.0.1 and localhost via NO_PROXY.";

/// Lets a log line through at most once per window per header family, so a client that loops on a refused request cannot grow the shared log.
/// The map holds one entry per family (five), whatever names a hostile client rotates through.
pub struct LogGate {
    window: Duration,
    last: Mutex<HashMap<&'static str, Instant>>,
}

impl LogGate {
    pub fn new(window: Duration) -> Self {
        Self { window, last: Mutex::new(HashMap::new()) }
    }

    fn family(header: &str) -> &'static str {
        match header {
            "forwarded" => "forwarded",
            "via" => "via",
            "x-real-ip" => "x-real-ip",
            h if h.starts_with("tailscale-") => "tailscale-*",
            _ => "x-forwarded-*",
        }
    }

    pub fn allow(&self, header: &str, now: Instant) -> bool {
        self.allow_key(Self::family(header), now)
    }

    /// `allow` for a caller that names its own log line instead of a header family.
    pub fn allow_key(&self, family: &'static str, now: Instant) -> bool {
        let mut last = self.last.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if last.get(family).is_some_and(|prev| now.saturating_duration_since(*prev) < self.window) {
            return false;
        }
        last.insert(family, now);
        true
    }
}

static FORWARDED_LOG: LazyLock<LogGate> = LazyLock::new(|| LogGate::new(Duration::from_secs(60)));

/// The hostname of a URL authority the way the reference's WHATWG parse reports it: no userinfo, no port, lower-cased, an IPv6 literal
/// kept bracketed and a shorthand IPv4 address (`127.1`, `2130706433`) normalised. `None` when the authority does not parse.
fn authority_hostname(authority: &str) -> Option<String> {
    let authority = authority.split(['/', '\\', '?', '#']).next().unwrap_or_default();
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let (host, port) = match host_port.strip_prefix('[') {
        Some(rest) => {
            let (inside, after) = rest.split_once(']')?;
            (format!("[{inside}]"), after.strip_prefix(':').unwrap_or(after))
        }
        None => match host_port.split_once(':') {
            Some((h, p)) => (h.to_owned(), p),
            None => (host_port.to_owned(), ""),
        },
    };
    if !(port.is_empty() || (port.bytes().all(|b| b.is_ascii_digit()) && port.parse::<u32>().is_ok_and(|p| p <= 65535))) || host.is_empty()
    {
        return None;
    }
    let host = host.to_ascii_lowercase();
    if host.starts_with('[') {
        return Some(host);
    }
    normalise_ipv4(&host).unwrap_or(Some(host))
}

/// `Some(Some(addr))` for a numeric IPv4 host, `Some(None)` for a numeric host that is out of range (the URL does not parse),
/// `None` when the host is a name.
fn normalise_ipv4(host: &str) -> Option<Option<String>> {
    let parts: Vec<&str> = host.strip_suffix('.').unwrap_or(host).split('.').collect();
    if parts.len() > 4 || !parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())) {
        return None;
    }
    // WHATWG reads a leading zero as octal. Those spellings are refused outright rather than converted, which refuses more than the reference
    // does for the ones that spell loopback (`0177.0.0.1`, `127.0.0.01`) and the same as it does for the rest (`0127.0.0.1` is 87.0.0.1).
    if parts.iter().any(|p| p.len() > 1 && p.starts_with('0')) {
        return Some(None);
    }
    let nums: Option<Vec<u64>> = parts.iter().map(|p| p.parse().ok()).collect();
    let Some(nums) = nums else { return Some(None) };
    let (last, head) = nums.split_last()?;
    if head.iter().any(|n| *n > 255) || *last >= 256u64.pow(u32::try_from(5 - nums.len()).unwrap_or(1)) {
        return Some(None);
    }
    let addr = head.iter().fold(0u64, |acc, n| (acc << 8) | n) << (8 * (5 - nums.len())) | last;
    Some(Some(format!("{}.{}.{}.{}", addr >> 24 & 255, addr >> 16 & 255, addr >> 8 & 255, addr & 255)))
}

fn is_loopback_name(hostname: Option<&str>) -> bool {
    matches!(hostname, Some("127.0.0.1" | "localhost"))
}

/// The hostname of an `Origin` value, which must be `scheme://authority` to parse at all.
fn origin_hostname(origin: &str) -> Option<String> {
    let (scheme, rest) = origin.split_once("://")?;
    // a `file:` URL has an empty hostname whatever follows `//`
    if scheme.eq_ignore_ascii_case("file") {
        return None;
    }
    let mut chars = scheme.chars();
    let scheme_ok = chars.next().is_some_and(|c| c.is_ascii_alphabetic()) && chars.all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c));
    scheme_ok.then(|| authority_hostname(rest)).flatten()
}

/// The checks every request passes first, in the reference's order: the class (a remote-class request with no wall registered is refused, and a
/// proxy-shaped header on a loopback peer makes it remote), then for the trusted-proxy listener its own Host and Origin rules, else a present
/// `Origin`, a cross-site fetch with no `Origin` on an `/api/*` route, then `Host`. The remote wall, when registered, only widens WHICH hosts and
/// origins a remote peer may present; it never relaxes a check.
pub async fn request_guard(req: Request, next: Next) -> Response {
    let headers = req.headers();
    let wall = live_wall(&req);
    let class = class_of(&req);
    if let RequestClass::Remote(via) = class {
        if via == Via::Forwarded {
            if let Some(name) = proxy_shaped_header(headers) {
                if FORWARDED_LOG.allow(&name, Instant::now()) {
                    tracing::warn!(header = %name, "a request carrying a proxy-shaped header is treated as remote (values are never logged; logged at most once a minute per header family)");
                }
            }
        }
        // An undeterminable peer with no wall keeps its pre-existing answer from the route's own guard (a test seam, and a 401 on a human route).
        let undeterminable = via == Via::Peer && req.extensions().get::<ConnectInfo<SocketAddr>>().is_none();
        match &wall {
            None if !undeterminable => {
                return if via == Via::Forwarded { forwarded_refusal(headers) } else { refuse(StatusCode::FORBIDDEN, "forbidden") };
            }
            Some(wall) if via == Via::Proxy => {
                return match wall.check_proxy_headers(headers) {
                    Some(refusal) => refusal,
                    None => next.run(req).await,
                };
            }
            _ => {}
        }
    }
    let remote_wall = wall.as_deref().filter(|_| class != RequestClass::Loopback);
    let origin = headers.get(header::ORIGIN).map(|o| o.to_str().unwrap_or("\u{0}")).filter(|o| !o.is_empty());
    let origin_ok =
        |o: &str| remote_wall.and_then(|w| w.origin_allowed(o)).unwrap_or_else(|| is_loopback_name(origin_hostname(o).as_deref()));
    if origin.is_some_and(|o| !origin_ok(o)) {
        return refuse(StatusCode::FORBIDDEN, "cross-origin request refused");
    }
    let on_api_route = req.extensions().get::<MatchedPath>().is_some_and(|m| m.as_str().starts_with("/api/"));
    if origin.is_none() && on_api_route && headers.get("sec-fetch-site").is_some_and(|v| v == "cross-site") {
        return refuse(StatusCode::FORBIDDEN, "cross-origin request refused");
    }
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok()).filter(|h| !h.is_empty());
    let host_ok =
        is_loopback_name(host.and_then(authority_hostname).as_deref()) || host.zip(wall.as_deref()).is_some_and(|(h, w)| w.host_allowed(h));
    if !host_ok {
        return refuse(StatusCode::FORBIDDEN, "host header not allowed");
    }
    next.run(req).await
}

/// The reference answers a missing method with its plain 404, and axum's method router adds `Allow` after every inner layer has run, so this
/// must wrap the whole router.
pub async fn strip_allow_from_not_found(req: Request, next: Next) -> Response {
    let mut response = next.run(req).await;
    if response.status() == StatusCode::NOT_FOUND {
        response.headers_mut().remove(header::ALLOW);
    }
    response
}

/// The reference sends JSON as `application/json; charset=utf-8`; axum omits the charset. The MCP endpoint's own content types are left alone.
pub async fn json_charset(req: Request, next: Next) -> Response {
    let mcp = req.uri().path().starts_with("/mcp");
    let mut response = next.run(req).await;
    if !mcp && response.headers().get(header::CONTENT_TYPE).is_some_and(|v| v == "application/json") {
        response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
    }
    response
}

/// Why a human-tier request is refused before its credential is read, or `None` to go on. An undeterminable peer is refused outright: no
/// credential can vouch for a caller whose address is unknown, so the body does not point at `loom open`.
fn peer_refusal(peer: Option<SocketAddr>) -> Option<Response> {
    match peer {
        None => Some(refuse(StatusCode::UNAUTHORIZED, "unauthorized — peer address undeterminable")),
        Some(peer) if !is_loopback_peer(peer) => Some((StatusCode::FORBIDDEN, "forbidden").into_response()),
        Some(_) => None,
    }
}

/// Loopback peer, and the loopback secret as a bearer token. A remote caller the wall has already authenticated with a gateway token on a route
/// the remote tier list admits needs no loopback secret (the reference's guard stands down for a non-loopback class, server.ts 895); the wall refuses
/// every other remote request before it gets here.
pub async fn human(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let peer = req.extensions().get::<ConnectInfo<SocketAddr>>().map(|c| c.0);
    let passed = req.extensions().get::<WallPassed>().is_some();
    // No bearer rescues an undeterminable peer, the wall's own included (the reference refuses it before it looks at the class).
    if peer.is_none() || !passed {
        if let Some(refusal) = peer_refusal(peer) {
            return refusal;
        }
    }
    if passed {
        return next.run(req).await;
    }
    let presented = req.headers().get(header::AUTHORIZATION).and_then(|v| v.to_str().ok());
    match loom_mcp::bearer_token(presented) {
        Some(token) if state.secret.matches(token) => next.run(req).await,
        _ => refuse(StatusCode::UNAUTHORIZED, "unauthorized — see `loom open` for how to obtain the local access credential"),
    }
}

/// Whether the route this request matched is the orchestration router's (`/mcp-orch/{session_id}`).
fn is_orchestration_route(req: &Request) -> bool {
    req.extensions()
        .get::<MatchedPath>()
        .is_some_and(|path| path.as_str().trim_start_matches('/').split('/').next() == Some(loom_mcp::MCP_ROUTER))
}

/// The session's own bearer token on a session that mounts the task tools; the caller is attached for the handler. An authorized request to the
/// orchestration router is noted as that session's first contact (TS `markMcpSeen`) before the role gate runs, never for a refused one.
pub async fn mcp_session(State(state): State<AppState>, Path(session_id): Path<String>, mut req: Request, next: Next) -> Response {
    let presented = req.headers().get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).map(str::to_owned);
    match loom_mcp::authorize(&state.store, state.tokens.as_ref(), state.liveness.as_ref(), &session_id, presented.as_deref()).await {
        Ok(caller) => {
            if is_orchestration_route(&req) {
                state.mcp_seen.note_mcp_request(caller.session_id(), loom_mcp::MCP_ROUTER);
            }
            req.extensions_mut().insert(caller);
            next.run(req).await
        }
        Err(denied) => {
            tracing::warn!(%session_id, "mcp request refused");
            ApiError::from_error(&denied).into_response()
        }
    }
}

/// The roles an MCP mount serves, and the name its refusal uses (`no <label> surface for this session`).
#[derive(Clone)]
pub(crate) struct RoleGate {
    pub roles: Vec<SessionRole>,
    pub label: &'static str,
}

/// Runs after `mcp_session` has checked the token and attached the caller, and before the MCP transport is reached: a session of any other role gets
/// the reference's 404 on every method, and never gets as far as `initialize`. It reads the caller, never the body or the URL.
pub(crate) async fn only_role(State(gate): State<RoleGate>, req: Request, next: Next) -> Response {
    if req.extensions().get::<McpCaller>().and_then(McpCaller::role).is_some_and(|role| gate.roles.contains(role)) {
        next.run(req).await
    } else {
        refuse(StatusCode::NOT_FOUND, &format!("no {} surface for this session", gate.label))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn host_ok(h: &str) -> bool {
        is_loopback_name(authority_hostname(h).as_deref())
    }

    fn origin_ok(o: &str) -> bool {
        is_loopback_name(origin_hostname(o).as_deref())
    }

    #[test]
    fn a_host_is_loopback_only_when_its_parsed_hostname_is() {
        for ok in ["127.0.0.1:4317", "localhost", "LOCALHOST:80", "127.1", "2130706433", "127.0.0.1."] {
            assert!(host_ok(ok), "{ok}");
        }
        for bad in [
            "evil.com",
            "127.0.0.1.evil.com",
            "localhost.evil.com:80",
            "127.0.0.2",
            "",
            "user@evil.com",
            "localhost@evil.com",
            "[::1]:80",
            "localhost:99999",
            "localhost:x",
            "256.1.1.1",
        ] {
            assert!(!host_ok(bad), "{bad}");
        }
    }

    #[test]
    fn an_origin_must_parse_as_scheme_slash_slash_authority() {
        for ok in ["http://localhost:5317", "http://127.0.0.1:5317/path", "HTTP://LocalHost", "http://user@localhost"] {
            assert!(origin_ok(ok), "{ok}");
        }
        for bad in [
            "https://evil.com",
            "null",
            "localhost",
            "http://evil.com#@localhost",
            "http://localhost@evil.com",
            "://localhost",
            "1http://localhost",
            "http://[::1]:80",
        ] {
            assert!(!origin_ok(bad), "{bad}");
        }
    }

    #[test]
    fn leading_zero_and_file_spellings_are_refused() {
        // `0127.0.0.1` is 87.0.0.1 to the reference, which refuses it; the octal spellings of loopback (`0177.0.0.1`, `127.0.0.01`) are
        // accepted there and refused here, on purpose
        for bad in ["0127.0.0.1", "0177.0.0.1", "127.0.0.01", "00.0.0.1"] {
            assert!(!host_ok(bad), "{bad}");
        }
        assert!(host_ok("127.0.0.1:80") && host_ok("127.0.0.1"), "plain loopback stays accepted");
        for bad in ["http://0127.0.0.1", "http://127.0.0.01:5317", "file://localhost", "FILE://localhost/etc", "file:///etc/passwd"] {
            assert!(!origin_ok(bad), "{bad}");
        }
        assert!(origin_ok("http://127.0.0.1:5317"));
    }

    #[test]
    fn a_log_line_passes_once_per_header_family_per_window() {
        let gate = LogGate::new(Duration::from_secs(60));
        let t0 = Instant::now();
        assert!(gate.allow("x-forwarded-for", t0));
        assert!(!gate.allow("x-forwarded-for", t0 + Duration::from_secs(1)), "the same header repeats within the window");
        assert!(!gate.allow("x-forwarded-host", t0 + Duration::from_secs(2)), "another x-forwarded-* header is the same family");
        assert!(gate.allow("via", t0 + Duration::from_secs(3)), "a different family is logged at once");
        assert!(gate.allow("tailscale-user-login", t0 + Duration::from_secs(3)));
        assert!(!gate.allow("tailscale-funnel-request", t0 + Duration::from_secs(4)));
        assert!(gate.allow("x-forwarded-for", t0 + Duration::from_secs(61)), "the window has passed");
    }

    #[test]
    fn every_proxy_header_family_is_recognised_and_ordinary_headers_are_not() {
        for name in [
            "forwarded",
            "via",
            "x-real-ip",
            "x-forwarded-for",
            "x-forwarded-host",
            "x-forwarded-proto",
            "tailscale-user-login",
            "tailscale-funnel-request",
        ] {
            let mut h = HeaderMap::new();
            h.insert(axum::http::HeaderName::from_static(name), HeaderValue::from_static("x"));
            assert_eq!(proxy_shaped_header(&h).as_deref(), Some(name));
        }
        let mut h = HeaderMap::new();
        for name in ["host", "accept", "x-forward", "xforwarded-for", "tailscale", "x-real-ipx"] {
            h.insert(axum::http::HeaderName::from_static(name), HeaderValue::from_static("x"));
        }
        assert_eq!(proxy_shaped_header(&h), None);
    }

    #[tokio::test]
    async fn the_whole_guard_over_the_reference_table_for_a_human_route() {
        use crate::fixture::{fixture, send};
        let f = fixture(None, false);
        let router = crate::app(f.state.clone()).unwrap();
        let secret = std::fs::read_to_string(f.dir.join("gateway-loopback.key")).unwrap().trim().to_owned();
        let bearer = format!("Bearer {secret}");
        let ok = [("authorization", bearer.as_str())];
        type Case<'a> = (&'a str, Option<&'a str>, Vec<(&'a str, &'a str)>, u16, &'a str);
        let cases: Vec<Case> = vec![
            ("an undeterminable peer is refused even with the secret", None, ok.to_vec(), 401, "peer address undeterminable"),
            ("and without it, with the same body", None, vec![], 401, "peer address undeterminable"),
            ("a non-loopback peer with the secret", Some("10.0.0.5:4000"), ok.to_vec(), 403, "forbidden"),
            (
                "a non-loopback peer with a wrong secret is still a 403: the peer decides first",
                Some("10.0.0.5:4000"),
                vec![("authorization", "Bearer no")],
                403,
                "forbidden",
            ),
            ("an IPv6 non-loopback peer", Some("[2001:db8::1]:4000"), ok.to_vec(), 403, "forbidden"),
            ("an IPv6 loopback peer", Some("[::1]:4000"), ok.to_vec(), 202, "stopping"),
            ("an IPv4-mapped loopback peer", Some("[::ffff:127.0.0.1]:4000"), ok.to_vec(), 202, "stopping"),
            ("an IPv4-mapped foreign peer", Some("[::ffff:10.0.0.5]:4000"), ok.to_vec(), 403, "forbidden"),
            ("a loopback peer with no credential", Some("127.0.0.1:4000"), vec![], 401, "loom open"),
            ("a loopback peer with a wrong credential", Some("127.0.0.1:4000"), vec![("authorization", "Bearer no")], 401, "loom open"),
            ("a loopback peer with another scheme", Some("127.0.0.1:4000"), vec![("authorization", "Basic abc")], 401, "loom open"),
            ("a loopback peer with the secret", Some("127.0.0.1:4000"), ok.to_vec(), 202, "stopping"),
            (
                "a proxy-shaped header makes a loopback peer remote",
                Some("127.0.0.1:4000"),
                vec![ok[0], ("x-forwarded-for", "1.2.3.4")],
                403,
                "proxy-shaped-header",
            ),
            ("a foreign Origin", Some("127.0.0.1:4000"), vec![ok[0], ("origin", "https://evil.com")], 403, "cross-origin request refused"),
            ("a foreign Host", Some("127.0.0.1:4000"), vec![ok[0], ("host", "evil.com")], 403, "host header not allowed"),
            ("a loopback Origin", Some("127.0.0.1:4000"), vec![ok[0], ("origin", "http://localhost:5317")], 202, "stopping"),
        ];
        for (label, peer, headers, status, needle) in cases {
            let (got, body) = send(&router, "POST", "/internal/shutdown", &headers, "{}", peer).await;
            assert_eq!((got.as_u16(), body.contains(needle)), (status, true), "{label}: {got} {body}");
        }
    }

    #[test]
    fn only_a_known_loopback_address_is_a_loopback_peer() {
        for ok in ["127.0.0.1:1", "[::1]:1", "[::ffff:127.0.0.1]:1"] {
            assert!(is_loopback_peer(ok.parse().unwrap()), "{ok}");
        }
        for bad in [
            "127.255.255.254:1",
            "127.0.0.2:1",
            "[::ffff:127.0.0.2]:1",
            "0.0.0.0:1",
            "10.0.0.1:1",
            "192.168.1.1:1",
            "[::]:1",
            "[fe80::1]:1",
            "[::ffff:10.0.0.1]:1",
        ] {
            assert!(!is_loopback_peer(bad.parse().unwrap()), "{bad}");
        }
    }
}
