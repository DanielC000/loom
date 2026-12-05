//! What a request is (loopback, or remote and through which door) and the pure rules of remote access. Nothing here does I/O.
//! TS: gateway/trust-tier.ts (`requestClass` 380, `resolveRemoteTrust` 487, the host and trusted-origin rules 278-476, the WS subprotocol 552-601).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use axum::http::HeaderMap;
use loom_contract::config::RemoteAccessConfig;
use loom_contract::number::is_js_space;
use url::Url;

/// Which listener a request arrived on, when it was not the daemon's own loopback listener. The class follows the listener, never a header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListenerMark {
    Remote,
    Proxy,
}

/// How a request came to be remote.
/// `Peer`: a non-loopback or undeterminable TCP peer. `RemoteListener`: arrived on the remote listener, even from a loopback peer.
/// `Proxy`: arrived on the trusted-proxy listener. `Forwarded`: a loopback peer on the daemon's own port carrying a proxy-shaped header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Via {
    Peer,
    RemoteListener,
    Proxy,
    Forwarded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestClass {
    Loopback,
    Remote(Via),
}

impl RequestClass {
    /// The proxy listener and a forwarded request share one local socket address, so nothing about them can be keyed by address.
    pub fn is_shared_peer(self) -> bool {
        matches!(self, Self::Remote(Via::Proxy | Via::Forwarded))
    }
}

/// Exactly the reference's `LOOPBACK_PEERS` (`trust-tier.ts:338`): `127.0.0.1`, `::1` and the IPv4-mapped `::ffff:127.0.0.1`.
/// Other `127.0.0.0/8` addresses are not loopback peers.
pub(crate) fn is_loopback_peer(peer: SocketAddr) -> bool {
    match peer.ip().to_canonical() {
        IpAddr::V4(a) => a == Ipv4Addr::LOCALHOST,
        IpAddr::V6(a) => a == Ipv6Addr::LOCALHOST,
    }
}

/// The name (never the value) of the first header a reverse proxy adds.
pub(crate) fn proxy_shaped_header(headers: &HeaderMap) -> Option<String> {
    headers
        .keys()
        .map(|k| k.as_str())
        .find(|n| matches!(*n, "forwarded" | "via" | "x-real-ip") || n.starts_with("x-forwarded-") || n.starts_with("tailscale-"))
        .map(|n| n.chars().take(64).collect())
}

/// The ONE place a request's class is decided. Fail closed: an undeterminable peer is remote. A proxy-shaped header on a loopback peer
/// lowers trust unconditionally (decision 4cbbc343, card a3d48a15): never add a config gate, presence only ever lowers trust.
pub fn request_class(peer: Option<SocketAddr>, mark: Option<ListenerMark>, headers: &HeaderMap) -> RequestClass {
    match mark {
        Some(ListenerMark::Proxy) => return RequestClass::Remote(Via::Proxy),
        Some(ListenerMark::Remote) => return RequestClass::Remote(Via::RemoteListener),
        None => {}
    }
    if !peer.is_some_and(is_loopback_peer) {
        return RequestClass::Remote(Via::Peer);
    }
    if proxy_shaped_header(headers).is_some() {
        return RequestClass::Remote(Via::Forwarded);
    }
    RequestClass::Loopback
}

pub fn is_loopback_bind_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "::1" | "localhost")
}

pub fn is_all_interfaces_bind_host(host: &str) -> bool {
    matches!(host, "0.0.0.0" | "::")
}

/// A Tailscale address: already encrypted by the tailnet. A suffix match is enough; never treated as loopback.
pub fn is_tailnet_host(host: &str) -> bool {
    host.to_lowercase().ends_with(".ts.net")
}

/// Is a non-loopback bind configured at all (the remote listener's own switch)?
pub fn is_trust_tier_hook_active(cfg: &RemoteAccessConfig) -> bool {
    cfg.enabled && !is_loopback_bind_host(&cfg.bind_host)
}

fn strip_brackets(host: &str) -> &str {
    host.strip_prefix('[').and_then(|h| h.strip_suffix(']')).unwrap_or(host)
}

/// The hostname of `host` the way the WHATWG URL parser (which produced the request's Host and Origin) reports it: lower-cased, an IPv6
/// literal compressed, brackets stripped.
fn url_hostname(authority: &str) -> Option<String> {
    let url = Url::parse(&format!("http://{authority}")).ok()?;
    Some(strip_brackets(url.host_str()?).to_lowercase())
}

