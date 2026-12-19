//! The per-project config validators (TS `projectConfigOverrideSchema` and its agent variant in `mcp/platform.ts`).
//!
//! Two different mechanisms keep a key away from an agent, and they are not the same list:
//! - the AGENT schema omits or rejects a key (`sessionEnv`, `harness`, `gateCommand`, `permission.startupModeCycles`, ...), so an
//!   ordinary agent write path (`validate_agent_project_config_override`) cannot carry it at all;
//! - the elevated Platform Lead validates with the FULL human schema, so only the refusal lists in `lead_guard` (not this schema) stop
//!   it from setting the few keys that stay human-only even there.

use std::collections::HashSet;

use serde_json::{Map, Value};

use super::bounds::*;
use super::host::{expand_tilde, is_claude_config_dir_env_key};
use super::policies::{card_policies_error, split_gate_steps, taskless_guarded_paths_error, unknown_policy_types};
use super::schema::*;
use crate::current_plan::{path_problem, PathProblem};
use crate::enums::{ColumnRole, Harness, HarnessScope, OnOff, PermissionMode};
use crate::number::Infinities;

const COLUMN_ROLES: &[&str] = ColumnRole::VALUES;
const PERMISSION_MODES: &[&str] = PermissionMode::VALUES;
/// The only `permission.mode` an agent may write. An allowlist, so a mode added later starts forbidden.
pub const AGENT_PERMISSION_MODE_ALLOWLIST: &[&str] = &["acceptEdits"];
const HARNESS_IDS: &[&str] = Harness::VALUES;
const ON_OFF: &[&str] = OnOff::VALUES;
/// The roles `harness.scope: "fleet"` reaches; "fleet" stays rejected until this goes beyond `worker`.
const HARNESS_FLEET_ROLES: &[&str] = &["worker"];
const PTY_GEOMETRY_DIMENSION_MAX: f64 = 2000.0;

pub const HUMAN_ONLY_PROJECT_CONFIG_KEYS: &[&str] = &["harness"];
pub const HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS: &[&str] = &[
    "orchestration.mergeGate",
    "orchestration.mergeGateInterval",
    "permission.startupModeCycles",
    "orchestration.commitTrailers",
    "orchestration.commitLogBody",
    "orchestration.cardPolicies",
    "orchestration.tasklessGuardedPaths",
    "orchestration.maxNoticesPerHour",
    "orchestration.attachmentMaxBytes",
    "orchestration.attachmentMaxCount",
];
pub const NON_CLEARABLE_NESTED_PROJECT_CONFIG_KEYS: &[&str] = &["orchestration.gateCommand", "orchestration.ungatedLandingCheckCommand"];

/// Orchestration keys the agent schema omits: host-exec and exfiltration capable, each one's paired timeout, and the governors
/// an agent must never loosen for itself.
const AGENT_OMITTED_ORCHESTRATION_KEYS: &[&str] = &[
    "gateCommand",
    "gateCommandTimeoutMs",
    "mergeGate",
    "mergeGateInterval",
    "ungatedLandingCheckCommand",
    "ungatedLandingCheckTimeoutMs",
    "kickoffPlanFile",
    "deployCommand",
    "deployCommandTimeoutMs",
    "alertWebhook",
    "alertWebhookTimeoutMs",
    "maxNoticesPerHour",
    "commitTrailers",
    "commitLogBody",
    "cardPolicies",
    "tasklessGuardedPaths",
    "attachmentMaxBytes",
    "attachmentMaxCount",
];

fn text(min: Option<usize>, max: Option<usize>) -> Spec {
    Spec::Str(Str { min, max, ..string() })
}

fn ms(b: MsBounds) -> Spec {
    int(Some(b.min), Some(b.max))
}

fn minutes() -> Spec {
    int(Some(0.0), None)
}

fn enum_of(options: &'static [&'static str]) -> Spec {
    Spec::Enum(options, None)
}

