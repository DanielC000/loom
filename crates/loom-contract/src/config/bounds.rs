//! The accepted ranges the config validators build their `min`/`max` from, one place each (TS `@loom/shared` config bounds).

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MsBounds {
    pub min: f64,
    pub max: f64,
}

const fn ms(min: f64, max: f64) -> MsBounds {
    MsBounds { min, max }
}

/// A `setTimeout` delay is a signed 32-bit int; above this it fires at once.
pub const MAX_TIMER_DELAY_MS: f64 = 2_147_483_647.0;
pub const MERGE_GATE_INTERVAL_MAX: f64 = 1000.0;

pub const GATE_COMMAND_TIMEOUT_MS: MsBounds = ms(1000.0, MAX_TIMER_DELAY_MS);
pub const DEPLOY_COMMAND_TIMEOUT_MS: MsBounds = ms(1000.0, 1_800_000.0);
pub const ALERT_WEBHOOK_TIMEOUT_MS: MsBounds = ms(500.0, 60_000.0);
pub const UNGATED_LANDING_CHECK_TIMEOUT_MS: MsBounds = ms(1000.0, 1_800_000.0);

/// The schema's cap and the patch's truncation read this one value (TS 1069c8e1: never two copies).
pub const ROTATION_MARKERS_MAX_LEN: usize = 200;

pub const MEMORY_BUDGET_TOKENS_MAX: f64 = 25000.0;
pub const MEMORY_TOP_K_MAX: f64 = 50.0;
pub const MEMORY_MAX_NOTES_MAX: f64 = 1000.0;
pub const MEMORY_DUPLICATE_REPORT_INTERVAL_HOURS_MAX: f64 = 720.0;

/// Every watcher cadence shares one range; the 5s floor guards against busy-looping.
pub const WATCHER_MS: MsBounds = ms(5_000.0, 3_600_000.0);

pub const RATE_LIMIT_DEFAULT_BACKOFF_MS: MsBounds = ms(60_000.0, 86_400_000.0);
pub const RATE_LIMIT_RESET_BUFFER_MS: MsBounds = ms(0.0, 600_000.0);
pub const RATE_LIMIT_DEADLINE_AFTER_RESET_MS: MsBounds = ms(60_000.0, 86_400_000.0);
pub const RATE_LIMIT_DEADLINE_NO_RESET_MS: MsBounds = ms(600_000.0, 172_800_000.0);
pub const RATE_LIMIT_RECENCY_WINDOW_MS: MsBounds = ms(0.0, 86_400_000.0);
pub const RATE_LIMIT_LOOP_BREAKER_QUICK_GAP_MS: MsBounds = ms(1_000.0, 3_600_000.0);
pub const RATE_LIMIT_LOOP_BREAKER_BACKOFF_BASE_MS: MsBounds = ms(60_000.0, 86_400_000.0);
pub const RATE_LIMIT_LOOP_BREAKER_BACKOFF_CEILING_MS: MsBounds = ms(60_000.0, 86_400_000.0);

pub const TIMEOUT_GIT_OP_MS: MsBounds = ms(1_000.0, 120_000.0);
pub const TIMEOUT_GIT_LOCAL_MS: MsBounds = ms(1_000.0, 120_000.0);
pub const TIMEOUT_GIT_PUSH_MS: MsBounds = ms(1_000.0, 600_000.0);
pub const TIMEOUT_PROVISION_MS: MsBounds = ms(10_000.0, 1_800_000.0);
pub const TIMEOUT_BUSY_STALE_MS: MsBounds = ms(30_000.0, 1_800_000.0);
pub const TIMEOUT_RUN_MS: MsBounds = ms(30_000.0, 3_600_000.0);

pub const CONNECTIONS_REQUEST_TIMEOUT_MS: MsBounds = ms(1_000.0, 120_000.0);
pub const CONNECTIONS_RATE_LIMIT_WINDOW_MS: MsBounds = ms(1_000.0, 3_600_000.0);

pub const USAGE_SAMPLE_INTERVAL_MS: MsBounds = ms(60_000.0, 3_600_000.0);
pub const UPDATE_CHECK_INTERVAL_MS: MsBounds = ms(3_600_000.0, 86_400_000.0);

pub const BROWSER_NOTIFICATION_KINDS: &[&str] = &[
    "request",
    "merge-request",
    "boot-stuck",
    "manager-asleep",
    "queue-drained",
    "context-overflow",
    "vault-lock-stuck",
    "codex-isolation-gap",
    "give-up-recovery",
    "quiet-board",
    "rate-limited",
    "stuck-busy",
    "crash-looped",
    "orphaned-fleet",
    "recycle-lineage-consolidated",
    "manager-kickoff-dropped",
];
