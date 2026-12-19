//! Bearer authentication with an API key or a gateway token: parse, read the row by the id the token carries, verify. The store is a seam
//! so a failing one can be tested. TS: `authRunKey` (server.ts 6615-6621), `authenticateApiKey` and `authenticateGatewayToken` (db.ts).
//!
//! A store error is a 500 and never an auth outcome, and malformed, unknown and bad-secret collapse into ONE refusal so a caller cannot tell
//! whether a key id exists. Only a paused or revoked credential, whose secret DID verify, is told apart.

use std::future::Future;
use std::pin::Pin;

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::keys::{ApiKey, ApiKeyRecord, GatewayToken, GatewayTokenRecord};
use loom_contract::number::is_js_space;
use loom_contract::secret::Secret;
use loom_keys::{authenticate_api_key, authenticate_gateway_token, parse_api_key, parse_gateway_token, AuthFailure};
use loom_store::{Store, StoreError};
use serde_json::json;

use crate::error::ApiError;

pub type Lookup<'a, T> = Pin<Box<dyn Future<Output = Result<Option<T>, StoreError>> + Send + 'a>>;

/// Where a credential's row comes from.
pub trait TokenRecords: Send + Sync {
    fn api_key_record(&self, id: String) -> Lookup<'_, ApiKeyRecord>;
    fn gateway_token_record(&self, id: String) -> Lookup<'_, GatewayTokenRecord>;
}

impl TokenRecords for Store {
    fn api_key_record(&self, id: String) -> Lookup<'_, ApiKeyRecord> {
        Box::pin(Store::api_key_record(self, id))
    }

    fn gateway_token_record(&self, id: String) -> Lookup<'_, GatewayTokenRecord> {
        Box::pin(Store::gateway_token_record(self, id))
    }
}

#[derive(Debug)]
pub enum AuthError {
    /// Malformed, unknown or a wrong secret: one outcome.
    Invalid,
    /// The secret verified but the credential is paused or revoked.
    Inactive(AuthFailure),
    Store(StoreError),
}

impl From<AuthFailure> for AuthError {
    fn from(failure: AuthFailure) -> Self {
        match failure {
            AuthFailure::Paused | AuthFailure::Revoked => Self::Inactive(failure),
            AuthFailure::Malformed | AuthFailure::Unknown | AuthFailure::BadSecret => Self::Invalid,
        }
    }
}

impl AuthError {
    /// The reply to an API-key caller: 401 `invalid API key` for `Invalid`, 403 naming the status for a deactivated key, 500 for a store fault.
    pub fn api_key_response(&self) -> Response {
        match self {
            Self::Invalid => (StatusCode::UNAUTHORIZED, Json(json!({ "error": "invalid API key" }))).into_response(),
            Self::Inactive(why) => (StatusCode::FORBIDDEN, Json(json!({ "error": format!("API key {}", why.as_str()) }))).into_response(),
            Self::Store(e) => ApiError::from_error(e).into_response(),
        }
    }
}

/// The API key's own bearer rule: `Bearer ` (one space, this case) then the key, trimmed and non-empty.
pub fn api_key_bearer(authorization: Option<&str>) -> Option<&str> {
    let token = authorization?.strip_prefix("Bearer ")?.trim_matches(is_js_space);
    (!token.is_empty()).then_some(token)
}

/// Authenticates the key in `bearer` (the raw key text). A token that does not parse is refused before the store is read.
pub async fn api_key_from_bearer(records: &dyn TokenRecords, bearer: Option<&str>) -> Result<ApiKey, AuthError> {
    let parsed = parse_api_key(bearer.ok_or(AuthFailure::Malformed)?)?;
    let record = records.api_key_record(parsed.id.clone()).await.map_err(AuthError::Store)?;
    Ok(authenticate_api_key(&parsed, record)?)
}

/// Authenticates the gateway token in `token`. A paused or revoked token is `Inactive`, any other refusal `Invalid`; the wall answers every one alike and never says why.
pub async fn gateway_token_from_bearer(records: &dyn TokenRecords, token: Option<&str>) -> Result<GatewayToken, AuthError> {
    verified_gateway_token(records, token).await.map(|(token, _)| token)
}

/// `gateway_token_from_bearer`, with the stored hash of the record that verified: it changes on every rotation, so a socket opened under it can
/// later tell whether the secret it was admitted with is still the token's.
pub async fn verified_gateway_token(records: &dyn TokenRecords, token: Option<&str>) -> Result<(GatewayToken, Secret), AuthError> {
    let parsed = parse_gateway_token(token.ok_or(AuthFailure::Malformed)?)?;
    let record = records.gateway_token_record(parsed.id.clone()).await.map_err(AuthError::Store)?;
    let generation = record.as_ref().map(|r| r.hash.clone()).unwrap_or_default();
    Ok((authenticate_gateway_token(&parsed, record)?, generation))
}

