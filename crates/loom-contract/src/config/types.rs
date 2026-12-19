//! The resolved config shapes. Each group is declared once with its platform default, and the same list yields its all-optional override.

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::kanban::default_kanban_columns;
use crate::enums::{Harness, HarnessScope, OnOff, PermissionMode};
use crate::number::JsNumber;

const fn n(v: f64) -> JsNumber {
    JsNumber(v)
}

fn s(v: &str) -> String {
    v.to_owned()
}

/// Declares a resolved group, its `Default` (the platform default), its `…Override` (every field optional) and `apply` (set each field the override carries).
/// An attribute on a field goes to the resolved struct only; an `Option` field reads `null` as unset, like TS `??`.
macro_rules! config_group {
    ($(#[$attr:meta])* $name:ident / $partial:ident { $($(#[$fattr:meta])* $field:ident : $ty:ty = $default:expr),* $(,)? }) => {
        $(#[$attr])*
        #[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase", default)]
        pub struct $name {
            $($(#[$fattr])* pub $field: $ty),*
        }

        impl Default for $name {
            fn default() -> Self {
                Self { $($field: $default),* }
            }
        }

        #[derive(Debug, Clone, Default, PartialEq, Deserialize)]
        #[serde(rename_all = "camelCase", default)]
        pub struct $partial {
            $(pub $field: Option<$ty>),*
        }

        impl $name {
            pub fn apply(&mut self, over: &$partial) {
                $(if let Some(v) = &over.$field {
                    self.$field = v.clone();
                })*
            }
        }
    };
}

config_group!(PermissionPolicy / PermissionOverride {
    mode: PermissionMode = PermissionMode::AcceptEdits,
    allow: Vec<String> = ["mcp__loom-tasks", "Bash(obsidian:*)", "Bash(git status:*)", "Bash(git log:*)", "Bash(git diff:*)"].map(s).to_vec(),
    deny: Vec<String> = Vec::new(),
    startup_mode_cycles: JsNumber = n(2.0),
});

config_group!(PtyGeometry / PtyOverride { cols: JsNumber = n(80.0), rows: JsNumber = n(24.0) });

config_group!(ObsidianConfig / ObsidianOverride {
    auto_start: bool = false,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String> = None,
});

config_group!(PythonConfig / PythonOverride {
    #[serde(skip_serializing_if = "Option::is_none")]
    interpreter_path: Option<String> = None,
});

config_group!(
    MemoryConfig
        / MemoryOverride {
            budget_tokens: JsNumber = n(4000.0),
            top_k: JsNumber = n(8.0),
            max_notes: JsNumber = n(500.0),
            duplicate_report_interval_hours: JsNumber = n(24.0),
        }
);

config_group!(BackupConfig / BackupOverride { interval_minutes: JsNumber = n(60.0), keep: JsNumber = n(48.0), enabled: bool = true });

config_group!(GateRetryConfig / GateRetryOverride { enabled: bool = true, settle_ms: JsNumber = n(5000.0) });

config_group!(
    RateLimitConfig
        / RateLimitOverride {
            default_backoff_ms: JsNumber = n(18_000_000.0),
            reset_buffer_ms: JsNumber = n(10_000.0),
            deadline_after_reset_ms: JsNumber = n(1_800_000.0),
            deadline_no_reset_ms: JsNumber = n(21_600_000.0),
            recency_window_ms: JsNumber = n(21_600_000.0),
            exhausted_threshold_pct: JsNumber = n(95.0),
            loop_breaker_max_recaps: JsNumber = n(3.0),
            loop_breaker_quick_gap_ms: JsNumber = n(180_000.0),
            loop_breaker_backoff_base_ms: JsNumber = n(1_800_000.0),
            loop_breaker_backoff_ceiling_ms: JsNumber = n(14_400_000.0),
        }
);

config_group!(
    WatcherConfig
        / WatcherOverride {
            context_watch_ms: JsNumber = n(60_000.0),
            idle_watch_ms: JsNumber = n(60_000.0),
            rate_limit_watch_ms: JsNumber = n(60_000.0),
            usage_poll_ms: JsNumber = n(60_000.0),
            wake_ms: JsNumber = n(60_000.0),
            scheduler_ms: JsNumber = n(60_000.0),
            reconcile_ms: JsNumber = n(10_000.0),
            snapshot_ms: JsNumber = n(420_000.0),
            crash_recovery_watch_ms: JsNumber = n(60_000.0),
            poll_ms: JsNumber = n(60_000.0),
        }
);

config_group!(
    TimeoutConfig
        / TimeoutOverride {
            git_op_ms: JsNumber = n(15_000.0),
            git_local_ms: JsNumber = n(15_000.0),
            git_push_ms: JsNumber = n(45_000.0),
            provision_ms: JsNumber = n(180_000.0),
            busy_stale_ms: JsNumber = n(300_000.0),
            run_ms: JsNumber = n(600_000.0),
        }
);

config_group!(
    ConnectionsGuardConfig
        / ConnectionsGuardOverride {
            request_timeout_ms: JsNumber = n(20_000.0),
            max_response_bytes: JsNumber = n(1_000_000.0),
            rate_limit_max: JsNumber = n(30.0),
            rate_limit_window_ms: JsNumber = n(300_000.0),
        }
);

config_group!(
    AuthFailLockout
        / AuthFailLockoutOverride {
            max_attempts: JsNumber = n(5.0),
            window_ms: JsNumber = n(600_000.0),
            lockout_ms: JsNumber = n(900_000.0),
        }
);

config_group!(
    RemoteRateLimit
        / RemoteRateLimitOverride {
            per_ip_per_min: JsNumber = n(120.0),
            per_token_per_min: JsNumber = n(600.0),
            auth_fail_lockout: AuthFailLockout = AuthFailLockout::default(),
        }
);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tls {
    pub cert_path: String,
    pub key_path: String,
}

config_group!(RemoteAccessConfig / RemoteAccessOverride {
    enabled: bool = false,
    bind_host: String = s("127.0.0.1"),
    #[serde(skip_serializing_if = "Option::is_none")]
    port: Option<JsNumber> = None,
    #[serde(skip_serializing_if = "Option::is_none")]
    allowed_hosts: Option<Vec<String>> = None,
    #[serde(skip_serializing_if = "Option::is_none")]
    proxy_port: Option<JsNumber> = None,
    #[serde(skip_serializing_if = "Option::is_none")]
    trusted_proxy_origins: Option<Vec<String>> = None,
    #[serde(skip_serializing_if = "Option::is_none")]
    tls: Option<Tls> = None,
    #[serde(skip_serializing_if = "Option::is_none")]
    rate_limit: Option<RemoteRateLimit> = Some(RemoteRateLimit::default()),
});

config_group!(HarnessConfig / HarnessOverride { default: Harness = Harness::Claude, scope: HarnessScope = HarnessScope::Workers });

const MASK: &str = "<redacted>";

/// The URL is a credential (it can carry a token), so it never reaches a log through `Debug`.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertWebhook {
    pub url: String,
    pub events: Vec<String>,
}

impl fmt::Debug for AlertWebhook {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AlertWebhook").field("url", &MASK).field("events", &self.events).finish()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RotationMarker {
    pub token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub case_sensitive: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

config_group!(OrchestrationConfig / OrchestrationOverride {
    gate_command: String = String::new(),
    merge_gate: OnOff = OnOff::On,
    #[serde(skip_serializing_if = "Option::is_none")]
    merge_gate_interval: Option<JsNumber> = None,
    commit_trailers: OnOff = OnOff::On,
    commit_log_body: OnOff = OnOff::On,
    card_policies: Value = json!([]),
    taskless_guarded_paths: Value = json!([]),
    gate_command_timeout_ms: JsNumber = n(600_000.0),
    ungated_landing_check_command: String = String::new(),
    ungated_landing_check_timeout_ms: JsNumber = n(600_000.0),
    kickoff_plan_file: String = String::new(),
    deploy_command: String = String::new(),
    deploy_command_timeout_ms: JsNumber = n(120_000.0),
    #[serde(skip_serializing_if = "Option::is_none")]
    alert_webhook: Option<AlertWebhook> = None,
    alert_webhook_timeout_ms: JsNumber = n(5000.0),
    max_concurrent_workers: JsNumber = n(3.0),
    max_concurrent_managers: JsNumber = n(3.0),
    max_concurrent_auditors: JsNumber = n(2.0),
    scheduler_enabled: bool = false,
    max_concurrent_gates: JsNumber = n(1.0),
    gate_retry: GateRetryConfig = GateRetryConfig::default(),
    recycle_at_context_ratio: JsNumber = n(0.80),
    emergency_recycle_at_context_ratio: JsNumber = n(0.90),
    worker_context_warn_ratio: JsNumber = n(0.60),
    worker_context_interrupt_ratio: JsNumber = n(0.85),
    recycle_nudge_interval_minutes: JsNumber = n(20.0),
    max_unanswered_recycle_nudges: JsNumber = n(3.0),
    manager_blind_turn_minutes: JsNumber = n(30.0),
    recycle_at_turns_no_telemetry: JsNumber = n(150.0),
    idle_nudge_minutes: JsNumber = n(45.0),
    max_unanswered_nudges: JsNumber = n(2.0),
    idle_default_snooze_minutes: JsNumber = n(30.0),
    idle_worker_minutes: JsNumber = n(45.0),
    stale_request_minutes: JsNumber = n(1440.0),
    max_notices_per_hour: JsNumber = n(6.0),
    attachment_max_bytes: JsNumber = n(26_214_400.0),
    attachment_max_count: JsNumber = n(10.0),
    stuck_worker_minutes: JsNumber = n(60.0),
    crash_recovery_max_attempts: JsNumber = n(3.0),
    resume_doc_filename: String = s("Orchestrator Log.md"),
    rotation_markers: Vec<RotationMarker> = Vec::new(),
    rotation_live_commitments_heading: String = String::new(),
    rotation_live_commitments_floor: JsNumber = n(0.0),
    rotation_live_commitments_marker: String = String::new(),
});

/// Daemon-global tuning: no project layer.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformConfig {
    pub rate_limit: RateLimitConfig,
    pub watchers: WatcherConfig,
    pub timeouts: TimeoutConfig,
    pub connections: ConnectionsGuardConfig,
    pub coalesce_agent_messages: bool,
    pub companion_voice_enabled: bool,
    pub muted_browser_notifications: Vec<String>,
    pub shared_vault_roots: Vec<String>,
    pub attachment_retention_days: JsNumber,
}

impl Default for PlatformConfig {
    fn default() -> Self {
        Self {
            rate_limit: RateLimitConfig::default(),
            watchers: WatcherConfig::default(),
            timeouts: TimeoutConfig::default(),
            connections: ConnectionsGuardConfig::default(),
            coalesce_agent_messages: false,
            companion_voice_enabled: false,
            muted_browser_notifications: Vec::new(),
            shared_vault_roots: Vec::new(),
            attachment_retention_days: n(30.0),
        }
    }
}

/// `sessionEnv` keeps insertion order and its values are strings. Its values are credentials, so `Debug` prints the keys only.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct SessionEnv(Map<String, Value>);

impl SessionEnv {
    pub fn insert(&mut self, key: String, value: Value) {
        self.0.insert(key, value);
    }
}

impl<'a> IntoIterator for &'a SessionEnv {
    type Item = (&'a String, &'a Value);
    type IntoIter = serde_json::map::Iter<'a>;
    fn into_iter(self) -> Self::IntoIter {
        self.0.iter()
    }
}

impl FromIterator<(String, Value)> for SessionEnv {
    fn from_iter<I: IntoIterator<Item = (String, Value)>>(iter: I) -> Self {
        Self(iter.into_iter().collect())
    }
}

impl fmt::Debug for SessionEnv {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_map().entries(self.0.keys().map(|k| (k, &MASK))).finish()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedConfig {
    pub kanban_columns: Vec<Value>,
    pub permission: PermissionPolicy,
    pub pty: PtyGeometry,
    pub session_env: SessionEnv,
    pub orchestration: OrchestrationConfig,
    pub backup: BackupConfig,
    pub platform: PlatformConfig,
    pub remote_access: RemoteAccessConfig,
    pub harness: HarnessConfig,
    pub doc_lint: bool,
    pub obsidian: ObsidianConfig,
    pub python: PythonConfig,
    pub memory: MemoryConfig,
    pub usage_sample_interval_ms: JsNumber,
    pub usage_sample_retention_days: JsNumber,
    pub update_check_interval_ms: JsNumber,
}

/// The platform default (TS `PLATFORM_DEFAULTS`).
impl Default for ResolvedConfig {
    fn default() -> Self {
        let session_env = ["CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN", "CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT"]
            .into_iter()
            .map(|k| (s(k), Value::String(s("1"))))
            .collect();
        Self {
            kanban_columns: default_kanban_columns(),
            permission: PermissionPolicy::default(),
            pty: PtyGeometry::default(),
            session_env,
            orchestration: OrchestrationConfig::default(),
            backup: BackupConfig::default(),
            platform: PlatformConfig::default(),
            remote_access: RemoteAccessConfig::default(),
            harness: HarnessConfig::default(),
            doc_lint: true,
            obsidian: ObsidianConfig::default(),
            python: PythonConfig::default(),
            memory: MemoryConfig::default(),
            usage_sample_interval_ms: n(300_000.0),
            usage_sample_retention_days: n(90.0),
            update_check_interval_ms: n(21_600_000.0),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_output_masks_session_env_values_and_the_webhook_url() {
        let env: SessionEnv = [(s("API_KEY"), json!("sekret-1"))].into_iter().collect();
        let hook = AlertWebhook { url: s("https://h/x?token=sekret-2"), events: vec![s("merged")] };
        let shown = format!("{env:?} {hook:?}");
        assert!(shown.contains("API_KEY") && shown.contains("merged"), "{shown}");
        assert!(!shown.contains("sekret"), "{shown}");
    }
}
