//! The human REST edit of an agent: the body validator and the write-time refusal for a credential grant.
//! TS: `agents/validate.ts` 184 to 301 (`validateAgentPatch`, `agentCredentialGrantCrossProjectError`, `agentCredentialGrantWriteError`).
//!
//! Only the REST caller exists, so the endpoint flags and the credential grants are always honoured (the TS `allowEndpointFlags` and
//! `allowCredentialGrants` stay false for every MCP tool, which has no card here yet). A key this module does not read is ignored, never
//! refused: an agent row has no `harness`, `codexProvider`, `browserTesting`, `documentConversion` or `vaultWrite`, so no body can set one.

use serde_json::{Map, Value};

use crate::agent::{Agent, AgentPatch, CapabilityGrant};
use crate::agent_name::{resolve_agent_rename, RenameScope};
use crate::capability::RESERVED_CAPABILITY_SLUGS;
use crate::enums::Harness;
use crate::maybe::Maybe;
use crate::number::js_json_round_trip;
use crate::profile::agent_guard::{agent_capabilities_codex_profile_error, capability_grant_binding_error};

/// Why a body was refused. `not_found` maps to 404, every other refusal to 400.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PatchRefusal {
    pub not_found: bool,
    pub error: String,
}

fn invalid(error: &str) -> PatchRefusal {
    PatchRefusal { not_found: false, error: error.to_owned() }
}

fn capability_grant(value: &Value) -> Option<CapabilityGrant> {
    let members = value.as_object()?;
    let slug = members.get("slug")?.as_str()?.to_owned();
    let connection_id = match members.get("connectionId") {
        None => None,
        Some(Value::String(id)) => Some(id.clone()),
        Some(_) => return None,
    };
    Some(CapabilityGrant { slug, connection_id })
}

/// Validates and normalizes the body of `POST /api/agents/:id`, key by key in the order the reference checks them; the first failure wins.
/// PATCH semantics: only a key present in `body` reaches the patch, and a present `profileId: null` clears the binding.
pub fn validate_agent_patch(
    body: &Map<String, Value>,
    has_profile: impl Fn(&str) -> bool,
    rename: &RenameScope,
) -> Result<AgentPatch, PatchRefusal> {
    let mut patch = AgentPatch::default();
    if let Some(name) = body.get("name") {
        let Some(name) = name.as_str() else { return Err(invalid("name must be a string")) };
        patch.name = Some(resolve_agent_rename(name, rename).map_err(|e| PatchRefusal { not_found: false, error: e })?);
    }
    if let Some(prompt) = body.get("startupPrompt") {
        let Some(prompt) = prompt.as_str() else { return Err(invalid("startupPrompt must be a string")) };
        patch.startup_prompt = Some(prompt.to_owned());
    }
    match body.get("profileId") {
        None => {}
        Some(Value::Null) => patch.profile_id = Maybe::Null,
        Some(Value::String(id)) => {
            if !has_profile(id) {
                return Err(PatchRefusal { not_found: true, error: "profile not found".into() });
            }
            patch.profile_id = Maybe::Value(id.clone());
        }
        Some(_) => return Err(invalid("profileId must be a string or null")),
    }
    if let Some(endpoint) = body.get("endpoint") {
        let Some(endpoint) = endpoint.as_bool() else { return Err(invalid("endpoint must be a boolean")) };
        patch.endpoint = Some(endpoint);
    }
    if let Some(schema) = body.get("ioSchema") {
        patch.io_schema = if schema.is_null() { Maybe::Null } else { Maybe::Value(js_json_round_trip(schema)) };
    }
    if let Some(connections) = body.get("connections") {
        let ids: Option<Vec<String>> =
            connections.as_array().and_then(|items| items.iter().map(|v| v.as_str().map(str::to_owned)).collect());
        patch.connections = Some(ids.ok_or_else(|| invalid("connections must be a string[]"))?);
    }
    if let Some(capabilities) = body.get("capabilities") {
        let grants: Option<Vec<CapabilityGrant>> = capabilities.as_array().and_then(|items| items.iter().map(capability_grant).collect());
        let grants = grants.ok_or_else(|| invalid("capabilities must be an array of {slug: string, connectionId?: string}"))?;
        if grants.iter().any(|g| RESERVED_CAPABILITY_SLUGS.contains(&g.slug.as_str())) {
            return Err(invalid(&format!(
                "capabilities may not name a reserved builtin slug ({}) — those stay on the Profile's browserTesting/documentConversion fields",
                RESERVED_CAPABILITY_SLUGS.join(", ")
            )));
        }
        patch.capabilities = Some(grants);
    }
    Ok(patch)
}

/// The facts a credential grant is checked against, each answering `None` for an id that does not exist.
pub trait GrantLookups {
    /// `Some(None)`: a global connection. `Some(Some(project))`: scoped to that project.
    fn connection_project(&self, connection_id: &str) -> Option<Option<String>>;
    fn capability_requires_connection(&self, slug: &str) -> Option<bool>;
    fn connection_auth_scheme(&self, connection_id: &str) -> Option<String>;
    fn profile_harness(&self, profile_id: &str) -> Option<Harness>;
}

fn cross_project_error(patch: &AgentPatch, agent_project_id: &str, lookups: &dyn GrantLookups) -> Option<String> {
    let from_capabilities = patch.capabilities.iter().flatten().filter_map(|g| g.connection_id.as_deref()).filter(|id| !id.is_empty());
    for id in patch.connections.iter().flatten().map(String::as_str).chain(from_capabilities) {
        // An unknown id is not this guard's concern: use-time fails closed.
        if let Some(Some(scope)) = lookups.connection_project(id) {
            if scope != agent_project_id {
                return Some(format!(
                    "cannot grant connection '{id}': it is scoped to a different project than this agent — an agent may only be granted a connection that is global or scoped to its own project"
                ));
            }
        }
    }
    None
}

/// The ONE write-time refusal block for an agent-level credential grant, shared by the whole-list and the add-one route (decision b1df40f2,
/// never fork it per route): a connection the agent's project cannot reach, an oauth2 or ssh connection bound to a capability that needs a
/// static credential, then a `capabilities` grant on a codex-bound agent. Only meaningful when the patch carries `connections` or `capabilities`.
pub fn agent_credential_grant_write_error(existing: &Agent, patch: &AgentPatch, lookups: &dyn GrantLookups) -> Option<String> {
    if let Some(error) = cross_project_error(patch, &existing.project_id, lookups) {
        return Some(error);
    }
    let no_grants = Vec::new();
    let grants = patch.capabilities.as_ref().unwrap_or(&no_grants);
    if let Some(error) =
        capability_grant_binding_error(grants, |slug| lookups.capability_requires_connection(slug), |id| lookups.connection_auth_scheme(id))
    {
        return Some(error);
    }
    let effective_profile = match &patch.profile_id {
        Maybe::Absent => existing.profile_id.as_deref(),
        Maybe::Null => None,
        Maybe::Value(id) => Some(id.as_str()),
    };
    let harness = effective_profile.and_then(|id| lookups.profile_harness(id));
    agent_capabilities_codex_profile_error(patch.capabilities.as_ref().unwrap_or(&existing.capabilities), harness.as_ref())
}

#[cfg(test)]
mod tests;
