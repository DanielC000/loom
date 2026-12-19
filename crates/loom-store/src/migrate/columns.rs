//! The columns each table gained after its first shape, in TS `db.ts` declaration order (the order is part of the
//! contract: `ALTER TABLE ADD COLUMN` appends to `sqlite_master.sql`).

pub(super) const SESSIONS: &[(&str, &str)] = &[
    ("reached_ready_at", "TEXT"),
    ("role", "TEXT"),
    ("browser_testing", "INTEGER NOT NULL DEFAULT 0"),
    ("document_conversion", "INTEGER NOT NULL DEFAULT 0"),
    ("vault_write", "INTEGER NOT NULL DEFAULT 0"),
    ("restricted_tools", "INTEGER NOT NULL DEFAULT 0"),
    ("no_commit", "INTEGER NOT NULL DEFAULT 0"),
    ("skills", "TEXT"),
    ("connections", "TEXT NOT NULL DEFAULT '[]'"),
    ("capabilities", "TEXT NOT NULL DEFAULT '[]'"),
    ("harness", "TEXT"),
    ("codex_provider", "TEXT"),
    ("parent_session_id", "TEXT"),
    ("task_id", "TEXT"),
    ("worktree_path", "TEXT"),
    ("branch", "TEXT"),
    ("review_base_sha", "TEXT"),
    ("cut_base_sha", "TEXT"),
    ("review_of_task_id", "TEXT"),
    ("repo_key", "TEXT"),
    ("gen", "INTEGER DEFAULT 0"),
    ("recycled_from", "TEXT"),
    ("recycle_settle_pending_for", "TEXT"),
    ("halted_recycle_pending_for", "TEXT"),
    ("ctx_input_tokens", "INTEGER"),
    ("ctx_turns", "INTEGER"),
    ("ctx_updated_at", "TEXT"),
    ("model", "TEXT"),
    ("rate_limited_until", "TEXT"),
    ("rate_limit_deadline", "TEXT"),
    ("rate_limit_loop_last_cap_at", "TEXT"),
    ("rate_limit_loop_recap_count", "INTEGER NOT NULL DEFAULT 0"),
    ("rate_limit_loop_last_resumed_at", "TEXT"),
    ("rate_limit_bailed_at", "TEXT"),
    ("idle_nudge_policy", "TEXT NOT NULL DEFAULT 'watching'"),
    ("idle_nudge_snooze_until", "TEXT"),
    ("last_idle_nudge_at", "TEXT"),
    ("idle_nudge_unanswered", "INTEGER NOT NULL DEFAULT 0"),
    ("idle_disposition_at", "TEXT"),
    ("context_nudge_policy", "TEXT NOT NULL DEFAULT 'watching'"),
    ("last_context_nudge_at", "TEXT"),
    ("context_nudge_unanswered", "INTEGER NOT NULL DEFAULT 0"),
    ("archived_at", "TEXT"),
    ("companion_lead_mode", "INTEGER NOT NULL DEFAULT 0"),
    ("scheduled_spawn", "INTEGER NOT NULL DEFAULT 0"),
    ("last_project_memory_digest", "TEXT"),
    ("last_companion_memory_digest", "TEXT"),
    ("turn_seq", "INTEGER NOT NULL DEFAULT 0"),
    ("pending_owner_msg_excerpt", "TEXT"),
    ("pending_owner_msg_at", "TEXT"),
    ("pending_owner_msg_count", "INTEGER NOT NULL DEFAULT 0"),
    ("forced_plain", "INTEGER"),
    ("context_exhausted_at", "TEXT"),
];

pub(super) const PROJECTS: &[(&str, &str)] = &[
    ("reserved", "INTEGER NOT NULL DEFAULT 0"),
    ("reference_repos", "TEXT NOT NULL DEFAULT '[]'"),
    ("no_gate_by_design", "INTEGER NOT NULL DEFAULT 0"),
    ("deny_globs", "TEXT NOT NULL DEFAULT '[\"mockups/**\"]'"),
    ("repos", "TEXT NOT NULL DEFAULT '[]'"),
    ("vault_only", "INTEGER NOT NULL DEFAULT 0"),
];

pub(super) const AGENTS: &[(&str, &str)] = &[
    ("profile_id", "TEXT"),
    ("endpoint", "INTEGER NOT NULL DEFAULT 0"),
    ("io_schema", "TEXT"),
    ("connections", "TEXT NOT NULL DEFAULT '[]'"),
    ("capabilities", "TEXT NOT NULL DEFAULT '[]'"),
];

pub(super) const PROFILES: &[(&str, &str)] = &[
    ("browser_testing", "INTEGER NOT NULL DEFAULT 0"),
    ("document_conversion", "INTEGER NOT NULL DEFAULT 0"),
    ("vault_write", "INTEGER NOT NULL DEFAULT 0"),
    ("restricted_tools", "INTEGER NOT NULL DEFAULT 0"),
    ("no_commit", "INTEGER NOT NULL DEFAULT 0"),
    ("connections", "TEXT NOT NULL DEFAULT '[]'"),
    ("capabilities", "TEXT NOT NULL DEFAULT '[]'"),
    ("base_snapshot", "TEXT"),
    ("harness", "TEXT"),
    ("codex_provider", "TEXT"),
];

pub(super) const SCHEDULES: &[(&str, &str)] = &[
    ("kind", "TEXT NOT NULL DEFAULT 'manager'"),
    ("prompt", "TEXT"),
    ("name", "TEXT"),
    ("last_deferred_at", "TEXT"),
    ("last_deferred_reason", "TEXT"),
    ("created_by", "TEXT"),
];

