//! The agent writes a human REST route makes, each as ONE closure on the DB thread: the facts it needs are read, the caller's pure `decide`
//! function judges them, and the write follows, with nothing able to land in between. TS runs the same sequence in one synchronous tick; two
//! `Store` calls with a check between them would open a window TS never had (decision b1df40f2, cutover-notes).
//!
//! `decide` runs on the DB thread: it must be pure (a fact read may backfill the setup home's marker, as TS does; see [`Facts`]), never call
//! back into the `Store` (it would deadlock) and never log. It reads through [`Facts`], whose reads cannot fail from its point of view: a database fault is recorded and surfaces as the call's error, never as an
//! absent row.

use std::cell::RefCell;

use loom_contract::agent::Profile;
use loom_contract::agent::{Agent, AgentListItem, AgentPatch};
use loom_contract::agent_name::{NewNameScope, Sibling};
use loom_contract::agent_patch::GrantLookups;
use loom_contract::enums::Harness;
use loom_contract::maybe::Maybe;
use loom_contract::profile::grant_reach::{agent_rebind_event_detail, agent_rebind_reach, rebind_widening_fields, AgentRebindReach};
use loom_contract::project::Project;
use rusqlite::{params_from_iter, Connection};

use crate::agents::{self, AgentDeleted};
use crate::events::{self, EventInput};
use crate::profiles::ProfilePatch;
use crate::{capability_defs, connections, profiles, projects, reserved_home, tasks, Store, StoreError};
use loom_contract::connection::ConnectionRow;
use loom_contract::workflow_template::ApplyPlan;

/// A view of the database for one `decide` call. It never creates a row the plan would not; the one write a read can make is the setup home's
/// marker backfill, which TS's `resolveSetupHome` makes too and which lies outside the plan.
pub struct Facts<'c> {
    conn: &'c Connection,
    fault: RefCell<Option<StoreError>>,
}

impl<'c> Facts<'c> {
    fn new(conn: &'c Connection) -> Self {
        Self { conn, fault: RefCell::new(None) }
    }

    fn read<T: Default>(&self, result: Result<T, StoreError>) -> T {
        result.unwrap_or_else(|e| {
            self.fault.borrow_mut().get_or_insert(e);
            T::default()
        })
    }

    /// The first database fault a read hit, if any: a decision made on it is discarded.
    fn finish(self) -> Result<(), StoreError> {
        self.fault.into_inner().map_or(Ok(()), Err)
    }

    pub fn agent(&self, id: &str) -> Option<Agent> {
        self.read(agents::get(self.conn, id))
    }

    pub fn agents_in_project(&self, project_id: &str) -> Vec<Agent> {
        self.read(agents::list(self.conn, project_id))
    }

    pub fn project(&self, id: &str) -> Option<Project> {
        self.read(projects::get(self.conn, id))
    }

    /// Every profile, in table order.
    pub fn profiles(&self) -> Vec<Profile> {
        self.read(profiles::list(self.conn))
    }

    /// `(id, title)` of every card of `project_id`, board order.
    pub fn task_titles(&self, project_id: &str) -> Vec<(String, String)> {
        self.read(tasks::id_titles(self.conn, project_id))
    }

    pub fn project_exists(&self, id: &str) -> bool {
        self.project(id).is_some()
    }

    /// What a new agent name is checked against in `project_id`: the siblings by name and slug, and the names Loom's seeders find agents by.
    pub fn new_name_scope(&self, project_id: &str) -> NewNameScope {
        NewNameScope {
            siblings: self.agents_in_project(project_id).into_iter().map(|a| Sibling { id: a.id, name: a.name }).collect(),
            reserved_names: self.reserved_agent_names(project_id),
        }
    }

