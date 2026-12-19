//! The setup surface's skill tools. TS: `mcp/skillTools.ts` 78 to 157 (`skillListData`, `skillWriteData`), registered at `mcp/setup.ts` 1142 and 1161.
//!
//! USER skills only: a bundled name is refused and nothing here reaches the bundled asset set. Each store call runs as ONE job under the store's lock
//! on the blocking pool, so the bundled-name check and the write cannot be separated by a seed or an adopt (the reference ran each in one tick).

use loom_skills::fs_guard::{GuardError, HOME_REFUSED_CLIENT_TEXT};
use loom_skills::permission_guard::permission_widening_refusal_error;
use loom_skills::text::is_valid_skill_name;
use loom_skills::{Provenance, SkillStore};
use rmcp::ErrorData as McpError;
use serde_json::{json, Value};

use super::{SetupTools, SkillWrite};
use crate::output::{data, refusal, ToolOutput, INLINE_BUDGET_UNITS};
use crate::spill::{spill_text_if_large, Spill};

const CONFIRM_REQUIRED: &str = "skill_write requires confirm:true — first show the user the skill name + full content and get their explicit confirmation, then retry with confirm:true.";
const INVALID_NAME: &str = "invalid skill name (kebab-case: a-z, 0-9, -, ≤64 chars)";

fn write_failed_error(name: &str) -> String {
    format!("failed to write \"{name}\" — could not record its provenance stamp, so nothing was written; try again")
}

/// A handler that throws in the reference answers a tool result with `isError` and the message as text.
fn thrown(message: String) -> ToolOutput {
    ToolOutput::Error(message)
}

/// Runs `job` against the store as one whole store call: under the store's lock, on the blocking pool.
async fn locked<T: Send + 'static>(store: &SkillStore, job: impl FnOnce(&SkillStore) -> T + Send + 'static) -> Result<T, ToolOutput> {
    let store = store.clone();
    tokio::task::spawn_blocking(move || store.lock().run(|| job(&store))).await.map_err(|e| {
        tracing::error!(error = %e, "skill store job failed");
        thrown("internal error".into())
    })
}

fn skill_list_data(store: &SkillStore, scratch_root: &std::path::Path, session_id: &str) -> Result<Value, String> {
    let rows: Vec<Value> = store
        .list_skills()
        .into_iter()
        .map(|mut row| {
            let editable = row.get("bundled").and_then(Value::as_bool) != Some(true);
            let content = if editable {
                row["name"].as_str().and_then(|n| store.read_skill(n)).map(|s| s.content).unwrap_or_default()
            } else {
                String::new()
            };
            if let Value::Object(members) = &mut row {
                members.insert("editable".into(), json!(editable));
                if editable {
                    members.insert("content".into(), json!(content));
                }
            }
            row
        })
        .collect();
    let text = rows.iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
    Ok(match spill_text_if_large(scratch_root, session_id, "skill-list-spills", "skills", &text, INLINE_BUDGET_UNITS)? {
        Spill::Inline => json!({ "skills": rows }),
        Spill::File { file, chars } => {
            let file = file.display().to_string();
            let note = format!(
                "{} skills are {chars} chars — too large to inline safely, so they were written to {file} as NDJSON (one skill per line, real line breaks, UTF-8) — page it with Read or grep it for a name. skill_read a specific name instead if you only need one.",
                rows.len()
            );
            json!({ "skillsFile": file, "skillsChars": chars, "rowCount": rows.len(), "note": note })
        }
    })
}

/// The refusals and the write that follow the checks needing no store, decided and applied in one job.
fn skill_write_job(store: &SkillStore, name: &str, content: &str) -> Result<Result<Value, String>, String> {
    if let Err(refusal) = store.agent_write_guard(name) {
        return Ok(Err(refusal.to_string()));
    }
    match store.write_skill(name, content, Some(Provenance::Agent)) {
        Ok(true) => {
            let skill = store.list_skills().into_iter().find(|row| row["name"] == name).unwrap_or(Value::Null);
            Ok(Ok(json!({ "ok": true, "name": name, "bundled": false, "skill": skill })))
        }
        Ok(false) => Ok(Err(write_failed_error(name))),
        Err(GuardError::Home(_)) => Err(HOME_REFUSED_CLIENT_TEXT.to_owned()),
        Err(e) => Err(e.to_string()),
    }
}

impl SetupTools {
    pub(super) async fn skill_list(&self, session_id: &str) -> Result<ToolOutput, McpError> {
        let scratch_root = self.scratch_root.clone();
        let session_id = session_id.to_owned();
        Ok(match locked(&self.skills, move |store| skill_list_data(store, &scratch_root, &session_id)).await {
            Ok(Ok(answer)) => data(&answer),
            Ok(Err(message)) => thrown(message),
            Err(output) => output,
        })
    }

    pub(super) async fn skill_write(&self, a: SkillWrite) -> Result<ToolOutput, McpError> {
        if a.confirm != Some(true) {
            return Ok(refusal(CONFIRM_REQUIRED));
        }
        if !is_valid_skill_name(&a.name) {
            return Ok(refusal(INVALID_NAME));
        }
        if let Some(error) = permission_widening_refusal_error(&a.content) {
            return Ok(refusal(error));
        }
        let SkillWrite { name, content, .. } = a;
        Ok(match locked(&self.skills, move |store| skill_write_job(store, &name, &content)).await {
            Ok(Ok(Ok(answer))) => data(&answer),
            Ok(Ok(Err(error))) => refusal(error),
            Ok(Err(message)) => thrown(message),
            Err(output) => output,
        })
    }
}
