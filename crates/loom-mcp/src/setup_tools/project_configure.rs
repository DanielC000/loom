//! `project_configure`, the setup surface's config PATCH. TS: `mcp/setup.ts` 345 to 424.
//!
//! The config is judged by the AGENT validator only, so `orchestration.gateCommand`, `alertWebhook`, `sessionEnv`, `obsidian.path` and
//! `python.interpreterPath` are unknown keys by construction. The write is the one `project_config_set_safe` every config writer shares.

use loom_contract::config::patch::{merge_config_override, MergeOptions};
use loom_contract::config::project_schema::{
    agent_config_top_level_keys, human_set_permission_mode_rejection_message, is_human_set_permission_mode,
    validate_agent_project_config_override,
};
use loom_store::mask::redact_alert_webhook_in_config;
use loom_store::{ConfigReplace, SafeRefusal};
use rmcp::ErrorData as McpError;
use serde_json::{json, Map, Value};

use super::{ProjectConfigure, SetupTools};
use crate::handler::store_error;
use crate::output::{data, refusal, ToolOutput};

/// The lengths of the stored `sessionEnv` values, in UTF-16 units as the reference counts them. A value is never echoed, masked or not.
fn session_env_lengths(session_env: &Map<String, Value>) -> Value {
    let lengths: Map<String, Value> = session_env
        .iter()
        .map(|(name, value)| {
            let text = match value {
                Value::Null => String::new(),
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            (name.clone(), Value::from(text.encode_utf16().count()))
        })
        .collect();
    Value::Object(lengths)
}

/// The override a PATCH stores: the validated `valid` deep-merged into the `stored` one under the additive-only guards, after the rule that no agent
/// may change or remove a human-set permission mode. The text is the reply's error.
pub(super) fn merged_patch(stored: &Value, valid: &Value) -> Result<Value, String> {
    let stored_mode = stored.get("permission").and_then(|p| p.get("mode"));
    let incoming = valid.get("permission").and_then(|p| p.get("mode"));
    if let (Some(mode), Some(_)) = (is_human_set_permission_mode(stored_mode), incoming) {
        return Err(format!("invalid config: {}", human_set_permission_mode_rejection_message(mode)));
    }
    let options = MergeOptions { additive_only_rotation_guard: true, additive_only_permission_deny_guard: true };
    Ok(merge_config_override(stored, valid, options))
}

/// The stored config as the reply shows it: no `sessionEnv`, the alert webhook URL masked, and the `sessionEnv` key lengths in its place.
fn reply_config(stored: &Value) -> Value {
    let mut config = stored.clone();
    let session_env = config.as_object_mut().and_then(|members| members.shift_remove("sessionEnv"));
    let mut masked = redact_alert_webhook_in_config(&config);
    if let (Some(Value::Object(session_env)), Value::Object(members)) = (session_env, &mut masked) {
        members.insert("sessionEnvKeys".into(), session_env_lengths(&session_env));
    }
    masked
}

impl SetupTools {
    pub(super) async fn project_configure(&self, a: ProjectConfigure, session_id: &str) -> Result<ToolOutput, McpError> {
        let project = match self.writable_project(&a.project_id, true).await? {
            Ok(project) => project,
            Err(refused) => return Ok(refused),
        };
        let valid = match validate_agent_project_config_override(&Value::Object(a.config), &self.validator_env) {
            Ok(valid) => valid,
            Err(error) => {
                return Ok(data(
                    &json!({ "error": format!("invalid config: {error}"), "validTopLevelKeys": agent_config_top_level_keys() }),
                ));
            }
        };
        let id = project.id;
        let replaced = self
            .store
            .project_config_set_safe(
                id.clone(),
                format!("setup:{session_id}"),
                move |_tx, before| merged_patch(&before.config, &valid).map(|merged| (merged, ())),
                |_tx, _before, _next, ()| Ok(()),
            )
            .await
            .map_err(|e| store_error(&e))?;
        Ok(match replaced {
            ConfigReplace::Replaced { after, .. } => data(&json!({ "ok": true, "projectId": id, "config": reply_config(&after) })),
            ConfigReplace::Refused(SafeRefusal::Invalid(error) | SafeRefusal::Caller(error)) => refusal(error),
            ConfigReplace::NotFound => refusal("project not found"),
            ConfigReplace::Corrupt => refusal("the stored project config is not a JSON object"),
        })
    }
}
