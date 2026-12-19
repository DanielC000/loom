//! `question_ask`: file a non-blocking Request for the human. TS: the tool at mcp/orchestration.ts:4571-4673 and `buildQuestionAsk`,
//! `finalizeQuestionAsk`, `applySupersede`, `appendQuestionAskedEvent` and `noticeOwnerActionAdvisory` (mcp/questionTool.ts:92-338, :923).
//!
//! Deviation, refused rather than dropped: an ask that carries `attachments` is refused, because the resolve-and-copy under the allowed roots is not
//! ported yet (card 8b8a72ed). Not ported either: the questions-changed signal, which has no listener yet.

use loom_contract::config::{resolve_config, EnvLayer};
use loom_contract::enums::SessionRole;
use loom_contract::number::{js_number_text, js_trim};
use loom_contract::task::IdMatch;
use loom_keys::{describe_reserved_env_var_names, is_valid_credential_env_var_name};
use loom_store::{iso_from_millis, EventInput, Filing, NewQuestion, NoticeCap, QuestionCancel, Store};
use rmcp::ErrorData as McpError;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::auth::McpCaller;
use crate::handler::{args, not_null, store_error};
use crate::output::{data, refusal, ToolOutput, STORE_FAULT};
use crate::supersession::{retired_caller_message, unresolved_settle_escalation_hint};
use crate::time_echo::now_ms;

/// The reference's `SSH_APPROVAL_ACTION_PREFIX`: only the daemon files an `ssh_exec` hold, so an agent's own action text may not open with it.
const SSH_APPROVAL_ACTION_PREFIX: &str = "ssh_exec connection=";
const NOTICE_WINDOW_MS: i64 = 60 * 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Decision,
    Input,
    Permission,
    Credential,
    Notice,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Kind::Decision => "decision",
            Kind::Input => "input",
            Kind::Permission => "permission",
            Kind::Credential => "credential",
            Kind::Notice => "notice",
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Scope {
    Once,
    Standing,
}

