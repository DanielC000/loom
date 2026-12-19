//! `recycle_reattempt`: a halted predecessor's own remedy for `recycle_me`'s `halted: true`. TS: the tool at mcp/orchestration.ts:6258-6300. The reattempt is the
//! daemon's; this is the tool's argument contract and answer, over the [`ManagerRecycler`] seam.

use loom_contract::enums::SessionRole;
use rmcp::ErrorData as McpError;
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::auth::McpCaller;
use crate::handler::args;
use crate::output::{data, refusal, ToolOutput};
use crate::recycle_me::{ManagerRecycler, Reattempted, RecycleRefusal};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ReattemptArgs {
    handoff_note: String,
}

/// The caller is always the predecessor being reattempted: the tool takes no target. Manager-only, here as well as in the registry's admission.
pub(crate) async fn recycle_reattempt(
    recycler: &dyn ManagerRecycler,
    who: &McpCaller,
    raw: Option<Map<String, Value>>,
) -> Result<ToolOutput, McpError> {
    if who.role() != Some(&SessionRole::Manager) {
        return Err(McpError::invalid_params("tool 'recycle_reattempt' not found", None));
    }
    let parsed: ReattemptArgs = args(raw)?;
    match recycler.reattempt_manager(who.session_id().to_owned(), parsed.handoff_note).await {
        Ok(Reattempted::Resolved { reparented_workers, successor_id }) => {
            Ok(data(&json!({ "outcome": "resolved", "reparentedWorkers": reparented_workers, "successorId": successor_id })))
        }
        Ok(Reattempted::StillSplit { failed_steps, successor_id }) => {
            Ok(data(&json!({ "outcome": "still-split", "failedSteps": failed_steps, "successorId": successor_id })))
        }
        Ok(Reattempted::Reclaimed { successor_id }) => Ok(data(&json!({ "outcome": "reclaimed", "successorId": successor_id }))),
        Err(RecycleRefusal { message, .. }) => Ok(refusal(message)),
    }
}

#[cfg(test)]
mod tests;