#[cfg(test)]
pub(crate) mod fake {
    use std::collections::HashMap;
    use std::sync::Mutex;

    use loom_contract::enums::KeyStatus;
    use loom_contract::keys::ApiKeyCaps;
    use loom_keys::{mint_credential, TokenKind};

    use super::*;

    /// In-memory rows, a log of the ids asked for, and a switch that makes every read fail.
    #[derive(Default)]
    pub struct Records {
        api: HashMap<String, ApiKeyRecord>,
        gateway: HashMap<String, GatewayTokenRecord>,
        pub asked: Mutex<Vec<String>>,
        pub fail: std::sync::atomic::AtomicBool,
    }

    impl Records {
        /// A stored key with this status; returns its plaintext token.
        pub fn add_api_key(&mut self, status: KeyStatus) -> String {
            let minted = mint_credential(TokenKind::ApiKey, None).unwrap();
            let key = ApiKey {
                id: minted.id.clone(),
                project_id: "p".into(),
                name: "n".into(),
                endpoint_agent_ids: vec![],
                caps: ApiKeyCaps { max_concurrent_runs: None, daily_token_cap: None, daily_spend_cap: None },
                status,
                created_at: "t".into(),
                rotated_at: None,
            };
            self.api.insert(minted.id, ApiKeyRecord { key, salt: minted.salt, hash: minted.hash.into() });
            minted.plaintext.as_str().to_owned()
        }

        pub fn add_gateway_token(&mut self, status: KeyStatus) -> (String, String) {
            let minted = mint_credential(TokenKind::Gateway, None).unwrap();
            let token = GatewayToken { id: minted.id.clone(), name: "n".into(), status, created_at: "t".into(), rotated_at: None };
            self.gateway.insert(minted.id.clone(), GatewayTokenRecord { token, salt: minted.salt, hash: minted.hash.into() });
            (minted.id, minted.plaintext.as_str().to_owned())
        }

