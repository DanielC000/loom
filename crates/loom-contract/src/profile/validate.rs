//! The profile write validator. TS: `profiles/validate.ts` `validateProfile` (669 to 742) and the strict zod `profileSchema` it runs.
//!
//! One validator for every profile write path. The refusals run in the reference's order, and the first one wins:
//! the retired credential keys, the schema, the carry-forward-only roles, the assistant `restrictedTools` statement, the three codex
//! incompatibilities, then the codex provider.

use serde_json::{json, Map, Value};

use crate::agent::{CodexProvider, Profile};
use crate::config::schema::{self, array_of, opt, req, string, Env, Spec, Str};
use crate::enums::{Harness, SessionRole};

use super::codex_compat::{
    codex_stdio_capability_reason, codex_stdio_offenders, codex_transcript_role_unsupported_reason, is_transcript_root_deny_role,
    CodexCompatInput, CODEX_RESTRICTED_TOOLS_REASON,
};
use super::codex_provider::codex_provider_shape_error;

/// The roles a profile may carry (TS `PROFILE_ROLE_SCHEMA`); `run` is a session role, not a profile one.
pub const PROFILE_ROLES: &[&str] = &["manager", "worker", "platform", "setup", "assistant", "auditor", "workspace-auditor"];
const HARNESSES: &[&str] = &["claude", "codex"];

/// Credential grants live on the agent row now (decision afe1bc90); a profile payload naming either is refused, never dropped.
pub const RETIRED_PROFILE_CREDENTIAL_KEYS: [&str; 2] = ["connections", "capabilities"];

/// Roles a profile write can never newly confer; only their dedicated start path may (decision 71bcb207).
const ROLE_CARRY_FORWARD_ONLY: [&str; 2] = ["auditor", "workspace-auditor"];

const MODEL_PUNCTUATION: &str = "._:/@+[]-";
const MODEL_MAX_CHARS: usize = 200;
const MODEL_MESSAGE: &str =
    "model may only contain letters, digits and . _ : / @ + [ ] - (no spaces or shell characters), max 200 characters";

/// A profile `model`: empty (the engine default), or an ASCII alphanumeric then `. _ : / @ + [ ] -`, at most 200 characters.
/// @decision e438e468 — do not widen this to admit a space, quote or any of `& | < > ^ ( ) % !`; it keeps those out of the `--model`
/// argument of a `.cmd` claude spawn, and the spawn preflight still guards stored values.
pub fn is_profile_model(model: &str) -> bool {
    let mut chars = model.chars();
    let Some(first) = chars.next() else { return true };
    first.is_ascii_alphanumeric()
        && model.chars().count() <= MODEL_MAX_CHARS
        && chars.all(|c| c.is_ascii_alphanumeric() || MODEL_PUNCTUATION.contains(c))
}

fn profile_spec() -> Spec {
    let text = || Spec::Str(string());
    let model = || Spec::Str(Str { checks: vec![schema::check_str_with(|_, m| is_profile_model(m), MODEL_MESSAGE)], ..string() });
    Spec::Object(vec![
        req("name", Spec::Str(Str { min: Some(1), ..string() })),
        opt("role", Spec::Enum(PROFILE_ROLES, None)).nullable(),
        opt("description", text()),
        opt("allowDelta", Spec::Array(array_of(text()))),
        opt("skills", Spec::Array(array_of(text()))).nullable(),
        opt("model", model()).nullable(),
        opt("icon", text()).nullable(),
        opt("browserTesting", Spec::Bool),
        opt("documentConversion", Spec::Bool),
        opt("vaultWrite", Spec::Bool),
        opt("restrictedTools", Spec::Bool),
        opt("noCommit", Spec::Bool),
        opt("harness", Spec::Enum(HARNESSES, None)),
        opt("codexProvider", Spec::Object(vec![req("id", text()), opt("baseUrl", text()), opt("connectionId", text())])).nullable(),
    ])
}

