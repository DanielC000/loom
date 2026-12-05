//! Salted-hash credentials: API keys (`lrk_`), gateway tokens (`lgw_`) and companion pairing codes (`pair_`). Token is
//! `<prefix><id>.<secret>`; the id is the public row id (O(1) lookup), the secret is 256 random bits shown once. At rest only
//! `salt` (16 random bytes, hex) and `hash` (hex SHA-256 of `salt`, `"."`, `secret`) are kept, never the plaintext.
//! TS: `packages/daemon/src/keys/hash.ts`.

use loom_contract::secret::Secret;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::codec::{base64url_encode_no_pad, hex_decode, hex_encode};
use crate::error::KeysError;
use crate::random::random_bytes;

/// The prefix is the scope check: a token of one kind never parses as another, so the credential kinds cannot authorize each
/// other's surface even by accident.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenKind {
    ApiKey,
    Gateway,
    Pairing,
}

impl TokenKind {
    pub fn prefix(self) -> &'static str {
        match self {
            Self::ApiKey => "lrk_",
            Self::Gateway => "lgw_",
            Self::Pairing => "pair_",
        }
    }
}

/// A fresh credential. `plaintext` goes to the human once; the store gets `id`, `salt` and `hash`.
#[derive(Debug)]
pub struct MintedKey {
    pub id: String,
    pub plaintext: Secret,
    pub salt: Secret,
    pub hash: String,
}

#[derive(Debug, PartialEq, Eq)]
pub struct ParsedToken {
    pub kind: TokenKind,
    pub id: String,
    pub secret: Secret,
}

fn hash_secret(secret: &str, salt: &str) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(salt.as_bytes());
    h.update(b".");
    h.update(secret.as_bytes());
    h.finalize().into()
}

/// `id` is reused on rotation, so the old secret stops verifying while the key keeps its identity.
pub fn mint_credential(kind: TokenKind, id: Option<&str>) -> Result<MintedKey, KeysError> {
    let id = id.map_or_else(|| uuid::Uuid::new_v4().to_string(), str::to_owned);
    let secret = base64url_encode_no_pad(&random_bytes::<32>()?);
    let salt = hex_encode(&random_bytes::<16>()?);
    let hash = hex_encode(&hash_secret(&secret, &salt));
    Ok(MintedKey { plaintext: format!("{}{id}.{secret}", kind.prefix()).into(), id, salt: salt.into(), hash })
}

/// Splits at the FIRST dot (the secret may contain dots); both parts must be non-empty.
pub fn parse(kind: TokenKind, token: &str) -> Option<ParsedToken> {
    let rest = token.strip_prefix(kind.prefix())?;
    let (id, secret) = rest.split_once('.')?;
    if id.is_empty() || secret.is_empty() {
        return None;
    }
    Some(ParsedToken { kind, id: id.to_owned(), secret: secret.into() })
}

