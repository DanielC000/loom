//! The additive migrations: add the columns a table gained after its first shape, then the indexes that need them.
//! An index over an added column lives here, never in `schema.sql`, which runs first on every boot.

use rusqlite::{Connection, OptionalExtension};

use super::columns as cols;
use super::{add_missing_columns, column_names};
use crate::StoreError;

const RUNS_IDEMPOTENCY_INDEX: &str = "CREATE UNIQUE INDEX idx_runs_idempotency ON runs(key_id, idempotency_key) WHERE idempotency_key IS NOT NULL AND status NOT IN ('failed','timed_out','cancelled')";

pub(super) fn sessions(conn: &Connection) -> Result<(), StoreError> {
    add_missing_columns(conn, "sessions", cols::SESSIONS)?;
    conn.execute_batch("CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id)")?;
    Ok(())
}

pub(super) fn projects(conn: &Connection) -> Result<(), StoreError> {
    let vault_only_missing = !column_names(conn, "projects")?.contains("vault_only");
    let tx = conn.unchecked_transaction()?;
    add_missing_columns(&tx, "projects", cols::PROJECTS)?;
    if vault_only_missing {
        let marked = tx.execute("UPDATE projects SET vault_only = 1 WHERE repo_path = vault_path AND vault_path != ''", [])?;
        if marked > 0 {
            tracing::info!(marked, "vault_only backfill: marked legacy projects vault-only");
        }
    }
    tx.commit()?;
    Ok(())
}

pub(super) fn agents(conn: &Connection) -> Result<(), StoreError> {
    add_missing_columns(conn, "agents", cols::AGENTS)
}

pub(super) fn profiles(conn: &Connection) -> Result<(), StoreError> {
    add_missing_columns(conn, "profiles", cols::PROFILES)
}

pub(super) fn tasks(conn: &Connection) -> Result<(), StoreError> {
    let held_by_missing = !column_names(conn, "tasks")?.contains("held_by");
    let tx = conn.unchecked_transaction()?;
    add_missing_columns(&tx, "tasks", cols::TASKS)?;
    if held_by_missing {
        tx.execute("UPDATE tasks SET held_by = 'human' WHERE held = 1", [])?;
    }
    tx.execute_batch("CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id)")?;
    tx.commit()?;
    super::backfill::deferral_edges(conn)
}

pub(super) fn mainline_landed_commits(conn: &Connection) -> Result<(), StoreError> {
    add_missing_columns(conn, "mainline_landed_commits", &[("worker_landed_tip", "TEXT"), ("worker_branch", "TEXT")])?;
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_mainline_landed_commits_worker_branch ON mainline_landed_commits(project_id, repo_key, worker_branch, worker_landed_tip)",
    )?;
    Ok(())
}

pub(super) fn usage_samples(conn: &Connection) -> Result<(), StoreError> {
    add_missing_columns(conn, "session_usage_samples", &[("task_id", "TEXT")])?;
    conn.execute_batch("CREATE INDEX IF NOT EXISTS idx_usage_samples_task ON session_usage_samples(task_id)")?;
    Ok(())
}

pub(super) fn schedules(conn: &Connection) -> Result<(), StoreError> {
    add_missing_columns(conn, "schedules", cols::SCHEDULES)
}

pub(super) fn runs(conn: &Connection) -> Result<(), StoreError> {
    add_missing_columns(conn, "runs", cols::RUNS)?;
    let existing: Option<String> =
        conn.query_row("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_runs_idempotency'", [], |r| r.get(0)).optional()?;
    if existing.as_deref() != Some(RUNS_IDEMPOTENCY_INDEX) {
        conn.execute_batch(&format!("DROP INDEX IF EXISTS idx_runs_idempotency; {RUNS_IDEMPOTENCY_INDEX}"))?;
    }
    Ok(())
}

pub(super) fn companion_config(conn: &Connection) -> Result<(), StoreError> {
    let bindings_seeded_added = !column_names(conn, "companion_config")?.contains("bindings_seeded");
    let tx = conn.unchecked_transaction()?;
    add_missing_columns(&tx, "companion_config", cols::COMPANION_CONFIG)?;
    if bindings_seeded_added {
        super::backfill::narrow_bindings_seeded_for_refused_rows(&tx)?;
    }
    tx.commit()?;
    Ok(())
}

