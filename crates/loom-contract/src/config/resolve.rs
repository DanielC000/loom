//! The one `resolve_config`: platform default, then `LOOM_*` env, then the daemon-global override, then the project override.
//! A layer's value wins only when set (TS `??`), so an explicit `0` or `false` survives.

use serde_json::Value;

use super::env::EnvLayer;
use super::overrides::{PlatformConfigOverride, ProjectConfigOverride};
use super::types::{
    BackupConfig, GateRetryConfig, HarnessConfig, HarnessOverride, MemoryConfig, ObsidianConfig, OrchestrationConfig, PermissionPolicy,
    PlatformConfig, PythonConfig, ResolvedConfig, SessionEnv,
};
use crate::number::JsNumber;

const MEMORY_MAX: (f64, f64, f64, f64) = (25_000.0, 50.0, 1000.0, 720.0);

/// Project override, else platform override, else the default, per field.
pub fn resolve_harness_config(project: Option<&HarnessOverride>, platform: Option<&HarnessOverride>) -> HarnessConfig {
    let mut harness = HarnessConfig::default();
    for layer in [platform, project].into_iter().flatten() {
        harness.apply(layer);
    }
    harness
}

pub fn resolve_config(
    project: Option<&ProjectConfigOverride>,
    platform: Option<&PlatformConfigOverride>,
    env: &EnvLayer,
) -> ResolvedConfig {
    let no_project = ProjectConfigOverride::default();
    let no_platform = PlatformConfigOverride::default();
    let (project, platform) = (project.unwrap_or(&no_project), platform.unwrap_or(&no_platform));
    let d = ResolvedConfig::default();

    let obsidian = with(d.obsidian.clone(), |o| project.obsidian.iter().for_each(|p| o.apply(p)));
    let python = with(d.python.clone(), |p| project.python.iter().for_each(|o| p.apply(o)));
    let session_env = resolve_session_env(project, &d.session_env, &obsidian, &python);

    ResolvedConfig {
        kanban_columns: project.kanban_columns.clone().unwrap_or(d.kanban_columns),
        permission: resolve_permission(project, &d.permission),
        pty: with(d.pty, |p| project.pty.iter().for_each(|o| p.apply(o))),
        session_env,
        orchestration: resolve_orchestration(project, platform, env, &d.orchestration),
        backup: resolve_backup(platform, env, d.backup),
        platform: resolve_platform(platform, env),
        remote_access: with(d.remote_access, |r| platform.remote_access.iter().for_each(|o| r.apply(o))),
        harness: resolve_harness_config(project.harness.as_ref(), platform.harness.as_ref()),
        doc_lint: project.doc_lint.unwrap_or(d.doc_lint),
        obsidian,
        python,
        memory: resolve_memory(project, d.memory),
        usage_sample_interval_ms: platform.usage_sample_interval_ms.unwrap_or(d.usage_sample_interval_ms),
        usage_sample_retention_days: platform.usage_sample_retention_days.unwrap_or(d.usage_sample_retention_days),
        update_check_interval_ms: platform.update_check_interval_ms.or(env.update_check_interval_ms).unwrap_or(d.update_check_interval_ms),
    }
}

fn with<T>(mut value: T, edit: impl FnOnce(&mut T)) -> T {
    edit(&mut value);
    value
}

/// The override's allowlist is added to the baseline (deduped, order kept): the baseline is what stops an unattended permission-prompt hang.
fn resolve_permission(project: &ProjectConfigOverride, d: &PermissionPolicy) -> PermissionPolicy {
    let mut permission = d.clone();
    if let Some(over) = &project.permission {
        permission.apply(over);
        let mut allow = d.allow.clone();
        for entry in over.allow.iter().flatten() {
            if !allow.contains(entry) {
                allow.push(entry.clone());
            }
        }
        permission.allow = allow;
    }
    permission
}

/// The dedicated `obsidian` and `python` keys are authoritative over a hand-set `sessionEnv` key, so they are applied last.
fn resolve_session_env(project: &ProjectConfigOverride, d: &SessionEnv, obsidian: &ObsidianConfig, python: &PythonConfig) -> SessionEnv {
    let mut env = d.clone();
    for (key, value) in project.session_env.iter().flatten() {
        env.insert(key.clone(), value.clone());
    }
    let mut set = |key: &str, value: &str| {
        env.insert(key.to_owned(), Value::String(value.to_owned()));
    };
    if obsidian.auto_start {
        set("LOOM_OBSIDIAN_AUTOSTART", "1");
        if let Some(path) = obsidian.path.as_deref().filter(|p| !p.is_empty()) {
            set("LOOM_OBSIDIAN_PATH", path);
        }
    }
    if let Some(path) = python.interpreter_path.as_deref().filter(|p| !p.is_empty()) {
        set("LOOM_PYTHON_INTERPRETER", path);
    }
    env
}

