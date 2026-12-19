//! The spawning half of a manager recycle: the checks, the successor row (linked and marker-stamped in one write) and the claude start, with the cleanup of
//! a start that fails. TS: `recycleManager` (sessions/service.ts:19530-19770), minus its halted-predecessor guard (card bd882a5e). The ownership transfer
//! and the settle that follow are `crate::recycle`'s.
//! @decision 4be56c33 — the successor's link is cut only in the failed-start path: its row was inserted a moment ago and no process for it ever existed.
//! @decision 08320d02 — a failed successor is archived and the failure is filed under the PREDECESSOR, which is still live; the successor never was.
//! @decision acd3c688 — every grant the row carries is the OLD row's, never this re-resolve's, so a recycle can never widen what the row gets.
//! @decision 8d4b4433 — the harness is re-resolved, unlike a resume or a fork.

use loom_contract::agent::CapabilityGrant;
use loom_contract::enums::SessionRole;
use loom_contract::maybe::Maybe;
use loom_contract::session::Session;
use loom_session::ClaimKey;
use loom_store::Lineage;
use serde_json::json;

use super::{event, new_hook_token, Door, ResumeError, ResumeService};
use crate::recycle::{continuation_prompt, RecycleError};
use crate::resume::fresh_prompt::fresh_session_name;
use crate::spawn::resolve::{resolve_agent_spawn, CapabilityFacts, ExistingRow, GrantCheck, ResolvedSpawn};
use crate::spawn::start_input::{resolved_start, StartRequest, StartShape};
use loom_store::Store;

/// A successor that would boot with no handoff at all (its prompt composition failed) is refused before any state changes, as a blank handoff is.
pub(crate) fn require_prompt(prompt: Option<String>) -> Result<String, RecycleError> {
    prompt.ok_or(RecycleError::PromptNotComposed)
}

/// A started successor: its row as it is after the spawn, and the generation it carries.
#[derive(Debug)]
pub struct Successor {
    pub session: Session,
    pub predecessor: Session,
}

impl ResumeService {
    /// Starts the successor of manager `old_id` seeded with `handoff`. The caller owns everything after the spawn.
    pub async fn start_recycle_successor(&self, old_id: &str, handoff: &str) -> Result<Successor, RecycleError> {
        let inner = &*self.inner;
        let old = inner
            .store
            .session_get(old_id.to_owned())
            .await?
            .filter(|s| s.role.as_deref() == Some("manager"))
            .ok_or(RecycleError::NotManager)?;
        // A blank handoff would seed an empty successor and retire the predecessor: refused before any state changes.
        if handoff.trim().is_empty() {
            return Err(RecycleError::BlankContinuation);
        }
        // TS order (service.ts:19553): the anti-double-recycle check precedes the project and agent reads. It is repeated under the gate below, where it
        // and the insert are one decision.
        if inner.store.session_has_successor(old.id.clone()).await? {
            return Err(RecycleError::AlreadyRecycled);
        }
        let project = inner.store.project_get(old.project_id.clone()).await?.ok_or(RecycleError::ProjectNotFound)?;
        let agent = inner.store.agent_get(old.agent_id.clone()).await?.ok_or(RecycleError::AgentNotFound)?;
        let stored = inner.store.project_config_override(project.id.clone()).await?;
        let config = loom_contract::config::resolve_config(stored.as_ref().map(|read| &read.typed), None, &inner.env.layer);
        // The plan file is read ahead of the gate, as a fresh start does (TS reads it async before any check, :19537).
        let text = continuation_prompt(Some(&agent.startup_prompt), handoff);
        let startup_prompt = require_prompt(self.startup_prompt_for(Some(SessionRole::Manager), Some(text), &project, &config).await)?;
        let _held = inner.gate.lock().await;
        // The check and the insert below are one decision under the gate: a second recycle of the same manager finds the first one's successor.
        if inner.store.session_has_successor(old.id.clone()).await? {
            return Err(RecycleError::AlreadyRecycled);
        }
        if self.project_barred(&project).await {
            let detail =
                json!({ "source": "recycle", "projectId": project.id, "repoPath": project.repo_path, "reserved": project.reserved });
            inner.store.event_append(event(&old.id, "manager_session_barred", None, detail)).await?;
            return Err(RecycleError::Barred);
        }
        let resolved = resolve_agent_spawn(
            &inner.store,
            &agent,
            &config.permission,
            Some(&SessionRole::Manager),
            false,
            GrantCheck::ExistingRow(ExistingRow::Recycle),
        )
        .await
        .map_err(ResumeError::from)?;
        let spawn = carried(resolved, &old);
        let gen = old.gen + 1;
        inner.store.event_append(event(&old.id, "recycle_begin", None, json!({ "kind": "manager", "gen": gen }))).await?;
        let row = recycle_row(&old, &spawn, gen);
        inner.store.session_insert_recycle_successor(row.clone(), old.id.clone()).await?;
        // @decision 198fcd14 — the successor starts held over the predecessor's usage-limit park, so its handoff is not written into the cap; the park is
        // on its row BEFORE the start, which reads it once. A failed hand-over fails the recycle like a failed insert, with the row retired below.
        if let Err(error) = inner.store.session_inherit_rate_limit_park(old.id.clone(), row.id.clone()).await {
            let error = ResumeError::Store(error);
            self.abandon_successor(&old.id, &row, &error).await;
            return Err(error.into());
        }
        self.file_spawn_audit(&row, &spawn, &old.id, Some("recycle")).await;
        let session = match self.launch_successor(&row, &spawn, &project, &config, &agent, Some(startup_prompt)).await {
            Ok(()) => Session { process_state: "live".to_owned(), busy: false, ..row },
            Err(error) => {
                self.abandon_successor(&old.id, &row, &error).await;
                return Err(error.into());
            }
        };
        Ok(Successor { session, predecessor: old })
    }

