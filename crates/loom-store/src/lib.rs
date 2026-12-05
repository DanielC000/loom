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

mod agents;
mod api_keys;
mod backup;
mod board_layout;
mod capability_defs;
mod cascade;
mod commondir;
mod config_history;
mod config_read;
mod connections;
mod db_thread;
mod error;
mod escalations;
mod event_reads;
mod events;
mod gateway_tokens;
mod home_lock;
mod mainline;
pub mod mask;
mod mcp_calls;
mod memory;
mod merge_gate_state;
mod meta;
mod migrate;
mod platform_config;
mod profiles;
mod project_config_safe;
mod project_guard;
mod project_links;
mod project_write;
mod projects;
mod queued_messages;
mod recycle;
mod repo;
mod session_archive;
mod session_lifecycle;
mod session_limits;
mod session_lists;
mod session_nudge;
mod session_write;
mod sessions;
mod tasks;
#[cfg(test)]
mod testing;
mod time;

pub use agents::{AgentDeleted, AgentPatch, ConnectionAdded};
pub use api_keys::{ApiKeyPatch, KeyWrite, NewApiKey};
pub use backup::{snapshot_filename, take_backup, take_pre_purge_backup};
pub use board_layout::project_task_ids;
pub use capability_defs::NewCapabilityDef;
pub use commondir::{literal_repo_path_key, BackfilledPin, CommondirPin, PinHolder, Repin, RepinRefusal, Walks};
pub use config_history::{ConfigHistoryEntry, HISTORY_LIMIT};
pub use config_read::{Before, ConfigRead, ConfigReplace};
pub use connections::{ConnectionPatch, NewConnection};
pub use db_thread::Store;
pub use db_thread::DB_FILE;
pub use error::StoreError;
pub use escalations::{TriageLink, TriagedEscalation};
pub use event_reads::{presence_key, seq_map_key, WorkerEventPresence};
pub use events::EventInput;
pub use mainline::{project_has_repo_key, LedgerRow, OwnedLandedCommit, Watermark};
pub use mcp_calls::NewMcpCall;
pub use memory::{ControlCharRejection, MemoryInput, MemoryWrite};
pub use merge_gate_state::clear_owed_on_cadence_change;
pub use profiles::ProfilePatch;
pub use project_config_safe::SafeRefusal;
pub use project_guard::{Acted, Confirm, Guard, ProjectAction, Refusal};
pub use project_write::{PinWrite, ProjectPatch};
pub use projects::get as project_in_tx;
pub use queued_messages::Resolution;
pub use recycle::{HaltedReparent, PendingLineage};
pub use rusqlite::Transaction;
pub use session_archive::ArchivedPage;
pub use session_lifecycle::{CutBaseRestamp, LifecycleWrite, Retirement, RetirementEvent, SessionDeleted};
pub use session_limits::LoopBreakerState;
pub use session_nudge::{ContextNudgeState, IdleNudgeState, PendingOwnerMessage};
pub use session_write::{CapabilitySurface, ContextCounters, Lineage};
pub use tasks::TaskContext;
pub use time::iso_now;

impl Store {
    pub async fn list_sessions(&self) -> Result<Vec<loom_contract::session::SessionListItem>, StoreError> {
        self.call(sessions::list_all).await
    }

    /// The project a session belongs to; `None` for an unknown session or one that mounts no task tools.
    pub async fn session_project(&self, session_id: String) -> Result<Option<String>, StoreError> {
        self.call(move |conn| sessions::project_of(conn, &session_id)).await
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
