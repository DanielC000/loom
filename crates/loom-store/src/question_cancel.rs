//! Cancelling a pending Request on an agent's behalf. TS: `cancelQuestionForAgent` (mcp/questionTool.ts:659) over `Db.cancelQuestion` (db.ts:11725), and the
//! `listQuestionsForSession` read the boot's stale-escalation cancel filters (service.ts:18557).
//! @decision sha:b89531d1 — one write, and its refusal names the row's real state, so a race reads "already answered", never an opaque failure.
//! Not here: the questions-changed signal (`notifyQuestionsChanged`), which has no listener yet.

use loom_contract::number::js_trim;
use rusqlite::{params, Connection, OptionalExtension};

use crate::question_answer::{self, CancelledBy, Transition};
use crate::{Store, StoreError};

const ANSWERED_REFUSAL: &str =
    "cannot cancel — this request was just answered; call question_pull to get the answer instead of discarding it";

/// The answer of the agent-scoped cancel: the error texts are the reference's, byte for byte.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QuestionCancel {
    Cancelled,
    Refused(String),
}

fn agent_of(conn: &Connection, session_id: &str) -> Result<Option<String>, StoreError> {
    Ok(conn.query_row("SELECT agent_id FROM sessions WHERE id = ?", [session_id], |r| r.get(0)).optional()?)
}

/// The still-pending requests `session_id` owns that were filed after `after`, newest first.
pub(crate) fn pending_ids_created_after(conn: &Connection, session_id: &str, after: &str) -> Result<Vec<String>, StoreError> {
    let mut stmt =
        conn.prepare("SELECT id FROM questions WHERE session_id = ? AND state = 'pending' AND created_at > ? ORDER BY created_at DESC")?;
    let rows = stmt.query_map(params![session_id, after], |r| r.get(0))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// The ownership check is the agent lineage (`sessions.agent_id`), never the exact asking session, so a recycle successor can cancel a predecessor's ask.
pub(crate) fn cancel_for_agent(
    conn: &Connection,
    asker_session_id: &str,
    question_id: &str,
    reason: Option<&str>,
) -> Result<QuestionCancel, StoreError> {
    let refused = |text: &str| Ok(QuestionCancel::Refused(text.to_owned()));
    let Some(asker_agent) = agent_of(conn, asker_session_id)? else { return refused("session not found") };
    let found: Option<(String, String)> =
        conn.query_row("SELECT session_id, state FROM questions WHERE id = ?", [question_id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    let Some((owner, state)) = found else { return refused("question not found") };
    if agent_of(conn, &owner)?.as_deref() != Some(asker_agent.as_str()) {
        return refused("you may only cancel a request asked by your own agent lineage — not another agent's");
    }
    if state == "answered" {
        return refused(ANSWERED_REFUSAL);
    }
    let reason = reason.map(js_trim).filter(|r| !r.is_empty());
    Ok(match question_answer::cancel(conn, question_id, reason, CancelledBy::Agent)? {
        Transition::Done(_) => QuestionCancel::Cancelled,
        Transition::Already(state) if state == "answered" => QuestionCancel::Refused(ANSWERED_REFUSAL.to_owned()),
        Transition::Already(state) => QuestionCancel::Refused(format!("question is already {state}")),
        Transition::Missing => QuestionCancel::Refused("question not found".to_owned()),
    })
}

impl Store {
    pub async fn question_pending_ids_created_after(&self, session_id: String, after: String) -> Result<Vec<String>, StoreError> {
        self.call(move |conn| pending_ids_created_after(conn, &session_id, &after)).await
    }

    pub async fn question_cancel_for_agent(
        &self,
        asker_session_id: String,
        question_id: String,
        reason: Option<String>,
    ) -> Result<QuestionCancel, StoreError> {
        self.call(move |conn| cancel_for_agent(conn, &asker_session_id, &question_id, reason.as_deref())).await
    }
}

#[cfg(test)]
mod tests;
