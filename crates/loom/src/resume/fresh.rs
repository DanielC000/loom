//! A fresh session start: `POST /api/agents/:id/sessions` for a manager, a plain session and a profile-derived one. TS: `startNew` and
//! `startManager` (sessions/service.ts:4526-4799), reached by `gateway/server.ts:7129`.
//!
//! The start takes the resume service's gate, so a fresh manager and a resume see the same registry; its row is flipped live before the spawn and
//! rolled back by the resume's own `roll_back` (decision 5e4b0230). What this build does not carry is in `docs/decisions/e9ba867f-fresh-session-start.md`.
//! @decision e9ba867f — the row is inserted `starting`, flipped live BEFORE the spawn and left `exited` with its error when the spawn fails; never
//! delete the row of a failed start, and never retry a spawn here.

use loom_contract::agent::{Agent, CapabilityGrant};
use loom_contract::config::{resolve_config, ResolvedConfig};
use loom_contract::enums::SessionRole;
use loom_contract::project::Project;
use loom_contract::session::Session;
use loom_gateway::StartKind;
use loom_session::ClaimKey;
use loom_store::EventInput;
use serde_json::json;

use crate::resume::fresh_prompt::{fresh_session_name, FreshPrompt, PendingPrompt, PromptExtras};
use crate::resume::{new_hook_token, Door, ResumeError, ResumeService};
use crate::spawn::resolve::{resolve_agent_spawn, CapabilityFacts, GrantCheck, HumanAuthority, ResolvedSpawn};
use crate::spawn::start_input::{resolved_start, StartRequest, StartShape};
use crate::wake::KillEpoch;
use loom_store::StoreError;

/// What a fresh start reads before it takes the gate: the agent, its project and config, the spawn it resolves to and the plan half of the startup
/// prompt, whose plan file is read async here, ahead of any serialised section (TS awaits the prefetch first, `gateway/server.ts:7143`).
struct Prepared {
    agent: Agent,
    project: Project,
    config: ResolvedConfig,
    spawn: ResolvedSpawn,
    prompt: PendingPrompt,
}

/// A manager start by the schedule runner (TS `startManager(agentId, prompt, {scheduled: true, spawnHumanAuthorized, deployStaleness})`).
/// @decision 53edd8d5 — the row is pinned `scheduled_spawn`, so only the scheduler's own managers count against its manager cap; the schedule's
/// prompt and the notice are additive, and every other start stays byte-identical.
#[derive(Clone, Debug, Default)]
pub struct ScheduledStart {
    /// The schedule that fell due. Only one a human created vouches for the human (`scheduleCreatedByIsHuman`, decision acd3c688), and that is read from
    /// the stored schedule in the same store read as the agent, never carried from when the schedule fell due: a rebind in between would make a
    /// human-authorised start with agent-chosen grants. A schedule that is gone, or belongs to another agent, vouches for nobody.
    pub schedule_id: String,
    pub prompt: Option<String>,
    /// The deploy-staleness notice the tick read once for every manager it starts; `None` reads one for this start.
    pub deploy_note: Option<String>,
}

impl ResumeService {
    pub async fn start(&self, agent_id: &str, kind: StartKind) -> Result<Session, ResumeError> {
        self.start_at(agent_id, kind, self.kill_epoch()).await
    }

    /// [`Self::start`] for a click that decided at `decided_at`, read by the caller before any read of the world.
    pub async fn start_at(&self, agent_id: &str, kind: StartKind, decided_at: KillEpoch) -> Result<Session, ResumeError> {
        self.start_with_extras(agent_id, kind, None, decided_at).await
    }

    pub async fn start_scheduled(&self, agent_id: &str, scheduled: ScheduledStart) -> Result<Session, ResumeError> {
        self.start_with_extras(agent_id, StartKind::ManagerByAgent, Some(scheduled), self.kill_epoch()).await
    }

    async fn start_with_extras(
        &self,
        agent_id: &str,
        kind: StartKind,
        scheduled: Option<ScheduledStart>,
        decided_at: KillEpoch,
    ) -> Result<Session, ResumeError> {
        let is_scheduled = scheduled.is_some();
        let prepared = self.prepare_start(agent_id, kind, scheduled).await?;
        let _held = self.inner.gate.lock().await;
        self.start_held(prepared, kind, is_scheduled, decided_at).await
    }