impl Scope {
    fn as_str(self) -> &'static str {
        match self {
            Scope::Once => "once",
            Scope::Standing => "standing",
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
struct Connection {
    name: String,
    host: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Binding {
    profile_id: String,
}

#[derive(Debug, Deserialize, Serialize)]
struct ProvisionTo {
    connection: Connection,
    #[serde(default, deserialize_with = "not_null", skip_serializing_if = "Option::is_none")]
    binding: Option<Binding>,
}

/// `expectedValue` is kept when it is present even as `null`, as `z.unknown().optional()` keeps it.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct FulfillmentTarget {
    profile_id: String,
    key: String,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    expected_value: Option<Value>,
}

fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct AskArgs {
    #[serde(rename = "type", default, deserialize_with = "not_null")]
    kind: Option<Kind>,
    title: String,
    #[serde(default, deserialize_with = "not_null")]
    body: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    detail: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    options: Option<Vec<String>>,
    #[serde(default, deserialize_with = "not_null")]
    recommendation: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    task_id: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    action: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    scope: Option<Scope>,
    #[serde(default, deserialize_with = "not_null")]
    expires_at: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    env_var: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    supersedes: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    provision_to: Option<ProvisionTo>,
    #[serde(default, deserialize_with = "not_null")]
    fulfillment_target: Option<FulfillmentTarget>,
    #[serde(default, deserialize_with = "not_null")]
    attachments: Option<Vec<Value>>,
}

fn blank(text: Option<&str>) -> bool {
    text.is_none_or(|t| js_trim(t).is_empty())
}

/// A notice that also passes `action` or `fulfillmentTarget`: filed, but told those were ignored (structural signal only, prose is never read).
fn notice_owner_action_advisory(a: &AskArgs) -> Option<&'static str> {
    if a.kind != Some(Kind::Notice) || (blank(a.action.as_deref()) && a.fulfillment_target.is_none()) {
        return None;
    }
    Some(
        "this was filed as type:\"notice\", which asks the owner for nothing and is dropped from question_pull — `action`/`fulfillmentTarget` were ignored. This notice stays as an FYI (a notice cannot be superseded or cancelled). If the owner must approve or do something, file a NEW ask with the right type: type:\"permission\" (action + optional fulfillmentTarget) or type:\"input\"/\"decision\".",
    )
}

/// The refusals that read only the input and the caller's role, in the reference's order.
fn check(a: &AskArgs, kind: Kind, role: Option<&SessionRole>) -> Result<(), String> {
    if a.body.is_none() && a.detail.is_none() {
        return Err("body (or detail) is required".to_owned());
    }
    if kind == Kind::Permission && blank(a.action.as_deref()) {
        return Err("type:\"permission\" requires a non-empty `action` describing what you want authorized".to_owned());
    }
    let action = a.action.as_deref().map_or_else(String::new, |t| js_trim(t).to_lowercase());
    if kind == Kind::Permission && action.starts_with(SSH_APPROVAL_ACTION_PREFIX) {
        return Err("this `action` text is reserved for the daemon's own ssh command holds — choose a different description".to_owned());
    }
    if a.provision_to.is_some() && !matches!(role, Some(SessionRole::Manager | SessionRole::Platform)) {
        return Err("provisionTo (auto-provisioning) is restricted to manager/platform roles".to_owned());
    }
    if let Some(env_var) = a.env_var.as_deref().filter(|_| kind == Kind::Credential) {
        if !is_valid_credential_env_var_name(js_trim(env_var)) {
            return Err(format!(
                "envVar \"{env_var}\" is not a valid credential env-var name — it must match ^[A-Za-z_][A-Za-z0-9_]*$ and {} (load-bearing, host-launch, native/JS code-injection, billing/API-redirect, or network-interception names)",
                describe_reserved_env_var_names()
            ));
        }
    }
    if let Some(p) = a.provision_to.as_ref().filter(|_| kind == Kind::Credential) {
        if js_trim(&p.connection.name).is_empty() || js_trim(&p.connection.host).is_empty() {
            return Err("provisionTo.connection requires non-empty `name` and `host`".to_owned());
        }
        if p.binding.as_ref().is_some_and(|b| js_trim(&b.profile_id).is_empty()) {
            return Err("provisionTo.binding requires a non-empty `profileId`".to_owned());
        }
    }
    if a.fulfillment_target.as_ref().is_some_and(|f| js_trim(&f.profile_id).is_empty() || js_trim(&f.key).is_empty()) {
        return Err("fulfillmentTarget requires non-empty `profileId` and `key`".to_owned());
    }
    Ok(())
}

fn json_text<T: Serialize>(value: &T) -> Option<String> {
    serde_json::to_string(value).ok()
}

/// The row the ask files, once every refusal has passed. Per-type fields that do not belong to the resolved type are dropped, never refused.
fn row(a: &AskArgs, kind: Kind, who: &McpCaller, task_id: Option<String>, now: i64) -> NewQuestion {
    let created_at = iso_from_millis(now);
    let permission = kind == Kind::Permission;
    let decision = kind == Kind::Decision;
    let credential = kind == Kind::Credential;
    NewQuestion {
        id: uuid::Uuid::new_v4().to_string(),
        session_id: who.session_id().to_owned(),
        filed_by_session_id: who.session_id().to_owned(),
        project_id: who.project_id().to_owned(),
        kind: kind.as_str().to_owned(),
        title: a.title.clone(),
        body: a.body.clone().or_else(|| a.detail.clone()).unwrap_or_default(),
        options_json: a.options.as_ref().filter(|o| decision && !o.is_empty()).and_then(json_text),
        recommendation: a.recommendation.clone().filter(|_| decision),
        task_id,
        permission_action: a.action.clone().filter(|_| permission),
        permission_scope: a.scope.filter(|_| permission).map(|s| s.as_str().to_owned()),
        permission_expires_at: a.expires_at.clone().filter(|_| permission),
        credential_env_var: a.env_var.as_deref().filter(|_| credential).map(|e| js_trim(e).to_owned()),
        provision_target_json: a.provision_to.as_ref().filter(|_| credential).and_then(json_text),
        fulfillment_target_json: a.fulfillment_target.as_ref().filter(|_| permission).and_then(json_text),
        state: if kind == Kind::Notice { "notice" } else { "pending" }.to_owned(),
        answered_at: (kind == Kind::Notice).then(|| created_at.clone()),
        created_at,
        attachments: Vec::new(),
    }
}

/// A notice has no answer to wait on, so a per-agent hourly cap is the only backpressure on a chatty asker. This resolves the cap for the caller's
/// agent lineage; a caller with no agent has none.
async fn notice_cap(store: &Store, env: &EnvLayer, who: &McpCaller, now: i64) -> Result<Option<NoticeCap>, McpError> {
    let session = store.session_get(who.session_id().to_owned()).await.map_err(|e| store_error(&e))?;
    let Some(agent_id) = session.map(|s| s.agent_id).filter(|id| !id.is_empty()) else { return Ok(None) };
    let project = store.project_config_override(who.project_id().to_owned()).await.map_err(|e| store_error(&e))?;
    let platform = store.platform_config_override().await.map_err(|e| store_error(&e))?;
    let limit = resolve_config(project.as_ref().map(|p| &p.typed), Some(&platform.typed), env).orchestration.max_notices_per_hour.0;
    Ok(Some(NoticeCap { agent_id, since: iso_from_millis(now - NOTICE_WINDOW_MS), limit }))
}

fn notice_cap_text(limit: f64, recent: i64) -> String {
    format!(
        "notice rate limit reached: {} notice(s) per hour per agent lineage (you've already filed {recent} in the last hour) — this is a human-tunable project setting, not something you can raise yourself. Consolidate repeated status updates into fewer, more meaningful notices instead of filing one per increment.",
        js_number_text(limit)
    )
}

/// A `taskId` resolves to the full id of one of the project's own tasks, by exact id or an unambiguous prefix.
async fn resolve_task(store: &Store, who: &McpCaller, reference: &str) -> Result<Result<String, String>, McpError> {
    let snapshot = store.task_context(who.project_id().to_owned()).await.map_err(|e| store_error(&e))?;
    let found = snapshot.map(|s| match s.graph.resolve(reference) {
        IdMatch::Found(task) => Ok(task.id.clone()),
        IdMatch::Ambiguous(ids) => {
            Err(format!("ambiguous task id-prefix '{reference}' — it matches {}; pass more characters or the full id", ids.join(", ")))
        }
        IdMatch::None => Err(none_text(reference)),
    });
    Ok(found.unwrap_or_else(|| Err(none_text(reference))))
}

fn none_text(reference: &str) -> String {
    format!("taskId '{reference}' does not match any task on this project's board — pass a full task id, an unambiguous 8-char prefix, or omit taskId")
}

/// `question_ask`. A manager that a recycle is retiring is refused, except in the one window where its successor never confirmed SessionStart: only
/// this tool is let through there, with a note of what to ask the human (decision 92c20eb9). Never widen that carve-out to another tool.
pub(crate) async fn question_ask(
    store: &Store,
    env: &EnvLayer,
    who: &McpCaller,
    raw: Option<Map<String, Value>>,
) -> Result<ToolOutput, McpError> {
    let a: AskArgs = args(raw)?;
    let session_id = who.session_id();
    let unresolved = store.session_unresolved_settle_successor(session_id.to_owned()).await.map_err(|e| store_error(&e))?;
    if unresolved.is_none() && store.session_superseded_by_recycle(session_id.to_owned()).await.map_err(|e| store_error(&e))? {
        return Ok(refusal(retired_caller_message(store, session_id).await.map_err(|e| store_error(&e))?));
    }
    let kind = a.kind.unwrap_or(Kind::Decision);
    if let Err(message) = check(&a, kind, who.role()) {
        return Ok(refusal(message));
    }
    let now = now_ms();
    let cap = if kind == Kind::Notice { notice_cap(store, env, who, now).await? } else { None };
    if let Some(cap) = &cap {
        if let Some(recent) = store.question_notice_cap_reached(cap.clone()).await.map_err(|e| store_error(&e))? {
            return Ok(refusal(notice_cap_text(cap.limit, recent)));
        }
    }
    let task_id = match a.task_id.as_deref().filter(|t| !t.is_empty()) {
        Some(reference) => match resolve_task(store, who, reference).await? {
            Ok(id) => Some(id),
            Err(message) => return Ok(refusal(message)),
        },
        None => None,
    };
    if a.attachments.as_ref().is_some_and(|list| !list.is_empty()) {
        return Ok(refusal(
            "attachments are not supported by this build yet — file the ask without `attachments` and name the files in the body",
        ));
    }
    let question = row(&a, kind, who, task_id, now);
    // The early reads above give each refusal its TS place in the order; the insert's own DB job decides the retirement and the cap again, and names the
    // carve-out successor itself, so a recycle, a ready successor or a concurrent notice that committed since cannot slip past it.
    let carve_out = match store.question_file(question.clone(), cap.clone()).await {
        Ok(Filing::Filed { carve_out }) => carve_out,
        Ok(Filing::Superseded) => return Ok(refusal(retired_caller_message(store, session_id).await.map_err(|e| store_error(&e))?)),
        Ok(Filing::NoticeCapReached { recent }) => {
            return Ok(refusal(notice_cap_text(cap.as_ref().map_or(0.0, |c| c.limit), recent)));
        }
        Err(e) => {
            tracing::error!(error = %e, "question_ask could not file the request");
            return Ok(refusal(STORE_FAULT));
        }
    };
    let supersede = match a.supersedes.as_deref().filter(|s| !s.is_empty()) {
        Some(old) => Some(supersede(store, session_id, old, &question).await?),
        None => None,
    };
    let event = EventInput {
        manager_session_id: session_id.to_owned(),
        kind: "question_asked".to_owned(),
        detail: json!({ "questionId": question.id, "title": question.title, "type": question.kind }),
        worker_session_id: None,
        task_id: None,
    };
    store.event_append(event).await.map_err(|e| store_error(&e))?;
    store.session_clear_pending_owner_message(session_id.to_owned()).await.map_err(|e| store_error(&e))?;
    let mut out = Map::new();
    out.insert("questionId".into(), json!(question.id));
    if let Some(supersede) = supersede {
        out.insert("supersede".into(), supersede);
    }
    if let Some(advisory) = notice_owner_action_advisory(&a) {
        out.insert("advisory".into(), json!(advisory));
    }
    if let Some(successor) = carve_out {
        out.insert("note".into(), json!(unresolved_settle_escalation_hint(&successor)));
    }
    Ok(data(&Value::Object(out)))
}

/// Cancels the ask the caller names as replaced, after the new one is filed: a failure here leaves a redundant pending ask, never a vanished one. The
/// new ask is filed whatever happens, and an answer the human already gave is never discarded.
async fn supersede(store: &Store, asker: &str, old_id: &str, new: &NewQuestion) -> Result<Value, McpError> {
    let reason = format!("superseded by a newer ask: \"{}\" (question {})", new.title, new.id);
    let cancel = store.question_cancel_for_agent(asker.to_owned(), old_id.to_owned(), Some(reason)).await.map_err(|e| store_error(&e))?;
    Ok(match cancel {
        QuestionCancel::Cancelled => json!({ "cancelled": true, "questionId": old_id }),
        QuestionCancel::Refused(text) => json!({ "error": text }),
    })
}

#[cfg(test)]
mod tests;
