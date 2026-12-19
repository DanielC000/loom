//! The Request lifecycle writes. TS: `claimApprovedQuestion`, `clearSshApprovalQuestion`, `acknowledgeAnsweredQuestion`, `answerQuestion`,
//! `answerCredentialQuestion`, `cancelQuestion`, `amendQuestion`, `markQuestionEscalated`, `acknowledgeQuestion`, `markQuestionsRead`, `dismissNotices`
//! (db.ts:11386-11485, 11725-11765, 11822-11880).
//!
//! Every method that checks a state before it writes is ONE statement or ONE transaction on the DB thread: the guard lives in the `WHERE`, and the
//! caller learns from the changed-row count whether it won. The reference reads and then writes; a second write cannot interleave there, and one here
//! cannot either, so the outcomes are equal (the atomicity tests race them).
//! A credential answer's secret: `secret_blob` is envelope ciphertext the caller sealed. It is bound as a parameter only, never formatted into SQL, never
//! logged, and `AnswerCredential` prints no blob.
//! Not here: the questions-changed signal (`notifyQuestionsChanged`), which has no listener yet.

use std::fmt;

use rusqlite::{params, Connection};

use crate::question_pull::flip_consumed;
use crate::questions::{get, QuestionRow, SSH_APPROVAL_ACTION_PREFIX};
use crate::repo::in_tx;
use crate::time::iso_now;
use crate::{migrate, Store, StoreError};

/// `authorize` is the option a human picked to grant; the caller names it.
pub(crate) fn claim_approved(conn: &Connection, id: &str, authorize_option: &str, consumed_at: &str) -> Result<bool, StoreError> {
    Ok(conn.execute(
        "UPDATE questions SET state = 'consumed', consumed_at = ? WHERE id = ? AND type = 'permission' AND state = 'answered' AND answered_via = 'human' AND chosen_option = ?",
        params![consumed_at, id, authorize_option],
    )? == 1)
}

/// Owner CLEAR of an answered or consumed ssh-approval hold: it revokes a standing grant and ends a deny cooldown.
pub(crate) fn clear_ssh_approval(conn: &Connection, id: &str, cleared_at: &str) -> Result<bool, StoreError> {
    Ok(conn.execute(
        "UPDATE questions SET state = 'cancelled', cancelled_reason = 'cleared by owner', cancelled_by = 'human', cancelled_at = ?
         WHERE id = ? AND type = 'permission' AND state IN ('answered', 'consumed') AND substr(permission_action, 1, ?) = ?",
        params![cleared_at, id, i64::try_from(SSH_APPROVAL_ACTION_PREFIX.len()).unwrap_or(i64::MAX), SSH_APPROVAL_ACTION_PREFIX],
    )? == 1)
}

/// The answer was delivered some other way: `answered` becomes `consumed`.
pub(crate) fn acknowledge_answered(conn: &Connection, id: &str, consumed_at: &str) -> Result<bool, StoreError> {
    flip_consumed(conn, id, consumed_at)
}

/// Who answered; the one stored value is TS's `answeredVia: "human" | null` (shared/types.ts:4435). Only the human REST route stamps it, and the
/// approval claim keys on it, so a free string here could file an approval nobody can claim.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnsweredVia {
    Human,
}

impl AnsweredVia {
    fn as_str(self) -> &'static str {
        match self {
            Self::Human => "human",
        }
    }
}

/// Who cancelled; the stored values are TS's `cancelledBy: "agent" | "human"` (shared/types.ts:4493).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CancelledBy {
    Agent,
    Human,
}

impl CancelledBy {
    fn as_str(self) -> &'static str {
        match self {
            Self::Agent => "agent",
            Self::Human => "human",
        }
    }
}

/// The human's answer to a decision, input or permission Request.
#[derive(Debug, Clone, Default)]
pub struct Answer {
    pub chosen_option: Option<String>,
    pub note: Option<String>,
    pub answered_at: String,
    pub decided_scope: Option<String>,
    pub decided_expires_at: Option<String>,
    pub answered_via: Option<AnsweredVia>,
}

