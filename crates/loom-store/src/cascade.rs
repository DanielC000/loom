//! The rows that go with a session when it, or the agent that owns it, is deleted.
//!
//! TS: `cascadeSessionForeignKeyChildren` (db.ts 8004) and `DURABLE_AUDIT_EVENT_KINDS` (db.ts 2046). The helper is its
//! own module because the sessions write path reuses it for a single session delete.
//!
//! Every table that references a session is named in `DELETED` or `NULLED`, and the completeness test fails when the
//! schema gains a session-keyed column that is in neither (nor in the test's reasoned list of ones handled elsewhere).

use rusqlite::Connection;

use crate::{meta, StoreError};

/// The key prefix of a session's board-read snapshots in `app_meta`.
const BOARD_READ_PREFIX: &str = "board_read:";

/// `(table, session column)`: the whole row goes. Companion and call-log tables carry no foreign key but a deleted
/// session id must never keep a binding, pairing code or call row.
pub(crate) const DELETED: &[(&str, &str)] = &[
    ("wakes", "session_id"),
    ("companion_reminders", "session_id"),
    ("companion_capability_grants", "session_id"),
    ("companion_messages", "session_id"),
    ("companion_conversations", "session_id"),
    ("questions", "session_id"),
    ("mcp_call_log", "session_id"),
    ("companion_bindings", "session_id"),
    ("companion_allowed_senders", "session_id"),
    ("companion_config", "session_id"),
    ("companion_voice_prefs", "session_id"),
    ("companion_pairing_codes", "session_id"),
];

/// `(table, session column)`: the row outlives the session and loses only its target.
pub(crate) const NULLED: &[(&str, &str)] =
    &[("poll_jobs", "session_id"), ("event_triggers", "target_session_id"), ("webhook_endpoints", "target_session_id")];

/// Orchestration event kinds that outlive the session and the agent they name (decision 9f7f2b50: a security,
/// escalation, gate or incident record must not vanish with its subject). `deleteProject` still purges all of them.
pub(crate) const DURABLE_AUDIT_EVENT_KINDS: &[&str] = &[
    "credential_revoked",
    "credential_undeliverable",
    "manager_manage",
    "deploy",
    "worker_gate",
    "discovery_block_injection",
    "engine_session_rotated",
    "codex_auto_commit",
    "restart_orphaned_ops",
    "mainline_moved_outside_loom",
    "vault_autocommit_refused_code_repo",
    "vault_index_lock_stale",
    "vault_index_lock_cleared",
    "agent_profile_rebind",
    "grants_repinned",
    "orphaned_workers_adopted",
    "ssh_command_run",
    "ssh_host_key_repinned",
    "platform_escalate",
    "escalation_triaged",
    "audit_finding",
    "workspace_audit_suggestion",
    "cross_project_message",
    "assistant_relay_message",
    "session_message",
    "session_steer_dropped",
    "build_gate",
    "build_gate_retry_attempt",
    "build_gate_retry",
    "build_gate_single_file_retry",
    "build_gate_single_file_retry_attempt",
    "merge_request",
    "merge_done",
    "merge_rejected",
    "merge_cancelled",
    "merge_landing_started",
    "merge_landing_aborted",
    "batch_merge_forfeited",
    "batch_merge_branch_diverted",
    "batch_merge_head_moved",
    "batch_merge_ff_unverified",
    "batch_merge_dropped",
    "batch_merge_branch_retained",
    "merge_branch_retained",
    "kill_switch",
    "session_died",
    "session_recovery_abandoned",
    "worker_report_undelivered",
    "worker_exited_without_report",
    "manager_exited_with_live_workers",
    "fleet_resume_failed",
    "manager_crash_resume_failed",
    "parked_manager_workers_unresumed",
    "crash_recovery_nul_filled",
    "fleet_resume_entry_failed",
    "setup_resume_superseded",
    "rate_limit_bailed",
    "usage_latch_cleared",
    "session_message_gave_up",
    "manager_kickoff_dropped",
    "manager_kickoff_dropped_resolved",
    "paste_length_loss",
    "paste_tripwire_give_up",
    "prompt_mismatch_unresolved",
    "repeated_tool_call",
    "codex_submit_unconfirmed",
    "codex_boot_stuck",
    "claude_boot_dialog_stuck",
    "claude_boot_dialog_resolved",
    "codex_unsupported_capability",
    "harness_default_skipped",
    "harness_role_forced_claude",
    "codex_isolation_gap_disclosed",
    "companion_zero_reply_detected",
    "code_graph_memory_recycled",
    "code_graph_memory_recycle_suspended",
    "question_asked",
    "question_amended",
    "request_escalated",
    "task_held_cleared",
];

