//! The human-only list and revoke of delivered credentials. TS: `listDeliveredCredentials`, `getDeliveredCredential`, `effectiveShadowFor`,
//! `revokeDeliveredCredential` (db.ts:11514-11565, 11620-11665) and `toDeliveredCredentialSummary` (db.ts:13886).
//! Sibling of `credential_sources` (the spawn read, which does see the ciphertext).
//!
//! Nothing here reads, maps or derives anything from `secret_blob`: the summary carries no value, length or hash of the secret (the owner's review
//! condition on primary af08f7e8). `deliverable`/`reason` depend on the reserved-name list in `loom-keys`, so the caller derives them from
//! `credential_env_var`; the store reports only what the rows say.

use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::repo::{in_tx, query_all};
use crate::time::iso_now;
use crate::{Store, StoreError};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeliveredCredentialSummary {
    pub id: String,
    pub project_id: String,
    pub credential_env_var: String,
    pub source_question_id: Option<String>,
    pub delivered_at: String,
    pub revoked_at: Option<String>,
    pub revoked_by: Option<String>,
    pub revoked_reason: Option<String>,
    /// Among the live rows that share this env var, this is the one the next spawn is handed. It is NOT the wire `effective`: that also needs a valid env var
    /// name, which the caller applies, so a projection must AND the two before it serialises anything.
    pub wins_among_live: bool,
    /// The newer live sibling that supersedes this row, when one does.
    pub shadowed_by: Option<String>,
}

const COLUMNS: &str = "id, project_id, credential_env_var, source_question_id, delivered_at, revoked_at, revoked_by, revoked_reason";

fn summary(r: &Row<'_>) -> rusqlite::Result<DeliveredCredentialSummary> {
    Ok(DeliveredCredentialSummary {
        id: r.get(0)?,
        project_id: r.get(1)?,
        credential_env_var: r.get(2)?,
        source_question_id: r.get(3)?,
        delivered_at: r.get(4)?,
        revoked_at: r.get(5)?,
        revoked_by: r.get(6)?,
        revoked_reason: r.get(7)?,
        wins_among_live: false,
        shadowed_by: None,
    })
}

/// The one win order for rows sharing an env var, the same as the spawn read's `ORDER BY delivered_at ASC, id ASC`: the last is the winner. Plain byte
/// comparison, as SQLite's BINARY collation does, so this can never disagree with what is actually delivered.
fn winner_key(row: &DeliveredCredentialSummary) -> (&str, &str) {
    (&row.delivered_at, &row.id)
}

/// Fills `wins_among_live`/`shadowed_by` for each live row against the live rows of its own (project, env var).
fn mark_winners(rows: &mut [DeliveredCredentialSummary]) {
    let live = rows.iter().filter(|r| r.revoked_at.is_none()).cloned().collect::<Vec<_>>();
    for row in rows.iter_mut().filter(|r| r.revoked_at.is_none()) {
        let winner = live
            .iter()
            .filter(|o| o.project_id == row.project_id && o.credential_env_var == row.credential_env_var)
            .max_by(|a, b| winner_key(a).cmp(&winner_key(b)))
            .map(|w| w.id.clone());
        row.wins_among_live = winner.as_deref() == Some(row.id.as_str());
        row.shadowed_by = if row.wins_among_live { None } else { winner };
    }
}

/// Every row of the project, live and revoked, newest delivered first.
pub(crate) fn list(conn: &Connection, project_id: &str) -> Result<Vec<DeliveredCredentialSummary>, StoreError> {
    let mut rows = query_all(
        conn,
        &format!("SELECT {COLUMNS} FROM delivered_credentials WHERE project_id = ? ORDER BY delivered_at DESC, id DESC"),
        [project_id],
        summary,
    )?;
    mark_winners(&mut rows);
    Ok(rows)
}

/// One row, with `wins_among_live`/`shadowed_by` computed against the live rows of its own env var.
pub(crate) fn get(conn: &Connection, id: &str) -> Result<Option<DeliveredCredentialSummary>, StoreError> {
    let Some(mut row) = conn.query_row(&format!("SELECT {COLUMNS} FROM delivered_credentials WHERE id = ?"), [id], summary).optional()?
    else {
        return Ok(None);
    };
    let mut group = query_all(
        conn,
        &format!("SELECT {COLUMNS} FROM delivered_credentials WHERE project_id = ? AND credential_env_var = ?"),
        [&row.project_id, &row.credential_env_var],
        summary,
    )?;
    mark_winners(&mut group);
    if let Some(found) = group.into_iter().find(|g| g.id == row.id) {
        row = found;
    }
    Ok(Some(row))
}

/// How a revoke ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Revoked {
    Missing,
    /// The targeted row was already revoked (a double click), so nothing was written; TS throws `credential is already revoked`.
    AlreadyRevoked,
    /// Every row that was live under the target's env var, now revoked.
    Done(Vec<DeliveredCredentialSummary>),
}

/// Revokes every LIVE row sharing the target's (project, env var), not just the target: the env var is the revocation unit, so a newer live sibling can
/// never keep delivering and an older superseded one can never become the effective row. An already revoked sibling keeps its own stamp. Rows are kept,
/// never deleted. This stops FUTURE delivery only; it cannot recall a value a session already read, and no caller may say otherwise.
pub(crate) fn revoke(conn: &Connection, id: &str, revoked_reason: Option<&str>) -> Result<Revoked, StoreError> {
    let at = iso_now();
    in_tx(conn, |tx| {
        let Some(target) = get(tx, id)? else { return Ok(Revoked::Missing) };
        if target.revoked_at.is_some() {
            return Ok(Revoked::AlreadyRevoked);
        }
        let live: Vec<String> = query_all(
            tx,
            "SELECT id FROM delivered_credentials WHERE project_id = ? AND credential_env_var = ? AND revoked_at IS NULL ORDER BY rowid",
            [&target.project_id, &target.credential_env_var],
            |r| r.get(0),
        )?;
        for sibling in &live {
            tx.execute(
                "UPDATE delivered_credentials SET revoked_at = ?, revoked_by = 'human', revoked_reason = ? WHERE id = ? AND revoked_at IS NULL",
                params![at, revoked_reason, sibling],
            )?;
        }
        let revoked = live.iter().filter_map(|sibling| get(tx, sibling).transpose()).collect::<Result<Vec<_>, _>>()?;
        Ok(Revoked::Done(revoked))
    })
}

impl Store {
    pub async fn delivered_credentials_list(&self, project_id: String) -> Result<Vec<DeliveredCredentialSummary>, StoreError> {
        self.call(move |conn| list(conn, &project_id)).await
    }

    #[cfg(test)]
    pub(crate) async fn delivered_credential_get(&self, id: String) -> Result<Option<DeliveredCredentialSummary>, StoreError> {
        self.call(move |conn| get(conn, &id)).await
    }

    pub async fn delivered_credential_revoke(&self, id: String, reason: Option<String>) -> Result<Revoked, StoreError> {
        self.call(move |conn| revoke(conn, &id, reason.as_deref())).await
    }
}

#[cfg(test)]
mod tests;