/// A profile as `validate_profile` normalizes it: every optional field at its stored default, no id yet.
/// `harness` is deliberately not normalized (absence is how `claude` is spoken); `codex_provider` is `None` for an explicit clear.
#[derive(Debug, Clone, PartialEq)]
pub struct ValidProfile {
    pub name: String,
    pub role: Option<SessionRole>,
    pub description: String,
    pub allow_delta: Vec<String>,
    pub skills: Option<Vec<String>>,
    pub model: Option<String>,
    pub icon: Option<String>,
    pub browser_testing: bool,
    pub document_conversion: bool,
    pub vault_write: bool,
    pub restricted_tools: bool,
    pub no_commit: bool,
    pub harness: Option<Harness>,
    pub codex_provider: Option<CodexProvider>,
}

impl ValidProfile {
    pub fn into_profile(self, id: String) -> Profile {
        let Self {
            name,
            role,
            description,
            allow_delta,
            skills,
            model,
            icon,
            browser_testing,
            document_conversion,
            vault_write,
            restricted_tools,
            no_commit,
            harness,
            codex_provider,
        } = self;
        Profile {
            id,
            name,
            role,
            description,
            allow_delta,
            skills,
            model,
            icon,
            browser_testing,
            document_conversion,
            vault_write,
            restricted_tools,
            no_commit,
            harness,
            codex_provider,
        }
    }

    /// The POST answer: the inserted object in the reference's key order. Unlike a read, it carries `codexProvider: null` for none and omits an unset `harness`.
    pub fn inserted_json(&self, id: &str) -> Value {
        let mut out = Map::new();
        out.insert("id".into(), json!(id));
        out.insert("name".into(), json!(self.name));
        out.insert("role".into(), json!(self.role.as_ref().map(SessionRole::as_str)));
        out.insert("description".into(), json!(self.description));
        out.insert("allowDelta".into(), json!(self.allow_delta));
        out.insert("skills".into(), json!(self.skills));
        out.insert("model".into(), json!(self.model));
        out.insert("icon".into(), json!(self.icon));
        out.insert("browserTesting".into(), json!(self.browser_testing));
        out.insert("documentConversion".into(), json!(self.document_conversion));
        out.insert("vaultWrite".into(), json!(self.vault_write));
        out.insert("restrictedTools".into(), json!(self.restricted_tools));
        out.insert("noCommit".into(), json!(self.no_commit));
        if let Some(harness) = &self.harness {
            out.insert("harness".into(), json!(harness.as_str()));
        }
        out.insert("codexProvider".into(), serde_json::to_value(&self.codex_provider).unwrap_or(Value::Null));
        Value::Object(out)
    }
}

fn read(out: &Map<String, Value>) -> ValidProfile {
    let text = |k: &str| out.get(k).and_then(Value::as_str).map(str::to_owned);
    let flag = |k: &str| out.get(k).and_then(Value::as_bool).unwrap_or(false);
    let list =
        |k: &str| out.get(k).and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>());
    let provider = out.get("codexProvider").and_then(Value::as_object).map(|p| {
        let member = |k: &str| p.get(k).and_then(Value::as_str).map(str::to_owned);
        CodexProvider { id: member("id").unwrap_or_default(), base_url: member("baseUrl"), connection_id: member("connectionId") }
    });
    ValidProfile {
        name: text("name").unwrap_or_default(),
        role: text("role").map(|r| SessionRole::from(r.as_str())),
        description: text("description").unwrap_or_default(),
        allow_delta: list("allowDelta").unwrap_or_default(),
        skills: list("skills"),
        model: text("model"),
        icon: text("icon"),
        browser_testing: flag("browserTesting"),
        document_conversion: flag("documentConversion"),
        vault_write: flag("vaultWrite"),
        restricted_tools: flag("restrictedTools"),
        no_commit: flag("noCommit"),
        harness: text("harness").map(|h| Harness::from(h.as_str())),
        codex_provider: provider,
    }
}

/// What the caller knows beyond the payload: the role the profile had before this write, and the caller's own un-merged patch.
#[derive(Debug, Clone, Copy, Default)]
pub struct ProfileCheck<'a> {
    pub previous_role: Option<&'a str>,
    /// The raw patch, un-merged. Defaults to the validated payload itself (the create shape), where it already is the whole submission.
    pub patch: Option<&'a Value>,
}

