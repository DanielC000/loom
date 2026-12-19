//! The spawn recipe for the `claude` CLI: the argv, the Windows command-line preflight, the child environment and the boot permission mode.
//! The argv, the preflight, the env and the boot mode are pure; the spawn path owns the process and the logging. The files the engine reads
//! and the ones written for it (settings, MCP config, the trust pre-decisions in `~/.claude.json`, transcripts) are synchronous file work
//! that the spawn path runs on the blocking pool.

#![cfg_attr(test, allow(clippy::disallowed_methods, reason = "unit tests make and read their own temp files"))]

mod argv;
mod boot_mode;
mod claude_config;
mod claude_usage;
mod cmd_exe_scan;
mod cmdline;
mod deny_rules;
mod disallow;
mod env;
mod env_warnings;
mod exhaustion;
mod fspath;
mod loom_home_registry;
mod modes;
mod permission_rules;
mod project_work_dir;
mod quote;
mod session_name;
mod session_name_gate;
mod settings;
#[cfg(test)]
mod testing;
mod transcript;
mod trust_lock;

mod classify;
#[cfg(test)]
mod corpus;
mod dialog;
mod mismatch;
mod modal;
mod screen;
mod signature;
mod text16;
mod wrap;

pub use argv::{build_spawn_args, McpConfig, Resume, SpawnArgsRequest, LOOM_PASTED_CONTENT_SYSTEM_PROMPT};
pub use boot_mode::{compute_boot_mode, cycles_to_reach_from_accept_edits, mode_after_cycles_from_accept_edits, resolve_mode_target};
pub use claude_config::{
    claude_cli_project_key, discover_project_mcp_server_names, ensure_trusted, ensure_trusted_resilient, CanonicalRootResolver, ClaudeDirs,
    EnsureTrusted, TrustContext, TrustError,
};
pub use claude_usage::{
    is_home_refusal, near_usage_limit, ClaudeUsageFile, ClearOutcome, ClearReason, Hold, HomeCheck, HomeRefusal, HomeShare, RecordError,
    Snapshot, MAX_PLAUSIBLE_RESET_MS, MAX_RECORD_BYTES, OWN_HIT_SLACK_MS,
};
pub use cmd_exe_scan::{find_cmd_exe_injection, is_cmd_exe_script, CmdExeHit};
pub use cmdline::{preflight_windows_command_line, CommandLineRefused, CommandLineTooLong, WINDOWS_COMMAND_LINE_LIMIT};
pub use deny_rules::{
    loom_home_write_deny_rules, other_project_transcript_deny_rules, role_transcript_deny_rules, settings_dir_read_deny_rules,
    spawn_deny_list, spawn_transcript_bases, transcript_root_read_deny_rules, PlatformHomePaths, SpawnDenyInputs,
    TRANSCRIPT_ROOT_READ_DENY_RULE,
};
pub use disallow::{
    disallowed_tools_for_role, disallowed_tools_for_spawn, SpawnDisallowInputs, ASSISTANT_PLAYWRIGHT_DISALLOWED_TOOLS,
    CODESCAPE_WRITE_TOOLS, HARNESS_SCHEDULING_TOOLS, HUMAN_PROMPT_TOOLS, PLAYWRIGHT_DISALLOWED_TOOLS, RESTRICTED_NATIVE_TOOLS,
    TASK_TRACKING_TOOLS, WORKER_UNUSED_HARNESS_TOOLS,
};
pub use env::{
    build_spawn_env, env_names_match, is_anthropic_spawn_env_key, is_claude_config_dir_env_key, is_openai_spawn_env_key,
    is_pass_anthropic_env_enabled, is_pass_openai_env_enabled, loggable_dropped_key, pin_env, remove_env_name, with_loopback_no_proxy,
    EnvPlatform, OpenAiMode, SpawnEnv, SpawnEnvInput, SpawnEnvNotes, ALLOW_REAL_HOME_ENV_VAR, LOOPBACK_NO_PROXY_HOSTS, MCP_TOKEN_ENV_VAR,
};
pub use env_warnings::SpawnEnvWarnings;
pub use exhaustion::{
    detect_context_exhaustion_in_tail, has_recovery_evidence_in_tail, read_tail, ContextExhaustion, CONTEXT_EXHAUSTION_TAIL_BYTES,
};
pub use fspath::{canonical_or_resolved, join_normalized, real_path, resolve};
pub use loom_home_registry::{
    EntryKind, InstructionDenyEntry, PlatformRoot, WriteDenyEntry, CLAUDE_USAGE_REL, INSTRUCTION_WRITE_DENY_REGISTRY, WRITE_DENY_REGISTRY,
};
pub use modes::{CliPermissionMode, LandedMode};
pub use permission_rules::{
    assert_glob_safe_root, claude_absolute_glob, claude_absolute_glob_forms, claude_absolute_rules,
    claude_config_dir_unsafe_deny_root_boot_line, loom_home_unsafe_deny_root_boot_line, union_deny, unsafe_glob_root_reason, RuleTool,
    UnsafeDenyRoot, ALLOW_UNSAFE_DENY_ROOTS_ENV_VAR,
};
pub use project_work_dir::{project_work_dir, ProjectIdRefused};
pub use quote::Unquotable;
pub use session_name::{role_session_name, slugify, worker_session_name};
pub use session_name_gate::{gated_session_name, meets_min_version, MIN_SESSION_NAME_VERSION};
pub use settings::{
    any_decision_record_store_exists, assert_valid_hooks_shape, build_session_settings, collect_mcp_env_secrets, hooks_shape_violations,
    mcp_config_has_secret, mcp_token_rides_env, session_mcp_config_path, session_settings_path, unlink_session_mcp_config,
    unlink_session_settings, write_session_mcp_config, write_session_settings, DroppedHook, HookScripts, SettingsError, SettingsRequest,
    WrittenSettings, DECISION_RECORD_STORE_KINDS,
};
pub use transcript::{
    encode_project_dir, engine_transcript_path, is_engine_session_id, line_timestamp, list_all_transcript_ids, parse_transcript_file,
    read_transcript, TranscriptResolver, TranscriptTurn, TurnRole, RESOLVED_PATH_CACHE_MAX, TOOL_RESULT_BODY_CAP,
};
pub use trust_lock::{HostLockPlatform, LockPlatform, LockStat, LockedRun, TrustLock};

