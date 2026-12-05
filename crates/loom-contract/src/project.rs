//! A project row as the wire and the store see it.

use serde::Serialize;
use serde_json::Value;

/// `config` is the stored override blob verbatim, so a field this build cannot type still round-trips; the typed
/// read is `Store::project_config_override`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub repo_path: String,
    pub vault_path: String,
    pub config: Value,
    pub created_at: String,
    pub archived_at: Option<String>,
    pub reserved: bool,
    pub reference_repos: Vec<String>,
    pub no_gate_by_design: bool,
    pub deny_globs: Vec<String>,
    pub repos: Vec<Value>,
    pub vault_only: bool,
}

/// The deny-globs a project gets when none are stored.
pub const DEFAULT_DENY_GLOBS: [&str; 1] = ["mockups/**"];