fn kanban_extra(items: &[Value]) -> Vec<String> {
    let role_of = |c: &Value| c.get("role").and_then(Value::as_str).map(str::to_owned);
    let keys: Vec<&str> = items.iter().filter_map(|c| c.get("key").and_then(Value::as_str)).collect();
    let mut issues = Vec::new();
    if keys.iter().collect::<HashSet<_>>().len() != keys.len() {
        issues.push("column keys must be unique".to_owned());
    }
    let mut roles: Vec<(String, usize)> = Vec::new();
    for role in items.iter().filter_map(role_of) {
        match roles.iter_mut().find(|(r, _)| *r == role) {
            Some((_, n)) => *n += 1,
            None => roles.push((role, 1)),
        }
    }
    let count = |role: &str| roles.iter().find(|(r, _)| r == role).map_or(0, |(_, n)| *n);
    if count("defaultLanding") != 1 {
        issues.push("the board must have exactly one default-landing column (role: defaultLanding)".to_owned());
    }
    if count("terminal") != 1 {
        issues.push("the board must have exactly one terminal (done) column (role: terminal)".to_owned());
    }
    for (role, n) in &roles {
        if *n > 1 && role != "defaultLanding" && role != "terminal" {
            issues.push(format!("role '{role}' is assigned to more than one column"));
        }
    }
    issues
}

fn kanban_columns() -> Spec {
    let column = Spec::Object(vec![req("key", text(None, None)), req("label", text(None, None)), opt("role", enum_of(COLUMN_ROLES))]);
    Spec::Array(Array { min: Some((1, "a board must have at least one column")), extra: Some(kanban_extra), ..array_of(column) })
}

fn permission(mode_options: &'static [&'static str], with_startup_cycles: bool) -> Spec {
    let mut fields = vec![
        opt("mode", enum_of(mode_options)),
        opt("allow", Spec::Array(array_of(text(None, None)))),
        opt("deny", Spec::Array(array_of(text(None, None)))),
    ];
    if with_startup_cycles {
        fields.push(opt("startupModeCycles", int(Some(0.0), Some(20.0))));
    }
    Spec::Object(fields)
}

fn pty() -> Spec {
    let dim = || int(Some(1.0), Some(PTY_GEOMETRY_DIMENSION_MAX));
    Spec::Object(vec![opt("cols", dim()), opt("rows", dim())])
}

fn alert_webhook() -> Spec {
    Spec::Object(vec![req("url", Spec::Str(Str { url: true, ..string() })), req("events", Spec::Array(array_of(text(Some(1), None))))])
}

fn bare_filename() -> Spec {
    let checks = vec![
        check_str_with(|_, s| !s.contains('/') && !s.contains('\\'), "must be a bare filename — no path separators"),
        check_str_with(|_, s| s != "." && s != "..", "must not be '.' or '..'"),
        check_str_with(
            |_, s| !(s.starts_with(|c: char| c.is_ascii_alphabetic()) && s.as_bytes().get(1) == Some(&b':')),
            "must not be an absolute/drive-qualified path",
        ),
    ];
    Spec::Str(Str { trim: true, min: Some(1), max: Some(255), checks, ..string() })
}

fn rotation_marker() -> Spec {
    Spec::Object(vec![
        req("token", Spec::Str(Str { trim: true, min: Some(1), max: Some(500), ..string() })),
        opt("caseSensitive", Spec::Bool),
        opt("note", text(None, Some(2000))),
    ])
}

fn gate_command() -> Spec {
    let check = check_str_with(
        |_, s| s.is_empty() || !split_gate_steps(s).is_empty(),
        "gateCommand must split into at least one non-empty step (via top-level \"&&\" joins) — a whitespace-only or \"&&\"-only command is not a valid gate; use an empty string to disable the gate instead",
    );
    Spec::Str(Str { checks: vec![check], ..string() })
}

/// The current-plan path: "" is unset (and how a clear lands); anything else must pass `current_plan::path_problem`. One refinement per problem, so
/// each reports its own message.
fn kickoff_plan_file() -> Spec {
    fn holds(raw: &str, problem: PathProblem) -> bool {
        raw.is_empty() || path_problem(raw) != Some(problem)
    }
    Spec::Str(Str {
        checks: vec![
            check_str_with(|_, s| holds(s, PathProblem::UnsafeChars), PathProblem::UnsafeChars.message()),
            check_str_with(|_, s| holds(s, PathProblem::Blank), PathProblem::Blank.message()),
            check_str_with(|_, s| holds(s, PathProblem::NotRelative), PathProblem::NotRelative.message()),
            check_str_with(|_, s| holds(s, PathProblem::DotDot), PathProblem::DotDot.message()),
            check_str_with(|_, s| holds(s, PathProblem::DotGit), PathProblem::DotGit.message()),
            check_str_with(|_, s| holds(s, PathProblem::TooLong), PathProblem::TooLong.message()),
        ],
        ..string()
    })
}

fn card_policies(v: &Value) -> Vec<String> {
    card_policies_error(v).map_or_else(|| unknown_policy_types(v), |e| vec![e])
}

