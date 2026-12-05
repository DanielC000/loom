//! Data backfills. A one-shot marker is checked first and stamped last in the same transaction as the copy, so a
//! crash re-runs the whole step and a completed one is never repeated.

use std::collections::HashSet;

use rusqlite::{params, Connection};

use super::meta;
use crate::StoreError;

pub(super) fn deferral_edges(conn: &Connection) -> Result<(), StoreError> {
    if meta::get(conn, meta::DEFERRAL_EDGES_MARKER)?.is_some() {
        return Ok(());
    }
    let (mut rows, mut edges, mut skipped) = (0u32, 0u32, 0u32);
    let tx = conn.unchecked_transaction()?;
    let cards: Vec<(String, String, String, String)> = tx
        .prepare(
            "SELECT id, project_id, deferred_until_task_id, created_at FROM tasks WHERE deferred_until_task_id IS NOT NULL AND deferred_until_task_id != ''",
        )?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
        .collect::<Result<_, _>>()?;
    for (id, project_id, raw, created_at) in cards {
        rows += 1;
        for blocker in blockers(&raw) {
            let inserted = if blocker.is_empty() || blocker == id {
                0
            } else {
                tx.execute(
                    "INSERT OR IGNORE INTO task_relations (id, project_id, from_task_id, to_task_id, type, declared, gates_deferral, released, created_at) VALUES (?, ?, ?, ?, 'blocks', 0, 1, 0, ?)",
                    params![super::new_id(), project_id, blocker, id, created_at],
                )?
            };
            if inserted > 0 {
                edges += 1;
            } else {
                skipped += 1;
            }
        }
    }
    let at = meta::now_iso(&tx)?;
    meta::set(&tx, meta::DEFERRAL_EDGES_MARKER, &at)?;
    tx.commit()?;
    if rows > 0 {
        tracing::info!(rows, edges, skipped, "deferral-edge backfill");
    }
    Ok(())
}

/// The ids a stored `deferred_until_task_id` names: a bare id, or a JSON array of ids. Anything starting with `[`
/// that is not an array of strings is read as a bare id, never an error.
fn blockers(raw: &str) -> Vec<String> {
    if raw.starts_with('[') {
        if let Ok(ids) = serde_json::from_str::<Vec<String>>(raw) {
            return ids;
        }
    }
    vec![raw.to_owned()]
}

pub(super) fn card_policy_matches_v2(conn: &Connection) -> Result<(), StoreError> {
    copy_legacy_policy_rows(
        conn,
        meta::CARD_POLICY_MATCHES_V2_MARKER,
        "INSERT OR IGNORE INTO card_policy_matches_v2 (task_id, project_id, policy_id, recorded_at)
         SELECT m.task_id, t.project_id, m.policy_id, m.recorded_at FROM card_policy_matches m JOIN tasks t ON t.id = m.task_id",
    )
}

pub(super) fn card_policy_waivers_v2(conn: &Connection) -> Result<(), StoreError> {
    copy_legacy_policy_rows(
        conn,
        meta::CARD_POLICY_WAIVERS_V2_MARKER,
        "INSERT OR IGNORE INTO card_policy_waivers_v2 (task_id, project_id, policy_id, requirement_kind, reason, waived_by, created_at)
         SELECT w.task_id, t.project_id, w.policy_id, w.requirement_kind, w.reason, w.waived_by, w.created_at FROM card_policy_waivers w JOIN tasks t ON t.id = w.task_id",
    )
}

