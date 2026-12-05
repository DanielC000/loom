//! Connections (the credential store), owner-added capability definitions and project links.

use serde::Serialize;

use crate::enums::ConnectionAuthScheme;
use crate::secret::Secret;

/// A stored connection with its ciphertext. It is deliberately not `Serialize`: nothing may put `secret_blob` on the
/// wire, so the REST layer maps it to a masked view.
#[derive(Debug, Clone, PartialEq)]
pub struct ConnectionRow {
    pub id: String,
    pub name: String,
    pub host: String,
    pub auth_scheme: ConnectionAuthScheme,
    pub secret_blob: Secret,
    pub created_at: String,
    pub provider: Option<String>,
    pub client_id: Option<String>,
    pub auth_url: Option<String>,
    pub token_url: Option<String>,
    pub scopes: Option<String>,
    pub token_expires_at: Option<String>,
    pub oauth_needs_reauth: bool,
    pub project_id: Option<String>,
    pub ssh_port: Option<i64>,
    pub ssh_user: Option<String>,
    pub ssh_host_key_fingerprint: Option<String>,
    /// An unexpected NULL reads as read-only (fails closed).
    pub ssh_read_only: bool,
    pub ssh_shell_syntax: bool,
    pub ssh_command_allowlist: String,
    pub ssh_risky_patterns: String,
    /// Anything but `1` means https only.
    pub allow_plain_http: bool,
    pub api_key_header: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityDefRow {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub transport: String,
    pub kind: String,
    pub provision_json: String,
    pub tool_allowlist_json: String,
    pub wants_scratch_dir: bool,
    pub requires_connection: bool,
    pub secret_env_var: Option<String>,
    pub pass_env: Vec<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectLink {
    pub id: String,
    pub project_a_id: String,
    pub project_b_id: String,
    pub created_at: String,
}

/// The pair in the order it is stored: the smaller id first, so a link exists once whichever side declared it.
pub fn canonical_link_pair<'a>(a: &'a str, b: &'a str) -> (&'a str, &'a str) {
    if a <= b {
        (a, b)
    } else {
        (b, a)
    }
}
