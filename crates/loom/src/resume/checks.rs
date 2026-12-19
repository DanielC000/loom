//! The refusals of a resume that read the store, the registry or the disk, each with its reference's order and text. TS: `resume()`
//! (sessions/service.ts:5166-5290) and the helpers it calls. Nothing here writes except the two `dead` stamps the reference writes at the same points.

use std::sync::Arc;

use loom_contract::enums::SessionRole;
use loom_contract::session::Session;
use loom_session::SessionRegistry;
use loom_store::Store;

use crate::resume::probes::Probes;
use crate::resume::ResumeError;
use crate::spawn::resolve::ResolveError;

pub struct Checks<'a> {
    pub store: &'a Store,
    pub registry: &'a SessionRegistry,
    pub probes: &'a Arc<dyn Probes>,
}

/// A codex row, or an assistant one, which this daemon cannot run (the reference runs them; see decision 5e4b0230). Refused before anything is
/// written or stamped dead, with the resolver's own wording.
pub fn row_refusal(session: &Session) -> Result<(), ResumeError> {
    if session.harness.as_deref() == Some("codex") {
        return Err(ResolveError::CodexNotSupported.into());
    }
    if session.role.as_deref().map(SessionRole::from) == Some(SessionRole::Assistant) {
        return Err(ResolveError::AssistantNotPorted.into());
    }
    Ok(())
}

impl Checks<'_> {
    /// `currentHaltedSuccessor` (orchestration/crash-orphaned-workers.ts:124): the successor of a halted recycle, while the halt is the latest word
    /// on the lineage and the successor is the generation that halted. A missing or non-numeric `gen` never matches.
    pub async fn halted_successor(&self, session_id: &str) -> Result<Option<Session>, ResumeError> {
        Ok(self.store.session_halted_successor(session_id.to_owned()).await?)
    }

    /// `isSupersededByRecycle`: a successor exists and it is not the halted one.
    pub async fn superseded_by_recycle(&self, session_id: &str) -> Result<bool, ResumeError> {
        Ok(self.store.session_superseded_by_recycle(session_id.to_owned()).await?)
    }

    async fn sanctioned_partner(&self, a: &Session, b: &Session) -> Result<bool, ResumeError> {
        let from_a = self.halted_successor(&a.id).await?;
        let from_b = self.halted_successor(&b.id).await?;
        Ok(from_a.is_some_and(|s| s.id == b.id) || from_b.is_some_and(|s| s.id == a.id))
    }

    async fn live_manager_for_agent(&self, agent_id: &str, excluded: &[&str]) -> Result<Option<Session>, ResumeError> {
        let live = self.store.session_managers_live_or_starting().await?;
        Ok(live
            .into_iter()
            .find(|s| s.agent_id == agent_id && !excluded.contains(&s.id.as_str()) && self.registry.is_live_or_starting(&s.id)))
    }

    /// `refuseSecondLiveManager` (service.ts:4422), the fresh start's own: ANY live or starting manager of the agent refuses, with no halted-partner
    /// exemption (decision af165ec7: that one is the resume's alone).
    pub async fn refuse_second_live_manager(&self, agent_id: &str) -> Result<(), ResumeError> {
        match self.live_manager_for_agent(agent_id, &[]).await? {
            Some(holder) => Err(ResumeError::SecondLiveManager { holder: holder.id }),
            None => Ok(()),
        }
    }

    /// `refuseSecondLiveManagerUnlessHaltedPartner`: a holder that is not the session's sanctioned halted partner refuses at once; a partner is
    /// excluded and the scan runs again, so a third live manager is refused too.
    pub async fn second_live_manager(&self, session: &Session) -> Result<(), ResumeError> {
        let Some(holder) = self.live_manager_for_agent(&session.agent_id, &[&session.id]).await? else { return Ok(()) };
        if !self.sanctioned_partner(session, &holder).await? {
            return Err(ResumeError::SecondLiveManager { holder: holder.id });
        }
        match self.live_manager_for_agent(&session.agent_id, &[&session.id, &holder.id]).await? {
            Some(other) => Err(ResumeError::SecondLiveManager { holder: other.id }),
            None => Ok(()),
        }
    }

    /// The engine id, then its transcript. A missing transcript stamps the row `dead` (the backstop of dead-id detection).
    pub async fn engine_transcript(&self, session: &Session) -> Result<(), ResumeError> {
        let Some(engine_id) = session.engine_session_id.clone().filter(|id| !id.is_empty()) else { return Err(ResumeError::NoEngineId) };
        let probes = Arc::clone(self.probes);
        if !self.probe(move || probes.transcript_exists(&engine_id)).await? {
            self.store.session_set_resumability(session.id.clone(), "dead".to_owned()).await?;
            return Err(ResumeError::TranscriptMissing);
        }
        Ok(())
    }

    /// The ghost-resume guard: the transcript outlives a removed worktree, so the directory is checked too, and a missing one stamps the row `dead`.
    pub async fn working_directory(&self, session: &Session) -> Result<(), ResumeError> {
        let (probes, cwd) = (Arc::clone(self.probes), session.cwd.clone());
        if !self.probe(move || probes.cwd_exists(&cwd)).await? {
            self.store.session_set_resumability(session.id.clone(), "dead".to_owned()).await?;
            return Err(ResumeError::CwdMissing);
        }
        Ok(())
    }

    /// A second live setup session of the agent, judged on the registry (never the stored flag, which can name a phantom or a sibling flipped a
    /// moment ago, decision 39b58667) and never lifted by `allowSuperseded`.
    pub async fn setup_sibling(&self, session: &Session) -> Result<(), ResumeError> {
        let live = self.store.agent_live_sessions(session.agent_id.clone()).await?;
        let sibling =
            live.iter().any(|s| s.role.as_deref() == Some("setup") && s.id != session.id && self.registry.is_live_or_starting(&s.id));
        if sibling {
            return Err(ResumeError::SetupSibling);
        }
        Ok(())
    }

    /// The Platform Lead's own gates: the agent must still be the sanctioned one, and on a non-dev install no OTHER live Lead may exist.
    pub async fn platform_lead(&self, session: &Session, dev: bool) -> Result<(), ResumeError> {
        if !self.store.is_sanctioned_platform_lead_agent(dev, session.agent_id.clone()).await? {
            return Err(ResumeError::PlatformNotSanctioned);
        }
        if dev {
            return Ok(());
        }
        for other in self.store.session_platform_all().await? {
            if other.id != session.id
                && self.registry.is_live_or_starting(&other.id)
                && !self.store.session_has_successor(other.id.clone()).await?
            {
                return Err(ResumeError::PlatformSecondLive);
            }
        }
        Ok(())
    }
}

impl Checks<'_> {
    /// Runs a blocking probe on the blocking pool. A probe that panics answered nothing, so it refuses without the durable `dead` stamp, which
    /// only a probe's own "not there" earns.
    async fn probe(&self, probe: impl FnOnce() -> bool + Send + 'static) -> Result<bool, ResumeError> {
        tokio::task::spawn_blocking(probe).await.map_err(|_| ResumeError::ProbeFailed)
    }
}
