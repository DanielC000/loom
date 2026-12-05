//! The one place an `ErrorKind` becomes a status code and a body.

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::error::{Classify, ErrorKind};
use serde_json::json;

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
