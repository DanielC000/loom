//! The one host validator for every connection kind. TS: `validateConnectionHost` (`connections/store.ts`) and `hostRoundTrips`.
//!
//! `Https` (api-key, bearer, oauth2) takes a bare host or `host:port`; `Ssh` takes a bare host or IP only (the port is its own field);
//! `Http` is the plain-http opt-in. Every refusal is fixed text and never echoes the submitted host. The value judged is the trimmed
//! one, which is what a caller stores.

use url::Url;

use super::lan::validate_plain_http_host;
use crate::number::{is_js_space, js_length, js_trim};

pub const HOST_MAX: usize = 300;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostKind {
    Https,
    Ssh,
    Http,
}

/// A string that is not blank once trimmed and at most `max` UTF-16 units long, measured untrimmed as the reference does.
pub fn is_non_blank(value: Option<&str>, max: usize) -> bool {
    value.is_some_and(|v| !js_trim(v).is_empty() && js_length(v) <= max)
}

const NO_PORT: &str = "host must be a bare hostname or IP with no port — set the port in the port field";

/// The port text after a bracketed IPv6 literal: `None` when the host is not bracketed, `Some(None)` when it has no port.
fn bracketed_port(h: &str) -> Option<Option<&str>> {
    let rest = h.strip_prefix('[')?;
    let close = rest.find(']')?;
    let inner = &rest[..close];
    if inner.is_empty() || !inner.chars().all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.') {
        return None;
    }
    let after = &rest[close + 1..];
    if after.is_empty() {
        return Some(None);
    }
    after.strip_prefix(':').map(Some)
}

/// Whether `<scheme>://<host>` parses to exactly this host, so a host that passes can never be one the request builder refuses.
pub fn host_round_trips(host: &str, scheme: &str) -> bool {
    let Ok(url) = Url::parse(&format!("{scheme}://{host}")) else { return false };
    let Some(name) = url.host_str() else { return false };
    let authority = match url.port() {
        Some(port) => format!("{name}:{port}"),
        None => name.to_owned(),
    };
    authority == host.to_ascii_lowercase()
}

fn port_refusal(port: &str, kind: HostKind) -> Option<&'static str> {
    let digits = !port.is_empty() && port.len() <= 5 && port.bytes().all(|b| b.is_ascii_digit());
    if !digits || port.starts_with('0') || !matches!(port.parse::<u32>(), Ok(1..=65535)) {
        return Some("port must be a number between 1 and 65535 with no leading zero");
    }
    match (port, kind) {
        ("443", HostKind::Https | HostKind::Ssh) => Some("drop ':443' — requests use https, whose default port is 443"),
        ("80", HostKind::Http) => Some("drop ':80' — plain http's default port is 80"),
        _ => None,
    }
}

pub fn validate_connection_host(host: Option<&str>, kind: HostKind, reserved_ports: &[u16]) -> Result<(), &'static str> {
    if !is_non_blank(host, HOST_MAX) {
        return Err("host must be a non-empty string of at most 300 characters");
    }
    let h = js_trim(host.unwrap_or_default());
    if h.chars().any(|c| c.is_ascii_control()) {
        return Err("host must not contain control characters");
    }
    if h.chars().any(is_js_space) {
        return Err("host must not contain whitespace");
    }
    if h.contains("://") {
        return Err(if kind == HostKind::Ssh {
            "host must be a bare hostname or IP, not a URL — remove the scheme (e.g. 'ssh://') and any port; set the port in the port field"
        } else {
            "host must be host[:port], not a URL — remove the scheme (e.g. 'https://'). Requests use HTTPS by default; tick 'Allow plain HTTP' on the connection to use http"
        });
    }
    if h.contains(['/', '?', '#', '@', '\\']) {
        return Err("host must not contain a path, query, fragment, user info or backslash (none of / ? # @ \\)");
    }
    let port = match bracketed_port(h) {
        Some(port) => {
            if kind == HostKind::Ssh && port.is_some() {
                return Err(NO_PORT);
            }
            port
        }
        None => match h.matches(':').count() {
            0 => None,
            1 => {
                if kind == HostKind::Ssh {
                    return Err(NO_PORT);
                }
                if h.starts_with(':') {
                    return Err("host is missing a hostname before the port");
                }
                h.split_once(':').map(|(_, port)| port)
            }
            _ if kind != HostKind::Ssh => return Err("an IPv6 host must be written in [brackets], e.g. [fd00::1]:8443"),
            _ if !h.chars().all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.') => {
                return Err("host is not a valid hostname or IP address")
            }
            _ => None,
        },
    };
    if let Some(refusal) = port.and_then(|p| port_refusal(p, kind)) {
        return Err(refusal);
    }
    if kind != HostKind::Ssh {
        if !h.is_ascii() {
            return Err("host must be ASCII — write an internationalised name in its punycode (xn--) form");
        }
        if h.contains('%') {
            return Err("host must not contain percent-escapes");
        }
        let scheme = if kind == HostKind::Http { "http" } else { "https" };
        if !host_round_trips(h, scheme) {
            return Err("use the canonical host form (lowercase ASCII, compressed IPv6, dotted-decimal IPv4)");
        }
    }
    if kind == HostKind::Http {
        return validate_plain_http_host(h, reserved_ports);
    }
    Ok(())
}

#[cfg(test)]
mod tests;
