//! What starts a scheduled session in this daemon: the resume service's manager start. TS: the `startManager` lambda of `index.ts:1550`.

use std::sync::Arc;

use super::{ScheduleHost, SpawnKind, SpawnRequest};
use crate::deploy_staleness::{prefetch_note, StalenessSource};
use crate::resume::{ResumeService, ScheduledStart};

/// What an auditor or workspace-auditor schedule records as its failure. Neither session type is ported, so the start fails; it NEVER falls back to a
/// manager start, as the reference's missing-start-function fallback would (card 8e15babc owns the auditor starts).
pub const AUDITOR_START_NOT_WIRED: &str = "auditor start not wired";

pub struct ResumeHost {
    resume: ResumeService,
    staleness: Arc<dyn StalenessSource>,
}

impl ResumeHost {
    pub fn new(resume: ResumeService, staleness: Arc<dyn StalenessSource>) -> Self {
        Self { resume, staleness }
    }
}

impl ScheduleHost for ResumeHost {
    async fn read_deploy_note(&self) -> Result<String, String> {
        Ok(prefetch_note(&*self.staleness).await)
    }

    async fn start(&self, kind: SpawnKind, request: SpawnRequest) -> Result<String, String> {
        if kind != SpawnKind::Manager {
            return Err(AUDITOR_START_NOT_WIRED.to_owned());
        }
        let scheduled = ScheduledStart { schedule_id: request.schedule_id, prompt: request.prompt, deploy_note: request.deploy_note };
        self.resume.start_scheduled(&request.agent_id, scheduled).await.map(|session| session.id).map_err(|error| error.to_string())
    }
}
