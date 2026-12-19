//! Owner-minted, single-use, short-lived pairing codes that enrol a chat (a dm binding) or a sender (a group allowlist
//! entry), and the one transaction that redeems them.
//!
//! TS: `mintPairingCode` to `clearPairingAttempts` (db.ts 5885 to 6014). The store never sees a plaintext code: the caller
//! mints the id, salt and hash, and passes in the verifier that checks a presented secret against a stored salt and hash. The
//! verifier runs inside the redeem transaction on the loaded row, so a code cannot be consumed between its check and its use,
//! and the presented secret is never stored or logged.
//!
//! Every reason a redemption fails answers the same `Redeemed::Rejected`, which carries nothing, so the reply is no oracle.
//! A failed check bumps the (channel, sender) attempt counter. A locked-out sender, a takeover refusal and a grant that could
//! not be written do not: the first is rejected before a code is loaded, and in the other two the secret was already right.
//! Times are epoch milliseconds, supplied by the caller.

use loom_contract::companion::{CompanionBinding, GrantType};
use loom_contract::enums::ChatScope;
use loom_contract::secret::Secret;
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::companion_bindings::{self, BindingWrite, NewBinding};
use crate::companion_senders;
use crate::lockout::{compute_failure_update, is_locked_out, LockoutPolicy, LockoutState};
use crate::repo::in_tx;
use crate::time::iso_from_millis;
use crate::{Store, StoreError};

/// A code to store: the minted id, salt and hash, and what the code grants.
#[derive(Debug, Clone)]
pub struct NewPairingCode {
    pub id: String,
    pub salt: Secret,
    pub hash: Secret,
    pub session_id: String,
    pub channel: String,
    pub grant: GrantType,
    pub ttl_ms: i64,
}

/// A stored code, salt and hash included. Never serialize it to a client.
#[derive(Debug, Clone, PartialEq)]
pub struct PairingCodeRow {
    pub code_id: String,
    pub session_id: String,
    pub channel: String,
    pub grant_type: String,
    pub code_hash: Secret,
    pub code_salt: Secret,
    pub minted_at: i64,
    pub expires_at: i64,
    pub consumed_at: Option<i64>,
    pub consumed_by: Option<String>,
}

fn code_row(r: &Row<'_>) -> rusqlite::Result<PairingCodeRow> {
    Ok(PairingCodeRow {
        code_id: r.get("code_id")?,
        session_id: r.get("session_id")?,
        channel: r.get("channel")?,
        grant_type: r.get("grant_type")?,
        code_hash: r.get::<_, String>("code_hash")?.into(),
        code_salt: r.get::<_, String>("code_salt")?.into(),
        minted_at: r.get("minted_at")?,
        expires_at: r.get("expires_at")?,
        consumed_at: r.get("consumed_at")?,
        consumed_by: r.get("consumed_by")?,
    })
}

