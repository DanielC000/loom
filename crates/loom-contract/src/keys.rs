//! API keys and gateway tokens: the public metadata and the stored record. The secret itself never reaches the store,
//! only its salt and hash, and `loom-keys` makes both.

use serde::Serialize;

use crate::enums::KeyStatus;
use crate::number::JsNumber;
use crate::secret::Secret;

/// Per-key limits; `None` is uncapped.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyCaps {
    pub max_concurrent_runs: Option<JsNumber>,
    pub daily_token_cap: Option<JsNumber>,
    pub daily_spend_cap: Option<JsNumber>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKey {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub endpoint_agent_ids: Vec<String>,
    pub caps: ApiKeyCaps,
    pub status: KeyStatus,
    pub created_at: String,
    pub rotated_at: Option<String>,
}

/// The stored row. Not `Serialize`, so salt and hash cannot leave the daemon.
#[derive(Debug, Clone, PartialEq)]
pub struct ApiKeyRecord {
    pub key: ApiKey,
    pub salt: Secret,
    pub hash: Secret,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayToken {
    pub id: String,
    pub name: String,
    pub status: KeyStatus,
    pub created_at: String,
    pub rotated_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayTokenRecord {
    pub token: GatewayToken,
    pub salt: Secret,
    pub hash: Secret,
}
