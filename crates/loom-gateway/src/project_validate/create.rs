//! `validateProjectCreateInput` (projects/create-input.ts 53, card 793010d9): the one chain every human "bind a project" route runs,
//! in this order and before any side effect: referenceRepos, noGateByDesign, denyGlobs, repos, config, card-policy ids, triple
//! containment. The pin pre-flight that follows it in the reference reads the store, so the route runs it after this returns.

use std::collections::HashSet;

use loom_contract::config::card_policy_ids::resolve_written_card_policy_ids;
use loom_contract::config::project_schema::validate_project_config_override_with;
use loom_contract::config::schema::Env;
use loom_contract::number::Infinities;
use loom_contract::project::DEFAULT_DENY_GLOBS;
use serde_json::Value;

use super::lists::{validate_deny_globs, validate_reference_repos};
use super::repos::{validate_repo_registry, RegistryContext};
use super::vault_path::{check_vault_repo_triple_containment, ForeignRepoContext, Triple};
use super::{Host, PathProbe};

/// The raw create-time fields; `None` is "not in the body".
#[derive(Default)]
pub struct CreateRaw<'a> {
    pub reference_repos: Option<&'a Value>,
    pub no_gate_by_design: Option<&'a Value>,
    pub deny_globs: Option<&'a Value>,
    pub repos: Option<&'a Value>,
    pub config: Option<&'a Value>,
    /// Where `config` held a number too large for a double, relative to `config` itself; `None` when it held none.
    pub config_infinities: Option<&'a Infinities>,
}

/// The paths the route resolved first and what the chain checks them against.
pub struct CreateContext<'a> {
    pub repo_path: &'a str,
    pub vault_path: &'a str,
    pub pairing_is_intentional: bool,
    pub host: Host<'a>,
    pub env: &'a Env,
    pub foreign: &'a ForeignRepoContext,
}

#[derive(Debug, PartialEq)]
pub struct Validated {
    pub reference_repos: Vec<String>,
    pub no_gate_by_design: bool,
    pub deny_globs: Vec<String>,
    pub repos: Vec<Value>,
    pub warning: Option<String>,
    pub config: Value,
}

pub fn validate_project_create_input(raw: &CreateRaw<'_>, ctx: &CreateContext<'_>, probe: &dyn PathProbe) -> Result<Validated, String> {
    let reference_repos = raw.reference_repos.map_or(Ok(Vec::new()), |v| validate_reference_repos(v, ctx.host, probe))?;
    let no_gate_by_design = raw.no_gate_by_design == Some(&Value::Bool(true));
    let deny_globs = match raw.deny_globs {
        Some(v) => validate_deny_globs(v)?,
        None => DEFAULT_DENY_GLOBS.iter().map(|g| (*g).to_owned()).collect(),
    };
    let no_keys = HashSet::new();
    let (repos, warning) = match raw.repos {
        Some(v) => {
            let registry_ctx = RegistryContext { repo_path: ctx.repo_path, vault_path: ctx.vault_path, existing_keys: &no_keys };
            let registry = validate_repo_registry(v, &registry_ctx, ctx.host, probe)?;
            let warning = (!registry.warnings.is_empty()).then(|| registry.warnings.join(" | "));
            (registry.value, warning)
        }
        None => (Vec::new(), None),
    };
    let no_infinities = Infinities::default();
    let config = validate_project_config_override_with(
        raw.config.unwrap_or(&Value::Null),
        None,
        ctx.env,
        raw.config_infinities.unwrap_or(&no_infinities),
    )
    .map_err(|e| format!("invalid config: {e}"))?;
    let config = resolve_written_card_policy_ids(&config, &[], &Value::Null).map_err(|e| format!("invalid config: {e}"))?;
    let repo_paths: Vec<String> = repos.iter().filter_map(|r| r.get("path").and_then(Value::as_str).map(str::to_owned)).collect();
    let triple = Triple { repo_path: ctx.repo_path, vault_path: ctx.vault_path, repos: &repo_paths };
    check_vault_repo_triple_containment(probe, &triple, ctx.pairing_is_intentional, Some(ctx.foreign))?;
    Ok(Validated { reference_repos, no_gate_by_design, deny_globs, repos, warning, config })
}

#[cfg(test)]
mod tests;