fn taskless_guarded_paths(v: &Value) -> Vec<String> {
    taskless_guarded_paths_error(v).into_iter().collect()
}

/// A trimmed string trimmed to at most `max`, as the rotation heading and marker fields are.
fn trimmed(max: usize) -> Spec {
    Spec::Str(Str { trim: true, max: Some(max), ..string() })
}

fn orchestration() -> Spec {
    Spec::Object(vec![
        opt("gateCommand", gate_command()),
        opt("mergeGate", enum_of(ON_OFF)),
        opt("mergeGateInterval", int(Some(1.0), Some(MERGE_GATE_INTERVAL_MAX))),
        opt("commitTrailers", enum_of(ON_OFF)),
        opt("commitLogBody", enum_of(ON_OFF)),
        opt("cardPolicies", Spec::Unknown(card_policies)),
        opt("tasklessGuardedPaths", Spec::Unknown(taskless_guarded_paths)),
        opt("gateCommandTimeoutMs", ms(GATE_COMMAND_TIMEOUT_MS)),
        opt("ungatedLandingCheckCommand", gate_command()),
        opt("ungatedLandingCheckTimeoutMs", ms(UNGATED_LANDING_CHECK_TIMEOUT_MS)),
        opt("kickoffPlanFile", kickoff_plan_file()),
        opt("deployCommand", text(None, None)),
        opt("deployCommandTimeoutMs", ms(DEPLOY_COMMAND_TIMEOUT_MS)),
        opt("alertWebhook", alert_webhook()),
        opt("alertWebhookTimeoutMs", ms(ALERT_WEBHOOK_TIMEOUT_MS)),
        opt("maxConcurrentWorkers", int(Some(1.0), Some(100.0))),
        opt("maxConcurrentManagers", int(Some(1.0), Some(100.0))),
        opt("recycleAtContextRatio", number(0.0, 1.0)),
        opt("emergencyRecycleAtContextRatio", number(0.0, 1.0)),
        opt("workerContextWarnRatio", number(0.0, 1.0)),
        opt("workerContextInterruptRatio", number(0.0, 1.0)),
        opt("recycleNudgeIntervalMinutes", minutes()),
        opt("maxUnansweredRecycleNudges", int(Some(0.0), Some(100.0))),
        opt("idleNudgeMinutes", minutes()),
        opt("maxUnansweredNudges", minutes()),
        opt("idleDefaultSnoozeMinutes", minutes()),
        opt("maxNoticesPerHour", int(Some(0.0), Some(1000.0))),
        opt("attachmentMaxBytes", int(Some(1.0), Some(500.0 * 1024.0 * 1024.0))),
        opt("attachmentMaxCount", int(Some(0.0), Some(1000.0))),
        opt("idleWorkerMinutes", minutes()),
        opt("stuckWorkerMinutes", minutes()),
        opt("managerBlindTurnMinutes", minutes()),
        opt("recycleAtTurnsNoTelemetry", minutes()),
        opt("crashRecoveryMaxAttempts", int(Some(0.0), Some(100.0))),
        opt("resumeDocFilename", bare_filename()),
        opt("rotationMarkers", Spec::Array(Array { max: Some(ROTATION_MARKERS_MAX_LEN), ..array_of(rotation_marker()) })),
        opt("rotationLiveCommitmentsHeading", trimmed(500)),
        opt("rotationLiveCommitmentsFloor", int(Some(0.0), Some(10000.0))),
        opt("rotationLiveCommitmentsMarker", trimmed(500)),
    ])
}

fn obsidian(with_path: bool) -> Spec {
    let mut fields = vec![opt("autoStart", Spec::Bool)];
    if with_path {
        fields.push(opt("path", text(Some(1), None)));
    }
    Spec::Object(fields)
}

fn python(with_interpreter: bool) -> Spec {
    Spec::Object(if with_interpreter { vec![opt("interpreterPath", text(Some(1), None))] } else { vec![] })
}

fn memory() -> Spec {
    Spec::Object(vec![
        opt("budgetTokens", int(Some(0.0), Some(MEMORY_BUDGET_TOKENS_MAX))),
        opt("topK", int(Some(1.0), Some(MEMORY_TOP_K_MAX))),
        opt("maxNotes", int(Some(0.0), Some(MEMORY_MAX_NOTES_MAX))),
        opt("duplicateReportIntervalHours", int(Some(0.0), Some(MEMORY_DUPLICATE_REPORT_INTERVAL_HOURS_MAX))),
    ])
}

