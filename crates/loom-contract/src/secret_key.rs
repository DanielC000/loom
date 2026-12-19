//! What the secret-key health state and the Settings -> Secret key status read need from storage, as a trait both sides depend on: `loom-keys`
//! holds the logic and `loom-store` the rows, and neither may depend on the other. Every method runs inside ONE store job, so the decisions
//! built on them are atomic. TS: `keys/secretKeyHealth.ts`, `keys/secretKeyStatus.ts`, `SecretKeyStatus` in `shared/types.ts`. @decision 832463ae

use std::collections::HashSet;
use std::fmt;

use serde::Serialize;

use crate::secret::Secret;

/// A storage read or write that failed. Carries only the store's own text, which names no key path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyStoreFault(pub String);

impl fmt::Display for KeyStoreFault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Where a sealed row lives. `Question` is an answered credential request whose secret was never copied into a delivered credential.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SealedKind {
    Connection,
    Webhook,
    Companion,
    Delivered,
    Question,
}

/// One stored secret with its ciphertext. TS `SealedSecretRow`.
#[derive(Debug, Clone)]
pub struct SealedRow {
    pub kind: SealedKind,
    pub id: String,
    pub name: String,
    pub project_id: Option<String>,
    pub blob: Secret,
    pub revoked: bool,
}

pub trait SecretKeyStore {
    fn meta_get(&self, key: &str) -> Result<Option<String>, KeyStoreFault>;
    fn meta_set(&self, key: &str, value: &str) -> Result<(), KeyStoreFault>;
    fn meta_delete(&self, key: &str) -> Result<(), KeyStoreFault>;
    /// Does any stored row hold envelope ciphertext (the five sealed columns)?
    fn has_sealed_secret_rows(&self) -> Result<bool, KeyStoreFault>;
    /// Every sealed row, from the same five sources `has_sealed_secret_rows` probes.
    fn sealed_rows(&self) -> Result<Vec<SealedRow>, KeyStoreFault>;
    /// The ids of the delivered credentials that are the EFFECTIVE one for their (project, env var): the newest live row.
    fn effective_delivered_ids(&self) -> Result<HashSet<String>, KeyStoreFault>;
    fn project_name(&self, project_id: &str) -> Result<Option<String>, KeyStoreFault>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum KeyState {
    Present,
    Missing,
    Unreadable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RowKind {
    Connection,
    Webhook,
    Companion,
    Delivered,
}

/// One stored secret as the Settings -> Secret key read lists it. Never carries ciphertext or plaintext.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretKeyRowStatus {
    pub kind: RowKind,
    pub id: String,
    pub name: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub revoked: bool,
    /// Something still READS this secret, so losing its key means re-entering it. The one server-side answer to "will need re-entering".
    pub reenterable: bool,
    /// The key is present and this row will NOT decrypt under it. Derived at read time, never stored.
    pub reenter: bool,
}

/// `GET /api/secret-key`. Names the key file only as `<LOOM_HOME>/secret.key`, never a resolved path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretKeyStatus {
    pub state: KeyState,
    /// Path-free reason when `state` is unreadable, else null.
    pub reason: Option<String>,
    pub file: &'static str,
    pub checked_at: String,
    pub fresh_key_started_at: Option<String>,
    pub missing_since: Option<String>,
    pub rows: Vec<SecretKeyRowStatus>,
    pub can_start_fresh: bool,
}
