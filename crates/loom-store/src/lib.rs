//! The SQLite file. One OS thread owns the one connection; every caller sends it a closure.
//!
//! `Store::open` is the read-only slice entry; `Store::boot` migrates and writes.

#![cfg_attr(
    test,
    allow(
        clippy::disallowed_methods,
        reason = "tests build scratch files and read fixtures on the test thread, outside the async runtime"
    )
)]

mod agent_writes;
mod agents;
mod api_keys;
mod backup;
mod backup_watcher;
mod board_layout;
mod capability_defs;
mod cascade;
mod commondir;
mod companion_bindings;
mod companion_config;
mod companion_grants;
mod companion_messages;
mod companion_pairing;
mod companion_reminders;
mod companion_senders;
mod companion_voice;
mod config_history;
mod config_read;
mod connections;
mod crash_recovery;
mod credential_sources;
mod db_thread;
mod delivered_credentials;
mod error;
mod escalations;
mod event_reads;
mod events;
mod exit_archive;
mod fanout_exemption;
mod first_run;
mod gateway_tokens;
mod home_job;
mod home_lock;
mod lineage;
mod lockout;
mod mainline;
pub mod mask;
mod mcp_calls;
mod memory;
mod merge_gate_state;
mod merge_reconcile_wedges;
mod meta;
mod meta_blob;
mod migrate;
mod pending_gate_ops;
mod platform_config;
mod presets;
mod profile_customization;
mod profiles;
mod project_config_safe;
mod project_guard;
mod project_links;
mod project_write;
mod projects;
mod question_answer;
mod question_attachments;
mod question_cancel;
mod question_inbox;
mod question_insert;
mod question_pull;
mod questions;
mod queued_messages;
mod recycle;
mod recycle_finish;
mod recycle_guard;
mod repo;
mod reserved_home;
mod run_events;
mod run_usage;
mod runs;
mod schedules;
mod sealed;
mod seed;
mod session_archive;
mod session_cwds;
mod session_exit;
mod session_lifecycle;
mod session_limits;
mod session_lists;
mod session_nudge;
mod session_parked;
mod session_usage;
mod session_write;
mod sessions;
mod stale_generation;
mod task_edges;
mod task_write;
mod tasks;
#[cfg(test)]
mod testing;
mod time;
mod usage_samples;
mod wakes;
mod watermark_finalize_skip;
mod worktree_wedges;

