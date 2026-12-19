//! Which sessions may call `/mcp/:sessionId` at all: a session with a live process in the registry, and in test mode a session of the judge's fixed table.
//! TS: `isMcpReachable` (pty/host.ts:10161-10164) behind `gateway/server.ts:942`; a token that still verifies for a stopped session is not enough.
//! @decision 3666fd82 — production holds the registry alone; the fixed table exists only in test mode (the one condition `McpTokens` uses), so no id can
//! be reachable without a process in production. In test mode a fixed entry keeps a stopped id reachable (TS parity): a judge scenario must never
//! reuse a seeded id as a real run id.

use std::sync::Arc;

use loom_mcp::{McpSeen, SessionLiveness, StaticTokens};
use loom_session::SessionRegistry;

pub struct McpLiveness {
    registry: SessionRegistry,
    fixed: Option<Arc<StaticTokens>>,
}

impl McpLiveness {
    /// `fixed` is the judge's table, present only in test mode (`mcp_tokens::fixed_table`).
    pub fn new(registry: SessionRegistry, fixed: Option<Arc<StaticTokens>>) -> Self {
        Self { registry, fixed }
    }
}

impl McpSeen for McpLiveness {
    fn note_mcp_request(&self, session_id: &str, router: &str) {
        self.registry.note_mcp_request(session_id, router);
    }
}

impl SessionLiveness for McpLiveness {
    fn is_reachable(&self, session_id: &str) -> bool {
        self.registry.is_reachable(session_id) || self.fixed.as_ref().is_some_and(|fixed| fixed.knows(session_id))
    }
}
