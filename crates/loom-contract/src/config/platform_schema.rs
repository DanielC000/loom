//! The daemon-global platform config validators (TS `platformConfigOverrideSchema` and the clear-sentinel `platformConfigPatchSchema`).
//! Human-only by construction: no agent variant exists, and no agent path may write the platform blob.

use serde_json::Value;

use super::bounds::*;
use super::host::{canonical_host, canonical_trusted_proxy_origin, is_forbidden_allowed_host, is_valid_bind_host_shape, node_is_absolute};
use super::project_schema::harness;
use super::schema::*;
use crate::number::Infinities;

const PORT_MAX: f64 = 65535.0;

fn ms(b: MsBounds) -> Spec {
    int(Some(b.min), Some(b.max))
}

fn count(min: f64, max: f64) -> Spec {
    int(Some(min), Some(max))
}

fn flag() -> Spec {
    Spec::Bool
}

fn rate_limit() -> Spec {
    Spec::Object(vec![
        opt("defaultBackoffMs", ms(RATE_LIMIT_DEFAULT_BACKOFF_MS)),
        opt("resetBufferMs", ms(RATE_LIMIT_RESET_BUFFER_MS)),
        opt("deadlineAfterResetMs", ms(RATE_LIMIT_DEADLINE_AFTER_RESET_MS)),
        opt("deadlineNoResetMs", ms(RATE_LIMIT_DEADLINE_NO_RESET_MS)),
        opt("recencyWindowMs", ms(RATE_LIMIT_RECENCY_WINDOW_MS)),
        opt("exhaustedThresholdPct", count(50.0, 100.0)),
        opt("loopBreakerMaxRecaps", count(1.0, 20.0)),
        opt("loopBreakerQuickGapMs", ms(RATE_LIMIT_LOOP_BREAKER_QUICK_GAP_MS)),
        opt("loopBreakerBackoffBaseMs", ms(RATE_LIMIT_LOOP_BREAKER_BACKOFF_BASE_MS)),
        opt("loopBreakerBackoffCeilingMs", ms(RATE_LIMIT_LOOP_BREAKER_BACKOFF_CEILING_MS)),
    ])
}

fn watchers() -> Spec {
    let keys = [
        "contextWatchMs",
        "idleWatchMs",
        "rateLimitWatchMs",
        "usagePollMs",
        "wakeMs",
        "schedulerMs",
        "reconcileMs",
        "snapshotMs",
        "crashRecoveryWatchMs",
        "pollMs",
    ];
    Spec::Object(keys.into_iter().map(|k| opt(k, ms(WATCHER_MS))).collect())
}

fn timeouts() -> Spec {
    Spec::Object(vec![
        opt("gitOpMs", ms(TIMEOUT_GIT_OP_MS)),
        opt("gitLocalMs", ms(TIMEOUT_GIT_LOCAL_MS)),
        opt("gitPushMs", ms(TIMEOUT_GIT_PUSH_MS)),
        opt("provisionMs", ms(TIMEOUT_PROVISION_MS)),
        opt("busyStaleMs", ms(TIMEOUT_BUSY_STALE_MS)),
        opt("runMs", ms(TIMEOUT_RUN_MS)),
    ])
}

fn backup() -> Spec {
    Spec::Object(vec![opt("intervalMinutes", count(0.0, 1440.0)), opt("keep", count(1.0, 500.0)), opt("enabled", flag())])
}

fn gate_retry() -> Spec {
    Spec::Object(vec![opt("enabled", flag()), opt("settleMs", count(0.0, 60000.0))])
}

fn connections() -> Spec {
    Spec::Object(vec![
        opt("requestTimeoutMs", ms(CONNECTIONS_REQUEST_TIMEOUT_MS)),
        opt("maxResponseBytes", count(1024.0, 20_000_000.0)),
        opt("rateLimitMax", count(1.0, 10000.0)),
        opt("rateLimitWindowMs", ms(CONNECTIONS_RATE_LIMIT_WINDOW_MS)),
    ])
}