    /// What binding `existing` to the profile `patch` names (or clearing it) widens, and the `agent_profile_rebind` event to file for it. Nothing
    /// when the patch leaves the binding alone or widens nothing. `source` names the write path in the event.
    pub fn rebind_audit(&self, existing: &Agent, patch: &AgentPatch, source: &str) -> (Option<AgentRebindReach>, Option<EventInput>) {
        if patch.profile_id.is_absent() {
            return (None, None);
        }
        let old = existing.profile_id.as_deref().and_then(|id| self.profile(id));
        let new = match &patch.profile_id {
            Maybe::Value(id) => self.profile(id),
            Maybe::Absent | Maybe::Null => None,
        };
        let (before, after) = rebind_widening_fields(old.as_ref(), new.as_ref());
        let Some(reach) = agent_rebind_reach(&before, &after) else { return (None, None) };
        let event = EventInput {
            kind: "agent_profile_rebind".into(),
            detail: agent_rebind_event_detail(&existing.id, &existing.name, &existing.project_id, source, &reach),
            ..EventInput::default()
        };
        (Some(reach), Some(event))
    }

    /// Every agent of every project with its project's name.
    pub fn agents_all(&self) -> Vec<AgentListItem> {
        self.read(agents::list_all(self.conn))
    }

    /// Every live project, reserved homes included.
    pub fn live_projects(&self) -> Vec<Project> {
        self.read(projects::list_all(self.conn))
    }

    pub fn profile(&self, id: &str) -> Option<Profile> {
        self.read(profiles::get(self.conn, id))
    }

    pub fn connection(&self, id: &str) -> Option<ConnectionRow> {
        self.read(connections::get(self.conn, id))
    }

    /// The names Loom's seeders find an agent of the project by (the setup home's operator names; none elsewhere).
    pub fn reserved_agent_names(&self, project_id: &str) -> Vec<String> {
        self.read(reserved_home::reserved_agent_names(self.conn, project_id))
    }
}

impl GrantLookups for Facts<'_> {
    fn connection_project(&self, connection_id: &str) -> Option<Option<String>> {
        self.connection(connection_id).map(|c| c.project_id)
    }

    fn capability_requires_connection(&self, slug: &str) -> Option<bool> {
        self.read(capability_defs::get_by_slug(self.conn, slug)).map(|d| d.requires_connection)
    }

    fn connection_auth_scheme(&self, connection_id: &str) -> Option<String> {
        self.connection(connection_id).map(|c| c.auth_scheme.as_str().to_owned())
    }

    fn profile_harness(&self, profile_id: &str) -> Option<Harness> {
        self.profile(profile_id).and_then(|p| p.harness)
    }
}

/// Decision-inbox rows asked for a connection by this agent's sessions are satisfied once the agent's own grant carries it (card afe1bc90).
/// True when any row changed, so the caller tells the inbox.
pub(crate) fn mark_bindings_applied(conn: &Connection, agent_id: &str, connection_ids: &[String]) -> Result<bool, StoreError> {
    if connection_ids.is_empty() {
        return Ok(false);
    }
    let marks = vec!["?"; connection_ids.len()].join(",");
    let changed = conn.execute(
        &format!(
            "UPDATE questions SET provision_binding_state = 'applied'
             WHERE provision_binding_state = 'pending' AND provision_connection_id IN ({marks})
               AND filed_by_session_id IN (SELECT id FROM sessions WHERE agent_id = ?)"
        ),
        params_from_iter(connection_ids.iter().map(String::as_str).chain(std::iter::once(agent_id))),
    )?;
    Ok(changed > 0)
}

/// What a decided edit writes. The audit event is appended first and best effort (a failure never refuses the write, as in TS), then the patch,
/// then the inbox rows the new grant satisfies.
pub struct UpdatePlan {
    pub agent_id: String,
    pub patch: AgentPatch,
    pub audit: Option<EventInput>,
    pub mark_bindings: Option<Vec<String>>,
    /// An agent-surface rebind demotes every human-created schedule of the agent to agent-created, before the patch lands (decision acd3c688).
    pub reset_human_schedules: bool,
}

