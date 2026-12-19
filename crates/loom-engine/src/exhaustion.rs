//! Reading the end of an engine transcript for the "Prompt is too long" context-exhaustion record, and for evidence the session recovered.
//! TS: `detectContextExhaustionInTail`, `hasRecoveryEvidenceInTail` (`pty/claude-transcript.ts`, decisions 66ff7321 and 5f825506) and
//! `readTailBytes` (`orchestration/context-exhaustion.ts`). What to DO with a match is the orchestration layer's.

#![allow(clippy::disallowed_methods, reason = "synchronous file work that callers run on the blocking pool")]

use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use loom_contract::iso_date::parse_iso_ms;
use loom_contract::js_json::parse_js_value;
use loom_contract::number::{is_js_space, js_trim};
use serde_json::Value;

/// How much of a transcript's end the detector reads.
pub const CONTEXT_EXHAUSTION_TAIL_BYTES: u64 = 65_536;

/// The text a terminal exhaustion record starts with, matched case-insensitively. Add a future variant here; never widen the record-shape
/// test to "any API error", since every other class (rate limit, billing, overload) is a different condition.
const EXHAUSTION_TEXT_PREFIXES: [&str; 1] = ["Prompt is too long"];

/// The terminal context-exhaustion record found in a tail.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextExhaustion {
    /// The record's own `error` field verbatim, when it is a string: recorded, never required to equal a value.
    pub error: Option<String>,
    pub matched_text: String,
}

/// The last `max_bytes` of `file` (the whole file when shorter), decoded lossily: the cut may land inside a character. An unreadable or
/// empty file is `""`.
pub fn read_tail(file: &Path, max_bytes: u64) -> String {
    read_tail_bytes(file, max_bytes).map(|bytes| String::from_utf8_lossy(&bytes).into_owned()).unwrap_or_default()
}

fn read_tail_bytes(file: &Path, max_bytes: u64) -> std::io::Result<Vec<u8>> {
    let mut opened = fs::File::open(file)?;
    let size = opened.metadata()?.len();
    let start = size.saturating_sub(max_bytes);
    opened.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    opened.take(size - start).read_to_end(&mut bytes)?;
    Ok(bytes)
}

fn lines(tail: &str) -> impl Iterator<Item = Value> + '_ {
    // The first line of a byte-bounded tail may be a truncated fragment; a line that is not JSON is skipped, not a failure.
    tail.split('\n').map(js_trim).filter(|line| !line.is_empty()).filter_map(parse_js_value)
}

fn starts_with_ignore_case(text: &str, prefix: &str) -> bool {
    text.get(..prefix.len()).is_some_and(|head| head.eq_ignore_ascii_case(prefix))
}

fn is_tool_result_only(content: &[Value]) -> bool {
    !content.is_empty() && content.iter().all(|b| b.is_object() && b.get("type").and_then(Value::as_str) == Some("tool_result"))
}

fn starts_with_command_echo(text: &str) -> bool {
    text.trim_start_matches(is_js_space).starts_with("<command-name>")
}

/// A new human-authored turn: a `type:"user"` line that is not CLI bookkeeping (`isMeta`), not a typed slash-command echo, and not purely
/// `tool_result` blocks (those belong to the turn the marker already ended).
fn is_genuine_user_turn(line: &Value) -> bool {
    if line.get("type").and_then(Value::as_str) != Some("user") || line.get("isMeta") == Some(&Value::Bool(true)) {
        return false;
    }
    match line.get("message").and_then(|m| m.get("content")) {
        Some(Value::String(text)) => !starts_with_command_echo(text),
        Some(Value::Array(content)) => {
            let first_is_echo = content.first().is_some_and(|first| {
                first.get("type").and_then(Value::as_str) == Some("text")
                    && first.get("text").and_then(Value::as_str).is_some_and(starts_with_command_echo)
            });
            !first_is_echo && !is_tool_result_only(content)
        }
        _ => false,
    }
}

fn is_compact_boundary_or_summary(line: &Value) -> bool {
    match line.get("type").and_then(Value::as_str) {
        Some("summary") => true,
        Some("system") => line.get("subtype").and_then(Value::as_str) == Some("compact_boundary"),
        _ => false,
    }
}

/// The exhaustion record in `tail`, when it is still the end of the story: a `type:"assistant"` line with model `<synthetic>`,
/// `isApiErrorMessage:true` and a first text block starting with a known exhaustion text, that no later real assistant line, genuine user
/// turn, summary or compact boundary has superseded. `not_before_ms` rejects a record PROVABLY older than the current turn; a missing or
/// unreadable timestamp, or no cutoff, keeps the record (decision 5f825506).
pub fn detect_context_exhaustion_in_tail(tail: &str, not_before_ms: Option<f64>) -> Option<ContextExhaustion> {
    let mut latest = None;
    for line in lines(tail) {
        if line.get("type").and_then(Value::as_str) == Some("assistant") {
            latest = exhaustion_of(&line, not_before_ms);
        } else if is_genuine_user_turn(&line) || is_compact_boundary_or_summary(&line) {
            latest = None;
        }
    }
    latest
}

fn exhaustion_of(line: &Value, not_before_ms: Option<f64>) -> Option<ContextExhaustion> {
    let message = line.get("message");
    let text = message
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)
        .and_then(|content| content.first())
        .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
        .and_then(|block| block.get("text"))
        .and_then(Value::as_str)?;
    let synthetic_error = message.and_then(|m| m.get("model")).and_then(Value::as_str) == Some("<synthetic>")
        && line.get("isApiErrorMessage") == Some(&Value::Bool(true))
        && EXHAUSTION_TEXT_PREFIXES.iter().any(|prefix| starts_with_ignore_case(text, prefix));
    if !synthetic_error {
        return None;
    }
    let stamped = line.get("timestamp").and_then(Value::as_str).and_then(parse_iso_ms);
    if matches!((not_before_ms, stamped), (Some(cutoff), Some(at)) if at < cutoff) {
        return None;
    }
    Some(ContextExhaustion { error: line.get("error").and_then(Value::as_str).map(str::to_owned), matched_text: text.to_owned() })
}

/// Positive evidence in `tail` that the session produced real output: after the latest exhaustion marker (or anywhere, with none in the
/// tail) a non-synthetic assistant line, a summary, or a compact boundary. A user line never counts, and an empty or unparseable tail is
/// "keep watching", not "recovered".
pub fn has_recovery_evidence_in_tail(tail: &str) -> bool {
    let mut evidence = false;
    for line in lines(tail) {
        if line.get("type").and_then(Value::as_str) == Some("assistant") {
            let synthetic = line.get("message").and_then(|m| m.get("model")).and_then(Value::as_str) == Some("<synthetic>")
                || line.get("isApiErrorMessage") == Some(&Value::Bool(true));
            evidence = !synthetic;
        } else if is_compact_boundary_or_summary(&line) {
            evidence = true;
        }
    }
    evidence
}

#[cfg(test)]
mod tests;
