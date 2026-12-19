//! The setup surface's profile writers. TS: `mcp/setup.ts` 766 to 910 (`profile_create`, `profile_update`, `profile_assign`).
//!
//! Every check is a pure `loom_contract` function and the refusals run in the reference's order. The profile write itself is the same one the REST
//! route makes (`ProfilePatch::from(&ValidProfile)`).

use loom_contract::agent::{Agent, Profile};
use loom_contract::agent_name::RenameScope;
use loom_contract::enums::SessionRole;
use loom_contract::maybe::Maybe;
use loom_contract::profile::agent_guard::{
    agent_locked_role_skills_error, agent_profile_key_error, role_change_capability_carryover_error,
    role_change_locked_skills_carryover_error,
};
use loom_contract::profile::grant_reach::{profile_grant_reach, setup_visible_grant_reach, GrantFields, ProfileGrantReach};
use loom_contract::profile::rebind_guard::{
    agent_credential_grant_role_change_on_rebind_error, bound_agent_credential_grant_role_change_error,
};
use loom_contract::profile::validate::{validate_profile, ProfileCheck};
use loom_contract::project::Project;
use loom_store::{profile_reach_event, Facts, ProfilePatch, ProfileUpdatePlan, UpdatePlan};
use rmcp::ErrorData as McpError;
use serde_json::{json, Map, Value};

use super::{HomeGuard, ProfileAssign, ProfileCreate, ProfileUpdate, SetupTools};
use crate::handler::store_error;
use crate::output::{data, refusal, ToolOutput};
use crate::setup::{setup_assignable_profile_error, setup_locked_role_error, setup_may_touch_agent_error, setup_role_error};
use crate::views::{agent_fields, profile_fields};

fn role_of(profile: &Profile) -> Option<&str> {
    profile.role.as_ref().map(SessionRole::as_str)
}

impl SetupTools {
    pub(super) async fn profile_create(&self, a: ProfileCreate) -> Result<ToolOutput, McpError> {
        let raw = Value::Object(a.profile);
        if let Some(error) = agent_profile_key_error(&raw) {
            return Ok(refusal(error));
        }
        let valid = match validate_profile(&raw, &ProfileCheck::default()) {
            Ok(valid) => valid,
            Err(error) => return Ok(refusal(format!("invalid profile: {error}"))),
        };
        let role = valid.role.as_ref().map(SessionRole::as_str);
        if let Some(error) = setup_role_error(role).or_else(|| agent_locked_role_skills_error(&raw, role)) {
            return Ok(refusal(error));
        }
        let id = uuid::Uuid::new_v4().to_string();
        self.store.profile_insert(valid.clone().into_profile(id.clone())).await.map_err(|e| store_error(&e))?;
        Ok(data(&valid.inserted_json(&id)))
    }

    pub(super) async fn profile_update(&self, a: ProfileUpdate) -> Result<ToolOutput, McpError> {
        let home = self.home.clone();
        let decided = self
            .store
            .profile_update_with(move |facts| decide_profile_update(facts, home.as_ref(), &a.profile_id, a.patch))
            .await
            .map_err(|e| store_error(&e))?;
        Ok(match decided {
            Err(error) => refusal(error),
            Ok((None, _)) => refusal("profile not found"),
            Ok((Some(saved), (reach, live))) => {
                let mut fields = profile_fields(&saved);
                if let (Some(reach), Value::Object(members)) = (reach, &mut fields) {
                    members
                        .insert("grantReach".into(), serde_json::to_value(setup_visible_grant_reach(reach, &live)).unwrap_or(Value::Null));
                }
                data(&fields)
            }
        })
    }

    pub(super) async fn profile_assign(&self, a: ProfileAssign) -> Result<ToolOutput, McpError> {
        let agent = match self.agent_by_ref(&a.agent_id).await? {
            Ok(agent) => agent,
            Err(error) => return Ok(refusal(error)),
        };
        let profile_id = a.profile_id;
        let agent_id = agent.id;
        let planned = self
            .store
            .agent_update_with(move |facts| {
                let agent = facts.agent(&agent_id).ok_or_else(|| "agent not found".to_owned())?;
                if let Some(error) = agent_untouchable(facts, &agent) {
                    return Err(error);
                }
                let assigned = facts.profile(&profile_id).ok_or_else(|| "profile not found".to_owned())?;
                if let Some(error) = setup_assignable_profile_error(&assigned) {
                    return Err(error);
                }
                let patch = loom_contract::agent::AgentPatch { profile_id: Maybe::Value(profile_id), ..Default::default() };
                rebind_plan(facts, &agent, patch)
            })
            .await
            .map_err(|e| store_error(&e))?;
        Ok(match planned {
            Ok((updated, reach)) => {
                let mut fields = updated.agent.as_ref().map_or(Value::Null, agent_fields);
                insert_reach(&mut fields, reach);
                data(&fields)
            }
            Err(error) => refusal(error),
        })
    }
}

/// What the reply of a profile edit is built from: the reach it widened, and the live projects the reply may name agents of.
type Derived = (Option<ProfileGrantReach>, Vec<String>);