pub use agent_writes::{AgentDelete, AgentUpdated, ConnectionGranted, DeletedAgent, Facts, ProfileUpdatePlan, UpdatePlan};
pub use agents::{AgentDeleted, AgentPatch, ConnectionAdded};
pub use api_keys::{ApiKeyPatch, KeyWrite, NewApiKey};
pub use backup::{auto_backup_dir, snapshot_filename, take_backup_for_home, take_backup_guarded, take_pre_purge_backup};
pub use backup_watcher::{BackupWatcher, InFlight, Ticker, WatcherConfig};
pub use board_layout::project_task_ids;
pub use capability_defs::NewCapabilityDef;
pub use commondir::{literal_repo_path_key, BackfilledPin, CommondirPin, PinHolder, Repin, RepinRefusal, Walks};
pub use companion_bindings::{BindingWrite, NewBinding};
pub use companion_config::NewCompanionConfig;
pub use companion_grants::NewGrant;
pub use companion_messages::NewCompanionMessage;
pub use companion_pairing::{NewPairingCode, PairingCodeRow, RedeemInput, Redeemed};
pub use companion_voice::NewVoicePref;
pub use config_history::{ConfigHistoryEntry, HISTORY_LIMIT};
pub use config_read::{Before, ConfigRead, ConfigReplace};
pub use connections::{CodexUsersOf, ConnectionEditPlan, ConnectionPatch, CreateOutcome, EditReads, NameOwner, NewConnection};
pub use crash_recovery::{open_episode, CrashFiling, CrashRead, ExitFiled, CRASH_TRIGGERS};
pub use credential_sources::CredentialSourceRow;
#[cfg(feature = "test-hooks")]
pub use db_thread::ExclusiveHold;
pub use db_thread::Store;
pub use db_thread::DB_FILE;
pub use delivered_credentials::{DeliveredCredentialSummary, Revoked};
pub use error::{
    boot_guard_of, no_opened_check, opened_check_of, BootGuard, ClosePermit, GuardRefused, HomeAssert, HomeClaim, OpenedCheck, StoreError,
};
pub use escalations::{TriageLink, TriagedEscalation};
pub use event_reads::{presence_key, seq_map_key, WorkerEventPresence};
pub use events::EventInput;
pub use fanout_exemption::FanoutExemption;
pub use first_run::{FirstRunGate, FIRST_RUN_KEY};
pub use home_job::{run_in_home, HomeJobError};
pub use home_lock::{opened_a_link, HomeLock, NO_FOLLOW_FLAG};
pub use lineage::{
    latest_fleet_event, latest_matching_unresolved_settle_event, open_alert_with_reason, open_successor_died_alert,
    open_unresolved_fleet_alert, replacement_of,
};
pub use lockout::LockoutPolicy;
pub use loom_sqlite_handle::OpenedDb;
pub use mainline::{project_has_repo_key, LedgerRow, OwnedLandedCommit, Watermark};
pub use mcp_calls::NewMcpCall;
pub use memory::{ControlCharRejection, MemoryInput, MemoryWrite};
pub use merge_gate_state::clear_owed_on_cadence_change;
pub use merge_reconcile_wedges::{MergeReconcileWedge, ReconcileContext};
pub use pending_gate_ops::{OpLookup, OpScope, PendingGateOpRow, Verdict};
pub use presets::{Adopt, Dismiss, PresetPatch, Suggested};
pub use profile_customization::{ProfileAdopt, ProfileView, Written};
pub use profiles::{profile_reach_event, ProfilePatch};
pub use project_config_safe::SafeRefusal;
pub use project_guard::{Acted, Confirm, Guard, ProjectAction, Refusal};
pub use project_write::{PinWrite, ProjectEdit, ProjectEdited, ProjectPatch};
pub use projects::get as project_in_tx;
pub use question_answer::{Amend, Answer, AnswerCredential, AnsweredVia, CancelledBy, Provision, Transition};
pub use question_attachments::{ImageDimensions, StoredAttachment};
pub use question_cancel::QuestionCancel;
pub use question_inbox::{AuditFilter, QuestionAudit, QuestionInboxItem};
pub use question_insert::{Filing, NewQuestion, NoticeCap};
pub use question_pull::BoundedPull;
pub use questions::QuestionRow;
pub use queued_messages::{HeldNudge, NewNudge, Remint, Reminted, Resolution};
pub use recycle::{HaltedReparent, PendingLineage};
pub use recycle_finish::{finished_for, Unfinished};
pub use recycle_guard::{
    banner_on_record, recovered_for, resolved_for, Blocked, Claim, RECOVERED as RECOVERED_KIND, RESOLVED as RESOLVED_KIND,
    RETIRED as RETIRED_KIND,
};
pub use reserved_home::{HomePage, SetupFacts};
pub use run_events::RUN_EVENTS_DEFAULT_LIMIT;
pub use runs::{RunClaim, RunFailure, RunInsertError, RunTeardown};
pub use rusqlite::Transaction;
pub use schedules::{SchedulePatch, ScheduleRow};
pub use seed::{LeadUpgrade, RetireOperatorResult, SeedReport};
pub use session_archive::ArchivedPage;
pub use session_cwds::SpawnWorldRows;
pub use session_exit::SpawnFailureWrite;
pub use session_lifecycle::{CutBaseRestamp, EngineIdCapture, LifecycleWrite, Retirement, RetirementEvent, SessionDeleted};
pub use session_limits::LoopBreakerState;
pub use session_nudge::{ContextNudgeState, IdleNudgeState, PendingOwnerMessage};
pub use session_write::{CapabilitySurface, ContextCounters, Lineage};
pub use stale_generation::{ContentCheck, StaleContext, StaleGenerationUnresolved, StaleKind, WatermarkCheck};
pub use tasks::TaskContext;
pub use time::{iso_from_millis, iso_now, millis_from_iso};
pub use usage_samples::{TokenTotals, UsageActivity, UsageWindow};
pub use wakes::WakeRow;
pub use watermark_finalize_skip::{PendingSkip, SkipCause, WatermarkFinalizeSkip};
pub use worktree_wedges::WedgedWorktree;

impl Store {
    pub async fn list_sessions(&self) -> Result<Vec<loom_contract::session::SessionListItem>, StoreError> {
        self.call(sessions::list_all).await
    }

    /// The fleet feed's read: every id in ONE job, each with its own result (see `sessions::items_by_ids`). An `Err` here is the whole job failing.
    pub async fn session_list_items(
        &self,
        ids: Vec<String>,
    ) -> Result<Vec<(String, Result<Option<loom_contract::session::SessionListItem>, StoreError>)>, StoreError> {
        self.call(move |conn| Ok(sessions::items_by_ids(conn, ids))).await
    }

    /// The project and role (`None` for a plain session) of a session; `None` for an unknown session or one that mounts no task tools.
    pub async fn session_identity(&self, session_id: String) -> Result<Option<(String, Option<String>)>, StoreError> {
        self.call(move |conn| sessions::identity_of(conn, &session_id)).await
    }

    /// The whole task graph of a project and its resolved columns, in one snapshot; `None` for an unknown project.
    /// Whether `reference` names a card on another project's board.
    pub async fn task_on_other_project(&self, project_id: String, reference: String) -> Result<bool, StoreError> {
        self.call(move |conn| tasks::exists_elsewhere(conn, &project_id, &reference)).await
    }

    pub async fn task_context(&self, project_id: String) -> Result<Option<TaskContext>, StoreError> {
        self.call(move |conn| tasks::context(conn, &project_id)).await
    }
}