fn codescape_integration() -> Spec {
    let positive = Spec::Num(Num { int: true, positive: true, ..Num::default() });
    Spec::Object(vec![opt("path", Spec::Str(Str { min: Some(1), ..string() })), opt("memoryCeilingMb", positive)])
}

fn port_other_than_the_daemons(refusal: &'static str) -> Spec {
    let differs: fn(&Env, f64) -> bool = |env, p| p != f64::from(env.daemon_port);
    Spec::Num(Num { int: true, min: Some(1.0), max: Some(PORT_MAX), check: Some((differs, refusal)), ..Num::default() })
}

fn host_str(max: usize, checks: Vec<StrCheck>) -> Spec {
    Spec::Str(Str { min: Some(1), max: Some(max), checks, ..string() })
}

fn remote_access() -> Spec {
    let bind_host = host_str(
        253,
        vec![
            check_str_with(|_, h| is_valid_bind_host_shape(h), "bindHost must be a valid IPv4/IPv6 address or hostname"),
            check_str_with(
                |_, h| canonical_host(h).is_some(),
                "bindHost is ambiguous (a numeric-looking name such as 0x7f.0.0.1 or a zero-padded IPv4 is not accepted — write the address in plain dotted-decimal)",
            ),
        ],
    );
    let allowed_host = host_str(
        253,
        vec![
            check_str_with(|_, h| is_valid_bind_host_shape(h), "allowedHosts entries must be a valid IPv4/IPv6 address or hostname"),
            check_str_with(
                |_, h| !is_forbidden_allowed_host(h),
                "allowedHosts must not contain a wildcard (0.0.0.0/::), a loopback address (any spelling), or an ambiguous numeric-looking name",
            ),
        ],
    );
    let mut origin = Str {
        min: Some(1),
        max: Some(300),
        checks: vec![check_str_with(
            |_, o| canonical_trusted_proxy_origin(o).is_some(),
            "trustedProxyOrigins entries must be an exact origin (scheme://host[:port]) — https unless a .ts.net name — with no wildcard, path, userinfo, trailing dot, or loopback/ambiguous host",
        )],
        ..string()
    };
    origin.transform = Some(|o| canonical_trusted_proxy_origin(o).unwrap_or_default());
    let tls = Spec::Object(vec![
        req("certPath", Spec::Str(Str { min: Some(1), ..string() })),
        req("keyPath", Spec::Str(Str { min: Some(1), ..string() })),
    ]);
    let lockout = Spec::Object(vec![
        req("maxAttempts", count(1.0, 1000.0)),
        req("windowMs", count(1000.0, 3_600_000.0)),
        req("lockoutMs", count(1000.0, 86_400_000.0)),
    ]);
    let limits = Spec::Object(vec![
        req("perIpPerMin", count(1.0, 100_000.0)),
        req("perTokenPerMin", count(1.0, 100_000.0)),
        req("authFailLockout", lockout),
    ]);
    Spec::Object(vec![
        opt("enabled", flag()),
        opt("bindHost", bind_host),
        opt("port", port_other_than_the_daemons("remoteAccess.port must differ from the daemon's own listening port")),
        opt("allowedHosts", Spec::Array(Array { max: Some(32), ..array_of(allowed_host) })),
        opt("proxyPort", port_other_than_the_daemons("remoteAccess.proxyPort must differ from the daemon's own listening port")),
        opt("trustedProxyOrigins", Spec::Array(Array { max: Some(16), ..array_of(Spec::Str(origin)) })),
        opt("tls", tls),
        opt("rateLimit", limits),
    ])
}

fn shared_vault_roots() -> Spec {
    let entry = Spec::Str(Str {
        min: Some(1),
        max: Some(1024),
        checks: vec![check_str_with(|env, p| node_is_absolute(p, env.windows), "must be an absolute path")],
        ..string()
    });
    Spec::Array(Array { max: Some(64), ..array_of(entry) })
}

fn muted_browser_notifications() -> Spec {
    Spec::Array(array_of(Spec::Enum(BROWSER_NOTIFICATION_KINDS, None)))
}

