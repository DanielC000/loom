//! The asker's pull of answered Requests. TS: `pullAnsweredQuestionsForAgentBounded` and `hasPullableAnsweredQuestionForAgent` (db.ts:11937-12035).
//! The unbounded `pullAnsweredQuestions`/`...ForAgent` are not ported: no production caller (docs/NOT-BUILT.md). A pull reads the answered rows and flips them to `consumed` in ONE transaction, so two
//! racing pulls can never both hand out the same answer. The set is [`pullable_answered_where`]: an ssh-approval hold is never pulled.
//! The agent form joins `sessions.agent_id`, not the exact session, so a fresh successor sees what its predecessor asked (@decision f88e91f0).

use rusqlite::Connection;

use crate::questions::{pullable_answered_where, question, QuestionRow};
use crate::repo::{exists, in_tx, query_all};
use crate::{Store, StoreError};

/// `answered` becomes `consumed`; true iff this call flipped it.
pub(crate) fn flip_consumed(conn: &Connection, id: &str, consumed_at: &str) -> Result<bool, StoreError> {
    Ok(conn.execute("UPDATE questions SET state = 'consumed', consumed_at = ? WHERE id = ? AND state = 'answered'", [consumed_at, id])?
        == 1)
}

fn consume(conn: &Connection, rows: &[QuestionRow], consumed_at: &str) -> Result<(), StoreError> {
    for row in rows {
        conn.execute("UPDATE questions SET state = 'consumed', consumed_at = ? WHERE id = ?", [consumed_at, &row.id])?;
    }
    Ok(())
}

fn answered_for_agent(conn: &Connection, agent_id: &str) -> Result<Vec<QuestionRow>, StoreError> {
    query_all(
        conn,
        &format!(
            "SELECT q.* FROM questions q JOIN sessions s ON s.id = q.session_id WHERE s.agent_id = ? AND {} ORDER BY q.answered_at",
            pullable_answered_where("q")
        ),
        [agent_id],
        question,
    )
}

/// What a bounded pull took and what it left for the next pull.
#[derive(Debug, Clone)]
pub struct BoundedPull {
    pub consumed: Vec<QuestionRow>,
    pub remaining: usize,
}

/// Takes only the oldest-first prefix whose `size_of` total stays within `budget`, and always at least one row so an oversized answer is delivered, never
/// withheld for good. A row is consumed the instant it is read, so the cutoff and the flip are one transaction: a row is returned and consumed, or left
/// `answered` for the next pull, never in between.
pub(crate) fn pull_for_agent_bounded(
    conn: &Connection,
    agent_id: &str,
    consumed_at: &str,
    budget: usize,
    size_of: impl Fn(&QuestionRow) -> usize,
) -> Result<BoundedPull, StoreError> {
    in_tx(conn, |tx| {
        let rows = answered_for_agent(tx, agent_id)?;
        let total = rows.len();
        let mut used = 0;
        let mut consumed = Vec::new();
        for row in rows {
            let size = size_of(&row);
            if !consumed.is_empty() && used + size > budget {
                break;
            }
            used += size;
            consumed.push(row);
        }
        consume(tx, &consumed, consumed_at)?;
        Ok(BoundedPull { remaining: total - consumed.len(), consumed })
    })
}

/// A non-consuming peek with the same join and the same predicate, so a restart notice can never claim an answer a pull cannot deliver.
pub(crate) fn has_pullable_for_agent(conn: &Connection, agent_id: &str) -> Result<bool, StoreError> {
    exists(
        conn,
        &format!(
            "SELECT 1 FROM questions q JOIN sessions s ON s.id = q.session_id WHERE s.agent_id = ? AND {} LIMIT 1",
            pullable_answered_where("q")
        ),
        [agent_id],
    )
}

impl Store {
    /// `size_of` runs on the DB thread inside the transaction: it must be a pure measure and never call back into the `Store`.
    pub async fn questions_pull_for_agent_bounded(
        &self,
        agent_id: String,
        consumed_at: String,
        budget: usize,
        size_of: impl Fn(&QuestionRow) -> usize + Send + 'static,
    ) -> Result<BoundedPull, StoreError> {
        self.call(move |conn| pull_for_agent_bounded(conn, &agent_id, &consumed_at, budget, size_of)).await
    }

    pub async fn question_has_pullable_for_agent(&self, agent_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| has_pullable_for_agent(conn, &agent_id)).await
    }
}

#[cfg(test)]
mod tests;
