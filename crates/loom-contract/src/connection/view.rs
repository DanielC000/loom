//! The masked view of a stored connection: what every connections route answers. TS: `toMetadata` (`connections/store.ts`).
//!
//! Built by hand from the non-secret columns, in the reference's key order. `ConnectionRow` is not `Serialize`, so the ciphertext
//! cannot reach the wire by accident. A flag the reference leaves out when it is not set is left out here, not written as `false`.

use serde_json::{json, Map, Value};

use super::header::{validate_api_key_header_name, INVALID_STORED_REASON};
use super::host::{validate_connection_host, HostKind};
use super::ConnectionRow;
use crate::enums::ConnectionAuthScheme;
use crate::number::is_js_space;

fn host_kind(row: &ConnectionRow) -> HostKind {
    match row.auth_scheme {
        ConnectionAuthScheme::Ssh => HostKind::Ssh,
        ConnectionAuthScheme::ApiKey | ConnectionAuthScheme::Bearer if row.allow_plain_http => HostKind::Http,
        _ => HostKind::Https,
    }
}

fn rule_list(column: &str) -> Value {
    match serde_json::from_str::<Value>(column) {
        Ok(list @ Value::Array(_)) => list,
        _ => json!([]),
    }
}

fn put(view: &mut Map<String, Value>, key: &str, value: impl Into<Value>) {
    view.insert(key.to_owned(), value.into());
}

fn put_some(view: &mut Map<String, Value>, key: &str, value: Option<impl Into<Value>>) {
    if let Some(value) = value {
        put(view, key, value);
    }
}

/// The metadata of `row`. `reserved_ports` is what a stored plain-http host is judged against (the daemon's own listen port).
pub fn connection_view(row: &ConnectionRow, reserved_ports: &[u16]) -> Map<String, Value> {
    let mut view = Map::new();
    put(&mut view, "id", row.id.as_str());
    put(&mut view, "name", row.name.as_str());
    put(&mut view, "host", row.host.as_str());
    put(&mut view, "authScheme", row.auth_scheme.as_str());
    put(&mut view, "projectId", row.project_id.clone());
    put(&mut view, "createdAt", row.created_at.as_str());
    if let Err(reason) = validate_connection_host(Some(&row.host), host_kind(row), reserved_ports) {
        put(&mut view, "invalidHost", true);
        put(&mut view, "invalidHostReason", reason);
    }
    let raw_secret_scheme = matches!(row.auth_scheme, ConnectionAuthScheme::ApiKey | ConnectionAuthScheme::Bearer);
    if row.allow_plain_http && raw_secret_scheme {
        put(&mut view, "allowPlainHttp", true);
    }
    if let Some(header) = row.api_key_header.as_deref().filter(|h| !h.is_empty() && row.auth_scheme == ConnectionAuthScheme::ApiKey) {
        put(&mut view, "apiKeyHeader", header);
        if validate_api_key_header_name(Some(header)).is_err() {
            put(&mut view, "invalidApiKeyHeader", true);
            put(&mut view, "invalidApiKeyHeaderReason", INVALID_STORED_REASON);
        }
    }
    match row.auth_scheme {
        ConnectionAuthScheme::Ssh => {
            put_some(&mut view, "port", row.ssh_port);
            put_some(&mut view, "user", row.ssh_user.clone());
            put_some(&mut view, "hostKeyFingerprint", row.ssh_host_key_fingerprint.clone());
            put(&mut view, "readOnly", row.ssh_read_only);
            put(&mut view, "shellSyntax", row.ssh_shell_syntax);
            put(&mut view, "commandAllowlist", rule_list(&row.ssh_command_allowlist));
            put(&mut view, "riskyCommandPatterns", rule_list(&row.ssh_risky_patterns));
        }
        ConnectionAuthScheme::Oauth2 => {
            put_some(&mut view, "provider", row.provider.clone());
            let scopes: Vec<&str> = row.scopes.as_deref().unwrap_or_default().split(is_js_space).filter(|s| !s.is_empty()).collect();
            put(&mut view, "scopes", scopes);
            put(&mut view, "connected", row.token_expires_at.is_some());
            put(&mut view, "tokenExpiresAt", row.token_expires_at.clone());
            put(&mut view, "needsReauth", row.oauth_needs_reauth);
        }
        _ => {}
    }
    view
}

/// `connection_view` with the display flag the list and edit routes fold in, last.
pub fn connection_view_flagged(row: &ConnectionRow, reserved_ports: &[u16], auto_provisioned: bool) -> Value {
    let mut view = connection_view(row, reserved_ports);
    put(&mut view, "autoProvisioned", auto_provisioned);
    Value::Object(view)
}

#[cfg(test)]
mod tests;