/// Constant-time compare of the recomputed hash with the stored one. The stored text is decoded the way Node decodes hex
/// (truncating at the first bad pair), and an empty or length-mismatched decode is a refusal, never a pass.
pub fn verify_secret(secret: &str, salt: &str, stored_hash: &str) -> bool {
    let computed = hash_secret(secret, salt);
    let stored = hex_decode(stored_hash);
    stored.len() == computed.len() && bool::from(computed.as_slice().ct_eq(&stored))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::vectors;

    #[test]
    fn hashes_match_the_reference_for_every_salt_and_secret() {
        let v = vectors();
        let rows = v["hashes"].as_array().map(Vec::as_slice).unwrap_or_default();
        assert!(rows.len() >= 25);
        for r in rows {
            let (salt, secret) = (r["salt"].as_str().unwrap_or_default(), r["secret"].as_str().unwrap_or_default());
            assert_eq!(hex_encode(&hash_secret(secret, salt)), r["hash"].as_str().unwrap_or_default(), "{salt:?} {secret:?}");
            assert!(verify_secret(secret, salt, r["hash"].as_str().unwrap_or_default()));
        }
    }

    #[test]
    fn verify_agrees_with_the_reference_on_every_stored_variant() {
        let v = vectors();
        let rows = v["verify"].as_array().map(Vec::as_slice).unwrap_or_default();
        assert!(rows.len() >= 13);
        for r in rows {
            let got = verify_secret(
                r["secret"].as_str().unwrap_or_default(),
                r["salt"].as_str().unwrap_or_default(),
                r["stored"].as_str().unwrap_or_default(),
            );
            assert_eq!(got, r["ok"].as_bool().unwrap_or_default(), "{r}");
        }
    }

    #[test]
    fn a_wrong_secret_or_salt_never_verifies_and_an_empty_stored_hash_never_passes() {
        let m = mint_credential(TokenKind::ApiKey, None).expect("mint");
        let secret = parse(TokenKind::ApiKey, m.plaintext.as_str()).expect("parse").secret;
        assert!(verify_secret(secret.as_str(), m.salt.as_str(), &m.hash));
        assert!(!verify_secret("wrong", m.salt.as_str(), &m.hash));
        assert!(!verify_secret(secret.as_str(), "other-salt", &m.hash));
        assert!(!verify_secret(secret.as_str(), m.salt.as_str(), ""));
        assert!(!verify_secret(secret.as_str(), m.salt.as_str(), &m.hash[..62]));
    }

    #[test]
    fn parse_agrees_with_the_reference_for_every_kind() {
        let v = vectors();
        let rows = v["parse"].as_array().map(Vec::as_slice).unwrap_or_default();
        assert!(rows.len() >= 24);
        for r in rows {
            let token = r["token"].as_str().unwrap_or_default();
            for (kind, field) in [(TokenKind::ApiKey, "apiKey"), (TokenKind::Pairing, "pairing"), (TokenKind::Gateway, "gateway")] {
                let want = r[field].as_object().map(|o| (o["id"].as_str().unwrap_or_default(), o["secret"].as_str().unwrap_or_default()));
                let got = parse(kind, token);
                assert_eq!(got.as_ref().map(|p| (p.id.as_str(), p.secret.as_str())), want, "{kind:?} {token:?}");
            }
        }
    }

    #[test]
    fn minted_shapes_match_the_reference() {
        let v = vectors();
        let shape = &v["mintShape"];
        let m = mint_credential(TokenKind::ApiKey, Some("fixed-id")).expect("mint");
        assert_eq!(m.plaintext.as_str().len() as u64, shape["apiKey"].as_u64().unwrap_or_default());
        assert_eq!(
            m.plaintext.as_str().split('.').nth(1).map(str::len).unwrap_or_default() as u64,
            shape["apiKeySecretLen"].as_u64().unwrap_or_default()
        );
        assert_eq!(m.salt.as_str().len() as u64, shape["saltLen"].as_u64().unwrap_or_default());
        assert_eq!(m.hash.len() as u64, shape["hashLen"].as_u64().unwrap_or_default());
        assert_eq!(
            &mint_credential(TokenKind::Gateway, None).expect("mint").plaintext.as_str()[..4],
            shape["gatewayPrefix"].as_str().unwrap_or_default()
        );
        assert_eq!(
            &mint_credential(TokenKind::Pairing, None).expect("mint").plaintext.as_str()[..5],
            shape["pairingPrefix"].as_str().unwrap_or_default()
        );
    }

    #[test]
    fn a_token_of_one_kind_never_parses_as_another() {
        for kind in [TokenKind::ApiKey, TokenKind::Gateway, TokenKind::Pairing] {
            let m = mint_credential(kind, None).expect("mint");
            for other in [TokenKind::ApiKey, TokenKind::Gateway, TokenKind::Pairing] {
                assert_eq!(parse(other, m.plaintext.as_str()).is_some(), other == kind, "{kind:?} as {other:?}");
            }
        }
    }

    #[test]
    fn two_mints_differ_and_a_given_id_is_kept() {
        let (a, b) =
            (mint_credential(TokenKind::Gateway, Some("keep")).expect("a"), mint_credential(TokenKind::Gateway, Some("keep")).expect("b"));
        assert_eq!((a.id.as_str(), b.id.as_str()), ("keep", "keep"));
        assert_ne!(a.plaintext, b.plaintext);
        assert_ne!(a.salt, b.salt);
        assert_eq!(
            uuid::Uuid::parse_str(&mint_credential(TokenKind::ApiKey, None).expect("m").id).map(|u| u.get_version_num()).ok(),
            Some(4)
        );
    }

    /// Timing cannot be observed by a unit test, so the property is pinned in the source: the stored hash is compared only
    /// through `ct_eq`, never `==`, `starts_with` or `eq`.
    #[test]
    fn verify_secret_compares_through_ct_eq_only() {
        let source = include_str!("token.rs");
        let body = source.split("pub fn verify_secret").nth(1).and_then(|rest| rest.split("\n}").next()).unwrap_or_default();
        assert!(body.contains(".ct_eq("), "{body}");
        for banned in ["computed ==", "computed.as_slice() ==", "== stored", "stored ==", ".eq(", "starts_with("] {
            assert!(!body.contains(banned), "{banned}");
        }
    }

    #[test]
    fn minted_debug_never_shows_the_plaintext_salt_or_a_secret() {
        let m = mint_credential(TokenKind::ApiKey, None).expect("mint");
        let shown = format!("{m:?} {:?}", parse(TokenKind::ApiKey, m.plaintext.as_str()));
        assert!(!shown.contains(m.plaintext.as_str()) && !shown.contains(m.salt.as_str()), "{shown}");
        let secret = m.plaintext.as_str().split('.').nth(1).unwrap_or_default().to_owned();
        assert!(!shown.contains(&secret), "{shown}");
    }
}