/// `pending` becomes `answered`. A credential Request is refused here, always: its answer is a sealed secret this generic writer never touches, so
/// the plaintext cannot reach the plain `chosen_option`/`note` columns through a caller that reuses this path (TS backstop).
pub(crate) fn answer(conn: &Connection, id: &str, a: &Answer) -> Result<Option<QuestionRow>, StoreError> {
    let changed = conn.execute(
        "UPDATE questions SET state = 'answered', chosen_option = ?, note = ?, answered_at = ?, decided_scope = ?, decided_expires_at = ?, answered_via = ?
         WHERE id = ? AND state = 'pending' AND type != 'credential'",
        params![a.chosen_option, a.note, a.answered_at, a.decided_scope, a.decided_expires_at, a.answered_via.map(AnsweredVia::as_str), id],
    )?;
    if changed == 0 {
        return Ok(None);
    }
    get(conn, id)
}

/// The connection a credential answer was provisioned into; its secret lives there and `secret_blob` stays NULL.
#[derive(Debug, Clone)]
pub struct Provision {
    pub connection_id: String,
    pub binding_state: String,
}

/// The human's answer to a credential Request. A sealed answer carries the envelope ciphertext; a provisioned one carries none, because its secret lives in
/// the Connection, so an answer that is both cannot be expressed. The type prints nothing of the blob.
#[derive(Clone)]
pub enum AnswerCredential {
    Sealed { secret_blob: String, answered_at: String },
    Provisioned { provision: Provision, answered_at: String },
}

impl AnswerCredential {
    fn answered_at(&self) -> &str {
        match self {
            Self::Sealed { answered_at, .. } | Self::Provisioned { answered_at, .. } => answered_at,
        }
    }

    fn secret_blob(&self) -> Option<&str> {
        match self {
            Self::Sealed { secret_blob, .. } => Some(secret_blob),
            Self::Provisioned { .. } => None,
        }
    }

    fn provision(&self) -> Option<&Provision> {
        match self {
            Self::Sealed { .. } => None,
            Self::Provisioned { provision, .. } => Some(provision),
        }
    }
}

impl fmt::Debug for AnswerCredential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Sealed { answered_at, .. } => f.debug_struct("Sealed").field("answered_at", answered_at).finish_non_exhaustive(),
            Self::Provisioned { provision, answered_at } => {
                f.debug_struct("Provisioned").field("provision", provision).field("answered_at", answered_at).finish()
            }
        }
    }
}

/// `pending` credential Request becomes `answered`, and for the sessionEnv path (no provision, a blob and an env var name) the dedicated
/// `delivered_credentials` row that is the sole source a spawn reads is inserted in the same transaction, so the two never diverge. Anything but a
/// pending credential Request is refused without a write, so a secret can never land on another kind of row. Beyond the reference: a sealed answer is
/// accepted only for a Request with no `provision_target` and a provisioned one only for a Request that has one, so a mis-routed caller cannot copy a
/// Connection-only secret into `delivered_credentials` (the reference checks this in the route only).
pub(crate) fn answer_credential(conn: &Connection, id: &str, a: &AnswerCredential) -> Result<Option<QuestionRow>, StoreError> {
    let won = in_tx(conn, |tx| {
        let changed = tx.execute(
            "UPDATE questions SET state = 'answered', secret_blob = ?, answered_at = ?, provision_connection_id = ?, provision_binding_state = ?, answered_via = 'human'
             WHERE id = ? AND state = 'pending' AND type = 'credential' AND (provision_target IS NULL) = ?",
            params![
                a.secret_blob(),
                a.answered_at(),
                a.provision().map(|p| &p.connection_id),
                a.provision().map(|p| &p.binding_state),
                id,
                a.provision().is_none()
            ],
        )?;
        if changed == 0 {
            return Ok(false);
        }
        if let Some(blob) = a.secret_blob().filter(|b| !b.is_empty()) {
            let (project_id, env_var): (String, Option<String>) =
                tx.query_row("SELECT project_id, credential_env_var FROM questions WHERE id = ?", [id], |r| Ok((r.get(0)?, r.get(1)?)))?;
            if let Some(env_var) = env_var.filter(|v| !v.is_empty()) {
                tx.execute(
                    "INSERT INTO delivered_credentials (id, project_id, credential_env_var, secret_blob, source_question_id, delivered_at) VALUES (?, ?, ?, ?, ?, ?)",
                    params![migrate::new_id(), project_id, env_var, blob, id, a.answered_at()],
                )?;
            }
        }
        Ok(true)
    })?;
    if !won {
        return Ok(None);
    }
    get(conn, id)
}