pub(super) fn companion_binding_flags(conn: &Connection) -> Result<(), StoreError> {
    add_missing_columns(conn, "companion_bindings", cols::COMPANION_BINDINGS)
}

pub(super) fn wakes(conn: &Connection) -> Result<(), StoreError> {
    add_missing_columns(conn, "wakes", cols::WAKES)
}

pub(super) fn pending_gate_ops(conn: &Connection) -> Result<(), StoreError> {
    add_missing_columns(conn, "pending_gate_ops", cols::PENDING_GATE_OPS)
}

pub(super) fn companion_messages(conn: &Connection) -> Result<(), StoreError> {
    add_missing_columns(conn, "companion_messages", cols::COMPANION_MESSAGES)?;
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_companion_messages_conversation ON companion_messages(session_id, conversation_seq)",
    )?;
    Ok(())
}

/// Backfills `seq` from the rowid, then raises the AUTOINCREMENT counter to at least the backfilled maximum so the
/// first post-migration `nextEventSeq` is strictly greater than every existing row.
pub(super) fn orchestration_events(conn: &Connection) -> Result<(), StoreError> {
    add_missing_columns(conn, "orchestration_events", &[("seq", "INTEGER")])?;
    conn.execute("UPDATE orchestration_events SET seq = rowid WHERE seq IS NULL", [])?;
    let max_seq: i64 = conn.query_row("SELECT COALESCE(MAX(seq), 0) FROM orchestration_events", [], |r| r.get(0))?;
    if max_seq == 0 {
        return Ok(());
    }
    let current: Option<i64> =
        conn.query_row("SELECT seq FROM sqlite_sequence WHERE name = 'orchestration_event_seq'", [], |r| r.get(0)).optional()?;
    if current.is_some_and(|c| c >= max_seq) {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    tx.execute("INSERT INTO orchestration_event_seq DEFAULT VALUES", [])?;
    tx.execute("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'orchestration_event_seq'", [max_seq])?;
    tx.execute("DELETE FROM orchestration_event_seq", [])?;
    tx.commit()?;
    Ok(())
}

pub(super) fn questions(conn: &Connection) -> Result<(), StoreError> {
    let dismissed_at_missing = !column_names(conn, "questions")?.contains("dismissed_at");
    let tx = conn.unchecked_transaction()?;
    add_missing_columns(&tx, "questions", cols::QUESTIONS)?;
    if dismissed_at_missing {
        tx.execute("UPDATE questions SET dismissed_at = read_at WHERE state = 'notice' AND read_at IS NOT NULL", [])?;
    }
    tx.commit()?;
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_questions_task ON questions(task_id);
         CREATE INDEX IF NOT EXISTS idx_questions_pending_unescalated ON questions(created_at) WHERE state = 'pending' AND escalated_at IS NULL;",
    )?;
    Ok(())
}

pub(super) fn delivered_credentials_columns(conn: &Connection) -> Result<(), StoreError> {
    add_missing_columns(conn, "delivered_credentials", cols::DELIVERED_CREDENTIALS)
}

pub(super) fn connections(conn: &Connection) -> Result<(), StoreError> {
    add_missing_columns(conn, "connections", cols::CONNECTIONS)
}

pub(super) fn capability_defs(conn: &Connection) -> Result<(), StoreError> {
    add_missing_columns(conn, "capability_defs", &[("pass_env_json", "TEXT NOT NULL DEFAULT '[]'")])
}

pub(super) fn project_memory(conn: &Connection) -> Result<(), StoreError> {
    add_missing_columns(conn, "project_memory", cols::PROJECT_MEMORY)
}

pub(super) fn mcp_call_log(conn: &Connection) -> Result<(), StoreError> {
    add_missing_columns(conn, "mcp_call_log", &[("attribution", "TEXT"), ("agent_id", "TEXT"), ("agent_type", "TEXT")])
}