        fn read<T: Clone>(&self, rows: &HashMap<String, T>, id: String) -> Result<Option<T>, StoreError> {
            self.asked.lock().unwrap().push(id.clone());
            if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(StoreError::ThreadGone);
            }
            Ok(rows.get(&id).cloned())
        }
    }

    impl TokenRecords for Records {
        fn api_key_record(&self, id: String) -> Lookup<'_, ApiKeyRecord> {
            Box::pin(std::future::ready(self.read(&self.api, id)))
        }

        fn gateway_token_record(&self, id: String) -> Lookup<'_, GatewayTokenRecord> {
            Box::pin(std::future::ready(self.read(&self.gateway, id)))
        }
    }
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;
    use loom_contract::enums::KeyStatus;
    use loom_keys::{mint_credential, TokenKind};

    use super::fake::Records;
    use super::*;

    async fn body(r: Response) -> (StatusCode, String) {
        let status = r.status();
        (status, String::from_utf8(axum::body::to_bytes(r.into_body(), usize::MAX).await.unwrap().to_vec()).unwrap())
    }

    /// R1: three steps, the row read by the id the token carries, then the secret verified against it.
    #[tokio::test]
    async fn a_valid_key_authenticates_after_one_read_of_the_row_named_by_the_token() {
        let mut r = Records::default();
        let token = r.add_api_key(KeyStatus::Active);
        let key = api_key_from_bearer(&r, Some(&token)).await.unwrap();
        let id = token.strip_prefix("lrk_").unwrap().split_once('.').unwrap().0;
        assert_eq!((key.id.as_str(), r.asked.lock().unwrap().as_slice()), (id, [id.to_owned()].as_slice()));
        let (gid, gtoken) = r.add_gateway_token(KeyStatus::Active);
        let gw = gateway_token_from_bearer(&r, Some(&gtoken)).await.unwrap();
        assert_eq!(gw.id, gid);
    }

    #[tokio::test]
    async fn a_credential_of_the_other_kind_is_refused_and_reads_no_row() {
        let mut r = Records::default();
        let api = r.add_api_key(KeyStatus::Active);
        let (_, gateway) = r.add_gateway_token(KeyStatus::Active);
        assert!(matches!(api_key_from_bearer(&r, Some(&gateway)).await, Err(AuthError::Invalid)));
        assert!(matches!(gateway_token_from_bearer(&r, Some(&api)).await, Err(AuthError::Invalid)));
        assert!(r.asked.lock().unwrap().is_empty());
    }

    /// R2: malformed, unknown and a wrong secret are one answer; a deactivated credential with the right secret is a 403.
    #[tokio::test]
    async fn the_three_invalid_shapes_answer_with_byte_identical_401s_and_a_deactivated_key_with_a_403() {
        let mut r = Records::default();
        let real = r.add_api_key(KeyStatus::Active);
        let (id, _) = real.strip_prefix("lrk_").and_then(|t| t.split_once('.')).map(|(i, s)| (i.to_owned(), s.to_owned())).unwrap();
        let unknown = mint_credential(TokenKind::ApiKey, None).unwrap().plaintext.as_str().to_owned();
        let wrong_secret = format!("lrk_{id}.not-the-secret");
        let mut replies = Vec::new();
        for presented in [None, Some("garbage"), Some("lrk_"), Some("lrk_x"), Some(unknown.as_str()), Some(wrong_secret.as_str())] {
            let e = api_key_from_bearer(&r, presented).await.unwrap_err();
            let res = e.api_key_response();
            let headers = format!("{:?}", res.headers());
            let (status, text) = body(res).await;
            replies.push((status, text, headers));
        }
        assert!(replies.windows(2).all(|w| w[0] == w[1]), "{replies:?}");
        assert_eq!((replies[0].0, replies[0].1.as_str()), (StatusCode::UNAUTHORIZED, r#"{"error":"invalid API key"}"#));
        for (status, label) in [(KeyStatus::Paused, "paused"), (KeyStatus::Revoked, "revoked")] {
            let token = r.add_api_key(status);
            let e = api_key_from_bearer(&r, Some(&token)).await.unwrap_err();
            let (code, text) = body(e.api_key_response()).await;
            assert_eq!((code, text), (StatusCode::FORBIDDEN, format!(r#"{{"error":"API key {label}"}}"#)));
        }
    }

    #[tokio::test]
    async fn a_wrong_secret_never_reveals_that_the_key_is_paused_and_a_status_outside_the_three_is_refused_as_revoked() {
        let mut r = Records::default();
        let paused = r.add_api_key(KeyStatus::Paused);
        let id = paused.strip_prefix("lrk_").and_then(|t| t.split_once('.')).unwrap().0.to_owned();
        let wrong = api_key_from_bearer(&r, Some(&format!("lrk_{id}.nope"))).await.unwrap_err();
        assert_eq!(body(wrong.api_key_response()).await.0, StatusCode::UNAUTHORIZED);
        let odd = r.add_api_key(KeyStatus::Other("Active".into()));
        let e = api_key_from_bearer(&r, Some(&odd)).await.unwrap_err();
        assert_eq!(body(e.api_key_response()).await, (StatusCode::FORBIDDEN, r#"{"error":"API key revoked"}"#.to_owned()));
    }

    #[tokio::test]
    async fn a_gateway_token_that_is_paused_or_revoked_is_inactive() {
        let mut r = Records::default();
        for status in [KeyStatus::Paused, KeyStatus::Revoked] {
            let (_, token) = r.add_gateway_token(status);
            assert!(matches!(gateway_token_from_bearer(&r, Some(&token)).await, Err(AuthError::Inactive(_))));
        }
        assert!(matches!(gateway_token_from_bearer(&r, None).await, Err(AuthError::Invalid)));
    }

    /// R3: a store error is a 500, for both kinds, and never a 401; a malformed token never reaches the store, so it stays a 401.
    #[tokio::test]
    async fn a_store_error_is_a_500_for_both_kinds_while_a_malformed_token_is_still_a_401() {
        let mut r = Records::default();
        let key = r.add_api_key(KeyStatus::Active);
        let (_, gw) = r.add_gateway_token(KeyStatus::Active);
        r.fail.store(true, std::sync::atomic::Ordering::SeqCst);
        let failures =
            [api_key_from_bearer(&r, Some(&key)).await.unwrap_err(), gateway_token_from_bearer(&r, Some(&gw)).await.unwrap_err()];
        for e in failures {
            assert!(matches!(e, AuthError::Store(_)), "{e:?}");
            let (status, text) = body(e.api_key_response()).await;
            assert_eq!((status, text.as_str()), (StatusCode::INTERNAL_SERVER_ERROR, r#"{"error":"internal error"}"#));
        }
        let asked_before = r.asked.lock().unwrap().len();
        let malformed = api_key_from_bearer(&r, Some("lrk_nodot")).await.unwrap_err();
        assert_eq!(body(malformed.api_key_response()).await.0, StatusCode::UNAUTHORIZED);
        assert!(matches!(gateway_token_from_bearer(&r, Some("garbage")).await, Err(AuthError::Invalid)));
        assert_eq!(r.asked.lock().unwrap().len(), asked_before, "a malformed token read nothing");
    }

    #[test]
    fn the_api_key_bearer_header_is_bearer_space_then_a_trimmed_non_empty_key() {
        assert_eq!(api_key_bearer(Some("Bearer lrk_a.b")), Some("lrk_a.b"));
        assert_eq!(api_key_bearer(Some("Bearer   lrk_a.b  ")), Some("lrk_a.b"));
        for bad in
            [None, Some("bearer lrk_a.b"), Some("Bearer"), Some("Bearer "), Some("Bearer    "), Some("Basic lrk_a.b"), Some("lrk_a.b")]
        {
            assert_eq!(api_key_bearer(bad), None, "{bad:?}");
        }
    }
}