/// Removes a session's board-read snapshots, at every removal point including the soft archive (decision 15bdb031).
/// Idempotent; returns the count removed.
pub(crate) fn purge_board_reads(conn: &Connection, session_id: &str) -> Result<usize, StoreError> {
    meta::delete_prefix(conn, &format!("{BOARD_READ_PREFIX}{session_id}:"))
}

/// Deletes or detaches every child of `session_id`. The order of the statements is unobservable inside the caller's one
/// transaction (TS runs them in a different order). True when a decision-inbox question was
/// deleted, so the caller can tell the inbox to refresh (TS calls `notifyQuestionsChanged` here). Run inside the
/// caller's transaction; the session row itself is the caller's to delete.
pub(crate) fn session_cascade(conn: &Connection, session_id: &str) -> Result<bool, StoreError> {
    let mut questions_deleted = false;
    for (table, column) in DELETED {
        let changed = conn.execute(&format!("DELETE FROM {table} WHERE {column} = ?"), [session_id])?;
        questions_deleted |= *table == "questions" && changed > 0;
    }
    for (table, column) in NULLED {
        conn.execute(&format!("UPDATE {table} SET {column} = NULL WHERE {column} = ?"), [session_id])?;
    }
    purge_board_reads(conn, session_id)?;
    Ok(questions_deleted)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;
    use crate::repo::query_all;
    use crate::testing::{count, insert_agent_row, insert_project, insert_row, insert_session_row, mem};

    /// The completeness test sees only columns that are FOREIGN KEYS to `sessions` or are NAMED `session_id` or
    /// `*_session_id`: a session id stored under any other column name (`owner_id`, a JSON blob, an `app_meta` key other
    /// than `board_read:`) is invisible to it.
    ///
    /// Session-keyed columns the cascade deliberately does not touch, each with the reason. A column in none of this,
    /// `DELETED` and `NULLED` fails the completeness test: someone added a session-keyed table and must decide.
    const HANDLED_ELSEWHERE: &[(&str, &str, &str)] = &[
        ("orchestration_events", "manager_session_id", "agent_delete and the session purge delete them, minus the durable kinds"),
        ("orchestration_events", "worker_session_id", "same"),
        ("pending_gate_ops", "owner_session_id", "agent_delete deletes the tombstones per session"),
        ("runs", "session_id", "agent_delete deletes the agent's runs; a run is not a child of the session"),
        ("sessions", "parent_session_id", "a lineage pointer on another session row, never a child"),
        ("sessions", "engine_session_id", "the engine's own id for the session, not a reference to another row"),
        ("session_usage_samples", "session_id", "the TS cascade leaves usage history; the age prune and the project purge remove it"),
        ("questions", "filed_by_session_id", "provenance of a question another session now holds; the TS cascade leaves it"),
    ];

    fn session_columns(conn: &Connection) -> BTreeSet<(String, String)> {
        let tables: Vec<String> =
            query_all(conn, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'", [], |r| r.get(0)).unwrap();
        let mut found = BTreeSet::new();
        for table in tables {
            for col in query_all(conn, &format!("PRAGMA table_info({table})"), [], |r| r.get::<_, String>(1)).unwrap() {
                if col == "session_id" || col.ends_with("_session_id") {
                    found.insert((table.clone(), col));
                }
            }
            for (to, from) in
                query_all(conn, &format!("PRAGMA foreign_key_list({table})"), [], |r| Ok((r.get::<_, String>(2)?, r.get::<_, String>(3)?)))
                    .unwrap()
            {
                if to == "sessions" {
                    found.insert((table.clone(), from));
                }
            }
        }
        found
    }

    #[test]
    fn every_session_keyed_column_in_the_schema_is_handled_or_named_with_a_reason() {
        let conn = mem();
        let known: BTreeSet<(String, String)> = DELETED
            .iter()
            .chain(NULLED)
            .map(|(t, c)| ((*t).to_owned(), (*c).to_owned()))
            .chain(HANDLED_ELSEWHERE.iter().map(|(t, c, _)| ((*t).to_owned(), (*c).to_owned())))
            .collect();
        let unhandled: Vec<_> = session_columns(&conn).difference(&known).cloned().collect();
        assert!(unhandled.is_empty(), "session-keyed columns the cascade does not handle: {unhandled:?}");
        let stale: Vec<_> = known.difference(&session_columns(&conn)).cloned().collect();
        assert!(stale.is_empty(), "named columns that no table has: {stale:?}");
    }

    #[test]
    fn every_table_that_references_a_session_by_foreign_key_is_deleted_or_nulled_never_left_to_a_reason() {
        let conn = mem();
        let handled: BTreeSet<_> = DELETED.iter().chain(NULLED).map(|(t, c)| ((*t).to_owned(), (*c).to_owned())).collect();
        let fk_children: Vec<_> = session_columns(&conn)
            .into_iter()
            .filter(|(t, c)| {
                let fks = query_all(&conn, &format!("PRAGMA foreign_key_list({t})"), [], |r| {
                    Ok((r.get::<_, String>(2)?, r.get::<_, String>(3)?))
                })
                .unwrap();
                fks.contains(&("sessions".to_owned(), c.clone()))
            })
            .collect();
        assert!(!fk_children.is_empty());
        let missing: Vec<_> = fk_children.iter().filter(|c| !handled.contains(*c)).collect();
        assert!(missing.is_empty(), "foreign-key children of sessions the cascade skips: {missing:?}");
    }

    fn seeded() -> Connection {
        let conn = mem();
        insert_project(&conn, "p");
        insert_agent_row(&conn, "p", "a");
        insert_row(&conn, "connections", &[("id", "c"), ("auth_scheme", "api-key")]);
        for sid in ["gone", "keep"] {
            insert_session_row(&conn, "p", "a", sid);
            for (table, column) in DELETED.iter().chain(NULLED) {
                let key = format!("{table}-{sid}");
                insert_row(
                    &conn,
                    table,
                    &[
                        ("id", &key),
                        ("path", &key),
                        (column, sid),
                        ("agent_id", "a"),
                        ("project_id", "p"),
                        ("connection_id", "c"),
                        ("channel", sid),
                        ("sender_id", sid),
                        ("code", sid),
                    ],
                );
            }
            meta_set(&conn, &format!("board_read:{sid}:t1"));
        }
        meta_set(&conn, "board_read:gone-not:t1");
        conn
    }

    fn meta_set(conn: &Connection, key: &str) {
        meta::set(conn, key, "v").unwrap();
    }

    #[test]
    fn the_cascade_removes_or_detaches_every_child_of_one_session_and_touches_no_other() {
        let conn = seeded();
        let before: Vec<i64> = DELETED.iter().map(|(t, _)| count(&conn, &format!("SELECT COUNT(*) FROM {t}"))).collect();
        assert!(before.iter().all(|n| *n == 2), "fixture seeded two rows per table: {before:?}");

        assert!(session_cascade(&conn, "gone").unwrap(), "a question went");

        for (table, column) in DELETED {
            assert_eq!(count(&conn, &format!("SELECT COUNT(*) FROM {table} WHERE {column} = 'gone'")), 0, "{table}");
            assert_eq!(
                count(&conn, &format!("SELECT COUNT(*) FROM {table} WHERE {column} = 'keep'")),
                1,
                "{table} lost another session's row"
            );
        }
        for (table, column) in NULLED {
            assert_eq!(count(&conn, &format!("SELECT COUNT(*) FROM {table} WHERE {column} = 'gone'")), 0, "{table}");
            assert_eq!(
                count(&conn, &format!("SELECT COUNT(*) FROM {table} WHERE id = '{table}-gone'")),
                1,
                "{table} row must survive, detached"
            );
            assert_eq!(count(&conn, &format!("SELECT COUNT(*) FROM {table} WHERE {column} = 'keep'")), 1, "{table}");
        }
        let board: Vec<String> = meta::list_by_prefix(&conn, "board_read:").unwrap().into_iter().map(|(k, _)| k).collect();
        assert_eq!(board.len(), 2);
        assert!(board.contains(&"board_read:keep:t1".to_owned()) && board.contains(&"board_read:gone-not:t1".to_owned()));
    }

    /// The 80 kinds of `DURABLE_AUDIT_EVENT_KINDS` in db.ts 2046, in the reference order. A change to the list must change
    /// this copy in the same commit, which is the review point.
    const REFERENCE_DURABLE_KINDS: &str = "\
        credential_revoked,credential_undeliverable,manager_manage,deploy,worker_gate,discovery_block_injection,\
        engine_session_rotated,codex_auto_commit,restart_orphaned_ops,mainline_moved_outside_loom,\
        vault_autocommit_refused_code_repo,vault_index_lock_stale,vault_index_lock_cleared,agent_profile_rebind,\
        grants_repinned,orphaned_workers_adopted,ssh_command_run,ssh_host_key_repinned,platform_escalate,\
        escalation_triaged,audit_finding,workspace_audit_suggestion,cross_project_message,\
        assistant_relay_message,session_message,session_steer_dropped,build_gate,build_gate_retry_attempt,\
        build_gate_retry,build_gate_single_file_retry,build_gate_single_file_retry_attempt,merge_request,\
        merge_done,merge_rejected,merge_cancelled,merge_landing_started,merge_landing_aborted,\
        batch_merge_forfeited,batch_merge_branch_diverted,batch_merge_head_moved,batch_merge_ff_unverified,\
        batch_merge_dropped,batch_merge_branch_retained,merge_branch_retained,kill_switch,session_died,\
        session_recovery_abandoned,worker_report_undelivered,worker_exited_without_report,\
        manager_exited_with_live_workers,fleet_resume_failed,manager_crash_resume_failed,\
        parked_manager_workers_unresumed,crash_recovery_nul_filled,fleet_resume_entry_failed,\
        setup_resume_superseded,rate_limit_bailed,usage_latch_cleared,session_message_gave_up,\
        manager_kickoff_dropped,manager_kickoff_dropped_resolved,paste_length_loss,paste_tripwire_give_up,\
        prompt_mismatch_unresolved,repeated_tool_call,codex_submit_unconfirmed,codex_boot_stuck,\
        claude_boot_dialog_stuck,claude_boot_dialog_resolved,codex_unsupported_capability,\
        harness_default_skipped,harness_role_forced_claude,codex_isolation_gap_disclosed,\
        companion_zero_reply_detected,code_graph_memory_recycled,code_graph_memory_recycle_suspended,\
        question_asked,question_amended,request_escalated,task_held_cleared";

    #[test]
    fn the_durable_kinds_equal_the_reference_list_in_order() {
        let reference: Vec<&str> = REFERENCE_DURABLE_KINDS.split(',').collect();
        assert_eq!(reference.len(), 80);
        assert_eq!(DURABLE_AUDIT_EVENT_KINDS, reference.as_slice());
    }

    #[test]
    fn a_cascade_that_deletes_no_question_says_so() {
        let conn = mem();
        insert_project(&conn, "p");
        insert_agent_row(&conn, "p", "a");
        insert_session_row(&conn, "p", "a", "s");
        assert!(!session_cascade(&conn, "s").unwrap());
    }
}