/// What a state-guarded edit of a pending Request found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Transition {
    Missing,
    /// The Request is no longer pending; the text is its real state, read after a lost race too.
    Already(String),
    Done(Box<QuestionRow>),
}

/// Cancel by the human (or the agent path's sibling): the row keeps every field and gains the cancel stamps, the time stamped here as TS does so every
/// `cancelled_at` has one format and the string-ordered sweep stays correct. The `WHERE` guard protects the data, and a lost race names the state the row
/// now has (@decision sha:b89531d1).
pub(crate) fn cancel(conn: &Connection, id: &str, reason: Option<&str>, cancelled_by: CancelledBy) -> Result<Transition, StoreError> {
    guarded_pending_edit(
        conn,
        id,
        "UPDATE questions SET state = 'cancelled', cancelled_reason = ?, cancelled_by = ?, cancelled_at = ? WHERE id = ? AND state = 'pending'",
        params![reason, cancelled_by.as_str(), iso_now(), id],
    )
}

/// Edit a pending Request's wording in place. An omitted field keeps its value; `options` of `Some(None)` or `Some(Some(vec![]))` clears the list to NULL,
/// as the reference does for both.
#[derive(Debug, Clone, Default)]
pub struct Amend {
    pub title: Option<String>,
    pub body: Option<String>,
    pub options: Option<Option<Vec<String>>>,
}

pub(crate) fn amend(conn: &Connection, id: &str, patch: &Amend) -> Result<Transition, StoreError> {
    in_tx(conn, |tx| {
        let Some(existing) = get(tx, id)? else { return Ok(Transition::Missing) };
        if existing.state != "pending" {
            return Ok(Transition::Already(existing.state));
        }
        let title = patch.title.clone().unwrap_or(existing.title);
        let body = patch.body.clone().unwrap_or(existing.body);
        let options = match &patch.options {
            None => existing.options_json,
            Some(list) => list.as_ref().filter(|l| !l.is_empty()).map(serde_json::to_string).transpose()?,
        };
        guarded_pending_edit(
            tx,
            id,
            "UPDATE questions SET title = ?, body = ?, options_json = ? WHERE id = ? AND state = 'pending'",
            params![title, body, options, id],
        )
    })
}

fn guarded_pending_edit(conn: &Connection, id: &str, sql: &str, params: impl rusqlite::Params) -> Result<Transition, StoreError> {
    let Some(existing) = get(conn, id)? else { return Ok(Transition::Missing) };
    if existing.state != "pending" {
        return Ok(Transition::Already(existing.state));
    }
    if conn.execute(sql, params)? == 0 {
        let now = get(conn, id)?.map_or(existing.state, |q| q.state);
        return Ok(Transition::Already(now));
    }
    Ok(get(conn, id)?.map_or(Transition::Missing, |q| Transition::Done(Box::new(q))))
}

/// Stamps `escalated_at` once: false for a Request already answered or escalated, so the caller files the escalation event only for the winner.
pub(crate) fn mark_escalated(conn: &Connection, id: &str, at: &str) -> Result<bool, StoreError> {
    Ok(conn.execute("UPDATE questions SET escalated_at = ? WHERE id = ? AND state = 'pending' AND escalated_at IS NULL", [at, id])? > 0)
}