pub(super) fn fleet_scope_available() -> bool {
    HARNESS_FLEET_ROLES.iter().any(|r| *r != "worker")
}

/// The `harness` override, at both the project and the platform layer. `scope: "fleet"` is rejected until the fleet roles widen.
pub(super) fn harness() -> Spec {
    let allowed: fn(&str) -> bool = |v| v != "fleet" || fleet_scope_available();
    let scope = Spec::Enum(
        HarnessScope::VALUES,
        Some((
            allowed,
            "scope \"fleet\" is not supported yet — gated behind card 4c4eb9af (codex non-worker readiness); only \"workers\" is accepted",
        )),
    );
    Spec::Object(vec![opt("default", enum_of(HARNESS_IDS)), opt("scope", scope)])
}

fn human_fields() -> Vec<Field> {
    vec![
        opt("kanbanColumns", kanban_columns()),
        opt("permission", permission(PERMISSION_MODES, true)),
        opt("pty", pty()),
        opt("sessionEnv", Spec::Record(Box::new(text(None, None)))),
        opt("orchestration", orchestration()),
        opt("docLint", Spec::Bool),
        opt("codescape", Spec::Object(vec![opt("enabled", Spec::Bool)])),
        opt("obsidian", obsidian(true)),
        opt("python", python(true)),
        opt("memory", memory()),
        opt("harness", harness()),
    ]
}

/// The full (human, REST and elevated Lead) project schema.
pub fn human_spec() -> Spec {
    Spec::Object(human_fields())
}

/// The agent schema: the human one minus `sessionEnv` and `harness`, with `orchestration`, `obsidian`, `python` and `permission`
/// narrowed. `permission` is re-added last, as zod's `omit` + `extend` orders it.
pub fn agent_spec() -> Spec {
    let human = human_spec();
    let mut fields = omit(&human, &["sessionEnv", "harness", "permission"]);
    for field in &mut fields {
        match field.key {
            "orchestration" => field.spec = Spec::Object(omit(&orchestration(), AGENT_OMITTED_ORCHESTRATION_KEYS)),
            "obsidian" => field.spec = obsidian(false),
            "python" => field.spec = python(false),
            _ => {}
        }
    }
    fields.push(opt("permission", permission(AGENT_PERMISSION_MODE_ALLOWLIST, false)));
    Spec::Object(fields)
}

/// The settable top-level keys of the human schema, for an "invalid config" hint.
pub fn config_top_level_keys() -> Vec<&'static str> {
    field_keys(&human_fields())
}

pub fn agent_config_top_level_keys() -> Vec<&'static str> {
    field_keys(fields_of(&agent_spec()))
}

pub fn agent_permission_mode_rejection_message(mode: &str) -> String {
    let allowed = AGENT_PERMISSION_MODE_ALLOWLIST.iter().map(|m| format!("\"{m}\"")).collect::<Vec<_>>().join(", ");
    format!("permission.mode \"{mode}\" is human-only; agents may set only {allowed}")
}

/// A stored `permission.mode` only a human could have set (outside the allowlist).
pub fn is_human_set_permission_mode(mode: Option<&Value>) -> Option<&str> {
    mode.and_then(Value::as_str).filter(|m| !AGENT_PERMISSION_MODE_ALLOWLIST.contains(m))
}

pub fn human_set_permission_mode_rejection_message(existing: &str) -> String {
    format!("permission.mode is \"{existing}\" (human-set); agents may not change or remove it — use the REST config PATCH / Settings UI")
}

fn dotted_session_env_key_error(session_env: Option<&Value>, prior: Option<&HashSet<String>>) -> Option<String> {
    let dotted = js_key_order(session_env?.as_object()?.keys())
        .into_iter()
        .find(|k| k.contains('.') && !prior.is_some_and(|p| p.contains(k.as_str())))?;
    Some(format!(
        "sessionEnv key \"{dotted}\" contains \".\" — a dotted name can never be removed via the config unset dot-path syntax; rename it without a \".\" (e.g. use \"_\")"
    ))
}

const ALLOW_REAL_HOME_IN_SESSION_ENV: &str = "LOOM_ALLOW_REAL_HOME_IN_SESSION";
const ALLOW_UNSAFE_DENY_ROOTS_ENV: &str = "LOOM_ALLOW_UNSAFE_DENY_ROOTS";