    async fn launch_successor(
        &self,
        row: &Session,
        spawn: &ResolvedSpawn,
        project: &loom_contract::project::Project,
        config: &loom_contract::config::ResolvedConfig,
        agent: &loom_contract::agent::Agent,
        startup_prompt: Option<String>,
    ) -> Result<(), ResumeError> {
        let inner = &*self.inner;
        let failed = Session { process_state: "exited".to_owned(), ..row.clone() };
        // Live BEFORE the spawn, so a fast-failing spawn's exit always wins (the reference's M5 ordering).
        if let Err(error) = inner.store.session_flip_fresh_live(row.id.clone()).await {
            let error = ResumeError::Store(error);
            self.roll_back(&failed, &error, Door::Start).await;
            return Err(error);
        }
        let parts = spawn.prepare_parts(&CapabilityFacts::default());
        let sources = inner.sources.resolve(Some(&project.id), &config.session_env).await;
        let shape = StartShape {
            resume: None,
            resume_mode_target: None,
            startup_mode_cycles: parts.startup_mode_cycles,
            model: parts.model,
            session_name: Some(fresh_session_name(Some(&SessionRole::Manager), &project.name, agent)),
            disallow: parts.disallow,
            extra_allow: parts.extra_allow,
        };
        let start = resolved_start(StartRequest {
            session_id: row.id.clone(),
            role: Some(SessionRole::Manager),
            cwd: std::path::PathBuf::from(&row.cwd),
            parent_session_id: None,
            task_id: None,
            project,
            config,
            env: &inner.env,
            sources,
            claim: ClaimKey::none(),
            hook_token: new_hook_token(),
            now_iso: loom_store::iso_now(),
            skills: parts.skills,
            granted_capabilities: parts.granted_capabilities,
            permission: parts.permission,
            shape,
            kickoff: startup_prompt,
        });
        match start {
            Ok(start) => self.launch(&failed, start, Door::Start).await,
            Err(error) => {
                let error = ResumeError::Mounts(error);
                self.roll_back(&failed, &error, Door::Start).await;
                Err(error)
            }
        }
    }