pub(super) const RUNS: &[(&str, &str)] = &[("webhook_url", "TEXT"), ("idempotency_key", "TEXT")];

pub(super) const TASKS: &[(&str, &str)] = &[
    ("priority", "TEXT NOT NULL DEFAULT 'p2'"),
    ("held", "INTEGER NOT NULL DEFAULT 0"),
    ("deferred", "INTEGER NOT NULL DEFAULT 0"),
    ("held_by", "TEXT"),
    ("repo_key", "TEXT"),
    ("merged_sha", "TEXT"),
    ("merged_repo_key", "TEXT"),
    ("merged_date", "TEXT"),
    ("merged_verification", "TEXT"),
    ("merged_stamp_source", "TEXT"),
    ("deferred_until_task_id", "TEXT"),
    ("deferred_stuck", "INTEGER NOT NULL DEFAULT 0"),
    ("deferred_at", "TEXT"),
    ("deferred_reason", "TEXT"),
    ("deferred_items", "TEXT"),
    ("deferred_until_event", "TEXT"),
    ("version", "INTEGER NOT NULL DEFAULT 1"),
    ("held_request_id", "TEXT"),
    ("parent_id", "TEXT"),
];

pub(super) const PROJECT_MEMORY: &[(&str, &str)] = &[
    ("version", "INTEGER NOT NULL DEFAULT 1"),
    ("request_ids", "TEXT"),
    ("trigger_glob", "TEXT NOT NULL DEFAULT ''"),
    ("expires_at", "TEXT NOT NULL DEFAULT ''"),
];

pub(super) const COMPANION_CONFIG: &[(&str, &str)] = &[
    ("provisioned", "INTEGER NOT NULL DEFAULT 0"),
    ("name", "TEXT NOT NULL DEFAULT ''"),
    ("last_chat_reply_turn_seq", "INTEGER"),
    ("zero_reply_alert_turn_seq", "INTEGER"),
    ("bindings_seeded", "INTEGER NOT NULL DEFAULT 1"),
    ("auto_recycle_on_exhaustion", "INTEGER NOT NULL DEFAULT 0"),
];

pub(super) const WAKES: &[(&str, &str)] = &[("route", "TEXT")];

pub(super) const PENDING_GATE_OPS: &[(&str, &str)] = &[
    ("project_id", "TEXT"),
    ("state", "TEXT NOT NULL DEFAULT 'pending'"),
    ("surfaced_pending", "INTEGER NOT NULL DEFAULT 1"),
    ("verdict", "TEXT"),
    ("verdict_payload_json", "TEXT"),
];

pub(super) const COMPANION_MESSAGES: &[(&str, &str)] = &[
    ("via_voice", "INTEGER NOT NULL DEFAULT 0"),
    ("conversation_seq", "INTEGER NOT NULL DEFAULT 1"),
    ("proactive", "INTEGER NOT NULL DEFAULT 0"),
];

pub(super) const COMPANION_BINDINGS: &[(&str, &str)] = &[("flagged_non_private", "INTEGER NOT NULL DEFAULT 0")];

pub(super) const QUESTIONS: &[(&str, &str)] = &[
    ("type", "TEXT NOT NULL DEFAULT 'decision'"),
    ("task_id", "TEXT"),
    ("permission_action", "TEXT"),
    ("permission_scope", "TEXT"),
    ("permission_expires_at", "TEXT"),
    ("decided_scope", "TEXT"),
    ("decided_expires_at", "TEXT"),
    ("answered_via", "TEXT"),
    ("credential_env_var", "TEXT"),
    ("secret_blob", "TEXT"),
    ("provision_target", "TEXT"),
    ("provision_connection_id", "TEXT"),
    ("provision_binding_state", "TEXT"),
    ("fulfillment_target", "TEXT"),
    ("last_surfaced_state", "TEXT"),
    ("last_surfaced_at", "TEXT"),
    ("cancelled_reason", "TEXT"),
    ("cancelled_by", "TEXT"),
    ("cancelled_at", "TEXT"),
    ("escalated_at", "TEXT"),
    ("acknowledged_until", "TEXT"),
    ("filed_by_session_id", "TEXT"),
    ("read_at", "TEXT"),
    ("attachments_json", "TEXT"),
    ("dismissed_at", "TEXT"),
];

pub(super) const CONNECTIONS: &[(&str, &str)] = &[
    ("provider", "TEXT"),
    ("client_id", "TEXT"),
    ("auth_url", "TEXT"),
    ("token_url", "TEXT"),
    ("scopes", "TEXT"),
    ("token_expires_at", "TEXT"),
    ("oauth_needs_reauth", "INTEGER NOT NULL DEFAULT 0"),
    ("project_id", "TEXT"),
    ("ssh_port", "INTEGER"),
    ("ssh_user", "TEXT"),
    ("ssh_host_key_fingerprint", "TEXT"),
    ("ssh_read_only", "INTEGER NOT NULL DEFAULT 1"),
    ("ssh_shell_syntax", "INTEGER NOT NULL DEFAULT 0"),
    ("ssh_command_allowlist", "TEXT NOT NULL DEFAULT '[]'"),
    ("ssh_risky_patterns", "TEXT NOT NULL DEFAULT '[]'"),
    ("allow_plain_http", "INTEGER NOT NULL DEFAULT 0"),
    ("api_key_header", "TEXT"),
];

pub(super) const DELIVERED_CREDENTIALS: &[(&str, &str)] = &[("undeliverable_notified_at", "TEXT")];