/// One redemption attempt. `binding_session_id` is the session the redeeming gateway serves: a code minted for another
/// session is refused. A group-sender redemption without one is refused; a dm-bind one without one skips the check.
#[derive(Debug, Clone)]
pub struct RedeemInput {
    pub code_id: String,
    pub secret: Secret,
    pub channel: String,
    pub sender_id: String,
    pub chat_id: String,
    pub expected: GrantType,
    pub binding_session_id: Option<String>,
    pub policy: LockoutPolicy,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Redeemed {
    Rejected,
    Bound(CompanionBinding),
    SenderAdded { session_id: String },
}

pub(crate) fn get(conn: &Connection, code_id: &str) -> Result<Option<PairingCodeRow>, StoreError> {
    Ok(conn.query_row("SELECT * FROM companion_pairing_codes WHERE code_id = ?", [code_id], code_row).optional()?)
}

/// Drops every code that expired before `now_ms`. Idempotent.
pub(crate) fn purge_expired(conn: &Connection, now_ms: i64) -> Result<(), StoreError> {
    conn.execute("DELETE FROM companion_pairing_codes WHERE expires_at < ?", [now_ms])?;
    Ok(())
}

/// Stores the code and returns when it expires, as an ISO time. The purge of expired codes and the insert are one transaction.
pub(crate) fn mint_row(conn: &Connection, new: &NewPairingCode, now_ms: i64) -> Result<String, StoreError> {
    in_tx(conn, |tx| {
        purge_expired(tx, now_ms)?;
        let expires_at = now_ms.saturating_add(new.ttl_ms);
        tx.execute(
            "INSERT INTO companion_pairing_codes (code_id, session_id, channel, grant_type, code_hash, code_salt, minted_at, expires_at, consumed_at, consumed_by)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, NULL)",
            params![new.id, new.session_id, new.channel, new.grant.as_str(), new.hash.as_str(), new.salt.as_str(), now_ms, expires_at],
        )?;
        Ok(iso_from_millis(expires_at))
    })
}

fn attempt_state(conn: &Connection, channel: &str, sender_id: &str) -> Result<Option<LockoutState>, StoreError> {
    Ok(conn
        .query_row(
            "SELECT attempts, window_start, locked_until FROM companion_pairing_attempts WHERE channel = ? AND sender_id = ?",
            [channel, sender_id],
            |r| Ok(LockoutState { attempts: r.get(0)?, window_start: r.get(1)?, locked_until: r.get(2)? }),
        )
        .optional()?)
}

fn record_failure(conn: &Connection, input: &RedeemInput, now_ms: i64, existing: Option<&LockoutState>) -> Result<(), StoreError> {
    let next = compute_failure_update(existing, now_ms, &input.policy);
    conn.execute(
        "INSERT INTO companion_pairing_attempts (channel, sender_id, attempts, window_start, locked_until) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(channel, sender_id) DO UPDATE SET attempts = ?3, window_start = ?4, locked_until = ?5",
        params![input.channel, input.sender_id, next.attempts, next.window_start, next.locked_until],
    )?;
    Ok(())
}

fn clear_attempts(conn: &Connection, channel: &str, sender_id: &str) -> Result<(), StoreError> {
    conn.execute("DELETE FROM companion_pairing_attempts WHERE channel = ? AND sender_id = ?", [channel, sender_id])?;
    Ok(())
}

fn session_matches(input: &RedeemInput, code: &PairingCodeRow) -> bool {
    match (&input.binding_session_id, input.expected) {
        (Some(session), _) => code.session_id == *session,
        (None, GrantType::GroupSender) => false,
        (None, GrantType::DmBind) => true,
    }
}

/// The code when every check passes. The verifier runs last, so it sees only a code that is otherwise redeemable.
fn load_valid(
    conn: &Connection,
    input: &RedeemInput,
    now_ms: i64,
    verify: impl FnOnce(&str, &str, &str) -> bool,
) -> Result<Option<PairingCodeRow>, StoreError> {
    let Some(code) = get(conn, &input.code_id)? else { return Ok(None) };
    let valid = code.consumed_at.is_none()
        && now_ms < code.expires_at
        && code.channel == input.channel
        && code.grant_type == input.expected.as_str()
        && session_matches(input, &code)
        && verify(input.secret.as_str(), code.code_salt.as_str(), code.code_hash.as_str());
    Ok(valid.then_some(code))
}

/// The lockout gate, then the code's checks; a failed check records the strike. `None` is a rejection.
fn check(
    conn: &Connection,
    input: &RedeemInput,
    now_ms: i64,
    verify: impl FnOnce(&str, &str, &str) -> bool,
) -> Result<Option<PairingCodeRow>, StoreError> {
    let attempt = attempt_state(conn, &input.channel, &input.sender_id)?;
    if is_locked_out(attempt.as_ref(), now_ms) {
        return Ok(None);
    }
    let code = load_valid(conn, input, now_ms, verify)?;
    if code.is_none() {
        record_failure(conn, input, now_ms, attempt.as_ref())?;
    }
    Ok(code)
}

fn consume(conn: &Connection, input: &RedeemInput, now_ms: i64) -> Result<(), StoreError> {
    conn.execute(
        "UPDATE companion_pairing_codes SET consumed_at = ?, consumed_by = ? WHERE code_id = ?",
        params![now_ms, input.sender_id, input.code_id],
    )?;
    clear_attempts(conn, &input.channel, &input.sender_id)
}

/// A dm-bind never moves a session that is already bound on this channel to a different chat: that would lock out its
/// current owner, so the owner clears the old binding first.
fn grant_dm_bind(conn: &Connection, input: &RedeemInput, code: &PairingCodeRow, now_ms: i64) -> Result<Redeemed, StoreError> {
    let prior: Option<String> = conn
        .query_row(
            "SELECT chat_id FROM companion_bindings WHERE session_id = ? AND channel = ?",
            [code.session_id.as_str(), input.channel.as_str()],
            |r| r.get(0),
        )
        .optional()?;
    if prior.is_some_and(|chat_id| chat_id != input.chat_id) {
        return Ok(Redeemed::Rejected);
    }
    let new = NewBinding {
        session_id: code.session_id.clone(),
        channel: input.channel.clone(),
        chat_id: input.chat_id.clone(),
        scope: ChatScope::Dm,
    };
    match companion_bindings::upsert_in_tx(conn, &new)? {
        BindingWrite::Written(bound) => {
            consume(conn, input, now_ms)?;
            Ok(Redeemed::Bound(bound))
        }
        BindingWrite::InvalidTelegramChatId(reason) => {
            let session: String = code.session_id.chars().take(8).collect();
            tracing::error!(%session, channel = %input.channel, "dm-bind pairing redemption refused: {reason}");
            Ok(Redeemed::Rejected)
        }
        BindingWrite::RouteTaken => Ok(Redeemed::Rejected),
    }
}

fn grant_group_sender(conn: &Connection, input: &RedeemInput, code: &PairingCodeRow, now_ms: i64) -> Result<Redeemed, StoreError> {
    companion_senders::add_in_tx(conn, &code.session_id, &input.channel, &input.sender_id, None)?;
    consume(conn, input, now_ms)?;
    Ok(Redeemed::SenderAdded { session_id: code.session_id.clone() })
}

fn grant(conn: &Connection, input: &RedeemInput, code: &PairingCodeRow, now_ms: i64) -> Result<Redeemed, StoreError> {
    match input.expected {
        GrantType::DmBind => grant_dm_bind(conn, input, code, now_ms),
        GrantType::GroupSender => grant_group_sender(conn, input, code, now_ms),
    }
}

fn claim(
    conn: &Connection,
    input: &RedeemInput,
    now_ms: i64,
    verify: impl FnOnce(&str, &str, &str) -> bool,
) -> Result<Redeemed, StoreError> {
    match check(conn, input, now_ms, verify)? {
        None => Ok(Redeemed::Rejected),
        Some(code) => grant(conn, input, &code, now_ms),
    }
}

/// The whole redemption in one transaction: the checks, the grant, the consumption and the clearing of the strikes.
pub(crate) fn redeem(
    conn: &Connection,
    input: &RedeemInput,
    now_ms: i64,
    verify: impl FnOnce(&str, &str, &str) -> bool,
) -> Result<Redeemed, StoreError> {
    in_tx(conn, |tx| claim(tx, input, now_ms, verify))
}

impl Store {
    /// Stores a minted code; returns when it expires, as an ISO time.
    pub async fn pairing_mint(&self, new: NewPairingCode, now_ms: i64) -> Result<String, StoreError> {
        self.call(move |conn| mint_row(conn, &new, now_ms)).await
    }

    pub async fn pairing_get(&self, code_id: String) -> Result<Option<PairingCodeRow>, StoreError> {
        self.call(move |conn| get(conn, &code_id)).await
    }

    pub async fn pairing_purge_expired(&self, now_ms: i64) -> Result<(), StoreError> {
        self.call(move |conn| purge_expired(conn, now_ms)).await
    }

    /// `verify(presented secret, salt, stored hash)`, the argument order of `loom_keys::verify_secret`, runs inside the transaction,
    /// once, only for a code that passed every other check. An `Err` is never a reply: the caller answers it exactly as a `Rejected`.
    pub async fn pairing_redeem(
        &self,
        input: RedeemInput,
        now_ms: i64,
        verify: impl FnOnce(&str, &str, &str) -> bool + Send + 'static,
    ) -> Result<Redeemed, StoreError> {
        self.call(move |conn| redeem(conn, &input, now_ms, verify)).await
    }
}

#[cfg(test)]
mod tests;