    async fn prepare_start(&self, agent_id: &str, kind: StartKind, scheduled: Option<ScheduledStart>) -> Result<Prepared, ResumeError> {
        let inner = &*self.inner;
        let (agent, authority) = match &scheduled {
            Some(start) => {
                let (agent, creator) = inner.store.agent_with_schedule_creator(agent_id.to_owned(), start.schedule_id.clone()).await?;
                (agent, HumanAuthority::from_schedule(creator.as_deref()))
            }
            None => (inner.store.agent_get(agent_id.to_owned()).await?, None),
        };
        let agent = agent.ok_or(ResumeError::AgentNotFound)?;
        let scheduled = scheduled.unwrap_or_default();
        let project = inner.store.project_get(agent.project_id.clone()).await?.ok_or(ResumeError::ProjectNotFound)?;
        let stored = inner.store.project_config_override(project.id.clone()).await?;
        let config = resolve_config(stored.as_ref().map(|read| &read.typed), None, &inner.env.layer);
        // `startNew` passes no human authority, so its grants check runs; only the explicit-role start vouches for the human (decision acd3c688).
        let (explicit, force_plain, check) = match kind {
            StartKind::Manager => (Some(SessionRole::Manager), false, GrantCheck::HumanAuthorized(HumanAuthority::from_human_rest())),
            // @decision acd3c688 — `spawnSessionAsPlatform`'s `startManager` passes no `spawnHumanAuthorized`: an agent caller never vouches for the human.
            StartKind::ManagerByAgent => (Some(SessionRole::Manager), false, GrantCheck::Enforce),
            StartKind::Plain => (None, true, GrantCheck::Enforce),
            StartKind::Auto => (None, false, GrantCheck::Enforce),
        };
        let check = match authority {
            Some(human) => GrantCheck::HumanAuthorized(human),
            None => check,
        };
        let spawn = resolve_agent_spawn(&inner.store, &agent, &config.permission, explicit.as_ref(), force_plain, check).await?;
        let extras = PromptExtras { scheduled_prompt: scheduled.prompt, deploy_note: scheduled.deploy_note };
        let prompt = self.pending_startup_prompt(&project, &config, &spawn, extras).await;
        Ok(Prepared { agent, project, config, spawn, prompt })
    }

    /// Flips the row live, then recalls the project's memory (marking the notes that went in as retrieved) and stamps the pinned pool on the row: the
    /// reference's order, `setProcessState` at :4581 before the retrieval at :4628 and the stamp at :4640.
    async fn mark_live_and_recall(&self, id: &str, prompt: PendingPrompt) -> Result<Option<String>, StoreError> {
        let store = &self.inner.store;
        store.session_flip_fresh_live(id.to_owned()).await?;
        let FreshPrompt { text, memory_stamp } = self.finish_startup_prompt(prompt).await?;
        store.session_set_memory_digest(id.to_owned(), false, Some(memory_stamp)).await?;
        Ok(text)
    }