/// A `sessionEnv` key naming a human-only daemon-launch opt-in, case-insensitively on EVERY platform: a stored config can move between hosts
/// and no spelling has a legitimate use (decision c5325e30; 4719181f for the second key). The spawn-time drop is the real guarantee.
fn human_only_opt_in_key_error(session_env: Option<&Value>) -> Option<String> {
    let found = js_key_order(session_env?.as_object()?.keys())
        .into_iter()
        .find(|k| matches!(k.to_uppercase().as_str(), ALLOW_REAL_HOME_IN_SESSION_ENV | ALLOW_UNSAFE_DENY_ROOTS_ENV))?;
    let named =
        if found.to_uppercase() == ALLOW_UNSAFE_DENY_ROOTS_ENV { ALLOW_UNSAFE_DENY_ROOTS_ENV } else { ALLOW_REAL_HOME_IN_SESSION_ENV };
    Some(format!("sessionEnv key \"{found}\" may not be set — {named} is a human-only daemon-launch control that is never forwarded into agent sessions"))
}

fn claude_config_dir_key_error(session_env: Option<&Value>, windows: bool) -> Option<String> {
    let found = js_key_order(session_env?.as_object()?.keys()).into_iter().find(|k| is_claude_config_dir_env_key(k, windows))?;
    Some(format!(
        "sessionEnv key \"{found}\" may not be set to CLAUDE_CONFIG_DIR — a per-project override relocates where the engine writes transcripts while Loom's transcript reads and deny rules still resolve the daemon's own CLAUDE_CONFIG_DIR, opening a trust-boundary gap; set CLAUDE_CONFIG_DIR in the daemon's own process environment instead if you need it relocated for every project"
    ))
}

/// Drops every nested plain object that ends up empty, so a stored `group: {}` husk never reads as "configured".
pub fn prune_empty_nested_objects(obj: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    for (k, v) in obj {
        match v {
            Value::Object(inner) => {
                let pruned = prune_empty_nested_objects(inner);
                if !pruned.is_empty() {
                    out.insert(k.clone(), Value::Object(pruned));
                }
            }
            other => {
                out.insert(k.clone(), other.clone());
            }
        }
    }
    out
}

fn pruned(value: Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(prune_empty_nested_objects(&map)),
        other => other,
    }
}

fn set_path(value: &mut Value, outer: &str, inner: &str, f: impl FnOnce(&str) -> String) {
    if let Some(Value::String(s)) = value.get_mut(outer).and_then(|o| o.get_mut(inner)) {
        *s = f(s);
    }
}

/// The REST and elevated-Lead validator. `prior_session_env_keys` are the stored `sessionEnv` names: a dotted name already stored may
/// still have its value rotated, a new dotted name is refused. `env.windows` selects the `CLAUDE_CONFIG_DIR` case rule and `~` expansion.
pub fn validate_project_config_override(raw: &Value, prior_session_env_keys: Option<&HashSet<String>>, env: &Env) -> Result<Value, String> {
    validate_project_config_override_with(raw, prior_session_env_keys, env, &Infinities::default())
}

/// `validate_project_config_override` for a body that held numbers too large for a double (see `validate_with`).
pub fn validate_project_config_override_with(
    raw: &Value,
    prior_session_env_keys: Option<&HashSet<String>>,
    env: &Env,
    infinities: &Infinities,
) -> Result<Value, String> {
    let windows = env.windows;
    let mut value = validate_with(&human_spec(), &empty_if_null_with(raw, infinities), env, infinities)?;
    let session_env = value.get("sessionEnv");
    if let Some(e) = dotted_session_env_key_error(session_env, prior_session_env_keys)
        .or_else(|| human_only_opt_in_key_error(session_env))
        .or_else(|| claude_config_dir_key_error(session_env, windows))
    {
        return Err(e);
    }
    set_path(&mut value, "obsidian", "path", |p| expand_tilde(p, &env.home, windows));
    set_path(&mut value, "python", "interpreterPath", |p| expand_tilde(p, &env.home, windows));
    Ok(pruned(value))
}

/// The validator for every agent write path: the human one's keys minus the human-only ones.
pub fn validate_agent_project_config_override(raw: &Value, env: &Env) -> Result<Value, String> {
    let mode = raw.get("permission").filter(|p| p.is_object()).and_then(|p| p.get("mode")).and_then(Value::as_str);
    if let Some(mode) = mode.filter(|m| !AGENT_PERMISSION_MODE_ALLOWLIST.contains(m)) {
        return Err(agent_permission_mode_rejection_message(mode));
    }
    validate(&agent_spec(), &empty_if_null(raw), env).map(pruned)
}
