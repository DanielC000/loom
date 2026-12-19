//! Which `/mcp/:sessionId` bearer tokens the daemon honours: a running session's own, and in test mode a fixed table for the judge's seeded rows.
//! TS: `verifyMcpToken` (pty/host.ts:10038-10047) with its test-only map (`registerTestMcpSession`, :10019).
//! @decision 63f8207b — a session that has a run offer is answered by that run alone, so a fixed entry can never shadow a live session's token.

use std::path::Path;
use std::sync::Arc;

use loom_mcp::{StaticTokens, TokenCheck};

use crate::spawn::runs::SessionRuns;

/// The judge's fixed table: read only in test mode, since in production no file can grant a session a token or make it reachable. The one table
/// the token check and the liveness check (`mcp_liveness`) share.
pub fn fixed_table(test_mode: bool, fixed_file: &Path) -> Option<Arc<StaticTokens>> {
    test_mode.then(|| Arc::new(StaticTokens::from_file(fixed_file)))
}

pub struct McpTokens {
    runs: Arc<SessionRuns>,
    fixed: Option<Arc<StaticTokens>>,
}

impl McpTokens {
    pub fn new(runs: Arc<SessionRuns>, test_mode: bool, fixed_file: &Path) -> Self {
        Self::sharing(runs, fixed_table(test_mode, fixed_file))
    }

    pub fn sharing(runs: Arc<SessionRuns>, fixed: Option<Arc<StaticTokens>>) -> Self {
        Self { runs, fixed }
    }
}

impl TokenCheck for McpTokens {
    fn verify(&self, session_id: &str, token: &str) -> bool {
        match self.runs.check_mcp_token(session_id, token) {
            Some(verdict) => verdict,
            None => self.fixed.as_ref().is_some_and(|fixed| fixed.verify(session_id, token)),
        }
    }
}

#[cfg(test)]
mod tests;
