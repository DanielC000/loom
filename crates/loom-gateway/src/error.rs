//! The one place an `ErrorKind` becomes a status code and a body.

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::error::{Classify, ErrorKind};
use serde_json::{json, Value};

pub struct ApiError {
    kind: ErrorKind,
    message: String,
    /// A fault whose text is safe to show: the reference answers it with that text, not a bare "internal error".
    shown: bool,
}

impl ApiError {
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into(), shown: false }
    }

    /// A 500 that carries its own message.
    pub fn fault_shown(message: impl Into<String>) -> Self {
        Self { kind: ErrorKind::Fault, message: message.into(), shown: true }
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    pub fn not_found(message: &str) -> Self {
        Self::new(ErrorKind::NotFound, message)
    }

    pub fn from_error<E: Classify + std::fmt::Display>(e: &E) -> Self {
        let kind = e.kind();
        if kind == ErrorKind::Fault {
            tracing::error!(error = %e, "request failed");
        }
        Self::new(kind, e.to_string())
    }
}

/// A refusal's stable reason code decides its status; a code with no entry is a conflict, never silently an auth failure.
fn refusal_status(code: &str) -> StatusCode {
    match code {
        "unauthorized" => StatusCode::UNAUTHORIZED,
        "forbidden" => StatusCode::FORBIDDEN,
        _ => StatusCode::CONFLICT,
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, message) = match self.kind {
            ErrorKind::NotFound => (StatusCode::NOT_FOUND, self.message),
            ErrorKind::Invalid => (StatusCode::BAD_REQUEST, self.message),
            ErrorKind::Refusal(code) => (refusal_status(code), self.message),
            ErrorKind::Conflict => (StatusCode::CONFLICT, self.message),
            ErrorKind::Forbidden => (StatusCode::FORBIDDEN, self.message),
            ErrorKind::Unsupported => (StatusCode::NOT_IMPLEMENTED, self.message),
            ErrorKind::Cancelled => (StatusCode::SERVICE_UNAVAILABLE, self.message),
            ErrorKind::Fault if self.shown => (StatusCode::INTERNAL_SERVER_ERROR, self.message),
            ErrorKind::Fault => (StatusCode::INTERNAL_SERVER_ERROR, "internal error".to_owned()),
        };
        (status, Json(json!({ "error": message }))).into_response()
    }
}

/// A 400 with `message`.
pub(crate) fn invalid(message: impl Into<String>) -> Response {
    ApiError::new(ErrorKind::Invalid, message).into_response()
}

/// The answer to a failed store or contract call, by its own kind.
pub(crate) fn failed<E: Classify + std::fmt::Display>(error: &E) -> Response {
    ApiError::from_error(error).into_response()
}

/// An error nothing in the route catches: Fastify's own default body.
pub(crate) fn unhandled(code: Option<&str>, message: &str) -> Response {
    let mut body = serde_json::Map::new();
    body.insert("statusCode".into(), json!(500));
    if let Some(code) = code {
        body.insert("code".into(), json!(code));
    }
    body.insert("error".into(), json!("Internal Server Error"));
    body.insert("message".into(), json!(message));
    (StatusCode::INTERNAL_SERVER_ERROR, Json(Value::Object(body))).into_response()
}

/// A save refused because of the secret key file (missing while secrets are stored, unreadable, or not creatable): a 409 carrying the
/// error's own path-free text and its stable `code`, so a client can say "restore the original secret.key". `None` for any other error.
/// TS `secretKeyRefusal`, `gateway/server.ts:1920`. @decision 6ad95cfe
pub(crate) fn secret_key_refusal(error: &loom_keys::KeysError) -> Option<Response> {
    let code = error.refusal_code()?;
    Some((StatusCode::CONFLICT, Json(json!({ "error": error.to_string(), "code": code }))).into_response())
}

/// A credential that could not be minted is a 500 whose text names nothing; the log line names the kind that failed.
pub(crate) fn mint_failed(kind: loom_keys::TokenKind, error: &loom_keys::KeysError) -> Response {
    tracing::error!(%error, credential = ?kind, "minting a credential failed");
    ApiError::new(ErrorKind::Fault, "internal error").into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_refusal_code_has_its_own_status_and_an_unknown_one_is_a_conflict() {
        assert_eq!(refusal_status("unauthorized"), StatusCode::UNAUTHORIZED);
        assert_eq!(refusal_status("forbidden"), StatusCode::FORBIDDEN);
        assert_eq!(refusal_status("ungated_landing_check_failed"), StatusCode::CONFLICT);
    }

    #[test]
    fn each_kind_maps_to_its_status() {
        let status = |kind| ApiError { kind, message: "m".into(), shown: false }.into_response().status();
        assert_eq!(status(ErrorKind::Conflict), StatusCode::CONFLICT);
        assert_eq!(status(ErrorKind::Forbidden), StatusCode::FORBIDDEN);
        assert_eq!(status(ErrorKind::Cancelled), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(status(ErrorKind::Unsupported), StatusCode::NOT_IMPLEMENTED);
        assert_eq!(status(ErrorKind::Fault), StatusCode::INTERNAL_SERVER_ERROR);
    }
}
