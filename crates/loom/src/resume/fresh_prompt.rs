//! What a fresh start reads and composes before it spawns: the current-plan block (resolved async, before the synchronous spawn window; only a RESOLVED
//! manager or worker takes it, decisions eae46e99 and 9b9a1c4c) and the startup prompt around it. The project-memory digest is `crate::project_memory`;
//! the deploy-staleness note is read here too (`crate::deploy_staleness`), for a manager only. TS: `preReadCurrentPlanBlockForAgent` (sessions/service.ts:12215) and `startNew` / `startManager`.

use std::path::Path;

use loom_contract::agent::Agent;
use loom_contract::config::{MemoryConfig, ResolvedConfig};
use loom_contract::enums::SessionRole;
use loom_contract::project::Project;
use loom_engine::project_work_dir;
use loom_store::StoreError;

use super::ResumeService;
use crate::current_plan::resolve_current_plan_block;
use crate::deploy_staleness::prefetch_note;
use crate::project_memory::recall_for_kickoff;
use crate::spawn::resolve::ResolvedSpawn;
use crate::start_prompt::{compose_start_prompt, takes_plan_block, ManagerBlock, ManagerLoc, StartPrompt};

/// What the facts a start composes its prompt from are copied out of, so the composition can run on the blocking pool (the manager block stats
/// the resume doc).
struct PromptFacts {
    role: Option<SessionRole>,
    agent_prompt: Option<String>,
    project: Project,
    resume_doc_filename: String,
    max_concurrent_workers: f64,
    gate_command_timeout_ms: f64,
    project_work_dir: String,
    plan_block: Option<String>,
    /// The deploy-staleness notice, read before the start; only a manager reads it (`preReadDeployStalenessForAgent`).
    deploy_note: String,
    scheduled_prompt: Option<String>,
    memory_digest: Option<String>,
    measured_at: String,
}

impl PromptFacts {
    fn compose(&self) -> Option<String> {
        let manager = (self.role == Some(SessionRole::Manager)).then(|| ManagerBlock {
            loc: ManagerLoc {
                repo_path: &self.project.repo_path,
                vault_path: &self.project.vault_path,
                resume_doc_filename: &self.resume_doc_filename,
                reference_repos: &self.project.reference_repos,
                repos: &self.project.repos,
                max_concurrent_workers: self.max_concurrent_workers,
                gate_command_timeout_ms: self.gate_command_timeout_ms,
                project_work_dir: &self.project_work_dir,
            },
            deploy_note: &self.deploy_note,
            measured_at: &self.measured_at,
        });
        compose_start_prompt(&StartPrompt {
            role: self.role.as_ref(),
            agent_prompt: self.agent_prompt.as_deref(),
            scheduled_prompt: self.scheduled_prompt.as_deref(),
            manager,
            plan_block: self.plan_block.as_deref(),
            memory_digest: self.memory_digest.as_deref(),
        })
    }
}

/// The work dir the prompt names: the one the session env carries. A project id that is not a plain token (never a daemon-made one) names none, and a
/// manager prompt with no work dir leaves the line out.
pub(super) fn prompt_work_dir(root: &Path, project_id: &str) -> String {
    project_work_dir(root, project_id).map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default()
}

/// A fresh start's startup prompt and the stamp of the pinned memory pool it was composed from.
pub(super) struct FreshPrompt {
    pub text: Option<String>,
    pub memory_stamp: String,
}

/// What is read before the start takes the gate (the plan file, async, ahead of any serialised section); the memory is read later, once the start
/// has passed its refusals and flipped its row live, so a refused start touches no note.
pub(super) struct PendingPrompt {
    facts: PromptFacts,
    memory: MemoryConfig,
}

/// What the scheduler brings to a manager start: the schedule's own prompt, and the deploy-staleness notice it read once for the whole tick. A
/// supplied notice is used as it is; a start that supplies none reads its own.
#[derive(Default)]
pub(super) struct PromptExtras {
    pub scheduled_prompt: Option<String>,
    pub deploy_note: Option<String>,
}

