//! The session and pty tuning knobs the TS daemon reads as `Number(process.env.LOOM_X) || default`.
//! A value that is unset, blank, zero or not a number is replaced by the default, so `LOOM_X=0` never reaches a consumer.

use crate::env::{falsy_or, Get};

macro_rules! knobs {
    ($($field:ident = $var:literal, $default:expr;)*) => {
        #[derive(Debug, Clone, PartialEq)]
        pub struct Knobs {
            $(pub $field: f64,)*
        }

        impl Knobs {
            pub(crate) fn read(get: Get<'_>) -> Self {
                Self { $($field: falsy_or(get, $var, $default),)* }
            }
        }
    };
}

knobs! {
    agent_coalesce_max_bytes = "LOOM_AGENT_COALESCE_MAX_BYTES", 20_000.0;
    agent_coalesce_max_count = "LOOM_AGENT_COALESCE_MAX_COUNT", 5.0;
    auto_retire_idle_wait_ms = "LOOM_AUTO_RETIRE_IDLE_WAIT_MS", 25_000.0;
    claude_boot_dialog_stuck_timeout_ms = "LOOM_CLAUDE_BOOT_DIALOG_STUCK_TIMEOUT_MS", 150_000.0;
    first_turn_stale_ms = "LOOM_FIRST_TURN_STALE_MS", 30_000.0;
    flush_confirm_max_polls = "LOOM_FLUSH_CONFIRM_MAX_POLLS", 50.0;
    flush_confirm_poll_ms = "LOOM_FLUSH_CONFIRM_POLL_MS", 100.0;
    gate_extend_idle_ms = "LOOM_GATE_EXTEND_IDLE_MS", 60_000.0;
    gate_timeout_breaker_threshold = "LOOM_GATE_TIMEOUT_BREAKER_THRESHOLD", 3.0;
    give_up_confirm_settle_max_polls = "LOOM_GIVE_UP_CONFIRM_SETTLE_MAX_POLLS", 20.0;
    give_up_confirm_settle_poll_ms = "LOOM_GIVE_UP_CONFIRM_SETTLE_POLL_MS", 15.0;
    give_up_hold_ms = "LOOM_GIVE_UP_HOLD_MS", 20_000.0;
    give_up_hold_scale_above_chars = "LOOM_GIVE_UP_HOLD_SCALE_ABOVE_CHARS", 8_000.0;
    give_up_hold_scale_bytes_per_ms = "LOOM_GIVE_UP_HOLD_SCALE_BYTES_PER_MS", 1.0;
    give_up_hold_scale_max_extra_ms = "LOOM_GIVE_UP_HOLD_SCALE_MAX_EXTRA_MS", 90_000.0;
    give_up_recovery_alarm_threshold = "LOOM_GIVE_UP_RECOVERY_ALARM_THRESHOLD", 3.0;
    give_up_recovery_alarm_window_ms = "LOOM_GIVE_UP_RECOVERY_ALARM_WINDOW_MS", 600_000.0;
    give_up_remint_limit = "LOOM_GIVE_UP_REMINT_LIMIT", 1.0;
    give_up_requeue_limit = "LOOM_GIVE_UP_REQUEUE_LIMIT", 1.0;
    give_up_transcript_read_cap_bytes = "LOOM_GIVE_UP_TRANSCRIPT_READ_CAP_BYTES", 65_536.0;
    graceful_gap_ms = "LOOM_GRACEFUL_GAP_MS", 600.0;
    graceful_kill_ms = "LOOM_GRACEFUL_KILL_MS", 6_000.0;
    graceful_retry_ms = "LOOM_GRACEFUL_RETRY_MS", 2_000.0;
    human_submit_confirm_hold_ms = "LOOM_HUMAN_SUBMIT_CONFIRM_HOLD_MS", 20_000.0;
    kickoff_confirm_window_max_ms = "LOOM_KICKOFF_CONFIRM_WINDOW_MAX_MS", 360_000.0;
    kickoff_confirm_window_scale_bytes_per_ms = "LOOM_KICKOFF_CONFIRM_WINDOW_SCALE_BYTES_PER_MS", 0.1;
    mcp_dismiss_initial_delay_ms = "LOOM_MCP_DISMISS_INITIAL_DELAY_MS", 300.0;
    mcp_ready_timeout_ms = "LOOM_MCP_READY_TIMEOUT_MS", 9_000.0;
    modal_dismiss_settle_ms = "LOOM_MODAL_DISMISS_SETTLE_MS", 1_500.0;
    modal_hold_escalate_ms = "LOOM_MODAL_HOLD_ESCALATE_MS", 180_000.0;
    mode_cycle_fallback_ms = "LOOM_MODE_CYCLE_FALLBACK_MS", 20_000.0;
    mode_log_poll_ms = "LOOM_MODE_LOG_POLL_MS", 500.0;
    mode_override_max_attempts = "LOOM_MODE_OVERRIDE_MAX_ATTEMPTS", 3.0;
    posix_creation_time_match_tolerance_ms = "LOOM_POSIX_CREATION_TIME_MATCH_TOLERANCE_MS", 0.0;
    posix_root_creation_capture_slack_ms = "LOOM_POSIX_ROOT_CREATION_CAPTURE_SLACK_MS", 1_000.0;
    pty_write_chunk_bytes = "LOOM_PTY_WRITE_CHUNK_BYTES", 1_024.0;
    pty_write_chunk_delay_ms = "LOOM_PTY_WRITE_CHUNK_DELAY_MS", 8.0;
    raw_owner_submit_ttl_ms = "LOOM_RAW_OWNER_SUBMIT_TTL_MS", 30_000.0;
    ready_fallback_absolute_ceiling_ms = "LOOM_READY_FALLBACK_ABSOLUTE_CEILING_MS", 45_000.0;
    ready_fallback_ms = "LOOM_READY_FALLBACK_MS", 20_000.0;
    reassert_settle_max_polls = "LOOM_REASSERT_SETTLE_MAX_POLLS", 20.0;
    reassert_settle_poll_ms = "LOOM_REASSERT_SETTLE_POLL_MS", 15.0;
    recycle_context_ratio = "LOOM_RECYCLE_CONTEXT_RATIO", 0.0;
    recycle_successor_settle_flush_delay_ms = "LOOM_RECYCLE_SUCCESSOR_SETTLE_FLUSH_DELAY_MS", 3_000.0;
    recycle_successor_settle_poll_ms = "LOOM_RECYCLE_SUCCESSOR_SETTLE_POLL_MS", 250.0;
    recycle_successor_settle_slow_poll_ms = "LOOM_RECYCLE_SUCCESSOR_SETTLE_SLOW_POLL_MS", 15_000.0;
    redirect_settle_ms = "LOOM_REDIRECT_SETTLE_MS", 1_500.0;
    resume_gate_max_polls = "LOOM_RESUME_GATE_MAX_POLLS", 20.0;
    resume_gate_poll_ms = "LOOM_RESUME_GATE_POLL_MS", 150.0;
    resume_mode_max_polls = "LOOM_RESUME_MODE_MAX_POLLS", 15.0;
    resume_mode_max_presses = "LOOM_RESUME_MODE_MAX_PRESSES", 4.0;
    resume_mode_poll_ms = "LOOM_RESUME_MODE_POLL_MS", 200.0;
    root_creation_capture_await_ms = "LOOM_ROOT_CREATION_CAPTURE_AWAIT_MS", 3_000.0;
    root_creation_capture_slack_ms = "LOOM_ROOT_CREATION_CAPTURE_SLACK_MS", 20.0;
    root_creation_match_tolerance_ms = "LOOM_ROOT_CREATION_MATCH_TOLERANCE_MS", 1.0;
    root_reap_creation_time_slack_ms = "LOOM_ROOT_REAP_CREATION_TIME_SLACK_MS", 5_000.0;
    root_reap_enumeration_queue_timeout_ms = "LOOM_ROOT_REAP_ENUMERATION_QUEUE_TIMEOUT_MS", 30_000.0;
    root_reap_kill_verify_delay_ms = "LOOM_ROOT_REAP_KILL_VERIFY_DELAY_MS", 1_000.0;
    session_log_rotate_bytes = "LOOM_SESSION_LOG_ROTATE_BYTES", 20_971_520.0;
    submit_enter_delay_ms = "LOOM_SUBMIT_ENTER_DELAY_MS", 150.0;
    submit_max_attempts = "LOOM_SUBMIT_MAX_ATTEMPTS", 4.0;
    submit_verify_timeout_ms = "LOOM_SUBMIT_VERIFY_TIMEOUT_MS", 900.0;
    upgrade_busy_wait_ms = "LOOM_UPGRADE_BUSY_WAIT_MS", 3_000.0;
}
