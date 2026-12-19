//! Project memory notes as the wire and the store see them.

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMemoryEntry {
    pub id: String,
    pub project_id: String,
    pub key: String,
    pub title: String,
    pub text: String,
    pub pinned: bool,
    pub tags: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
    pub last_retrieved_at: Option<String>,
    pub retrieval_count: i64,
    /// Compare-and-set token: starts at 1, +1 on every write.
    pub version: i64,
    pub request_ids: Option<Vec<String>>,
    pub trigger_glob: Option<String>,
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMemoryHistoryEntry {
    pub id: String,
    pub project_id: String,
    pub key: String,
    pub version: i64,
    pub old_text: String,
    pub new_text: String,
    pub updated_at: String,
}

/// The best full-text hit for a note about to be written. `score` is raw bm25 (more negative is more relevant).
#[derive(Debug, Clone, PartialEq)]
pub struct NearDuplicate {
    pub key: String,
    pub score: f64,
    pub coverage: f64,
}