/// What a decided profile edit writes: the patch, then the best-effort audit event.
pub struct ProfileUpdatePlan {
    pub profile_id: String,
    pub patch: ProfilePatch,
    pub audit: Option<EventInput>,
}

impl UpdatePlan {
    /// A plain edit of the agent: no audit event, no inbox rows, no schedule demotion.
    pub fn edit(agent_id: &str, patch: AgentPatch) -> Self {
        Self { agent_id: agent_id.to_owned(), patch, audit: None, mark_bindings: None, reset_human_schedules: false }
    }
}

/// An edit that was written: the row as it reads afterwards and what the caller must tell the web.
pub struct AgentUpdated {
    pub agent: Option<Agent>,
    pub name_changed: bool,
    pub inbox_changed: bool,
}

/// An add-one that was written. `added` is false when the agent already carried the id.
pub struct ConnectionGranted {
    pub agent: Option<Agent>,
    pub added: bool,
    pub inbox_changed: bool,
}

/// The result of asking to delete an agent that must have no live session.
pub enum AgentDelete {
    NotFound,
    Live(i64),
    Deleted(Box<DeletedAgent>),
}

/// The row that was removed and what went with it.
pub struct DeletedAgent {
    pub agent: Agent,
    pub deleted: AgentDeleted,
}