fn copy_legacy_policy_rows(conn: &Connection, marker: &str, copy_sql: &str) -> Result<(), StoreError> {
    if meta::get(conn, marker)?.is_some() {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    tx.execute(copy_sql, [])?;
    let at = meta::now_iso(&tx)?;
    meta::set(&tx, marker, &at)?;
    tx.commit()?;
    Ok(())
}

/// Opens one conversation-1 row, started at the session's earliest message, for every session that has messages and
/// no conversation row yet.
pub(super) fn companion_conversations(conn: &Connection) -> Result<(), StoreError> {
    let missing: Vec<(String, String)> = conn
        .prepare(
            "SELECT m.session_id, MIN(m.created_at) FROM companion_messages m
             LEFT JOIN companion_conversations c ON c.session_id = m.session_id
             WHERE c.session_id IS NULL GROUP BY m.session_id",
        )?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_, _>>()?;
    for (session_id, started_at) in missing {
        conn.execute(
            "INSERT INTO companion_conversations (session_id, seq, started_at, ended_at) VALUES (?, 1, ?, NULL)",
            params![session_id, started_at],
        )?;
    }
    Ok(())
}

/// Moves the pre-multi-companion global home key onto the one companion it can safely be attributed to; with zero
/// or several companions it is dropped, never guessed.
pub(super) fn companion_home_to_per_session(conn: &Connection) -> Result<(), StoreError> {
    let Some(raw) = meta::get(conn, meta::COMPANION_HOME_KEY_LEGACY)?.filter(|r| !r.is_empty()) else {
        return Ok(());
    };
    let sessions: Vec<String> =
        conn.prepare("SELECT session_id FROM companion_config")?.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?;
    if let [only] = sessions.as_slice() {
        let home = serde_json::from_str::<serde_json::Value>(&raw).ok();
        let channel = home.as_ref().and_then(|v| v.get("channel")).and_then(|v| v.as_str());
        let chat_id = home.as_ref().and_then(|v| v.get("chatId")).and_then(|v| v.as_str());
        if let (Some(channel), Some(chat_id)) = (channel, chat_id) {
            let value = serde_json::json!({ "channel": channel, "chatId": chat_id }).to_string();
            meta::set(conn, &format!("{}{only}", meta::COMPANION_HOME_KEY_PREFIX), &value)?;
        }
    }
    meta::delete(conn, meta::COMPANION_HOME_KEY_LEGACY)
}

/// A row whose Telegram chat id the binding write would have refused was never genuinely seeded, so the blanket
/// `bindings_seeded = 1` backfill is narrowed back to 0 for it, unless the session already holds a binding.
pub(super) fn narrow_bindings_seeded_for_refused_rows(conn: &Connection) -> Result<(), StoreError> {
    let candidates: Vec<(String, String, String)> = conn
        .prepare("SELECT session_id, channel, allowed_chat_id FROM companion_config WHERE bindings_seeded = 1 AND chat_scope = 'dm'")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<_, _>>()?;
    for (session_id, channel, chat_id) in candidates {
        if !is_non_numeric_telegram_chat_id(&channel, &chat_id) {
            continue;
        }
        let bound =
            conn.query_row("SELECT EXISTS(SELECT 1 FROM companion_bindings WHERE session_id = ?)", [&session_id], |r| r.get::<_, bool>(0))?;
        if !bound {
            conn.execute("UPDATE companion_config SET bindings_seeded = 0 WHERE session_id = ?", [&session_id])?;
        }
    }
    Ok(())
}

fn is_non_numeric_telegram_chat_id(channel: &str, chat_id: &str) -> bool {
    channel == "telegram" && !js_number_is_finite(chat_id)
}

/// ECMAScript `WhiteSpace` + `LineTerminator`: Unicode `White_Space` without U+0085, plus U+FEFF.
fn is_js_whitespace(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}'
}

/// `Number.isFinite(Number(text))`: blank is 0, `0x`/`0o`/`0b` radix literals count, anything else must parse as a
/// finite decimal.
pub(super) fn js_number_is_finite(text: &str) -> bool {
    let t = text.trim_matches(is_js_whitespace);
    if t.is_empty() {
        return true;
    }
    let radix_digits = |prefix: &[&str], radix: u32| {
        prefix.iter().find_map(|p| t.strip_prefix(p)).map(|digits| !digits.is_empty() && digits.chars().all(|c| c.is_digit(radix)))
    };
    radix_digits(&["0x", "0X"], 16)
        .or_else(|| radix_digits(&["0o", "0O"], 8))
        .or_else(|| radix_digits(&["0b", "0B"], 2))
        .unwrap_or_else(|| t.parse::<f64>().is_ok_and(f64::is_finite))
}

/// Copies every answered credential question that predates the dedicated delivery record into `delivered_credentials`,
/// so a credential already live keeps delivering after the upgrade. Idempotent by the `source_question_id` check.
pub(super) fn delivered_credentials(conn: &Connection) -> Result<(), StoreError> {
    let already: HashSet<String> = conn
        .prepare("SELECT source_question_id FROM delivered_credentials WHERE source_question_id IS NOT NULL")?
        .query_map([], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    let candidates: Vec<(String, String, String, String, Option<String>)> = conn
        .prepare(
            "SELECT id, project_id, credential_env_var, secret_blob, answered_at FROM questions
             WHERE type = 'credential' AND state IN ('answered', 'consumed')
               AND credential_env_var IS NOT NULL AND credential_env_var != ''
               AND secret_blob IS NOT NULL AND provision_target IS NULL AND cancelled_at IS NULL",
        )?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .filter(|c| !already.contains(&c.0))
        .collect();
    if candidates.is_empty() {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    for (id, project_id, env_var, blob, answered_at) in candidates {
        let delivered_at = match answered_at {
            Some(at) => at,
            None => meta::now_iso(&tx)?,
        };
        tx.execute(
            "INSERT INTO delivered_credentials (id, project_id, credential_env_var, secret_blob, source_question_id, delivered_at) VALUES (?, ?, ?, ?, ?, ?)",
            params![super::new_id(), project_id, env_var, blob, id, delivered_at],
        )?;
    }
    tx.commit()?;
    Ok(())
}