fn resolve_orchestration(
    project: &ProjectConfigOverride,
    platform: &PlatformConfigOverride,
    env: &EnvLayer,
    d: &OrchestrationConfig,
) -> OrchestrationConfig {
    let mut o = d.clone();
    if let Some(minutes) = env.idle_nudge_minutes {
        o.idle_nudge_minutes = minutes;
    }
    if let Some(over) = &project.orchestration {
        o.apply(over);
    }
    // Daemon-global: a per-project value is never read.
    o.max_concurrent_managers = platform.max_concurrent_managers.unwrap_or(d.max_concurrent_managers);
    o.max_concurrent_auditors = platform.max_concurrent_auditors.unwrap_or(d.max_concurrent_auditors);
    o.max_concurrent_gates = platform.max_concurrent_gates.unwrap_or(d.max_concurrent_gates);
    o.scheduler_enabled = platform.scheduler_enabled.unwrap_or(d.scheduler_enabled);
    o.gate_retry = with(d.gate_retry.clone(), |g: &mut GateRetryConfig| {
        g.apply(&env.gate_retry);
        platform.gate_retry.iter().for_each(|p| g.apply(p));
    });
    o.emergency_recycle_at_context_ratio = ordered(o.recycle_at_context_ratio, o.emergency_recycle_at_context_ratio);
    o.worker_context_interrupt_ratio = ordered(o.worker_context_warn_ratio, o.worker_context_interrupt_ratio);
    o
}

/// A harder threshold below the softer one it escalates past is incoherent; raise it to the softer one. A threshold of 0 is disabled and left alone.
fn ordered(softer: JsNumber, harder: JsNumber) -> JsNumber {
    if harder.0 > 0.0 && softer.0 > 0.0 && harder.0 < softer.0 {
        softer
    } else {
        harder
    }
}

fn resolve_backup(platform: &PlatformConfigOverride, env: &EnvLayer, d: BackupConfig) -> BackupConfig {
    with(d, |b| {
        if let Some(minutes) = env.backup_interval_minutes {
            b.interval_minutes = minutes;
        }
        platform.backup.iter().for_each(|o| b.apply(o));
    })
}

fn resolve_platform(po: &PlatformConfigOverride, env: &EnvLayer) -> PlatformConfig {
    let d = PlatformConfig::default();
    let mut rate_limit = d.rate_limit;
    po.rate_limit.iter().for_each(|o| rate_limit.apply(o));
    rate_limit.loop_breaker_backoff_base_ms =
        JsNumber(rate_limit.loop_breaker_backoff_base_ms.0.min(rate_limit.loop_breaker_backoff_ceiling_ms.0));
    let mut watchers = d.watchers;
    watchers.apply(&env.watchers);
    po.watchers.iter().for_each(|o| watchers.apply(o));
    let mut timeouts = d.timeouts;
    po.timeouts.iter().for_each(|o| timeouts.apply(o));
    let mut connections = d.connections;
    po.connections.iter().for_each(|o| connections.apply(o));
    PlatformConfig {
        rate_limit,
        watchers,
        timeouts,
        connections,
        coalesce_agent_messages: po.coalesce_agent_messages.unwrap_or(d.coalesce_agent_messages),
        companion_voice_enabled: po.companion_voice_enabled.unwrap_or(d.companion_voice_enabled),
        muted_browser_notifications: po.muted_browser_notifications.clone().unwrap_or(d.muted_browser_notifications),
        shared_vault_roots: po.shared_vault_roots.clone().unwrap_or(d.shared_vault_roots),
        attachment_retention_days: po.attachment_retention_days.unwrap_or(d.attachment_retention_days),
    }
}

fn resolve_memory(project: &ProjectConfigOverride, d: MemoryConfig) -> MemoryConfig {
    let mut m = with(d, |m| project.memory.iter().for_each(|o| m.apply(o)));
    m.budget_tokens = JsNumber(m.budget_tokens.0.min(MEMORY_MAX.0));
    m.top_k = JsNumber(m.top_k.0.min(MEMORY_MAX.1));
    m.max_notes = JsNumber(m.max_notes.0.min(MEMORY_MAX.2));
    m.duplicate_report_interval_hours = JsNumber(m.duplicate_report_interval_hours.0.min(MEMORY_MAX.3));
    m
}