impl Store {
    /// Applies the plan `decide` builds (the agents, then the cards) in ONE transaction, or refuses with its `R` and writes nothing.
    pub async fn template_apply_with<R, D>(&self, decide: D) -> Result<Result<ApplyPlan, R>, StoreError>
    where
        R: Send + 'static,
        D: FnOnce(&Facts<'_>) -> Result<ApplyPlan, R> + Send + 'static,
    {
        self.call(move |conn| {
            crate::repo::in_tx(conn, |tx| {
                let facts = Facts::new(tx);
                let outcome = decide(&facts);
                facts.finish()?;
                match outcome {
                    Err(refusal) => Ok(Err(refusal)),
                    Ok(plan) => {
                        for agent in &plan.agents {
                            agents::insert(tx, agent)?;
                        }
                        for task in &plan.tasks {
                            tasks::insert(tx, task)?;
                        }
                        Ok(Ok(plan))
                    }
                }
            })
        })
        .await
    }

    /// Inserts the agent `decide` builds, or refuses with its `R`. The row comes back as it reads (control bytes stripped, decision e7dabf95).
    pub async fn agent_create_with<R, D>(&self, decide: D) -> Result<Result<Agent, R>, StoreError>
    where
        R: Send + 'static,
        D: FnOnce(&Facts<'_>) -> Result<Agent, R> + Send + 'static,
    {
        self.call(move |conn| {
            let facts = Facts::new(conn);
            let outcome = decide(&facts);
            facts.finish()?;
            Ok(match outcome {
                Err(refusal) => Err(refusal),
                Ok(agent) => {
                    agents::insert(conn, &agent)?;
                    Ok(agents::get(conn, &agent.id)?.unwrap_or(agent))
                }
            })
        })
        .await
    }

    /// Applies the edit `decide` plans, or refuses with its `R`; `T` carries whatever the caller derived while deciding (the rebind reach, a note).
    pub async fn agent_update_with<T, R, D>(&self, decide: D) -> Result<Result<(AgentUpdated, T), R>, StoreError>
    where
        T: Send + 'static,
        R: Send + 'static,
        D: FnOnce(&Facts<'_>) -> Result<(UpdatePlan, T), R> + Send + 'static,
    {
        self.call(move |conn| {
            let facts = Facts::new(conn);
            let outcome = decide(&facts);
            facts.finish()?;
            let (plan, derived) = match outcome {
                Err(refusal) => return Ok(Err(refusal)),
                Ok(decided) => decided,
            };
            if let Some(event) = &plan.audit {
                if let Err(e) = events::append(conn, &event.as_new()) {
                    tracing::warn!(error = %e, agent = %plan.agent_id, "the agent rebind event was not recorded");
                }
            }
            if plan.reset_human_schedules {
                conn.execute("UPDATE schedules SET created_by = 'agent' WHERE agent_id = ? AND created_by = 'human'", [&plan.agent_id])?;
            }
            let name_changed = agents::update(conn, &plan.agent_id, &plan.patch)?;
            let inbox_changed = match &plan.mark_bindings {
                Some(ids) => mark_bindings_applied(conn, &plan.agent_id, ids)?,
                None => false,
            };
            let agent = agents::get(conn, &plan.agent_id)?;
            Ok(Ok((AgentUpdated { agent, name_changed, inbox_changed }, derived)))
        })
        .await
    }

    /// Applies the profile edit `decide` plans, or refuses with its `R`, as one closure: the bound agents, the projects and every check are read in
    /// the same job as the write. Answers the profile as it reads afterwards and what `decide` derived.
    pub async fn profile_update_with<T, R, D>(&self, decide: D) -> Result<Result<(Option<Profile>, T), R>, StoreError>
    where
        T: Send + 'static,
        R: Send + 'static,
        D: FnOnce(&Facts<'_>) -> Result<(ProfileUpdatePlan, T), R> + Send + 'static,
    {
        self.call(move |conn| {
            let facts = Facts::new(conn);
            let outcome = decide(&facts);
            facts.finish()?;
            let (plan, derived) = match outcome {
                Err(refusal) => return Ok(Err(refusal)),
                Ok(decided) => decided,
            };
            profiles::update(conn, &plan.profile_id, &plan.patch)?;
            if let Some(event) = &plan.audit {
                if let Err(e) = events::append(conn, &event.as_new()) {
                    tracing::warn!(error = %e, profile = %plan.profile_id, "the profile grant reach event was not recorded");
                }
            }
            Ok(Ok((profiles::get(conn, &plan.profile_id)?, derived)))
        })
        .await
    }

    /// Adds one connection id to the agent's grant list. `decide` returns `(agent id, connection id)` once every check has passed; `None` is an
    /// agent that no longer exists.
    pub async fn agent_add_connection_with<R, D>(&self, decide: D) -> Result<Result<Option<ConnectionGranted>, R>, StoreError>
    where
        R: Send + 'static,
        D: FnOnce(&Facts<'_>) -> Result<(String, String), R> + Send + 'static,
    {
        self.call(move |conn| {
            let facts = Facts::new(conn);
            let outcome = decide(&facts);
            facts.finish()?;
            let (agent_id, connection_id) = match outcome {
                Err(refusal) => return Ok(Err(refusal)),
                Ok(ids) => ids,
            };
            let Some(added) = agents::add_connection(conn, &agent_id, &connection_id)? else { return Ok(Ok(None)) };
            let inbox_changed = mark_bindings_applied(conn, &agent_id, std::slice::from_ref(&connection_id))?;
            Ok(Ok(Some(ConnectionGranted { agent: agents::get(conn, &agent_id)?, added: added.added, inbox_changed })))
        })
        .await
    }

    /// Deletes the agent unless a session of it is live or starting, the check and the cascade in one closure (a session cannot go live between).
    pub async fn agent_delete_if_idle(&self, id: String) -> Result<AgentDelete, StoreError> {
        self.call(move |conn| {
            let Some(agent) = agents::get(conn, &id)? else { return Ok(AgentDelete::NotFound) };
            let live = agents::count_live_sessions(conn, &id)?;
            if live > 0 {
                return Ok(AgentDelete::Live(live));
            }
            let deleted = agents::delete(conn, &id)?;
            Ok(AgentDelete::Deleted(Box::new(DeletedAgent { agent, deleted })))
        })
        .await
    }
}

#[cfg(test)]
mod tests;