/// Every check of `profile_update` in the reference's order, read from the same closure that writes, so no agent can be bound between the checks
/// and the write.
fn decide_profile_update(
    facts: &Facts<'_>,
    home: &dyn HomeGuard,
    profile_id: &str,
    patch: Map<String, Value>,
) -> Result<(ProfileUpdatePlan, Derived), String> {
    let existing = facts.profile(profile_id).ok_or_else(|| "profile not found".to_owned())?;
    if let Some(error) = setup_locked_role_error(role_of(&existing), "a profile") {
        return Err(error);
    }
    let mut patch = patch;
    patch.shift_remove("id");
    let patch = Value::Object(patch);
    if let Some(error) = agent_profile_key_error(&patch) {
        return Err(error);
    }
    let mut merged = match serde_json::to_value(&existing) {
        Ok(Value::Object(members)) => members,
        _ => Map::new(),
    };
    merged.shift_remove("id");
    if let Value::Object(members) = &patch {
        merged.extend(members.clone());
    }
    let check = ProfileCheck { previous_role: role_of(&existing), patch: Some(&patch) };
    let valid = validate_profile(&Value::Object(merged), &check).map_err(|error| format!("invalid profile: {error}"))?;
    let (before, after) = (GrantFields::from(&existing), GrantFields::from(&valid));
    let all = facts.agents_all();
    let bound: Vec<Agent> = all.iter().filter(|i| i.agent.profile_id.as_deref() == Some(profile_id)).map(|i| i.agent.clone()).collect();
    let new_role = valid.role.as_ref().map(SessionRole::as_str);
    let refused = role_change_capability_carryover_error(role_of(&existing), new_role, &existing)
        .or_else(|| bound_agent_credential_grant_role_change_error(&bound, &before, &after))
        .or_else(|| agent_locked_role_skills_error(&patch, new_role))
        .or_else(|| role_change_locked_skills_carryover_error(role_of(&existing), new_role, valid.skills.as_deref()))
        .or_else(|| setup_role_error(new_role));
    if let Some(error) = refused {
        return Err(error);
    }
    let live_projects = facts.live_projects();
    if existing.role != Some(SessionRole::Manager) && valid.role == Some(SessionRole::Manager) {
        if let Some(error) = stranded_in_barred_project(facts, home, &live_projects, profile_id) {
            return Err(error);
        }
    }
    let reach = profile_grant_reach(profile_id, &before, &after, &all);
    let audit = reach.as_ref().map(|reach| profile_reach_event(profile_id, &valid.name, "setup", reach));
    let live = live_projects.into_iter().map(|p| p.id).collect();
    Ok((ProfileUpdatePlan { profile_id: profile_id.to_owned(), patch: ProfilePatch::from(&valid), audit }, (reach, live)))
}

/// `reservedProjectAgentBoundToProfile`: the refusal for flipping a shared profile to manager while an agent bound to it lives where a manager
/// session can never start (a reserved project, or one whose repo is the workspace home or an ancestor of it).
fn stranded_in_barred_project(facts: &Facts<'_>, home: &dyn HomeGuard, projects: &[Project], profile_id: &str) -> Option<String> {
    projects.iter().filter(|project| project.reserved || home.is_loom_home_or_ancestor(&project.repo_path)).find_map(|project| {
        let agents = facts.agents_in_project(&project.id);
        let agent = agents.iter().find(|a| a.profile_id.as_deref() == Some(profile_id))?;
        Some(format!(
            "cannot set role to \"manager\": this profile is bound to agent \"{}\" ({}) in reserved/system project \"{}\" ({}) — a manager session can never start there (see the session-start reserved-home guard); only a human may do this.",
            agent.name, agent.id, project.name, project.id
        ))
    })
}

/// The refusal every agent write makes first: the agent's project is reserved, or its current rig's role is locked.
pub(super) fn agent_untouchable(facts: &Facts<'_>, agent: &Agent) -> Option<String> {
    let rig = agent.profile_id.as_deref().and_then(|id| facts.profile(id));
    setup_may_touch_agent_error(facts.project(&agent.project_id).as_ref(), rig.as_ref().and_then(role_of))
}

/// The rebind checks and the write plan for binding `agent` to the profile `patch` names (or clearing it): the refusal for an agent that carries its
/// own credential grant, then the audit event and the schedule demotion, which the plan carries into the one write.
pub(super) fn rebind_plan(
    facts: &Facts<'_>,
    agent: &Agent,
    patch: loom_contract::agent::AgentPatch,
) -> Result<(UpdatePlan, Option<loom_contract::profile::grant_reach::AgentRebindReach>), String> {
    let old = agent.profile_id.as_deref().and_then(|id| facts.profile(id));
    let new = match &patch.profile_id {
        Maybe::Value(id) => facts.profile(id),
        Maybe::Absent | Maybe::Null => None,
    };
    let (before, after) = loom_contract::profile::grant_reach::rebind_widening_fields(old.as_ref(), new.as_ref());
    if let Some(error) = agent_credential_grant_role_change_on_rebind_error(agent, &before, &after) {
        return Err(error);
    }
    let (reach, audit) = facts.rebind_audit(agent, &patch, "setup");
    let plan = UpdatePlan { agent_id: agent.id.clone(), patch, audit, mark_bindings: None, reset_human_schedules: true };
    Ok((plan, reach))
}

pub(super) fn insert_reach(fields: &mut Value, reach: Option<loom_contract::profile::grant_reach::AgentRebindReach>) {
    if let (Some(reach), Value::Object(members)) = (reach, fields) {
        members.insert("rebindReach".into(), serde_json::to_value(reach).unwrap_or(json!(null)));
    }
}

/// What a rename of `agent` is checked against, for `validate_agent_patch`.
pub(super) fn rename_scope(facts: &Facts<'_>, agent: &Agent) -> RenameScope {
    RenameScope { agent_id: agent.id.clone(), current_name: agent.name.clone(), scope: facts.new_name_scope(&agent.project_id) }
}
