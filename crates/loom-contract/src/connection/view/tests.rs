use serde_json::Value;

use super::*;
use crate::connection::testing::row;

fn keys(view: &Map<String, Value>) -> Vec<&str> {
    view.keys().map(String::as_str).collect()
}

const BASE: [&str; 6] = ["id", "name", "host", "authScheme", "projectId", "createdAt"];

#[test]
fn an_api_key_view_is_the_six_base_keys_and_never_the_secret() {
    let view = connection_view(&row(ConnectionAuthScheme::ApiKey), &[]);
    assert_eq!(keys(&view), BASE);
    assert!(!Value::Object(view).to_string().contains("CIPHER-OLD"));
}

#[test]
fn the_optional_flags_are_present_only_when_set_and_in_the_reference_order() {
    let mut stored = row(ConnectionAuthScheme::ApiKey);
    stored.allow_plain_http = true;
    stored.host = "8.8.8.8".into();
    stored.api_key_header = Some("Authorization".into());
    let view = connection_view(&stored, &[]);
    assert_eq!(
        keys(&view),
        [
            "id",
            "name",
            "host",
            "authScheme",
            "projectId",
            "createdAt",
            "invalidHost",
            "invalidHostReason",
            "allowPlainHttp",
            "apiKeyHeader",
            "invalidApiKeyHeader",
            "invalidApiKeyHeaderReason"
        ]
    );
    assert_eq!(view["invalidApiKeyHeaderReason"], INVALID_STORED_REASON);
}

#[test]
fn a_header_and_the_plain_http_flag_show_only_on_the_schemes_that_use_them() {
    let mut bearer = row(ConnectionAuthScheme::Bearer);
    bearer.api_key_header = Some("X-Token".into());
    bearer.allow_plain_http = true;
    bearer.host = "192.168.1.5".into();
    let view = connection_view(&bearer, &[]);
    assert_eq!(keys(&view), ["id", "name", "host", "authScheme", "projectId", "createdAt", "allowPlainHttp"]);
    let mut keyed = row(ConnectionAuthScheme::ApiKey);
    keyed.api_key_header = Some(String::new());
    assert_eq!(keys(&connection_view(&keyed, &[])), BASE, "an empty stored header is the default");
}

#[test]
fn a_stored_host_is_judged_under_the_connections_own_form() {
    let mut stored = row(ConnectionAuthScheme::ApiKey);
    stored.host = "https://legacy.example".into();
    let view = connection_view(&stored, &[]);
    assert_eq!(
        (view["invalidHost"].clone(), view["invalidHostReason"].as_str().map(|r| r.starts_with("host must be host"))),
        (Value::Bool(true), Some(true))
    );
    let mut own_port = row(ConnectionAuthScheme::Bearer);
    own_port.allow_plain_http = true;
    own_port.host = "127.0.0.1:4317".into();
    assert_eq!(connection_view(&own_port, &[4317])["invalidHostReason"], "refused: the host points at this daemon's own port");
    assert!(!connection_view(&own_port, &[]).contains_key("invalidHost"));
}

#[test]
fn an_oauth2_view_adds_its_non_secret_state() {
    let mut stored = row(ConnectionAuthScheme::Oauth2);
    stored.provider = Some("google".into());
    stored.scopes = Some(" a  b\tc ".into());
    stored.token_expires_at = Some("2030-01-01T00:00:00.000Z".into());
    stored.oauth_needs_reauth = true;
    stored.client_id = Some("CLIENT-ID".into());
    let view = connection_view(&stored, &[]);
    assert_eq!(&keys(&view)[6..], ["provider", "scopes", "connected", "tokenExpiresAt", "needsReauth"]);
    assert_eq!(view["scopes"], serde_json::json!(["a", "b", "c"]));
    assert_eq!((view["connected"].clone(), view["needsReauth"].clone()), (Value::Bool(true), Value::Bool(true)));
    assert!(!Value::Object(view).to_string().contains("CLIENT-ID"));
    let fresh = connection_view(&row(ConnectionAuthScheme::Oauth2), &[]);
    assert_eq!(
        (fresh.get("provider"), fresh["scopes"].clone(), fresh["connected"].clone(), fresh["tokenExpiresAt"].clone()),
        (None, serde_json::json!([]), Value::Bool(false), Value::Null)
    );
}

#[test]
fn an_ssh_view_adds_its_usage_config_and_omits_what_is_unset() {
    let mut stored = row(ConnectionAuthScheme::Ssh);
    stored.host = "box.example.com".into();
    stored.ssh_port = Some(2222);
    stored.ssh_user = Some("deploy".into());
    stored.ssh_command_allowlist = "[{\"kind\":\"exact\",\"pattern\":\"ls\"}]".into();
    stored.ssh_risky_patterns = "not json".into();
    let view = connection_view(&stored, &[]);
    assert_eq!(&keys(&view)[6..], ["port", "user", "readOnly", "shellSyntax", "commandAllowlist", "riskyCommandPatterns"]);
    assert_eq!(view["commandAllowlist"], serde_json::json!([{ "kind": "exact", "pattern": "ls" }]));
    assert_eq!(view["riskyCommandPatterns"], serde_json::json!([]), "a malformed column reads as an empty list");
}

#[test]
fn the_flagged_view_puts_auto_provisioned_last() {
    let flagged = connection_view_flagged(&row(ConnectionAuthScheme::ApiKey), &[], false);
    let keys: Vec<&str> = flagged.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys.last(), Some(&"autoProvisioned"));
    assert_eq!(flagged["autoProvisioned"], false);
}
