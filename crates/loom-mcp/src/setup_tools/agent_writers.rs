//! The setup surface's agent writers. TS: `mcp/setup.ts` 547 to 690 (`agent_create`, `agent_update`).
//!
//! Each runs as ONE store closure (`agent_create_with`, `agent_update_with`): the facts are read, the pure validators judge them in the reference's
//! order, and the write follows with nothing able to land between. The human REST route makes the same two writes.

use loom_contract::agent::Agent;
use loom_contract::agent_name::resolve_agent_name;
use loom_contract::agent_patch::validate_agent_patch;
use loom_contract::agent_prompt_edit::{resolve_startup_prompt_edit, PromptEdit};
use loom_contract::maybe::Maybe;
use rmcp::ErrorData as McpError;
use serde_json::{json, Map, Value};

use super::profile_writers::{agent_untouchable, insert_reach, rebind_plan, rename_scope};
use super::{AgentCreate, AgentUpdate, SetupTools};
use crate::handler::store_error;
use crate::output::{data, refusal, units, unsupported, ToolOutput, INLINE_BUDGET_UNITS};
use crate::setup::{setup_assignable_profile_error, setup_may_touch_project_error};
use crate::views::agent_fields;

/// Why a decided agent write did not happen.
enum Declined {
    Refused(String),
    TooLarge,
}

impl From<String> for Declined {
    fn from(text: String) -> Self {
        Self::Refused(text)
    }
}

impl SetupTools {
    pub(super) async fn agent_create(&self, a: AgentCreate) -> Result<ToolOutput, McpError> {
        let created = self
            .store
            .agent_create_with(move |facts| -> Result<Agent, String> {
                let project = facts.project(&a.project_id).ok_or_else(|| "project not found".to_owned())?;
                if let Some(error) = setup_may_touch_project_error(&project) {
                    return Err(error.to_owned());
                }
                if let Some(profile_id) = &a.profile_id {
                    let profile = facts.profile(profile_id).ok_or_else(|| "profile not found".to_owned())?;
                    if let Some(error) = setup_assignable_profile_error(&profile) {
                        return Err(error);
                    }
                }
                let scope = facts.new_name_scope(&a.project_id);
                let name = resolve_agent_name(&a.name, &scope)?;
                Ok(Agent {
                    id: uuid::Uuid::new_v4().to_string(),
                    project_id: a.project_id,
                    name,
                    startup_prompt: a.startup_prompt.unwrap_or_default(),
                    position: scope.siblings.len() as i64,
                    profile_id: a.profile_id,
                    endpoint: false,
                    io_schema: Value::Null,
                    connections: vec![],
                    capabilities: vec![],
                })
            })
            .await
            .map_err(|e| store_error(&e))?;
        Ok(match created {
            Ok(agent) => data(&json!({
                "id": agent.id, "projectId": agent.project_id, "name": agent.name, "startupPrompt": agent.startup_prompt,
                "position": agent.position, "profileId": agent.profile_id, "endpoint": agent.endpoint, "ioSchema": agent.io_schema,
            })),
            Err(error) => refusal(error),
        })
    }

    pub(super) async fn agent_update(&self, a: AgentUpdate) -> Result<ToolOutput, McpError> {
        let agent = match self.agent_by_ref(&a.agent_id).await? {
            Ok(agent) => agent,
            Err(error) => return Ok(refusal(error)),
        };
        let agent_id = agent.id;
        let planned = self
            .store
            .agent_update_with(move |facts| {
                let agent = facts.agent(&agent_id).ok_or_else(|| Declined::Refused("agent not found".into()))?;
                if let Some(error) = agent_untouchable(facts, &agent) {
                    return Err(error.into());
                }
                let edit = PromptEdit { startup_prompt: a.startup_prompt, append: a.append, replace: a.replace.map(|r| (r.old, r.new)) };
                let prompt = resolve_startup_prompt_edit(&agent.startup_prompt, &edit)?;
                let mut body = Map::new();
                if let Some(name) = a.name {
                    body.insert("name".into(), Value::String(name));
                }
                if let Some(prompt) = &prompt {
                    body.insert("startupPrompt".into(), Value::String(prompt.clone()));
                }
                match &a.profile_id {
                    Some(Some(id)) => body.insert("profileId".into(), Value::String(id.clone())),
                    Some(None) => body.insert("profileId".into(), Value::Null),
                    None => None,
                };
                let patch =
                    validate_agent_patch(&body, |id| facts.profile(id).is_some(), &rename_scope(facts, &agent)).map_err(|r| r.error)?;
                if let Maybe::Value(id) = &patch.profile_id {
                    if let Some(error) = facts.profile(id).as_ref().and_then(setup_assignable_profile_error) {
                        return Err(error.into());
                    }
                }
                let kept = patch.startup_prompt.as_deref().unwrap_or(&agent.startup_prompt);
                let too_large = units(kept) > INLINE_BUDGET_UNITS;
                let planned = if patch.profile_id.is_absent() {
                    (loom_store::UpdatePlan::edit(&agent.id, patch), None)
                } else {
                    rebind_plan(facts, &agent, patch)?
                };
                if too_large {
                    return Err(Declined::TooLarge);
                }
                Ok(planned)
            })
            .await
            .map_err(|e| store_error(&e))?;
        Ok(match planned {
            Ok((updated, reach)) => {
                let mut fields = updated.agent.as_ref().map_or(Value::Null, agent_fields);
                insert_reach(&mut fields, reach);
                data(&fields)
            }
            Err(Declined::Refused(error)) => refusal(error),
            Err(Declined::TooLarge) => unsupported("an agent whose startup prompt is too large to inline"),
        })
    }
}
