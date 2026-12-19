//! Credentials the daemon mints, verifies and decrypts: salted-hash API keys, gateway tokens and pairing codes, the
//! AES-256-GCM secret envelope, and the env-var delivery of human-typed credentials. A trust boundary: a secret leaves this
//! crate only as the `Secret` type (redacted `Debug`) or as a token shown once at mint.
#![cfg_attr(test, allow(clippy::disallowed_methods, reason = "unit tests make and read their own temp files"))]

mod auth;
mod codec;
mod credential_env;
mod envelope;
mod error;
mod health;
mod random;
mod status;
#[cfg(test)]
mod testing;
mod token;

pub use auth::{authenticate_api_key, authenticate_gateway_token, parse_api_key, parse_gateway_token, AuthFailure};
pub use credential_env::{
    describe_reserved_env_var_names, is_valid_credential_env_var_name, resolve_credential_session_env, CredentialSource,
    CredentialSourceStore, KeyMissingLog,
};
pub use envelope::{create_fresh_key, decrypt_secret, encrypt_secret, secret_envelope_byte_length, secret_key_file_state, KeyFileState};
pub use error::{KeyFileOp, KeysError};
pub use health::{observe as observe_key_health, Health, Transition, MISSING_SINCE_META};
pub use status::{
    read_status, start_fresh_key, FreshOutcome, FreshRefusal, DISPLAY_PATH, FRESH_KEY_CONFIRM_PHRASE, FRESH_KEY_STARTED_META,
};
pub use token::{mint_credential, parse, verify_secret, MintedKey, ParsedToken, TokenKind};
