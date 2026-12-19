//! `recycle_me`: a manager hands off to a fresh successor. TS: the tool at mcp/orchestration.ts:6204-6256. The recycle itself is the daemon's; this is the
//! tool's argument contract and answer, over the [`ManagerRecycler`] seam the session layer supplies.
//!
//! A recycle whose handoff is still incomplete after its retry answers `{newManagerSessionId, gen, halted: true, failedSteps}`: the caller is not retired
//! and both managers are live. The halt's remedy is `recycle_reattempt` (`recycle_reattempt.rs`), over the same [`ManagerRecycler`] seam.

use std::future::Future;
use std::pin::Pin;

use loom_contract::enums::SessionRole;
use rmcp::ErrorData as McpError;
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::auth::McpCaller;
use crate::handler::args;
use crate::output::{data, refusal, ToolOutput};

/// A recycle that was refused or failed, with the reference's own text. A barred project gets the tool's longer, actionable wording.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecycleRefusal {
    pub message: String,
    pub barred: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecycledManager {
    pub new_manager_session_id: String,
    pub gen: i64,
    /// Present when the ownership handoff halted (both managers live): the steps that did not transfer.
    pub halted_steps: Option<Vec<String>>,
}

pub type RecycleFuture = Pin<Box<dyn Future<Output = Result<RecycledManager, RecycleRefusal>> + Send + 'static>>;

/// How a halted recycle's reattempt came out (`recycle_reattempt`'s three outcomes).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reattempted {
    /// Everything transferred: the handoff went to the successor and the predecessor is being retired.
    Resolved { reparented_workers: usize, successor_id: String },
    /// Steps still fail: the caller stays live with what it still owns.
    StillSplit { failed_steps: Vec<String>, successor_id: String },
    /// The successor died: what it held is back on the caller.
    Reclaimed { successor_id: String },
}

pub type ReattemptFuture = Pin<Box<dyn Future<Output = Result<Reattempted, RecycleRefusal>> + Send + 'static>>;

/// What the tools ask of the session layer.
pub trait ManagerRecycler: Send + Sync {
    /// Recycles manager `manager_session_id`, seeded with `handoff`.
    fn recycle_manager(&self, manager_session_id: String, handoff: String) -> RecycleFuture;

    /// Retries, or reclaims, the halted recycle of manager `manager_session_id`; `handoff_note` reaches the successor only if ownership comes out whole.
    fn reattempt_manager(&self, manager_session_id: String, handoff_note: String) -> ReattemptFuture;
}

/// The recycler of a daemon with no session layer: every call is refused.
pub struct NoRecycler;

impl ManagerRecycler for NoRecycler {
    fn recycle_manager(&self, _: String, _: String) -> RecycleFuture {
        Box::pin(async { Err(RecycleRefusal { message: "recycling is not available on this daemon".to_owned(), barred: false }) })
    }

    fn reattempt_manager(&self, _: String, _: String) -> ReattemptFuture {
        Box::pin(async { Err(RecycleRefusal { message: "recycling is not available on this daemon".to_owned(), barred: false }) })
    }
}

/// An optional field that is absent or a value, never `null` (the reference's `z.string().optional()`; docs/cutover-notes.md D14).
fn not_null<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RecycleArgs {
    #[serde(default, deserialize_with = "not_null")]
    continuation_prompt: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    handoff_summary: Option<String>,
}

const REQUIRED: &str = "continuationPrompt (or handoffSummary) is required";

fn barred_answer(message: &str) -> String {
    format!(
        "{message} — this project is barred for manager sessions (a reserved/system project, or its repoPath is the workspace home or an ancestor of it); \
         recycling will keep being refused until a human rebinds the project's repoPath or un-reserves it. You are NOT closed and remain fully live. \
         If your live workers can be safely stopped/handed off, consider end_me once that's done; otherwise escalate this to the human/Platform Lead."
    )
}

/// The caller is always the session being recycled: the tool takes no target.
/// @decision 1a3ce834 — the manager-only line is held HERE too, not only by the registry's admission: a surface wired differently must never let a
/// worker recycle (and so retire) its manager's lineage.
pub(crate) async fn recycle_me(
    recycler: &dyn ManagerRecycler,
    who: &McpCaller,
    raw: Option<Map<String, Value>>,
) -> Result<ToolOutput, McpError> {
    if who.role() != Some(&SessionRole::Manager) {
        return Err(McpError::invalid_params("tool 'recycle_me' not found", None));
    }
    let parsed: RecycleArgs = args(raw)?;
    // `resolveAlias` is `canonical ?? alias`: an empty canonical wins over the alias, and the empty result is then refused as falsy.
    let handoff = parsed.continuation_prompt.or(parsed.handoff_summary).filter(|text| !text.is_empty());
    let Some(handoff) = handoff else { return Ok(refusal(REQUIRED)) };
    match recycler.recycle_manager(who.session_id().to_owned(), handoff).await {
        Ok(RecycledManager { new_manager_session_id, gen, halted_steps: None }) => {
            Ok(data(&json!({ "newManagerSessionId": new_manager_session_id, "gen": gen })))
        }
        Ok(RecycledManager { new_manager_session_id, gen, halted_steps: Some(steps) }) => {
            Ok(data(&json!({ "newManagerSessionId": new_manager_session_id, "gen": gen, "halted": true, "failedSteps": steps })))
        }
        Err(RecycleRefusal { message, barred: true }) => Ok(refusal(barred_answer(&message))),
        Err(RecycleRefusal { message, barred: false }) => Ok(refusal(message)),
    }
}

#[cfg(test)]
mod tests;
