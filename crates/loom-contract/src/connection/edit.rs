//! The owner edit of an api-key, bearer or oauth2 connection. TS: `updateConnection` (`connections/store.ts`).
//!
//! The pure planner: it judges a submitted patch against the stored row and returns the columns to write plus the audit facts, or the
//! one refusal the reference raises first. The secret is write-only: absent, null or blank means unchanged, and it appears nowhere in
//! the plan except as the ciphertext the caller's `encrypt` produced. The audit names fields and `secretRotated`, never a value.

use serde_json::{Map, Value};

use super::header::validate_api_key_header_name;
use super::host::{is_non_blank, validate_connection_host, HostKind, HOST_MAX};
use super::new::{NAME_MAX, SECRET_MAX};
use super::{ConnectionInputError, ConnectionPatch, ConnectionRow};
use crate::agent::CodexProvider;
use crate::config::schema::js_key_order;
use crate::enums::ConnectionAuthScheme;
use crate::maybe::Maybe;
use crate::number::js_trim;
use crate::profile::codex_provider::{codex_provider_binding_error, ConnectionFacts};
use crate::secret::Secret;

/// A dependency the planner needed failed (a read or the encryption); the caller has already logged it. Never shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Fault;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EditError {
    Input(ConnectionInputError),
    Fault,
}

impl From<ConnectionInputError> for EditError {
    fn from(e: ConnectionInputError) -> Self {
        Self::Input(e)
    }
}

/// The profiles and the resumable sessions whose `codexProvider` names one connection: a profile's name, a session's id, and the provider.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct CodexUsers {
    pub profiles: Vec<(String, CodexProvider)>,
    pub sessions: Vec<(String, CodexProvider)>,
}

/// What the planner reads and does that is not pure.
pub struct EditEnv<'a> {
    /// The daemon's own ports (listen port and the remote-access proxy port).
    pub reserved_ports: &'a [u16],
    /// The id of the oldest connection holding exactly this name.
    pub name_owner: &'a dyn Fn(&str) -> Result<Option<String>, Fault>,
    /// The profiles and resumable sessions bound to a connection id as their codex provider.
    pub codex_users: &'a dyn Fn(&str) -> Result<CodexUsers, Fault>,
    /// The envelope of a plaintext secret.
    pub encrypt: &'a dyn Fn(&str) -> Result<Secret, Fault>,
}

#[derive(Debug, Default)]
pub struct ConnectionEdit {
    /// `None` when nothing changed: the row is not written.
    pub patch: Option<ConnectionPatch>,
    pub changed_fields: Vec<&'static str>,
    pub secret_rotated: bool,
}

impl ConnectionEdit {
    /// The detail of the `connection_updated` event: field names and whether the secret rotated, never a value. `None` when nothing changed.
    pub fn audit_detail(&self, connection_id: &str) -> Option<Value> {
        if self.changed_fields.is_empty() && !self.secret_rotated {
            return None;
        }
        Some(serde_json::json!({ "connectionId": connection_id, "fields": self.changed_fields, "secretRotated": self.secret_rotated }))
    }
}

const IMMUTABLE: [&str; 9] = ["projectId", "provider", "clientId", "clientSecret", "authUrl", "tokenUrl", "scopes", "createdAt", "id"];

fn refuse(message: impl Into<String>) -> EditError {
    ConnectionInputError::invalid(message).into()
}

fn string_of(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str)
}

fn edited_name(value: &Value) -> Result<String, EditError> {
    match value.as_str().filter(|v| is_non_blank(Some(v), NAME_MAX)) {
        Some(name) => Ok(js_trim(name).to_owned()),
        None => Err(refuse("name must be a non-empty string of at most 200 characters")),
    }
}

fn check_keys(row: &ConnectionRow, patch: &Map<String, Value>) -> Result<(), EditError> {
    let editable: &[&str] = if row.auth_scheme == ConnectionAuthScheme::Oauth2 {
        &["name", "host"]
    } else {
        &["name", "host", "authScheme", "secret", "allowPlainHttp", "apiKeyHeader"]
    };
    for key in js_key_order(patch.keys()) {
        if editable.contains(&key.as_str()) {
            continue;
        }
        let echoes_own_scope = match (patch.get(key), &row.project_id) {
            (Some(Value::String(sent)), Some(own)) => sent == own,
            (Some(Value::Null), None) => true,
            _ => false,
        };
        if key == "projectId" && echoes_own_scope {
            continue;
        }
        let kind = if IMMUTABLE.contains(&key.as_str()) || key == "secret" { "immutable" } else { "unsupported" };
        return Err(refuse(format!(
            "{key} cannot be changed on a {} connection ({kind}; editable: {}) — delete and re-create the connection to change it",
            row.auth_scheme.as_str(),
            editable.join(", ")
        )));
    }
    Ok(())
}