/// A snooze, not a retirement: `state` is untouched and the write is unguarded by it. `None` clears it.
pub(crate) fn acknowledge(conn: &Connection, id: &str, until: Option<&str>) -> Result<Option<QuestionRow>, StoreError> {
    if conn.execute("UPDATE questions SET acknowledged_until = ? WHERE id = ?", params![until, id])? == 0 {
        return Ok(None);
    }
    get(conn, id)
}

/// Stamps `read_at` on each id not yet read: the first sight is kept. Returns the ids actually stamped.
pub(crate) fn mark_read(conn: &Connection, ids: &[String], at: &str) -> Result<Vec<String>, StoreError> {
    stamp_each(conn, "UPDATE questions SET read_at = ? WHERE id = ? AND read_at IS NULL", ids, at)
}

/// Dismisses notices only: any other id, or an already dismissed notice, is skipped, so a non-notice lifecycle never changes.
pub(crate) fn dismiss_notices(conn: &Connection, ids: &[String], at: &str) -> Result<Vec<String>, StoreError> {
    stamp_each(conn, "UPDATE questions SET dismissed_at = ? WHERE id = ? AND state = 'notice' AND dismissed_at IS NULL", ids, at)
}

fn stamp_each(conn: &Connection, sql: &str, ids: &[String], at: &str) -> Result<Vec<String>, StoreError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    in_tx(conn, |tx| {
        let mut stmt = tx.prepare(sql)?;
        let mut stamped = Vec::new();
        for id in ids {
            if stmt.execute([at, id])? > 0 {
                stamped.push(id.clone());
            }
        }
        Ok(stamped)
    })
}

impl Store {
    pub async fn question_claim_approved(&self, id: String, authorize_option: String, consumed_at: String) -> Result<bool, StoreError> {
        self.call(move |conn| claim_approved(conn, &id, &authorize_option, &consumed_at)).await
    }

    pub async fn question_clear_ssh_approval(&self, id: String, cleared_at: String) -> Result<bool, StoreError> {
        self.call(move |conn| clear_ssh_approval(conn, &id, &cleared_at)).await
    }

    pub async fn question_acknowledge_answered(&self, id: String, consumed_at: String) -> Result<bool, StoreError> {
        self.call(move |conn| acknowledge_answered(conn, &id, &consumed_at)).await
    }

    pub async fn question_answer(&self, id: String, patch: Answer) -> Result<Option<QuestionRow>, StoreError> {
        self.call(move |conn| answer(conn, &id, &patch)).await
    }

    pub async fn question_answer_credential(&self, id: String, answer: AnswerCredential) -> Result<Option<QuestionRow>, StoreError> {
        self.call(move |conn| answer_credential(conn, &id, &answer)).await
    }

    pub async fn question_cancel(&self, id: String, reason: Option<String>, cancelled_by: CancelledBy) -> Result<Transition, StoreError> {
        self.call(move |conn| cancel(conn, &id, reason.as_deref(), cancelled_by)).await
    }

    pub async fn question_amend(&self, id: String, patch: Amend) -> Result<Transition, StoreError> {
        self.call(move |conn| amend(conn, &id, &patch)).await
    }

    pub async fn question_mark_escalated(&self, id: String, at: String) -> Result<bool, StoreError> {
        self.call(move |conn| mark_escalated(conn, &id, &at)).await
    }

    pub async fn question_acknowledge(&self, id: String, until: Option<String>) -> Result<Option<QuestionRow>, StoreError> {
        self.call(move |conn| acknowledge(conn, &id, until.as_deref())).await
    }

    pub async fn questions_mark_read(&self, ids: Vec<String>, at: String) -> Result<Vec<String>, StoreError> {
        self.call(move |conn| mark_read(conn, &ids, &at)).await
    }

    pub async fn questions_dismiss_notices(&self, ids: Vec<String>, at: String) -> Result<Vec<String>, StoreError> {
        self.call(move |conn| dismiss_notices(conn, &ids, &at)).await
    }
}

#[cfg(test)]
mod tests;