    /// The cleanup of a successor that did not start: unlink it, clear the predecessor's marker (the settle that normally does is never reached), archive
    /// it, and file `recycle_failed` under the predecessor. Every write is attempted: one that fails is logged and the rest still run.
    async fn abandon_successor(&self, old_id: &str, row: &Session, error: &ResumeError) {
        let store: &Store = &self.inner.store;
        let note = |what: &str, error: loom_store::StoreError| tracing::error!(%error, session = %row.id, "[recycle] {what} failed after the successor did not start");
        if let Err(e) = store.session_set_lineage(row.id.clone(), Lineage { recycled_from: Maybe::Null, ..Lineage::default() }).await {
            note("unlinking the successor", e);
        }
        if let Err(e) = store.recycle_clear_settle_pending(old_id.to_owned()).await {
            note("clearing the settle marker", e);
        }
        // @decision be7cda6f — the inherited park must not stay on a row that will never start.
        if let Err(e) = store.session_clear_rate_limit(row.id.clone()).await {
            note("clearing the successor's park", e);
        }
        if let Err(e) = store.session_clear_loop_breaker_state(row.id.clone()).await {
            note("clearing the successor's cap instant", e);
        }
        if let Err(e) = store.session_archive(row.id.clone(), None).await {
            note("archiving the successor", e);
        }
        let detail = json!({ "recycledFrom": old_id, "failedSuccessorId": row.id, "error": error.text_for(Door::Start) });
        if let Err(e) = store.event_append(event(old_id, "recycle_failed", None, detail)).await {
            note("filing recycle_failed", e);
        }
    }

    /// Filed after the transfer, as `recordDiscoveryBlockInjection` is after `recycle_complete` (service.ts:19814).
    pub async fn file_recycle_discovery(&self, successor_id: &str) {
        self.file_discovery_block_injection(successor_id).await;
    }
}

/// The resolved spawn with every row-pinned field taken from the old row (decision acd3c688): what the new row stores and what the engine is given are
/// then the same. Only the permission, the model, the harness and the prompt are the fresh resolution's.
fn carried(mut spawn: ResolvedSpawn, old: &Session) -> ResolvedSpawn {
    spawn.browser_testing = old.browser_testing;
    spawn.document_conversion = old.document_conversion;
    spawn.capabilities =
        old.capabilities.iter().filter_map(|grant| serde_json::from_value::<CapabilityGrant>(grant.clone()).ok()).collect();
    spawn.restricted_tools = old.restricted_tools;
    spawn.no_commit = old.no_commit;
    spawn.skills.clone_from(&old.skills);
    spawn.connections.clone_from(&old.connections);
    spawn.vault_write = old.vault_write;
    spawn
}

/// The successor's row: `starting`, in the predecessor's directory, one generation on and linked to it (service.ts:19678).
fn recycle_row(old: &Session, spawn: &ResolvedSpawn, gen: i64) -> Session {
    let now = loom_store::iso_now();
    Session {
        id: uuid::Uuid::new_v4().to_string(),
        project_id: old.project_id.clone(),
        agent_id: old.agent_id.clone(),
        engine_session_id: None,
        title: None,
        reached_ready_at: None,
        cwd: old.cwd.clone(),
        process_state: "starting".to_owned(),
        resumability: "unknown".to_owned(),
        busy: false,
        created_at: now.clone(),
        last_activity: now,
        last_error: None,
        role: Some("manager".to_owned()),
        browser_testing: old.browser_testing,
        document_conversion: old.document_conversion,
        restricted_tools: old.restricted_tools,
        no_commit: old.no_commit,
        skills: old.skills.clone(),
        connections: old.connections.clone(),
        vault_write: old.vault_write,
        companion_lead_mode: false,
        scheduled_spawn: old.scheduled_spawn,
        capabilities: old.capabilities.clone(),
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
        gen,
        recycled_from: Some(old.id.clone()),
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
        forced_plain: None,
    }
}