    /// The start itself; the caller holds `gate`. A WORKER start (a profile that confers the worker role) claims with the halt fact, so a kill-all that
    /// fired after `decided_at` refuses it at the claim, past the awaits that follow the live flip. A manager's start is never stopped by a kill-all
    /// and keeps no claim (@decision 2f667dc3).
    async fn start_held(
        &self,
        prepared: Prepared,
        kind: StartKind,
        scheduled: bool,
        decided_at: KillEpoch,
    ) -> Result<Session, ResumeError> {
        let inner = &*self.inner;
        let Prepared { agent, project, config, spawn, prompt } = prepared;
        if spawn.role == Some(SessionRole::Manager) {
            if self.project_barred(&project).await {
                return Err(ResumeError::ManagerBarred);
            }
            self.checks().refuse_second_live_manager(&agent.id).await?;
        }
        let row = Session { scheduled_spawn: scheduled, ..fresh_row(&agent.id, &project, &spawn, kind) };
        inner.store.session_insert(row.clone()).await?;
        self.file_audit_events(&row, &spawn).await;
        // A fresh row has no earlier state to put back: a failure of any kind leaves it `exited` with its error.
        let failed = Session { process_state: "exited".to_owned(), ..row.clone() };
        let startup_prompt = match self.mark_live_and_recall(&row.id, prompt).await {
            Ok(text) => text,
            Err(error) => {
                let error = ResumeError::Store(error);
                self.roll_back(&failed, &error, Door::Start).await;
                return Err(error);
            }
        };
        let parts = spawn.prepare_parts(&CapabilityFacts::default());
        let sources = inner.sources.resolve(Some(&project.id), &config.session_env).await;
        let shape = StartShape {
            resume: None,
            resume_mode_target: None,
            startup_mode_cycles: parts.startup_mode_cycles,
            model: parts.model,
            session_name: Some(fresh_session_name(spawn.role.as_ref(), &project.name, &agent)),
            disallow: parts.disallow,
            extra_allow: parts.extra_allow,
        };
        let start = resolved_start(StartRequest {
            session_id: row.id.clone(),
            role: spawn.role.clone(),
            cwd: std::path::PathBuf::from(&row.cwd),
            parent_session_id: None,
            task_id: None,
            project: &project,
            config: &config,
            env: &inner.env,
            sources,
            claim: if spawn.role == Some(SessionRole::Worker) { inner.claims.fresh_worker(decided_at) } else { ClaimKey::none() },
            hook_token: new_hook_token(),
            now_iso: loom_store::iso_now(),
            skills: parts.skills,
            granted_capabilities: parts.granted_capabilities,
            permission: parts.permission,
            shape,
            kickoff: startup_prompt,
        });
        let start = match start {
            Ok(start) => start,
            Err(error) => {
                let error = ResumeError::Mounts(error);
                self.roll_back(&failed, &error, Door::Start).await;
                return Err(error);
            }
        };
        self.launch(&failed, start, Door::Start).await?;
        if spawn.role == Some(SessionRole::Manager) {
            self.file_discovery_block_injection(&row.id).await;
        }
        Ok(Session { process_state: "live".to_owned(), busy: false, ..row })
    }

    /// `recordDiscoveryBlockInjection` (service.ts:11873, called after the manager spawn at :4796): whether the codescape block went into a manager's prompt. This build has no codescape
    /// supervisor and no host CLI to detect, so it reports TS's `not-enabled` (the answer of a production daemon, which always constructs its
    /// supervisor, on a host where `isCodescapeEnabled` is false) for every project, whatever its `codescape.enabled`. UPDATE, not parity: a project
    /// that opted in on a host WITH the codescape CLI gets an injected block (or `no-port`/`no-project-id`) from TS and `not-enabled` here.
    /// Filed after the spawn and never failing it (decision 72c58b1c).
    pub(super) async fn file_discovery_block_injection(&self, session_id: &str) {
        let event = EventInput {
            manager_session_id: session_id.to_owned(),
            kind: "discovery_block_injection".to_owned(),
            detail: json!({ "injected": false, "reason": "not-enabled", "stamped": null }),
            worker_session_id: None,
            task_id: None,
        };
        if let Err(error) = self.inner.store.event_append(event).await {
            tracing::warn!(%error, session = %session_id, "the discovery_block_injection event could not be filed");
        }
    }

    /// `recordHarnessDefaultSkipped`, `recordHarnessRoleForced`, `recordCodexProviderDropped` and `recordSkillsDropped` of a fresh start (service.ts:4575-4578).
    /// Each is the session's own audit row, filed after its row exists; a failed write is logged and never fails the start.
    async fn file_audit_events(&self, session: &Session, spawn: &ResolvedSpawn) {
        self.file_spawn_audit(session, spawn, &session.id, None).await;
    }

