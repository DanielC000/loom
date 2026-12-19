//! The owner-chosen request header that carries an api-key connection's secret. TS: `connections/apiKeyHeader.ts`.
//!
//! The name is human-set only. A framing, connection-management, proxy, credential or logged header is refused, because the
//! secret would otherwise ride in a header another layer reads or records.

use crate::number::{js_length, js_trim};

pub const INVALID_STORED_REASON: &str = "the stored API key header name is no longer allowed; edit the connection to choose another";

const MAX: usize = 64;

const FORBIDDEN: [&str; 24] = [
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "upgrade",
    "te",
    "trailer",
    "keep-alive",
    "cookie",
    "authorization",
    "content-type",
    "content-encoding",
    "content-range",
    "user-agent",
    "referer",
    "forwarded",
    "via",
    "x-real-ip",
    "origin",
    "expect",
    "accept",
    "range",
    "cache-control",
    "pragma",
];

const FORBIDDEN_PREFIXES: [&str; 4] = ["proxy-", "x-forwarded-", "accept-", "if-"];

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || "!#$%&'*+.^_`|~-".contains(c)
}

/// The trimmed name to store, or a fixed refusal that never echoes the submitted name. `None` stands for a value that is not a string.
pub fn validate_api_key_header_name(value: Option<&str>) -> Result<String, &'static str> {
    let Some(raw) = value else { return Err("apiKeyHeader, when given, must be a string") };
    let name = js_trim(raw);
    if name.is_empty() || js_length(name) > MAX {
        return Err("apiKeyHeader must be a header name of 1 to 64 characters");
    }
    if !name.chars().all(is_token_char) {
        return Err("apiKeyHeader must be a valid HTTP header name (letters, digits and !#$%&'*+-.^_`|~ only)");
    }
    let lower = name.to_ascii_lowercase();
    if FORBIDDEN.contains(&lower.as_str()) || FORBIDDEN_PREFIXES.iter().any(|p| lower.starts_with(p)) {
        return Err(
            "apiKeyHeader may not be a framing, connection-management, proxy, content, caching, negotiation, logged or credential header (e.g. Host, Content-*, Connection, Proxy-*, X-Forwarded-*, Accept*, If-*, User-Agent, Referer, Origin, Cookie, Authorization)",
        );
    }
    Ok(name.to_owned())
}

#[cfg(test)]
mod tests;