fn scalar_caps() -> Vec<(&'static str, Spec)> {
    vec![
        ("schedulerEnabled", flag()),
        ("maxConcurrentGates", count(1.0, 50.0)),
        ("maxConcurrentManagers", count(1.0, 100.0)),
        ("maxConcurrentAuditors", count(1.0, 50.0)),
        ("usageSampleIntervalMs", ms(USAGE_SAMPLE_INTERVAL_MS)),
        ("usageSampleRetentionDays", count(1.0, 3650.0)),
        ("updateCheckIntervalMs", ms(UPDATE_CHECK_INTERVAL_MS)),
    ]
}

/// The persisted shape: every key optional, none nullable.
pub fn override_spec() -> Spec {
    let mut fields = vec![
        opt("sharedVaultRoots", shared_vault_roots()),
        opt("rateLimit", rate_limit()),
        opt("watchers", watchers()),
        opt("timeouts", timeouts()),
        opt("backup", backup()),
        opt("gateRetry", gate_retry()),
        opt("connections", connections()),
        opt("integrations", Spec::Object(vec![opt("codescape", codescape_integration())])),
        opt("coalesceAgentMessages", flag()),
        opt("companionVoiceEnabled", flag()),
        opt("harness", harness()),
        opt("mutedBrowserNotifications", muted_browser_notifications()),
        opt("attachmentRetentionDays", count(1.0, 3650.0)),
        opt("remoteAccess", remote_access()),
    ];
    fields.extend(scalar_caps().into_iter().map(|(k, s)| opt(k, s)));
    Spec::Object(fields)
}

/// The PATCH body shape: the clear-sentinel variant, where a `null` deletes a key (or one field of a deep-merged group).
pub fn patch_spec() -> Spec {
    let group = |key: &'static str, spec: Spec| opt(key, all_nullable(&spec)).nullable();
    let mut fields = vec![
        opt("sharedVaultRoots", shared_vault_roots()).nullable(),
        group("rateLimit", rate_limit()),
        group("watchers", watchers()),
        group("timeouts", timeouts()),
        group("backup", backup()),
        group("gateRetry", gate_retry()),
        group("harness", harness()),
        opt("connections", connections()),
        opt("integrations", Spec::Object(vec![opt("codescape", all_nullable(&codescape_integration()))])),
        opt("coalesceAgentMessages", flag()).nullable(),
        opt("companionVoiceEnabled", flag()),
        opt("attachmentRetentionDays", count(1.0, 3650.0)),
        opt("mutedBrowserNotifications", muted_browser_notifications()).nullable(),
        opt("remoteAccess", all_nullable(&remote_access())),
    ];
    fields.extend(scalar_caps().into_iter().map(|(k, s)| opt(k, s).nullable()));
    Spec::Object(fields)
}

/// The persisted-blob validator, run on the merged result of a PATCH.
pub fn validate_platform_config_override(raw: &Value, env: &Env) -> Result<Value, String> {
    validate(&override_spec(), &empty_if_null(raw), env)
}

/// The PATCH body validator; turning a `null` into a deletion is the caller's merge.
pub fn validate_platform_config_patch(raw: &Value, env: &Env) -> Result<Value, String> {
    validate_platform_config_patch_with(raw, env, &Infinities::default())
}

/// `validate_platform_config_patch` for a body that held numbers too large for a double (see `validate_with`).
pub fn validate_platform_config_patch_with(raw: &Value, env: &Env, infinities: &Infinities) -> Result<Value, String> {
    validate_with(&patch_spec(), &empty_if_null_with(raw, infinities), env, infinities)
}

/// The `remoteAccess` sub-keys, for the same drift check.
pub fn platform_config_remote_access_keys() -> Vec<&'static str> {
    field_keys(fields_of(&remote_access()))
}

/// The persisted top-level keys, for the redaction drift check.
pub fn platform_config_top_level_keys() -> Vec<&'static str> {
    field_keys(fields_of(&override_spec()))
}