fn retired_credential_keys_error(raw: &Value) -> Option<String> {
    let members = raw.as_object()?;
    let hit: Vec<&str> = RETIRED_PROFILE_CREDENTIAL_KEYS.into_iter().filter(|k| members.contains_key(*k)).collect();
    (!hit.is_empty()).then(|| {
        format!(
            "{} are no longer profile fields — credential grants are per-AGENT now: set them on the agent via POST /api/agents/:id (human-only, in the agent editor), not on the profile",
            hit.join("/")
        )
    })
}

fn role_carry_forward_error(resolved: Option<&str>, previous: Option<&str>) -> Option<String> {
    let touches = [resolved, previous].into_iter().flatten().any(|r| ROLE_CARRY_FORWARD_ONLY.contains(&r));
    (touches && resolved != previous).then(|| {
        format!(
            "role \"{}\" may not be set here — \"auditor\"/\"workspace-auditor\" are caller-set only via their dedicated start* path, never conferred by a profile write. An existing profile already carrying one of these roles may still be edited (other fields), just not have its role reassigned into or out of it through this validator.",
            resolved.unwrap_or("null")
        )
    })
}

fn assistant_restricted_tools_error(resolved: Option<&str>, previous: Option<&str>, submitted: &Value) -> Option<String> {
    if resolved != Some("assistant") || previous == Some("assistant") {
        return None;
    }
    if submitted.as_object().is_some_and(|m| m.contains_key("restrictedTools")) {
        return None;
    }
    Some("restrictedTools must be stated explicitly (true or false) when a profile becomes assistant-role (create, or a role change into assistant) — a chat-reachable companion's blast radius is a deliberate choice, not a default. Set it to true (least-privilege, dangerous native tools withdrawn) or false (accept the risk) and resubmit.".to_owned())
}

fn codex_error(d: &ValidProfile) -> Option<String> {
    if d.harness != Some(Harness::Codex) {
        return d.codex_provider.as_ref().map(|_| {
            "codexProvider requires harness \"codex\" — the claude harness never reads a codex model-provider endpoint".to_owned()
        });
    }
    if d.restricted_tools {
        return Some(CODEX_RESTRICTED_TOOLS_REASON.to_owned());
    }
    let offenders = codex_stdio_offenders(&CodexCompatInput {
        browser_testing: d.browser_testing,
        document_conversion: d.document_conversion,
        ..CodexCompatInput::default()
    });
    if !offenders.is_empty() {
        return Some(codex_stdio_capability_reason(&offenders));
    }
    if let Some(role) = d.role.as_ref().map(SessionRole::as_str).filter(|r| is_transcript_root_deny_role(r)) {
        return Some(codex_transcript_role_unsupported_reason(role));
    }
    d.codex_provider.as_ref().and_then(codex_provider_shape_error)
}

/// The normalized profile, or the first refusal (the text a handler wraps as `invalid profile: <e>`).
pub fn validate_profile(raw: &Value, check: &ProfileCheck<'_>) -> Result<ValidProfile, String> {
    if let Some(error) = retired_credential_keys_error(raw) {
        return Err(error);
    }
    let input = if raw.is_null() { Value::Object(Map::new()) } else { raw.clone() };
    let env = Env { daemon_port: 0, home: String::new(), windows: false };
    let Value::Object(out) = schema::validate(&profile_spec(), &input, &env)? else { return Err("(root): Invalid input".to_owned()) };
    let d = read(&out);
    let resolved = d.role.as_ref().map(SessionRole::as_str);
    if let Some(error) = role_carry_forward_error(resolved, check.previous_role) {
        return Err(error);
    }
    let submitted = check.patch.filter(|p| !p.is_null()).unwrap_or(raw);
    if let Some(error) = assistant_restricted_tools_error(resolved, check.previous_role, submitted) {
        return Err(error);
    }
    match codex_error(&d) {
        Some(error) => Err(error),
        None => Ok(d),
    }
}

#[cfg(test)]
mod tests;
