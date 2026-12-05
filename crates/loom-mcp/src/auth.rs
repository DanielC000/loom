//! Who may call `/mcp/:sessionId`: the session's own bearer token, and a session that mounts the task tools.

use std::collections::HashMap;
use std::path::Path;

use loom_contract::error::{Classify, ErrorKind};
use loom_store::{Store, StoreError};
use subtle::ConstantTimeEq;

/// The caller of one MCP request. Its fields are private and only [`authorize`] builds one, so a handler never serves a caller that was not checked.
#[derive(Debug, Clone)]
pub struct McpCaller {
    session_id: String,
    project_id: String,
}

impl McpCaller {
    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn project_id(&self) -> &str {
        &self.project_id
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Denied {
    #[error("unauthorized")]
    Unauthorized,
    #[error("unknown or expired session")]
    UnknownSession,
    #[error(transparent)]
    Store(#[from] StoreError),
}

impl Classify for Denied {
    fn kind(&self) -> ErrorKind {
        match self {
            Self::Unauthorized => ErrorKind::Refusal("unauthorized"),
            Self::UnknownSession => ErrorKind::NotFound,
            Self::Store(e) => e.kind(),
        }
    }
}

/// Checks a session's bearer token.
pub trait TokenCheck: Send + Sync {
    fn verify(&self, session_id: &str, token: &str) -> bool;
}

/// Tokens fixed at boot: the slice has no sessions of its own to mint them.
#[derive(Debug, Default)]
pub struct StaticTokens(HashMap<String, String>);

impl StaticTokens {
    pub fn new(tokens: HashMap<String, String>) -> Self {
        Self(tokens)
    }

    /// Reads a `{ "<sessionId>": "<token>" }` file; a missing or malformed file yields no tokens, so every call is refused.
    #[allow(clippy::disallowed_methods)] // read once at boot, before the gateway serves
    pub fn from_file(path: &Path) -> Self {
        let Ok(raw) = std::fs::read_to_string(path) else { return Self::default() };
        match serde_json::from_str(&raw) {
            Ok(map) => Self(map),
            Err(e) => {
                tracing::warn!(error = %e, "the MCP token file is malformed, so every MCP call will be refused");
                Self::default()
            }
        }
    }
}

impl TokenCheck for StaticTokens {
    fn verify(&self, session_id: &str, token: &str) -> bool {
        // an unknown session still costs one comparison, so timing does not reveal which ids exist
        let expected = self.0.get(session_id).map_or(&[][..], String::as_bytes);
        let same: bool = expected.ct_eq(token.as_bytes()).into();
        same && self.0.contains_key(session_id)
    }
}

/// The token of an `Authorization: Bearer <token>` header (the scheme is case-insensitive).
pub fn bearer_token(header: Option<&str>) -> Option<&str> {
    let h = header?;
    let (scheme, rest) = h.split_once(char::is_whitespace)?;
    let token = rest.trim_start();
    (scheme.eq_ignore_ascii_case("bearer") && !token.is_empty()).then_some(token)
}

pub async fn authorize(store: &Store, tokens: &dyn TokenCheck, session_id: &str, authorization: Option<&str>) -> Result<McpCaller, Denied> {
    let token = bearer_token(authorization).ok_or(Denied::Unauthorized)?;
    if !tokens.verify(session_id, token) {
        return Err(Denied::Unauthorized);
    }
    let project_id = store.session_project(session_id.to_owned()).await?.ok_or(Denied::UnknownSession)?;
    Ok(McpCaller { session_id: session_id.to_owned(), project_id })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tokens() -> StaticTokens {
        StaticTokens::new(HashMap::from([("s1".to_owned(), "secret".to_owned())]))
    }

    #[test]
    fn only_the_sessions_own_token_verifies() {
        let t = tokens();
        assert!(t.verify("s1", "secret"));
        assert!(!t.verify("s1", "secre"));
        assert!(!t.verify("s1", ""));
        assert!(!t.verify("s2", "secret"));
        assert!(!t.verify("", ""));
    }

    #[test]
    fn a_missing_file_refuses_everything() {
        let t = StaticTokens::from_file(Path::new("does-not-exist.json"));
        assert!(!t.verify("s1", "secret"));
    }

    #[test]
    fn the_bearer_header_is_parsed_case_insensitively() {
        assert_eq!(bearer_token(Some("Bearer abc")), Some("abc"));
        assert_eq!(bearer_token(Some("bearer   abc")), Some("abc"));
        assert_eq!(bearer_token(Some("Basic abc")), None);
        assert_eq!(bearer_token(Some("Bearer ")), None);
        assert_eq!(bearer_token(Some("Bearer")), None);
        assert_eq!(bearer_token(None), None);
    }
}
