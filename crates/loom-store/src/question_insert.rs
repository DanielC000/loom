//! Filing a Request. TS: `Db.insertQuestion` (db.ts:11320) and `Db.countRecentNoticesForAgent` (db.ts:12041).
//! Not here: the questions-changed signal, which has no listener yet.

use rusqlite::{named_params, Connection};

use crate::lineage::{superseded_by_recycle, unresolved_settle_successor};
use crate::question_attachments::StoredAttachment;
use crate::{Store, StoreError};

/// One Request as `question_ask` files it. The ask-time columns only: the answer, cancel and escalation columns start empty.
#[derive(Debug, Clone)]
pub struct NewQuestion {
    pub id: String,
    pub session_id: String,
    pub filed_by_session_id: String,
    pub project_id: String,
    pub kind: String,
    pub title: String,
    pub body: String,
    pub options_json: Option<String>,
    pub recommendation: Option<String>,
    pub task_id: Option<String>,
    pub permission_action: Option<String>,
    pub permission_scope: Option<String>,
    pub permission_expires_at: Option<String>,
    pub credential_env_var: Option<String>,
    pub provision_target_json: Option<String>,
    pub fulfillment_target_json: Option<String>,
    pub state: String,
    pub created_at: String,
    pub answered_at: Option<String>,
    /// Copies the caller already made; none stores NULL, as TS does for an empty list.
    pub attachments: Vec<StoredAttachment>,
}

pub(crate) fn insert(conn: &Connection, q: &NewQuestion) -> Result<(), StoreError> {
    let attachments_json = if q.attachments.is_empty() { None } else { Some(serde_json::to_string(&q.attachments)?) };
    conn.execute(
        "INSERT INTO questions
           (id, session_id, filed_by_session_id, project_id, type, title, body, options_json, recommendation, task_id,
            permission_action, permission_scope, permission_expires_at, credential_env_var, provision_target, fulfillment_target,
            state, created_at, answered_at, attachments_json)
         VALUES
           (@id, @session, @filed_by, @project, @type, @title, @body, @options, @recommendation, @task,
            @action, @scope, @expires, @env_var, @provision, @fulfillment,
            @state, @created, @answered, @attachments)",
        named_params! {
            "@id": q.id, "@session": q.session_id, "@filed_by": q.filed_by_session_id, "@project": q.project_id, "@type": q.kind,
            "@title": q.title, "@body": q.body, "@options": q.options_json, "@recommendation": q.recommendation, "@task": q.task_id,
            "@action": q.permission_action, "@scope": q.permission_scope, "@expires": q.permission_expires_at,
            "@env_var": q.credential_env_var, "@provision": q.provision_target_json, "@fulfillment": q.fulfillment_target_json,
            "@state": q.state, "@created": q.created_at, "@answered": q.answered_at,
            "@attachments": attachments_json,
        },
    )?;
    Ok(())
}

/// The notices filed by an agent lineage (`sessions.agent_id`, so a recycle successor shares its predecessor's count) at or after `since`, in any
/// state: the rate limit counts attempts, not outstanding rows.
pub(crate) fn count_recent_notices(conn: &Connection, agent_id: &str, since: &str) -> Result<i64, StoreError> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM questions q JOIN sessions s ON s.id = q.session_id WHERE s.agent_id = ? AND q.type = 'notice' AND q.created_at >= ?",
        [agent_id, since],
        |r| r.get(0),
    )?)
}

/// The per-agent hourly notice cap: refuse once `limit` notices by the lineage of `agent_id` are filed at or after `since`.
#[derive(Debug, Clone)]
pub struct NoticeCap {
    pub agent_id: String,
    pub since: String,
    pub limit: f64,
}

/// How a filing ended. TS checks the guards and files in one synchronous stretch; here they share the insert's one DB job.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Filing {
    /// Filed. `carve_out` names the successor when the caller was admitted only because that successor never confirmed SessionStart (decision 92c20eb9).
    Filed {
        carve_out: Option<String>,
    },
    Superseded,
    NoticeCapReached {
        recent: i64,
    },
}

fn file(conn: &Connection, q: &NewQuestion, cap: Option<&NoticeCap>) -> Result<Filing, StoreError> {
    let carve_out = unresolved_settle_successor(conn, &q.session_id)?.map(|successor| successor.id);
    if carve_out.is_none() && superseded_by_recycle(conn, &q.session_id)? {
        return Ok(Filing::Superseded);
    }
    if let Some(recent) = cap.map(|cap| cap_reached(conn, cap)).transpose()?.flatten() {
        return Ok(Filing::NoticeCapReached { recent });
    }
    insert(conn, q)?;
    Ok(Filing::Filed { carve_out })
}

/// The count of recent notices when it has reached the cap.
fn cap_reached(conn: &Connection, cap: &NoticeCap) -> Result<Option<i64>, StoreError> {
    let recent = count_recent_notices(conn, &cap.agent_id, &cap.since)?;
    Ok((f64::from(i32::try_from(recent).unwrap_or(i32::MAX)) >= cap.limit).then_some(recent))
}

impl Store {
    /// Files the Request unless its session was retired by a recycle (outside the unresolved-settle window) or the notice cap is reached, the checks and
    /// the insert being one DB job.
    pub async fn question_file(&self, question: NewQuestion, cap: Option<NoticeCap>) -> Result<Filing, StoreError> {
        self.call(move |conn| file(conn, &question, cap.as_ref())).await
    }

    /// The early read of the same cap: the recent count when the cap is reached. `question_file` decides again when it files.
    pub async fn question_notice_cap_reached(&self, cap: NoticeCap) -> Result<Option<i64>, StoreError> {
        self.call(move |conn| cap_reached(conn, &cap)).await
    }
}

#[cfg(test)]
mod tests;
