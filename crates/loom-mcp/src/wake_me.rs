//! `wake_me`: one-shot self-scheduled wake-ups. TS: the tool at mcp/server.ts:813-842 and `WakeService.schedule` (orchestration/wake.ts:125-170).
//! A wake is only scheduled here; it fires, resumes a stopped session and is cancelled elsewhere.
//!
//! Not ported: the companion route a wake captures from the session's active turn (`getActiveTurnOrigin`), because no companion turn exists yet, so
//! the wake carries none; and the reference's `session not found` check, which the caller's own authorization already makes.

use loom_contract::enums::SessionRole;
use loom_contract::iso_date::parse_iso_ms;
use loom_contract::number::js_trim;
use loom_store::{iso_from_millis, Store, WakeRow};
use rmcp::ErrorData as McpError;
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::auth::McpCaller;
use crate::handler::{args, not_null, store_error};
use crate::output::{data, ToolOutput};
use crate::supersession::retired_caller_message;
use crate::time_echo::{now_echo, now_ms, with_wake_time_echo};

const MIN_DELAY_SECONDS: f64 = 30.0;
const MAX_DELAY_SECONDS: f64 = 24.0 * 60.0 * 60.0;
const MAX_PENDING_PER_SESSION: i64 = 10;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct WakeArgs {
    #[serde(default, deserialize_with = "not_null")]
    delay_seconds: Option<f64>,
    #[serde(default, deserialize_with = "not_null")]
    minutes: Option<f64>,
    #[serde(default, deserialize_with = "not_null")]
    wake_at: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    note: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    reason: Option<String>,
}

#[derive(Debug, PartialEq)]
struct Planned {
    wake_at_ms: i64,
    note: String,
}

/// `new Date(text)` for a `wakeAt`: an ISO-shaped date-time with an explicit zone. V8 also reads a lowercase `t` or `z`, a space for the `T`
/// and `+HHMM`, which `parse_iso_ms` (the transcript reader's stricter parse) does not, so they are spelled in its form first. A date-time with
/// no zone (V8 reads it as host-local time, which no crate here knows) and non-ISO text stay refused.
fn parse_wake_at(text: &str) -> Option<f64> {
    let Some(separator) = text.find([' ', 't', 'T']) else { return parse_iso_ms(text) };
    let mut spelled = text.to_owned();
    spelled.replace_range(separator..=separator, "T");
    if spelled.ends_with('z') {
        spelled.truncate(spelled.len() - 1);
        spelled.push('Z');
    }
    let bytes = spelled.as_bytes();
    if let Some(sign) = bytes.len().checked_sub(5).filter(|&at| at > separator + 5 && matches!(bytes[at], b'+' | b'-')) {
        if bytes[sign + 1..].iter().all(u8::is_ascii_digit) {
            spelled.insert(sign + 3, ':');
        }
    }
    parse_iso_ms(&spelled)
}

/// Validates a request against `now_ms` in the reference's order: the note, the one-of rule, the number, the window.
fn plan(args: &WakeArgs, now_ms: i64) -> Result<Planned, String> {
    let note = js_trim(args.note.as_deref().or(args.reason.as_deref()).unwrap_or("")).to_owned();
    if note.is_empty() {
        return Err("note (or reason) is required (it's the message you'll be re-prompted with on wake)".to_owned());
    }
    let relative = args.delay_seconds.is_some() || args.minutes.is_some();
    if relative == args.wake_at.is_some() {
        return Err("provide exactly one of delaySeconds/minutes or wakeAt".to_owned());
    }
    let now = now_ms as f64;
    let wake_at_ms = match (&args.wake_at, args.delay_seconds, args.minutes) {
        (Some(text), _, _) => parse_wake_at(text).ok_or("wakeAt must be a valid ISO timestamp")?,
        (None, delay, minutes) => {
            let seconds = delay.or(minutes.map(|m| m * 60.0)).unwrap_or(f64::NAN);
            if !seconds.is_finite() {
                return Err("delaySeconds/minutes must be a number".to_owned());
            }
            now + seconds * 1000.0
        }
    };
    let delta_seconds = (wake_at_ms - now) / 1000.0;
    if delta_seconds < MIN_DELAY_SECONDS {
        return Err(format!("wake must be at least {MIN_DELAY_SECONDS}s out (use it to wait, not to poll)"));
    }
    if delta_seconds > MAX_DELAY_SECONDS {
        return Err(format!("wake must be within {MAX_DELAY_SECONDS}s (~24h); for longer cadences use a schedule"));
    }
    Ok(Planned { wake_at_ms: wake_at_ms.trunc() as i64, note })
}

fn error_with_clock(message: impl Into<String>, now: i64) -> ToolOutput {
    let mut out = Map::new();
    out.insert("error".into(), json!(message.into()));
    out.extend(now_echo(now));
    data(&Value::Object(out))
}

/// `wake_me`. A manager that a recycle is retiring is refused: a wake it scheduled would fire into a dying predecessor (decision 92c20eb9). Only the
/// manager role is covered, as the other roles' recycled-wake behaviour was never analysed.
pub(crate) async fn wake_me(store: &Store, who: &McpCaller, raw: Option<Map<String, Value>>) -> Result<ToolOutput, McpError> {
    let request: WakeArgs = args(raw)?;
    let now = now_ms();
    let session_id = who.session_id();
    if who.role() == Some(&SessionRole::Manager)
        && store.session_superseded_by_recycle(session_id.to_owned()).await.map_err(|e| store_error(&e))?
    {
        let message = retired_caller_message(store, session_id).await.map_err(|e| store_error(&e))?;
        return Ok(error_with_clock(message, now));
    }
    let planned = match plan(&request, now) {
        Ok(planned) => planned,
        Err(message) => return Ok(error_with_clock(message, now)),
    };
    let wake = WakeRow {
        id: uuid::Uuid::new_v4().to_string(),
        session_id: session_id.to_owned(),
        wake_at: iso_from_millis(planned.wake_at_ms),
        note: planned.note,
        created_at: iso_from_millis(now),
        route: None,
    };
    match store.wake_schedule(wake.clone(), MAX_PENDING_PER_SESSION).await.map_err(|e| store_error(&e))? {
        Some(_) => Ok(data(&with_wake_time_echo(&wake.id, planned.wake_at_ms, now))),
        None => Ok(error_with_clock(format!("too many pending wakes (max {MAX_PENDING_PER_SESSION}); cancel one first"), now)),
    }
}

#[cfg(test)]
mod tests;
