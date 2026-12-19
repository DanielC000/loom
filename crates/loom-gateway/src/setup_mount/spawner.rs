//! `session_spawn` over the gateway's session control: the setup assistant is an AGENT caller, so a manager is started as [`StartKind::ManagerByAgent`],
//! never as the human-REST [`StartKind::Manager`] whose authority skips the role-grant carryover check (decisions acd3c688, e9ba867f).

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use loom_contract::session::Session;
use loom_mcp::{SessionSpawner, SpawnRole};

use crate::session_control::{SessionControl, StartFailure, StartKind};

pub(super) struct ControlSpawner(pub(super) Arc<dyn SessionControl>);

impl SessionSpawner for ControlSpawner {
    fn spawn(&self, agent_id: &str, role: SpawnRole) -> Pin<Box<dyn Future<Output = Result<Session, String>> + Send + '_>> {
        let kind = match role {
            SpawnRole::Manager => StartKind::ManagerByAgent,
            SpawnRole::Plain => StartKind::Plain,
        };
        let started = self.0.start(agent_id.to_owned(), kind);
        Box::pin(async move { started.await.map_err(failure_text) })
    }
}

/// The text the reference's throw carries for each way a start fails.
fn failure_text(failure: StartFailure) -> String {
    match failure {
        StartFailure::AgentNotFound => "agent not found".to_owned(),
        StartFailure::SecondLiveManager { message, .. } | StartFailure::Refused(message) | StartFailure::Other(message) => message,
        StartFailure::Unavailable => "the session layer is not available".to_owned(),
    }
}
