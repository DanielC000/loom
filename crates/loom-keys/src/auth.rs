//! Authenticating a presented API key or gateway token in three steps the caller drives (parse, read the row by its embedded
//! id, `authenticate_*`): verify the secret, THEN apply the status gate. The secret is verified before the status so a wrong secret never reveals whether a credential is
//! paused or revoked. TS: `authenticateApiKey` and `authenticateGatewayToken` (db.ts 6982 and 7071).

use loom_contract::enums::KeyStatus;
use loom_contract::keys::{ApiKey, ApiKeyRecord, GatewayToken, GatewayTokenRecord};
use loom_contract::secret::Secret;

use crate::token::{parse, verify_secret, ParsedToken, TokenKind};

/// Why a credential was refused. `as_str` is the reason the TS callers and the REST layer read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthFailure {
    Malformed,
    Unknown,
    BadSecret,
    Revoked,
    Paused,
}

impl AuthFailure {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Malformed => "malformed",
            Self::Unknown => "unknown",
            Self::BadSecret => "bad-secret",
            Self::Revoked => "revoked",
            Self::Paused => "paused",
        }
    }
}

struct Stored<'a> {
    salt: &'a Secret,
    hash: &'a Secret,
    status: &'a KeyStatus,
}

/// A token of the wrong kind, or a record that is not there, is refused before any secret is compared. Then the secret, then
/// the status: only `active` passes, and a status outside the three is refused (deliberate deviation from TS, which lets it
/// through).
fn authenticate<R>(
    kind: TokenKind,
    presented: &ParsedToken,
    record: Option<R>,
    stored: impl for<'a> Fn(&'a R) -> Stored<'a>,
) -> Result<R, AuthFailure> {
    if presented.kind != kind {
        return Err(AuthFailure::Malformed);
    }
    let record = record.ok_or(AuthFailure::Unknown)?;
    let parsed = presented;
    let s = stored(&record);
    if !verify_secret(parsed.secret.as_str(), s.salt.as_str(), s.hash.as_str()) {
        return Err(AuthFailure::BadSecret);
    }
    match s.status {
        KeyStatus::Active => Ok(record),
        KeyStatus::Paused => Err(AuthFailure::Paused),
        // A status outside the three (a hand-edited or foreign database, "Revoked" in another case) is refused as revoked: TS
        // lets it authenticate, which fails open. Same 403 as a real revoked credential; no new wire reason.
        _ => Err(AuthFailure::Revoked),
    }
}

/// Step 1 of 3: the presented token's shape. A caller then reads the record by `ParsedToken::id` (a store error is the
/// caller's 500, never an auth outcome, which is why the record is passed in rather than fetched by a closure here), then
/// calls `authenticate_api_key`.
pub fn parse_api_key(token: &str) -> Result<ParsedToken, AuthFailure> {
    parse(TokenKind::ApiKey, token).ok_or(AuthFailure::Malformed)
}

pub fn parse_gateway_token(token: &str) -> Result<ParsedToken, AuthFailure> {
    parse(TokenKind::Gateway, token).ok_or(AuthFailure::Malformed)
}

/// `record` is what the store answered for `presented.id` (`None` for an unknown id).
pub fn authenticate_api_key(presented: &ParsedToken, record: Option<ApiKeyRecord>) -> Result<ApiKey, AuthFailure> {
    authenticate(TokenKind::ApiKey, presented, record, |r| Stored { salt: &r.salt, hash: &r.hash, status: &r.key.status }).map(|r| r.key)
}