pub use classify::{
    classify_prompt_mismatch, Arm, Classified, Diagnostics, ExplainedBenign, IdenticalWrapped, MismatchInput, NearMisses, Outcome,
    Replayed, ResolvedVia, Suppression, Verdict, WrapOfCurrent, UNRECOGNIZED_EXTRA_MAX_CHARS, UNRECOGNIZED_UNACCOUNTED_MAX_CHARS,
};
pub use dialog::{
    detect_blocking_dialog_signature, detect_newest_blocking_dialog_signature, is_mcp_server_enable_signature, is_resume_summary_gate,
    resume_gate_cursor_option,
};
pub use mismatch::{
    classify_dropped_char, classify_excess_chars, Accumulation, DivergedPrior, PriorReported, RecognizedSubstring, SmallExcess,
    SmallExcessDecline, WrapReplay, WrapperAwareFusion, WrittenTurn, OFFSET_OMISSION_MAX_TAIL_CHARS,
};
pub use modal::{after_last_frame_reset, detect_mid_session_modal, modal_dismissed_by, MODAL_TAIL_MAX_CHARS};
pub use screen::{
    collapse_boot, collapse_footer, detect_permission_mode, detect_permission_mode_since, mode_unconfirmed_notice, next_cycle_action,
    CycleAction, ModeReading,
};
pub use signature::{
    fnv1a32, fnv1a32_continue, parse_hash_hex, redacted_excerpt, redacted_excerpt_units, text_signature, Content, ContentLogging,
    TextSignature, REDACTED_EXCERPT_MIN_HASH_LEN, REMAINDER_EXCERPT_MAX_UNITS,
};
pub use wrap::{
    frame_possible_duplicate, give_up_signature_matches, give_up_signature_unwrap, possible_duplicate_root_label,
    strip_possible_duplicate_frame, GiveUpEntrySignature, WrapKind,
};
