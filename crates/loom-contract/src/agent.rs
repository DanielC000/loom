//! The agent and the profile (the rig an agent runs under) as the wire and the store see them.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::enums::{Harness, SessionRole};
use crate::maybe::Maybe;

/// One registry capability an agent is granted, with the connection it may use when it needs a credential.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityGrant {
    pub slug: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub startup_prompt: String,
    pub position: i64,
    pub profile_id: Option<String>,
    pub endpoint: bool,
    /// `null` when absent or unreadable.
    pub io_schema: Value,
    pub connections: Vec<String>,
    pub capabilities: Vec<CapabilityGrant>,
}

/// A partial edit of an agent: an absent field keeps its stored value; `Maybe::Null` clears a nullable one.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct AgentPatch {
    pub name: Option<String>,
    pub startup_prompt: Option<String>,
    pub profile_id: Maybe<String>,
    pub endpoint: Option<bool>,
    /// A JSON `null` value clears it too.
    pub io_schema: Maybe<Value>,
    pub connections: Option<Vec<String>>,
    pub capabilities: Option<Vec<CapabilityGrant>>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentListItem {
    #[serde(flatten)]
    pub agent: Agent,
    pub project_name: String,
}

/// A custom codex model-provider endpoint. It names a connection, never a key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexProvider {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
}

impl CodexProvider {
    /// What a stored provider that does not parse reads as. Its id is not a valid provider id, so a spawn that
    /// consults it fails instead of falling through to the default (billed) provider.
    pub const MALFORMED_ID: &'static str = "<malformed-stored-value>";

    pub fn malformed() -> Self {
        Self { id: Self::MALFORMED_ID.to_owned(), base_url: None, connection_id: None }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub role: Option<SessionRole>,
    pub description: String,
    pub allow_delta: Vec<String>,
    /// `None` delivers every skill; an empty list delivers none.
    pub skills: Option<Vec<String>>,
    pub model: Option<String>,
    pub icon: Option<String>,
    pub browser_testing: bool,
    pub document_conversion: bool,
    pub vault_write: bool,
    pub restricted_tools: bool,
    pub no_commit: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harness: Option<Harness>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codex_provider: Option<CodexProvider>,
}
