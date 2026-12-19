//! Validation of an api-key or bearer connection create. TS: `validateConnectionInput` and `createConnection` (`connections/store.ts`).
//!
//! The pure half: it judges the input and returns what to store (trimmed), with fixed refusal text. Encrypting the secret and
//! writing the row belong to the caller.

use serde_json::Value;

use super::header::validate_api_key_header_name;
use super::host::{is_non_blank, validate_connection_host, HostKind};
use crate::enums::ConnectionAuthScheme;
use crate::number::js_trim;
use crate::secret::Secret;

pub const NAME_MAX: usize = 200;
pub const SECRET_MAX: usize = 8192;

/// The submitted fields of a create, the way the route read them: the three strings and the scheme are known, the rest is whatever the body held.
pub struct NewInput<'a> {
    pub name: &'a str,
    pub host: &'a str,
    pub auth_scheme: &'a ConnectionAuthScheme,
    pub secret: &'a str,
    pub allow_plain_http: Option<&'a Value>,
    pub api_key_header: Option<&'a Value>,
}

/// What a valid create stores: every text trimmed, a blank or absent header as `None`.
#[derive(Debug, PartialEq, Eq)]
pub struct NewFields {
    pub name: String,
    pub host: String,
    pub secret: Secret,
    pub allow_plain_http: bool,
    pub api_key_header: Option<String>,
}

pub fn validate_new(input: &NewInput<'_>, reserved_ports: &[u16]) -> Result<NewFields, &'static str> {
    if !is_non_blank(Some(input.name), NAME_MAX) {
        return Err("name must be a non-empty string of at most 200 characters");
    }
    let header = match input.api_key_header {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) if js_trim(text).is_empty() => None,
        Some(value) => {
            let name = validate_api_key_header_name(value.as_str())?;
            if *input.auth_scheme != ConnectionAuthScheme::ApiKey {
                return Err("apiKeyHeader applies to an api-key connection only");
            }
            Some(name)
        }
    };
    let plain = match input.allow_plain_http {
        None => false,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => return Err("allowPlainHttp, when given, must be a boolean"),
    };
    validate_connection_host(Some(input.host), if plain { HostKind::Http } else { HostKind::Https }, reserved_ports)?;
    if !is_non_blank(Some(input.secret), SECRET_MAX) {
        return Err("secret must be a non-empty string of at most 8192 characters");
    }
    Ok(NewFields {
        name: js_trim(input.name).to_owned(),
        host: js_trim(input.host).to_owned(),
        secret: Secret::from(js_trim(input.secret)),
        allow_plain_http: plain,
        api_key_header: header,
    })
}

#[cfg(test)]
mod tests;