    /// The audit rows of a spawn, filed under `manager_id`. A recycle (`trigger` set) files the first three only, each carrying its trigger
    /// (service.ts:19710-19713, :4162-4230), and its codex-provider row only for a spawn whose final harness is not codex, which the caller decides.
    pub(super) async fn file_spawn_audit(&self, session: &Session, spawn: &ResolvedSpawn, manager_id: &str, trigger: Option<&str>) {
        let mut events = Vec::new();
        let with_trigger = |mut detail: serde_json::Value| {
            if let (Some(trigger), Some(object)) = (trigger, detail.as_object_mut()) {
                object.insert("trigger".to_owned(), json!(trigger));
            }
            detail
        };
        if let Some(items) = spawn.harness_default_skipped.as_ref().filter(|items| !items.is_empty()) {
            let items: Vec<_> = items.iter().map(|item| json!({ "id": item.id, "reason": item.reason })).collect();
            events.push(("harness_default_skipped", with_trigger(json!({ "items": items }))));
        }
        if let Some(forced) = &spawn.harness_role_forced {
            let detail = json!({ "role": forced.role.as_str(), "agentId": forced.agent_id, "profileId": forced.profile_id, "reason": forced.reason });
            events.push(("harness_role_forced_claude", with_trigger(detail)));
        }
        if let Some(dropped) = &spawn.codex_provider_dropped {
            let detail = json!({
                "agentId": dropped.agent_id, "profileId": dropped.profile_id, "providerId": dropped.provider_id,
                "connectionId": dropped.connection_id, "reason": dropped.reason,
            });
            events.push(("codex_provider_dropped", with_trigger(detail)));
        }
        if let (Some(dropped), None) = (&spawn.skills_dropped, trigger) {
            let profile_role = dropped.profile_role.as_ref().map(SessionRole::as_str);
            let detail = json!({
                "sessionRole": dropped.session_role.as_str(), "agentId": dropped.agent_id, "profileId": dropped.profile_id, "profileRole": profile_role,
                "reason": loom_contract::profile::session_grants::locked_role_skills_dropped_reason(dropped.session_role.as_str(), profile_role),
            });
            events.push(("locked_role_skills_dropped", detail));
        }
        for (kind, detail) in events {
            let event = EventInput {
                manager_session_id: manager_id.to_owned(),
                kind: kind.to_owned(),
                detail,
                worker_session_id: Some(session.id.clone()),
                task_id: None,
            };
            if let Err(error) = self.inner.store.event_append(event).await {
                tracing::warn!(%error, session = %session.id, "the {kind} audit event could not be filed");
            }
        }
    }
}

/// The row `startNew` and `startManager` insert (service.ts:4545, :4705): `starting`, in the repo itself, with the profile's grants pinned.
fn fresh_row(agent_id: &str, project: &loom_contract::project::Project, spawn: &ResolvedSpawn, kind: StartKind) -> Session {
    let now = loom_store::iso_now();
    let capabilities = spawn.capabilities.iter().filter_map(|grant: &CapabilityGrant| serde_json::to_value(grant).ok()).collect();
    Session {
        id: uuid::Uuid::new_v4().to_string(),
        project_id: project.id.clone(),
        agent_id: agent_id.to_owned(),
        engine_session_id: None,
        title: None,
        reached_ready_at: None,
        cwd: project.repo_path.clone(),
        process_state: "starting".to_owned(),
        resumability: "unknown".to_owned(),
        busy: false,
        created_at: now.clone(),
        last_activity: now,
        last_error: None,
        role: spawn.role.as_ref().map(|role| role.as_str().to_owned()),
        browser_testing: spawn.browser_testing,
        document_conversion: spawn.document_conversion,
        restricted_tools: spawn.restricted_tools,
        no_commit: spawn.no_commit,
        skills: spawn.skills.clone(),
        connections: spawn.connections.clone(),
        vault_write: spawn.vault_write,
        companion_lead_mode: false,
        scheduled_spawn: false,
        capabilities,
        harness: spawn.harness.as_ref().map(|harness| harness.as_str().to_owned()),
        codex_provider: None,
        parent_session_id: None,
        task_id: None,
        worktree_path: None,
        branch: None,
        review_base_sha: None,
        cut_base_sha: None,
        review_of_task_id: None,
        repo_key: None,
        gen: 0,
        recycled_from: None,
        ctx_input_tokens: None,
        ctx_turns: None,
        turn_seq: 0,
        ctx_updated_at: None,
        model: None,
        rate_limited_until: None,
        rate_limit_deadline: None,
        rate_limit_bailed_at: None,
        context_exhausted_at: None,
        archived_at: None,
        // `startNew` pins the human's own intent (decision 963462f5); `startManager` leaves it null.
        forced_plain: match kind {
            StartKind::Manager | StartKind::ManagerByAgent => None,
            StartKind::Plain => Some(true),
            StartKind::Auto => Some(false),
        },
    }
}
