//! The rules for a profile's human-only codex model-provider endpoint. TS: `profiles/codex-provider.ts` (card 2ef54430).
//!
//! The API key is never on the profile or an argv: `connection_id` names a stored connection, and the URL must be https (or http to loopback)
//! with its host equal to the connection's host. Do not widen either rule (decision 2ef54430).

use url::Url;

use crate::agent::CodexProvider;
use crate::config::host::is_loopback_bind_host;
use crate::number::{js_length, js_trim};

/// The fixed env var the codex child reads the provider key from.
pub const CODEX_PROVIDER_KEY_ENV_VAR: &str = "LOOM_CODEX_PROVIDER_KEY";

/// codex's built-in local provider ids, which take no base URL and no key.
pub const CODEX_BUILTIN_PROVIDER_IDS: [&str; 2] = ["ollama", "lmstudio"];
const CODEX_RESERVED_PROVIDER_IDS: [&str; 3] = ["openai", "ollama", "lmstudio"];
pub const CODEX_PROVIDER_URL_MAX: usize = 512;

pub fn is_builtin_codex_provider_id(id: &str) -> bool {
    CODEX_BUILTIN_PROVIDER_IDS.contains(&id)
}

/// `^[a-z][a-z0-9_-]{0,31}$`.
fn provider_id_ok(id: &str) -> bool {
    let b = id.as_bytes();
    (1..=32).contains(&b.len())
        && b[0].is_ascii_lowercase()
        && b[1..].iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(*c, b'_' | b'-'))
}

/// Lowercased hostname of a URL or a bare host (`host`, `host:port`, `https://host/path`), `None` when unparseable. IPv6 keeps its brackets.
pub fn endpoint_hostname(raw: &str) -> Option<String> {
    let s = js_trim(raw);
    if s.is_empty() {
        return None;
    }
    let url = Url::parse(&if has_scheme(s) { s.to_owned() } else { format!("https://{s}") }).ok()?;
    let host = url.host_str()?.to_lowercase();
    let host = host.strip_suffix('.').unwrap_or(&host);
    (!host.is_empty()).then(|| host.to_owned())
}

/// `^[a-z][a-z0-9+.-]*://`, case-insensitive.
fn has_scheme(s: &str) -> bool {
    let Some((scheme, _)) = s.split_once("://") else { return false };
    scheme.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && scheme.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'.' | b'-'))
}

fn is_loopback_hostname(host: &str) -> bool {
    let bare = host.strip_prefix('[').unwrap_or(host);
    is_loopback_bind_host(bare.strip_suffix(']').unwrap_or(bare))
}

/// Shape check, no database. An error string, or `None` for a well-formed selection.
pub fn codex_provider_shape_error(p: &CodexProvider) -> Option<String> {
    if !provider_id_ok(&p.id) {
        return Some(r#"codexProvider.id must match /^[a-z][a-z0-9_-]{0,31}$/ (lowercase letters, digits, "_" or "-")"#.to_owned());
    }
    if is_builtin_codex_provider_id(&p.id) {
        if p.base_url.is_some() || p.connection_id.is_some() {
            return Some(format!("codexProvider \"{}\" is a codex built-in local provider: it takes no baseUrl and no connectionId", p.id));
        }
        return None;
    }
    if CODEX_RESERVED_PROVIDER_IDS.contains(&p.id.as_str()) {
        return Some(format!("codexProvider.id \"{}\" is a reserved codex provider id and cannot be overridden — pick another id", p.id));
    }
    match (p.base_url.as_deref().filter(|u| !u.is_empty()), p.connection_id.as_deref().filter(|c| !c.is_empty())) {
        (Some(url), Some(_)) => codex_provider_url_error(url),
        _ => Some("a custom codexProvider needs both baseUrl and connectionId (the stored Connection holding the API key)".to_owned()),
    }
}

pub fn codex_provider_url_error(raw: &str) -> Option<String> {
    if js_length(raw) > CODEX_PROVIDER_URL_MAX {
        return Some(format!("codexProvider.baseUrl must be at most {CODEX_PROVIDER_URL_MAX} characters"));
    }
    if raw.contains(['%', '^']) {
        return Some("codexProvider.baseUrl must not contain '%' or '^' (Windows cmd.exe would expand them inside the launch command, which could leak environment values such as the key into the URL); this also rules out percent-encoded paths".to_owned());
    }
    if raw.chars().any(|c| c == '"' || c == '\\' || c <= ' ' || c == '\u{7f}') {
        return Some("codexProvider.baseUrl must not contain whitespace, control characters, quotes or backslashes".to_owned());
    }
    let Ok(url) = Url::parse(raw) else { return Some("codexProvider.baseUrl is not a valid absolute URL".to_owned()) };
    if !url.username().is_empty() || url.password().is_some_and(|p| !p.is_empty()) {
        return Some("codexProvider.baseUrl must not embed credentials (user:pass@) — the key lives in the Connection".to_owned());
    }
    // JS `URL.search`/`hash` read "" for a bare `?` or `#`, so only a non-empty one is refused.
    if url.query().is_some_and(|q| !q.is_empty()) || url.fragment().is_some_and(|f| !f.is_empty()) {
        return Some("codexProvider.baseUrl must not carry a query string or fragment".to_owned());
    }
    let host = url.host_str().unwrap_or_default().to_lowercase();
    match url.scheme() {
        "https" => None,
        "http" if is_loopback_hostname(&host) => None,
        _ => Some("codexProvider.baseUrl must be https:// (plain http:// is allowed only to a loopback host)".to_owned()),
    }
}

/// The connection fields the binding check reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectionFacts {
    pub host: String,
    pub auth_scheme: String,
}

/// The connection id a binding check must look up, or `None` when there is nothing to bind (a built-in id, or no URL).
pub fn codex_provider_binding_connection(p: &CodexProvider) -> Option<&str> {
    let id = p.connection_id.as_deref().filter(|c| !c.is_empty())?;
    p.base_url.as_deref().is_some_and(|u| !u.is_empty()).then_some(id)
}

/// The connection must exist, be an `api-key`/`bearer` row, and its host must equal the URL's host (port ignored, fail-closed on an
/// unparseable host). `conn` is the row `codex_provider_binding_connection` named, or `None` when it does not exist.
pub fn codex_provider_binding_error(p: &CodexProvider, conn: Option<&ConnectionFacts>) -> Option<String> {
    let id = codex_provider_binding_connection(p)?;
    let Some(conn) = conn else { return Some(format!("codexProvider.connectionId \"{id}\" names no stored Connection")) };
    if conn.auth_scheme != "api-key" && conn.auth_scheme != "bearer" {
        return Some(format!(
            "codexProvider.connectionId must name an api-key or bearer Connection (this one is \"{}\")",
            conn.auth_scheme
        ));
    }
    let want = p.base_url.as_deref().and_then(endpoint_hostname);
    let have = endpoint_hostname(&conn.host);
    match (&want, &have) {
        (Some(w), Some(h)) if w == h => None,
        _ => Some(format!(
            "codexProvider.baseUrl host ({}) must equal the Connection's host ({}) — the key may only be sent to the host it was stored for",
            want.as_deref().unwrap_or("unparseable"),
            have.as_deref().unwrap_or("unparseable")
        )),
    }
}

#[cfg(test)]
mod tests;