/// The hostname a request's `Host` header names, for matching against the remote allowlist.
pub fn host_header_hostname(host: &str) -> Option<String> {
    url_hostname(host)
}

/// Canonical form of a host for allowlist matching. `None` for anything that cannot be canonicalised unambiguously: notably a name the URL
/// parser turns into an IPv4 address (`0x7f.0.0.1`, `2130706433`), which would pass a naive loopback check.
pub fn canonical_host(host: &str) -> Option<String> {
    let trimmed = host.trim_matches(is_js_space);
    let h = strip_brackets(trimmed);
    if h.is_empty() {
        return None;
    }
    let is_v6 = h.parse::<Ipv6Addr>().is_ok();
    let is_ip = is_v6 || h.parse::<Ipv4Addr>().is_ok();
    let parsed = url_hostname(&if is_v6 { format!("[{h}]") } else { h.to_owned() })?;
    if !is_ip && parsed.parse::<IpAddr>().is_ok() {
        return None;
    }
    Some(parsed)
}

fn is_hex(s: &str, len: std::ops::RangeInclusive<usize>) -> bool {
    len.contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// `7fXX:YYYY`, the two groups a mapped or compatible IPv6 address spells 127.x.y.z with.
fn is_loopback_v4_tail(tail: &str) -> bool {
    tail.split_once(':').is_some_and(|(a, b)| a.len() == 4 && a.starts_with("7f") && is_hex(&a[2..], 2..=2) && is_hex(b, 1..=4))
}

/// A host that may NEVER appear in `allowedHosts`: anything not canonicalisable, the all-interfaces literals (matching them would reopen the
/// `Host: 0.0.0.0` hole) and every loopback-equivalent form, judged on the canonical form so `::0:1` and `::ffff:7f00:1` are caught too.
pub fn is_forbidden_allowed_host(host: &str) -> bool {
    let Some(c) = canonical_host(host) else { return true };
    c == "localhost"
        || c.ends_with(".localhost")
        || matches!(c.as_str(), "0.0.0.0" | "::" | "::1")
        || c.starts_with("127.")
        || c.starts_with("0.")
        || c.strip_prefix("::ffff:").is_some_and(|t| t == "0:0" || is_loopback_v4_tail(t))
        || c.strip_prefix("::").is_some_and(is_loopback_v4_tail)
}

/// The exact canonical hostnames a non-loopback peer may present as Host: the bind host (unless it is an all-interfaces literal, which no
/// client dials) plus `allowedHosts`. An entry that cannot be canonicalised is dropped.
pub fn remote_host_allowlist(cfg: &RemoteAccessConfig) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let bind = (!is_all_interfaces_bind_host(&cfg.bind_host)).then(|| canonical_host(&cfg.bind_host)).flatten();
    for host in bind.into_iter().chain(cfg.allowed_hosts.iter().flatten().filter_map(|h| canonical_host(h))) {
        if !out.contains(&host) {
            out.push(host);
        }
    }
    out
}

fn is_dns_name(host: &str) -> bool {
    host.split('.').all(|label| {
        !label.is_empty()
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
}

/// Canonical form of a `trustedProxyOrigins` entry, or `None`: exactly `scheme://host[:port]` (no path, query, fragment, userinfo,
/// wildcard or trailing dot), https unless the host is a `.ts.net` name, and a host that is not loopback, a wildcard or ambiguous.
pub fn canonical_trusted_proxy_origin(raw: &str) -> Option<String> {
    if raw != raw.trim_matches(is_js_space) || raw.contains('*') {
        return None;
    }
    let (scheme, authority) = raw.split_once("://")?;
    if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")) {
        return None;
    }
    if authority.is_empty() || authority.chars().any(|c| matches!(c, '/' | '?' | '#' | '@') || c.is_whitespace()) {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    let host = strip_brackets(url.host_str()?);
    if host.is_empty() || host.ends_with('.') {
        return None;
    }
    if host.parse::<IpAddr>().is_err() && !is_dns_name(host) {
        return None;
    }
    if is_forbidden_allowed_host(host) || (url.scheme() == "http" && !is_tailnet_host(host)) {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

/// The canonical, de-duplicated `trustedProxyOrigins`. An entry that fails canonicalisation is dropped.
pub fn trusted_proxy_origin_list(cfg: &RemoteAccessConfig) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for origin in cfg.trusted_proxy_origins.iter().flatten().filter_map(|o| canonical_trusted_proxy_origin(o)) {
        if !out.contains(&origin) {
            out.push(origin);
        }
    }
    out
}

/// The Host header of the trusted-proxy listener must equal the host[:port] of one entry, the default port of the ENTRY's scheme applied.
/// A trailing-dot host, userinfo or any character outside `[A-Za-z0-9.:[]-]` never matches.
pub fn trusted_proxy_entry_for_host<'a>(host_header: Option<&str>, origins: &'a [String]) -> Option<&'a str> {
    let host = host_header
        .filter(|h| !h.is_empty() && h.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b':' | b'[' | b']' | b'-')))?;
    origins.iter().map(String::as_str).find(|origin| {
        let Ok(want) = Url::parse(origin) else { return false };
        let Ok(got) = Url::parse(&format!("{}://{host}", want.scheme())) else { return false };
        !got.host_str().is_some_and(|h| h.ends_with('.'))
            && got.host_str() == want.host_str()
            && got.port_or_known_default() == want.port_or_known_default()
    })
}