/// A host change must keep every codex binding true: the same rule the profile routes and the codex spawn apply, run against the new host.
fn assert_host_keeps_codex_bindings(
    row: &ConnectionRow,
    host: &str,
    scheme: &ConnectionAuthScheme,
    env: &EditEnv<'_>,
) -> Result<(), EditError> {
    let users = (env.codex_users)(&row.id)?;
    let facts = ConnectionFacts { host: host.to_owned(), auth_scheme: scheme.as_str().to_owned() };
    let broken = |users: &[(String, CodexProvider)], label: &dyn Fn(&str) -> String| -> Vec<String> {
        users.iter().filter(|(_, cp)| codex_provider_binding_error(cp, Some(&facts)).is_some()).map(|(who, _)| label(who)).collect()
    };
    let profiles = broken(&users.profiles, &|name| format!("\"{name}\""));
    let sessions = broken(&users.sessions, &|id| id.chars().take(8).collect());
    let mut who = Vec::new();
    if !profiles.is_empty() {
        who.push(format!("profile(s) {}", profiles.join(", ")));
    }
    if !sessions.is_empty() {
        who.push(format!("resumable session(s) {}", sessions.join(", ")));
    }
    if who.is_empty() {
        return Ok(());
    }
    Err(ConnectionInputError::conflict(format!(
        "host change refused: {} use this connection as their codexProvider and the new host no longer matches the provider's baseUrl host — update or retire those first",
        who.join(" and ")
    ))
    .into())
}

pub fn plan_edit(row: Option<&ConnectionRow>, patch: &Map<String, Value>, env: &EditEnv<'_>) -> Result<ConnectionEdit, EditError> {
    let row = row.ok_or_else(|| ConnectionInputError::not_found("no connection with that id"))?;
    if row.auth_scheme == ConnectionAuthScheme::Ssh {
        return Err(refuse("an ssh connection is edited through PUT /api/connections/:id/ssh"));
    }
    check_keys(row, patch)?;
    let mut next = ConnectionPatch::default();
    let mut changed: Vec<&'static str> = Vec::new();

    if let Some(value) = patch.get("name") {
        let name = edited_name(value)?;
        if name != row.name {
            if (env.name_owner)(&name)?.is_some_and(|owner| owner != row.id) {
                return Err(ConnectionInputError::conflict("a connection with that name already exists").into());
            }
            next.name = Some(name);
            changed.push("name");
        }
    }

    let mut scheme = row.auth_scheme.clone();
    if let Some(value) = patch.get("authScheme") {
        scheme = match value.as_str() {
            Some("api-key") => ConnectionAuthScheme::ApiKey,
            Some("bearer") => ConnectionAuthScheme::Bearer,
            _ => return Err(refuse("authScheme must be 'api-key' or 'bearer'")),
        };
        if scheme != row.auth_scheme {
            next.auth_scheme = Some(scheme.clone());
            changed.push("authScheme");
        }
    }

    let mut plain_http = row.allow_plain_http;
    if let Some(value) = patch.get("allowPlainHttp") {
        let Value::Bool(flag) = value else { return Err(refuse("allowPlainHttp, when given, must be a boolean")) };
        if *flag != row.allow_plain_http {
            plain_http = *flag;
            next.allow_plain_http = Some(plain_http);
            changed.push("allowPlainHttp");
        }
    }

    if let Some(value) = patch.get("apiKeyHeader") {
        let blank = value.is_null() || value.as_str().is_some_and(|s| js_trim(s).is_empty());
        if blank {
            if row.api_key_header.is_some() {
                next.api_key_header = Maybe::Null;
                changed.push("apiKeyHeader");
            }
        } else {
            let name = validate_api_key_header_name(value.as_str()).map_err(refuse)?;
            if scheme != ConnectionAuthScheme::ApiKey {
                return Err(refuse("apiKeyHeader applies to an api-key connection only"));
            }
            if row.api_key_header.as_deref() != Some(name.as_str()) {
                next.api_key_header = Maybe::Value(name);
                changed.push("apiKeyHeader");
            }
        }
    }
    if scheme != ConnectionAuthScheme::ApiKey && row.api_key_header.is_some() && next.api_key_header.is_absent() {
        next.api_key_header = Maybe::Null;
        changed.push("apiKeyHeader");
    }

    let host_kind = if plain_http { HostKind::Http } else { HostKind::Https };
    let flag_changed = plain_http != row.allow_plain_http;
    match patch.get("host") {
        None if flag_changed => validate_connection_host(Some(&row.host), host_kind, env.reserved_ports).map_err(refuse)?,
        None => {}
        Some(value) => {
            let submitted = string_of(Some(value));
            let shape = validate_connection_host(submitted, host_kind, env.reserved_ports);
            let host = submitted.map_or("", js_trim);
            if let Err(reason) = shape {
                if host != row.host || flag_changed {
                    return Err(refuse(reason));
                }
            }
            if !is_non_blank(submitted, HOST_MAX) {
                return Err(refuse("host must be a non-empty string of at most 300 characters"));
            }
            if host != row.host {
                assert_host_keeps_codex_bindings(row, host, &scheme, env)?;
                next.host = Some(host.to_owned());
                changed.push("host");
            }
        }
    }

    let mut secret_rotated = false;
    match patch.get("secret") {
        None | Some(Value::Null) => {}
        Some(Value::String(text)) => {
            if !js_trim(text).is_empty() {
                if !is_non_blank(Some(text), SECRET_MAX) {
                    return Err(refuse("secret must be at most 8192 characters"));
                }
                next.secret_blob = Some((env.encrypt)(js_trim(text))?);
                secret_rotated = true;
            }
        }
        Some(_) => return Err(refuse("secret, when given, must be a string")),
    }

    let patch = (!changed.is_empty() || secret_rotated).then_some(next);
    Ok(ConnectionEdit { patch, changed_fields: changed, secret_rotated })
}

impl From<Fault> for EditError {
    fn from(_: Fault) -> Self {
        Self::Fault
    }
}

#[cfg(test)]
mod tests;