impl ResumeService {
    /// The plan half of a fresh start's startup prompt.
    pub(super) async fn pending_startup_prompt(
        &self,
        project: &Project,
        config: &ResolvedConfig,
        spawn: &ResolvedSpawn,
        extras: PromptExtras,
    ) -> PendingPrompt {
        self.pending_prompt_for(spawn.role.clone(), spawn.startup_prompt.clone(), project, config, extras).await
    }

    /// The prompt for `agent_prompt` under `role`, composed without a memory recall: a recycle successor's is its own continuation text.
    /// A composition task that fails to finish delivers nothing rather than failing the start. The recycle successor's digest is a named gap (card 1a3ce834).
    pub(super) async fn startup_prompt_for(
        &self,
        role: Option<SessionRole>,
        agent_prompt: Option<String>,
        project: &Project,
        config: &ResolvedConfig,
    ) -> Option<String> {
        let PendingPrompt { mut facts, .. } = self.pending_prompt_for(role, agent_prompt, project, config, PromptExtras::default()).await;
        facts.measured_at = loom_store::iso_now();
        compose_off_the_runtime(facts).await
    }

    async fn pending_prompt_for(
        &self,
        role: Option<SessionRole>,
        agent_prompt: Option<String>,
        project: &Project,
        config: &ResolvedConfig,
        extras: PromptExtras,
    ) -> PendingPrompt {
        let inner = &*self.inner;
        let plan_block = if takes_plan_block(role.as_ref()) { resolve_current_plan_block(project, &inner.plans).await } else { None };
        let deploy_note = match (role == Some(SessionRole::Manager), extras.deploy_note) {
            (false, _) => String::new(),
            (true, Some(supplied)) => supplied,
            (true, None) => prefetch_note(&*inner.staleness).await,
        };
        let facts = PromptFacts {
            role,
            agent_prompt,
            scheduled_prompt: extras.scheduled_prompt,
            project: project.clone(),
            resume_doc_filename: config.orchestration.resume_doc_filename.clone(),
            max_concurrent_workers: config.orchestration.max_concurrent_workers.0,
            gate_command_timeout_ms: config.orchestration.gate_command_timeout_ms.0,
            project_work_dir: prompt_work_dir(&inner.env.project_work_root, &project.id),
            plan_block,
            deploy_note,
            memory_digest: None,
            measured_at: String::new(),
        };
        PendingPrompt { facts, memory: config.memory.clone() }
    }

    /// The startup prompt a fresh start composes: the memory recall (which marks the notes that went in as retrieved) joins the plan half. A composition
    /// task that fails to finish delivers nothing rather than failing the start; a memory read that fails does fail it (`startNew` runs it inside the
    /// spawn window whose catch is `reconcileFailedSpawn`, sessions/service.ts:4586-4628).
    pub(super) async fn finish_startup_prompt(&self, pending: PendingPrompt) -> Result<FreshPrompt, StoreError> {
        let PendingPrompt { mut facts, memory } = pending;
        facts.measured_at = loom_store::iso_now();
        let kickoff = facts.scheduled_prompt.clone().or_else(|| facts.agent_prompt.clone()).unwrap_or_default();
        let recall = recall_for_kickoff(&self.inner.store, &facts.project.id, &kickoff, None, &memory, &facts.measured_at).await?;
        facts.memory_digest = recall.framed;
        Ok(FreshPrompt { text: compose_off_the_runtime(facts).await, memory_stamp: recall.pool_stamp })
    }
}

async fn compose_off_the_runtime(facts: PromptFacts) -> Option<String> {
    match tokio::task::spawn_blocking(move || facts.compose()).await {
        Ok(prompt) => prompt,
        Err(error) => {
            tracing::error!(%error, "composing a startup prompt failed; the session starts with none");
            None
        }
    }
}

/// The `-n` name of a fresh session: a worker names its agent and, with no task, `adhoc`; every other role its fixed tag.
pub(super) fn fresh_session_name(role: Option<&SessionRole>, project_name: &str, agent: &Agent) -> String {
    match role {
        Some(SessionRole::Worker) => loom_engine::worker_session_name(project_name, &agent.name, None),
        other => loom_engine::role_session_name(other, project_name),
    }
}