/// Absent is allowed (a non-browser client); anything PRESENT, including the empty string and `null`, must canonicalise to exactly the
/// entry the Host matched. A second `Origin` header is refused.
pub fn proxy_origin_allowed(origins: &[&axum::http::HeaderValue], entry: &str) -> bool {
    match origins {
        [] => true,
        [one] => one
            .to_str()
            .ok()
            .filter(|o| !o.is_empty())
            .and_then(|o| Url::parse(o).ok())
            .is_some_and(|u| u.origin().ascii_serialization().to_lowercase() == entry),
        _ => false,
    }
}

/// The one source of truth for whether remote trust is live.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteTrust {
    /// The trust-tier wall is registered (a remote listener or proxy mode is configured).
    pub tier_wall: bool,
    /// `enabled` + a `proxyPort` + at least one valid trusted origin.
    pub proxy_mode: bool,
    /// Canonical trusted origins; empty unless `proxy_mode`.
    pub trusted_origins: Vec<String>,
}

pub fn resolve_remote_trust(cfg: &RemoteAccessConfig) -> RemoteTrust {
    let trusted_origins = if cfg.enabled && cfg.proxy_port.is_some() { trusted_proxy_origin_list(cfg) } else { Vec::new() };
    let proxy_mode = !trusted_origins.is_empty();
    RemoteTrust { tier_wall: is_trust_tier_hook_active(cfg) || proxy_mode, proxy_mode, trusted_origins }
}

/// The one subprotocol the server echoes. A client that also offers a token-carrying entry never has it echoed back.
pub(crate) const WS_GENERIC_SUBPROTOCOL: &str = "loom.v1";
const WS_BEARER_PREFIX: &str = "loom.bearer.";

#[derive(Debug, PartialEq, Eq)]
pub enum WsToken {
    Token(String),
    /// Nothing carried by the subprotocol: the caller falls back to `?token=`.
    NoToken,
    /// A bearer entry offered WITHOUT the generic marker (the single-entry shape the old token leak relied on): refused outright, and the
    /// caller must NOT fall back to `?token=`.
    Rejected,
}

/// The gateway token a WS upgrade's `Sec-WebSocket-Protocol` carries under the two-entry contract. Extracted by prefix, so order does not
/// matter.
pub fn resolve_ws_subprotocol_token(header: Option<&str>) -> WsToken {
    let Some(header) = header else { return WsToken::NoToken };
    let offered: Vec<&str> = header.split(',').map(str::trim).filter(|p| !p.is_empty()).collect();
    let Some(bearer) = offered.iter().find(|p| p.starts_with(WS_BEARER_PREFIX)) else { return WsToken::NoToken };
    if !offered.contains(&WS_GENERIC_SUBPROTOCOL) {
        return WsToken::Rejected;
    }
    match &bearer[WS_BEARER_PREFIX.len()..] {
        "" => WsToken::NoToken,
        token => WsToken::Token(token.to_owned()),
    }
}

/// A tailnet bind is encrypted by the tailnet; any other remote bind needs TLS material that really loaded.
fn tls_requirement_satisfied(cfg: &RemoteAccessConfig, tls_loaded: bool) -> bool {
    is_tailnet_host(&cfg.bind_host) || (cfg.tls.is_some() && tls_loaded)
}

