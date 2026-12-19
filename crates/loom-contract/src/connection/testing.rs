use super::ConnectionRow;
use crate::enums::ConnectionAuthScheme;

/// A stored connection with the stored defaults, the ciphertext `CIPHER-OLD`, and no optional field set.
pub(crate) fn row(scheme: ConnectionAuthScheme) -> ConnectionRow {
    ConnectionRow {
        id: "c1".into(),
        name: "gh".into(),
        host: "api.github.com".into(),
        auth_scheme: scheme,
        secret_blob: "CIPHER-OLD".into(),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        provider: None,
        client_id: None,
        auth_url: None,
        token_url: None,
        scopes: None,
        token_expires_at: None,
        oauth_needs_reauth: false,
        project_id: None,
        ssh_port: None,
        ssh_user: None,
        ssh_host_key_fingerprint: None,
        ssh_read_only: true,
        ssh_shell_syntax: false,
        ssh_command_allowlist: "[]".into(),
        ssh_risky_patterns: "[]".into(),
        allow_plain_http: false,
        api_key_header: None,
    }
}