pub fn authenticate_gateway_token(presented: &ParsedToken, record: Option<GatewayTokenRecord>) -> Result<GatewayToken, AuthFailure> {
    authenticate(TokenKind::Gateway, presented, record, |r| Stored { salt: &r.salt, hash: &r.hash, status: &r.token.status })
        .map(|r| r.token)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::token::mint_credential;
    use loom_contract::keys::ApiKeyCaps;

    fn api_record(id: &str, salt: &str, hash: &str, status: KeyStatus) -> ApiKeyRecord {
        ApiKeyRecord {
            key: ApiKey {
                id: id.to_owned(),
                project_id: "p".into(),
                name: "n".into(),
                endpoint_agent_ids: vec![],
                caps: ApiKeyCaps { max_concurrent_runs: None, daily_token_cap: None, daily_spend_cap: None },
                status,
                created_at: "t".into(),
                rotated_at: None,
            },
            salt: salt.into(),
            hash: hash.into(),
        }
    }

    fn gateway_record(id: &str, salt: &str, hash: &str, status: KeyStatus) -> GatewayTokenRecord {
        GatewayTokenRecord {
            token: GatewayToken { id: id.to_owned(), name: "n".into(), status, created_at: "t".into(), rotated_at: None },
            salt: salt.into(),
            hash: hash.into(),
        }
    }

    fn api_outcome(status: KeyStatus, presented_wrong: bool) -> Result<ApiKey, AuthFailure> {
        let m = mint_credential(TokenKind::ApiKey, Some("k1")).expect("mint");
        let record = api_record("k1", m.salt.as_str(), &m.hash, status);
        let token = if presented_wrong { format!("lrk_k1.{}", "x".repeat(43)) } else { m.plaintext.as_str().to_owned() };
        api(&token, Some(record))
    }

    fn api(token: &str, record: Option<ApiKeyRecord>) -> Result<ApiKey, AuthFailure> {
        authenticate_api_key(&parse_api_key(token)?, record)
    }

    fn gateway(token: &str, record: Option<GatewayTokenRecord>) -> Result<GatewayToken, AuthFailure> {
        authenticate_gateway_token(&parse_gateway_token(token)?, record)
    }

    #[test]
    fn an_active_key_with_the_right_secret_authenticates_and_returns_the_public_key() {
        assert_eq!(api_outcome(KeyStatus::Active, false).map(|k| k.id), Ok("k1".to_owned()));
    }

    #[test]
    fn a_revoked_or_paused_key_with_the_right_secret_names_its_status() {
        assert_eq!(api_outcome(KeyStatus::Revoked, false).map(|k| k.id), Err(AuthFailure::Revoked));
        assert_eq!(api_outcome(KeyStatus::Paused, false).map(|k| k.id), Err(AuthFailure::Paused));
    }

    #[test]
    fn a_wrong_secret_answers_bad_secret_whatever_the_status_so_status_is_never_revealed() {
        for status in [KeyStatus::Active, KeyStatus::Revoked, KeyStatus::Paused] {
            assert_eq!(api_outcome(status, true).map(|k| k.id), Err(AuthFailure::BadSecret));
        }
    }

    #[test]
    fn a_status_outside_the_three_is_refused_as_revoked_unlike_the_reference() {
        for odd in ["frozen", "Revoked", "ACTIVE", "active ", ""] {
            assert_eq!(api_outcome(KeyStatus::Other(odd.into()), false).map(|k| k.id), Err(AuthFailure::Revoked), "{odd:?}");
        }
    }

    #[test]
    fn malformed_and_unknown_are_told_apart() {
        for bad in ["nonsense", "", "lrk_", "lrk_a.", "lrk_.b", "lgw_a.b"] {
            assert_eq!(parse_api_key(bad).map(|p| p.id), Err(AuthFailure::Malformed), "{bad:?}");
        }
        assert_eq!(api("lrk_gone.secret", None).map(|k| k.id), Err(AuthFailure::Unknown));
        let parsed = parse_api_key("lrk_gone.secret").expect("well formed");
        assert_eq!((parsed.id.as_str(), parsed.kind), ("gone", TokenKind::ApiKey));
    }

    #[test]
    fn a_missing_record_is_unknown_even_with_the_right_secret_shape_and_never_reaches_the_secret_compare() {
        let m = mint_credential(TokenKind::ApiKey, Some("k9")).expect("mint");
        assert_eq!(api(m.plaintext.as_str(), None).map(|k| k.id), Err(AuthFailure::Unknown));
    }

    #[test]
    fn the_two_credential_kinds_cannot_authorize_each_others_surface() {
        let m = mint_credential(TokenKind::ApiKey, Some("same")).expect("mint");
        let g = mint_credential(TokenKind::Gateway, Some("same")).expect("mint");
        let rec = gateway_record("same", m.salt.as_str(), &m.hash, KeyStatus::Active);
        assert_eq!(gateway(m.plaintext.as_str(), Some(rec.clone())).map(|t| t.id), Err(AuthFailure::Malformed));
        let rec_api = api_record("same", g.salt.as_str(), &g.hash, KeyStatus::Active);
        assert_eq!(api(g.plaintext.as_str(), Some(rec_api.clone())).map(|k| k.id), Err(AuthFailure::Malformed));
        // a token parsed as one kind and handed to the other kind's authenticate is refused too, whatever the record says
        let as_gateway = parse_gateway_token(g.plaintext.as_str()).expect("parse");
        assert_eq!(authenticate_api_key(&as_gateway, Some(rec_api)).map(|k| k.id), Err(AuthFailure::Malformed));
        let as_api = parse_api_key(m.plaintext.as_str()).expect("parse");
        assert_eq!(authenticate_gateway_token(&as_api, Some(rec)).map(|t| t.id), Err(AuthFailure::Malformed));
    }

    #[test]
    fn a_gateway_token_follows_the_same_order() {
        let m = mint_credential(TokenKind::Gateway, Some("g1")).expect("mint");
        let revoked = gateway_record("g1", m.salt.as_str(), &m.hash, KeyStatus::Revoked);
        let wrong = format!("lgw_g1.{}", "y".repeat(43));
        assert_eq!(gateway(&wrong, Some(revoked.clone())).map(|t| t.id), Err(AuthFailure::BadSecret));
        assert_eq!(gateway(m.plaintext.as_str(), Some(revoked)).map(|t| t.id), Err(AuthFailure::Revoked));
        let paused = gateway_record("g1", m.salt.as_str(), &m.hash, KeyStatus::Paused);
        assert_eq!(gateway(m.plaintext.as_str(), Some(paused)).map(|t| t.id), Err(AuthFailure::Paused));
        let active = gateway_record("g1", m.salt.as_str(), &m.hash, KeyStatus::Active);
        assert_eq!(gateway(m.plaintext.as_str(), Some(active)).map(|t| t.id), Ok("g1".to_owned()));
    }

    #[test]
    fn reasons_are_the_reference_strings() {
        let all = [AuthFailure::Malformed, AuthFailure::Unknown, AuthFailure::BadSecret, AuthFailure::Revoked, AuthFailure::Paused];
        assert_eq!(all.map(AuthFailure::as_str), ["malformed", "unknown", "bad-secret", "revoked", "paused"]);
    }
}