/// Why a requested remote listener may not open; empty when it may. `tls_loaded` is whether the TLS material was really read and accepted.
pub fn remote_listener_refusal_reasons(cfg: &RemoteAccessConfig, token_exists: bool, tls_loaded: bool) -> Vec<String> {
    let mut reasons = Vec::new();
    if !token_exists {
        reasons.push("no gateway token exists yet".to_owned());
    }
    if !tls_requirement_satisfied(cfg, tls_loaded) {
        reasons.push(
            if cfg.tls.is_some() {
                "the configured TLS cert/key did not load (see the earlier [gateway] warning for why)"
            } else {
                "TLS is required for a non-tailnet remote bind but remoteAccess.tls is not configured"
            }
            .to_owned(),
        );
    }
    if is_all_interfaces_bind_host(&cfg.bind_host) && remote_host_allowlist(cfg).is_empty() {
        reasons.push("a wildcard bindHost needs remoteAccess.allowedHosts (the exact hostnames/IPs clients will use) — without it no remote Host could ever pass the DNS-rebind check".to_owned());
    }
    reasons
}

fn port_text(port: f64) -> String {
    if port.fract() == 0.0 && port.abs() < 1e15 {
        format!("{}", port as i64)
    } else {
        format!("{port}")
    }
}

/// Why the trusted-proxy listener may not open; empty when it may.
pub fn proxy_listener_refusal_reasons(
    cfg: &RemoteAccessConfig,
    token_exists: bool,
    loopback_port: u16,
    remote_port: Option<u16>,
) -> Vec<String> {
    let mut reasons = Vec::new();
    if !cfg.enabled {
        reasons.push("remoteAccess.enabled is false".to_owned());
    }
    if cfg.proxy_port.is_none() {
        reasons.push("remoteAccess.proxyPort is not set".to_owned());
    }
    let origins = trusted_proxy_origin_list(cfg);
    if origins.is_empty() {
        reasons.push("remoteAccess.trustedProxyOrigins has no valid entry".to_owned());
    }
    if !token_exists {
        reasons.push("no gateway token exists yet".to_owned());
    }
    if let Some(port) = cfg.proxy_port.map(|p| p.0) {
        if port == f64::from(loopback_port) {
            reasons.push(format!("remoteAccess.proxyPort ({}) equals the loopback listener's port", port_text(port)));
        }
        if remote_port.is_some_and(|r| port == f64::from(r)) {
            reasons.push(format!("remoteAccess.proxyPort ({}) equals the remote listener's port", port_text(port)));
        }
    }
    let hosts = remote_host_allowlist(cfg);
    for origin in &origins {
        let host = Url::parse(origin).ok().and_then(|u| u.host_str().map(|h| strip_brackets(h).to_owned()));
        if let Some(host) = host.filter(|h| hosts.contains(h)) {
            reasons.push(format!(
                "trustedProxyOrigins host {host} is also a remote allowedHosts/bindHost entry — the two classes must stay disjoint"
            ));
        }
    }
    reasons
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderName, HeaderValue};

    fn cfg(f: impl FnOnce(&mut RemoteAccessConfig)) -> RemoteAccessConfig {
        let mut c = RemoteAccessConfig::default();
        f(&mut c);
        c
    }

    fn headers(names: &[&'static str]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for n in names {
            h.insert(HeaderName::from_static(n), HeaderValue::from_static("x"));
        }
        h
    }

    #[test]
    fn the_class_follows_the_listener_then_the_peer_then_a_proxy_shaped_header() {
        let lo: Option<SocketAddr> = Some("127.0.0.1:1".parse().unwrap());
        let far: Option<SocketAddr> = Some("10.0.0.5:1".parse().unwrap());
        let none = HeaderMap::new();
        let proxied = headers(&["x-forwarded-for"]);
        use RequestClass::{Loopback, Remote};
        assert_eq!(request_class(lo, None, &none), Loopback);
        assert_eq!(request_class(far, None, &none), Remote(Via::Peer));
        assert_eq!(request_class(None, None, &none), Remote(Via::Peer), "an undeterminable peer is remote");
        assert_eq!(request_class(lo, None, &proxied), Remote(Via::Forwarded));
        assert_eq!(request_class(far, None, &proxied), Remote(Via::Peer), "the peer decides before the header");
        assert_eq!(
            request_class(lo, Some(ListenerMark::Remote), &none),
            Remote(Via::RemoteListener),
            "a loopback peer on the remote listener is remote"
        );
        assert_eq!(request_class(lo, Some(ListenerMark::Proxy), &none), Remote(Via::Proxy));
        assert_eq!(request_class(far, Some(ListenerMark::Proxy), &proxied), Remote(Via::Proxy), "the proxy mark beats everything");
    }

    #[test]
    fn a_host_canonicalises_like_the_url_parser_and_an_ambiguous_one_is_refused() {
        for (raw, want) in [
            ("Example.COM", "example.com"),
            ("[2001:db8:0:0:0:0:0:1]", "2001:db8::1"),
            ("2001:db8:0:0:0:0:0:1", "2001:db8::1"),
            (" box.ts.net ", "box.ts.net"),
            ("192.168.1.5", "192.168.1.5"),
        ] {
            assert_eq!(canonical_host(raw).as_deref(), Some(want), "{raw}");
        }
        for bad in ["", "[]", "0x7f.0.0.1", "2130706433", "a b"] {
            assert_eq!(canonical_host(bad), None, "{bad}");
        }
    }

    #[test]
    fn the_forbidden_allowed_hosts_are_caught_on_their_canonical_form() {
        for bad in [
            "localhost",
            "foo.localhost",
            "0.0.0.0",
            "::",
            "::1",
            "0:0:0:0:0:0:0:1",
            "::0:1",
            "127.0.0.1",
            "127.5.5.5",
            "0.1.2.3",
            "::ffff:127.0.0.1",
            "::ffff:7f00:1",
            "::ffff:0.0.0.0",
            "::7f00:1",
            "2130706433",
            "0x7f.0.0.1",
            "",
            "a b",
        ] {
            assert!(is_forbidden_allowed_host(bad), "{bad}");
        }
        for ok in ["box.example.com", "192.168.1.5", "2001:db8::1", "box.ts.net", "::ffff:10.0.0.1"] {
            assert!(!is_forbidden_allowed_host(ok), "{ok}");
        }
    }

    #[test]
    fn the_host_allowlist_is_the_bind_host_unless_all_interfaces_plus_the_allowed_hosts_and_drops_what_cannot_canonicalise() {
        let c = cfg(|c| {
            c.bind_host = "Box.TS.net".into();
            c.allowed_hosts = Some(vec!["a.example.com".into(), "BOX.ts.net".into(), "0x7f.0.0.1".into()]);
        });
        assert_eq!(remote_host_allowlist(&c), ["box.ts.net", "a.example.com"]);
        let wild = cfg(|c| {
            c.bind_host = "0.0.0.0".into();
            c.allowed_hosts = Some(vec!["a.example.com".into()]);
        });
        assert_eq!(remote_host_allowlist(&wild), ["a.example.com"]);
        assert!(remote_host_allowlist(&cfg(|c| c.bind_host = "::".into())).is_empty());
    }

    #[test]
    fn a_trusted_proxy_origin_is_scheme_host_port_only_https_unless_tailnet_and_never_loopback_or_wild() {
        for (raw, want) in [
            ("https://Box.Example.com", "https://box.example.com"),
            ("https://box.example.com:443", "https://box.example.com"),
            ("https://box.example.com:8443", "https://box.example.com:8443"),
            ("http://box.ts.net", "http://box.ts.net"),
            ("https://[2001:db8::1]", "https://[2001:db8::1]"),
        ] {
            assert_eq!(canonical_trusted_proxy_origin(raw).as_deref(), Some(want), "{raw}");
        }
        for bad in [
            "https://*.ts.net",
            "https://box.example.com/",
            "https://box.example.com/x",
            "https://box.example.com?x",
            "https://box.example.com#x",
            "https://u@box.example.com",
            "https://box.example.com.",
            " https://box.example.com",
            "http://box.example.com",
            "ftp://box.ts.net",
            "https://localhost",
            "https://127.0.0.1",
            "https://0.0.0.0",
            "https://[::1]",
            "https://",
            "box.ts.net",
            "https://-a.example.com",
            "https://a..example.com",
            "https://box.example.com:99999",
            "https://box example.com",
        ] {
            assert_eq!(canonical_trusted_proxy_origin(bad), None, "{bad}");
        }
    }

    #[test]
    fn the_proxy_host_must_equal_an_entry_with_the_entrys_default_port_and_nothing_else() {
        let entries = vec!["https://box.ts.net".to_owned(), "http://other.ts.net:8443".to_owned()];
        assert_eq!(trusted_proxy_entry_for_host(Some("box.ts.net"), &entries), Some("https://box.ts.net"));
        assert_eq!(trusted_proxy_entry_for_host(Some("box.ts.net:443"), &entries), Some("https://box.ts.net"));
        assert_eq!(trusted_proxy_entry_for_host(Some("other.ts.net:8443"), &entries), Some("http://other.ts.net:8443"));
        for bad in ["box.ts.net:80", "box.ts.net.", "other.ts.net", "evil@box.ts.net", "box.ts.net/x", "", "BOX.ts.net x", "127.0.0.1:443"]
        {
            assert_eq!(trusted_proxy_entry_for_host(Some(bad), &entries), None, "{bad}");
        }
        assert_eq!(trusted_proxy_entry_for_host(None, &entries), None);
    }

    #[test]
    fn a_proxy_origin_is_allowed_when_absent_or_exactly_the_matched_entry() {
        let v = |s: &'static str| HeaderValue::from_static(s);
        let entry = "https://box.ts.net";
        assert!(proxy_origin_allowed(&[], entry));
        assert!(proxy_origin_allowed(&[&v("https://box.ts.net")], entry));
        assert!(proxy_origin_allowed(&[&v("HTTPS://BOX.ts.net:443")], entry));
        for bad in ["", "null", "https://evil.example.com", "http://box.ts.net", "http://127.0.0.1:5317", "https://box.ts.net:8443"] {
            assert!(!proxy_origin_allowed(&[&v(bad)], entry), "{bad}");
        }
        assert!(!proxy_origin_allowed(&[&v("https://box.ts.net"), &v("https://box.ts.net")], entry), "two Origin headers");
    }

    #[test]
    fn remote_trust_is_live_for_a_non_loopback_bind_or_a_valid_proxy_configuration() {
        let off = resolve_remote_trust(&RemoteAccessConfig::default());
        assert_eq!(off, RemoteTrust { tier_wall: false, proxy_mode: false, trusted_origins: vec![] });
        let bind = resolve_remote_trust(&cfg(|c| {
            c.enabled = true;
            c.bind_host = "box.ts.net".into();
        }));
        assert!(bind.tier_wall && !bind.proxy_mode);
        let proxy = cfg(|c| {
            c.enabled = true;
            c.proxy_port = Some(loom_contract::number::JsNumber(9000.0));
            c.trusted_proxy_origins = Some(vec!["https://box.ts.net".into(), "https://*.ts.net".into()]);
        });
        let t = resolve_remote_trust(&proxy);
        assert!(t.tier_wall && t.proxy_mode);
        assert_eq!(t.trusted_origins, ["https://box.ts.net"]);
        let disabled = cfg(|c| {
            *c = proxy.clone();
            c.enabled = false;
        });
        assert_eq!(resolve_remote_trust(&disabled).trusted_origins, Vec::<String>::new());
        let no_port = cfg(|c| {
            *c = proxy.clone();
            c.proxy_port = None;
        });
        assert!(!resolve_remote_trust(&no_port).tier_wall);
    }

    #[test]
    fn a_ws_token_rides_the_two_entry_subprotocol_by_prefix_and_a_lone_bearer_entry_is_rejected() {
        use WsToken::{NoToken, Rejected, Token};
        assert_eq!(resolve_ws_subprotocol_token(None), NoToken);
        assert_eq!(resolve_ws_subprotocol_token(Some("loom.v1")), NoToken);
        assert_eq!(resolve_ws_subprotocol_token(Some("loom.v1, loom.bearer.abc")), Token("abc".into()));
        assert_eq!(resolve_ws_subprotocol_token(Some("loom.bearer.abc,loom.v1")), Token("abc".into()), "order does not matter");
        assert_eq!(resolve_ws_subprotocol_token(Some("loom.bearer.abc")), Rejected);
        assert_eq!(resolve_ws_subprotocol_token(Some("other, loom.bearer.abc")), Rejected);
        assert_eq!(resolve_ws_subprotocol_token(Some("loom.v1, loom.bearer.")), NoToken);
        assert_eq!(resolve_ws_subprotocol_token(Some("")), NoToken);
    }
}
