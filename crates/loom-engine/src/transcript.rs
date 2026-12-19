//! Finding and reading the engine's transcript: the JSONL file `claude` writes for a session, under `<config dir>/projects/<project dir>/`.
//! TS: `pty/claude-transcript.ts` (decision 2b099e48: this module owns every transcript path and wire-format assumption).
//!
//! Synchronous file work for the blocking pool. Nothing here throws: a missing, unreadable or half-written file reads as "no turns".

#![allow(clippy::disallowed_methods, reason = "synchronous file work that callers run on the blocking pool")]

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use loom_contract::iso_date::parse_iso_ms;
use loom_contract::js_json::parse_js_value;
use loom_contract::number::{js_json_round_trip, js_length, js_string, js_trim};
use serde_json::Value;

use crate::claude_config::ClaudeDirs;
use crate::fspath::resolve;

/// How many resolved fallback-scan hits [`TranscriptResolver`] remembers.
pub const RESOLVED_PATH_CACHE_MAX: usize = 500;

/// Per-tool-result body cap, in UTF-16 units, kept in a rendered turn.
pub const TOOL_RESULT_BODY_CAP: usize = 2048;

/// The project directory name the engine files a working directory's transcripts under: every UTF-16 unit that is not an ASCII letter or
/// digit becomes `-`, so a character above U+FFFF becomes two (a regex over a JavaScript string works on units).
pub fn encode_project_dir(cwd: &Path) -> String {
    let mut out = String::new();
    for c in resolve(cwd).to_string_lossy().chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else {
            out.extend(std::iter::repeat_n('-', c.len_utf16()));
        }
    }
    out
}

/// An engine session id as a file name: a plain token, so it can never name another directory. The engine mints UUIDs.
fn is_file_token(id: &str) -> bool {
    !id.is_empty() && !id.starts_with('.') && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

const MAX_ENGINE_SESSION_ID_LEN: usize = 128;

/// Whether `id`, reported by a hook, is safe to keep and to place after `--resume`: exactly `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, the rule the
/// TS port adopts in card 165c2ee4, so both ports accept and refuse the same ids.
/// @decision 4e4df2a2 — the engine mints UUIDs but the fake engine echoes a planted `--resume` id, so the shape is not pinned to a UUID.
pub fn is_engine_session_id(id: &str) -> bool {
    id.len() <= MAX_ENGINE_SESSION_ID_LEN && id.starts_with(|c: char| c.is_ascii_alphanumeric()) && is_file_token(id)
}

/// The COMPUTED path of a session's transcript: `<projects root>/<encoded cwd>/<id>.jsonl`. `None` for an id that is not a plain token.
pub fn engine_transcript_path(dirs: &ClaudeDirs, cwd: &Path, engine_session_id: &str) -> Option<PathBuf> {
    is_file_token(engine_session_id).then(|| dirs.projects_root().join(encode_project_dir(cwd)).join(format!("{engine_session_id}.jsonl")))
}

#[derive(Default)]
struct Hits {
    paths: HashMap<String, PathBuf>,
    /// Least recently used first.
    order: VecDeque<String>,
}

impl Hits {
    fn touch(&mut self, id: &str, path: PathBuf) {
        self.order.retain(|known| known != id);
        self.order.push_back(id.to_owned());
        self.paths.insert(id.to_owned(), path);
        if self.order.len() > RESOLVED_PATH_CACHE_MAX {
            if let Some(oldest) = self.order.pop_front() {
                self.paths.remove(&oldest);
            }
        }
    }

    fn forget(&mut self, id: &str) {
        self.order.retain(|known| known != id);
        self.paths.remove(id);
    }
}

/// Locates a session's transcript file. The computed path is tried first; otherwise `<projects root>/*/<id>.jsonl` is scanned, because the
/// engine's directory encoding has changed before and a rotated session lands in a directory that was already listed. The id is a globally
/// unique UUID, so a hit is unambiguous. A bounded cache remembers scan hits (refreshed on use, least recently used out first); the listing
/// itself is never cached, since a rotation writes into a directory a cached listing already covers (decision f432cbb8).
#[derive(Default)]
pub struct TranscriptResolver {
    hits: Mutex<Hits>,
}

impl TranscriptResolver {
    pub fn new() -> Self {
        Self::default()
    }

    fn hits(&self) -> std::sync::MutexGuard<'_, Hits> {
        self.hits.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn resolve(&self, dirs: &ClaudeDirs, cwd: &Path, engine_session_id: &str) -> Option<PathBuf> {
        let direct = engine_transcript_path(dirs, cwd, engine_session_id)?;
        if direct.exists() {
            return Some(direct);
        }
        let cached = self.hits().paths.get(engine_session_id).cloned();
        if let Some(cached) = cached {
            if cached.exists() {
                self.hits().touch(engine_session_id, cached.clone());
                return Some(cached);
            }
            self.hits().forget(engine_session_id);
        }
        let root = dirs.projects_root();
        let found = fs::read_dir(&root)
            .ok()?
            .flatten()
            .map(|entry| entry.path().join(format!("{engine_session_id}.jsonl")))
            .find(|candidate| candidate.exists())?;
        self.hits().touch(engine_session_id, found.clone());
        Some(found)
    }

    /// Whether a session is still resumable: its transcript file exists.
    pub fn exists(&self, dirs: &ClaudeDirs, cwd: &Path, engine_session_id: &str) -> bool {
        self.resolve(dirs, cwd, engine_session_id).is_some()
    }
}

/// Every engine session id that has a transcript anywhere under `root`, in one pass (a bulk "which of these are still resumable" sweep).
/// A missing root is an empty set.
pub fn list_all_transcript_ids(root: &Path) -> HashSet<String> {
    let mut ids = HashSet::new();
    let Ok(projects) = fs::read_dir(root) else { return ids };
    for project in projects.flatten() {
        let Ok(files) = fs::read_dir(project.path()) else { continue };
        for file in files.flatten() {
            if let Some(id) = file.file_name().to_str().and_then(|name| name.strip_suffix(".jsonl")) {
                ids.insert(id.to_owned());
            }
        }
    }
    ids
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnRole {
    User,
    Assistant,
    ToolResult,
}

impl TurnRole {
    pub fn as_str(self) -> &'static str {
        match self {
            TurnRole::User => "user",
            TurnRole::Assistant => "assistant",
            TurnRole::ToolResult => "tool_result",
        }
    }
}

/// One rendered turn. `ts` is the line's own timestamp, present only when asked for and the line carried a readable one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranscriptTurn {
    pub role: TurnRole,
    pub text: String,
    pub ts: Option<String>,
}

/// Repairs the engine-side corruption that turns a leading `//` into `\ ` and `/*` into `\*` in a tool result (decision 0045c9df). Only a
/// backslash at the start of a line, after indentation and an optional `<digits><: tab or ->` line-number decoration, is touched.
fn repair_mangled_comment_markers(text: &str) -> String {
    text.split('\n')
        .map(|line| {
            let bytes = line.as_bytes();
            let blank = |from: usize| from + bytes[from..].iter().take_while(|b| matches!(**b, b' ' | b'\t')).count();
            let mut at = blank(0);
            let digits = bytes[at..].iter().take_while(|b| b.is_ascii_digit()).count();
            if digits > 0 && matches!(bytes.get(at + digits), Some(b':' | b'\t' | b'-')) {
                at += digits + 1;
            }
            at = blank(at);
            match &line[at..] {
                rest if rest.starts_with("\\ ") => format!("{}//{}", &line[..at], &rest[1..]),
                rest if rest.starts_with("\\*") => format!("{}/{}", &line[..at], &rest[1..]),
                _ => line.to_owned(),
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The human-readable body of a `tool_result` block, whose content is a string or an array of blocks.
fn tool_result_body(block: &Value) -> String {
    match block.get("content") {
        Some(Value::String(text)) => repair_mangled_comment_markers(text),
        Some(Value::Array(parts)) => {
            let mut texts: Vec<&str> = Vec::new();
            for part in parts {
                match part {
                    Value::String(text) => texts.push(text),
                    Value::Object(_) if part.get("type").and_then(Value::as_str) == Some("text") => {
                        if let Some(text) = part.get("text").and_then(Value::as_str) {
                            texts.push(text);
                        }
                    }
                    Value::Object(_) if part.get("type").and_then(Value::as_str) == Some("image") => texts.push("[image]"),
                    _ => {}
                }
            }
            repair_mangled_comment_markers(&texts.join("\n"))
        }
        _ => String::new(),
    }
}

/// ` {<last 8 UTF-16 units of the id>}` for a non-empty string id, else nothing: a short tag pairing a result with its call.
fn short_tool_tag(id: Option<&Value>) -> String {
    match id.and_then(Value::as_str) {
        Some(id) if !id.is_empty() => {
            let units: Vec<u16> = id.encode_utf16().collect();
            format!(" {{{}}}", String::from_utf16_lossy(&units[units.len().saturating_sub(8)..]))
        }
        _ => String::new(),
    }
}

/// The first `cap` UTF-16 units of `text`; a cut that lands inside a surrogate pair drops the half pair (a Rust string cannot hold it).
fn take_utf16_units(text: &str, cap: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(cap).collect();
    let end = match units.last() {
        Some(last) if (0xD800..0xDC00).contains(last) => units.len() - 1,
        _ => units.len(),
    };
    String::from_utf16_lossy(&units[..end])
}

fn render_tool_result(block: &Value) -> String {
    let tag = short_tool_tag(block.get("tool_use_id"));
    let error = if block.get("is_error") == Some(&Value::Bool(true)) { " (error)" } else { "" };
    let body = tool_result_body(block);
    let body = js_trim(&body);
    if body.is_empty() {
        return format!("-> tool result{tag}{error}");
    }
    let length = js_length(body);
    if length > TOOL_RESULT_BODY_CAP {
        format!(
            "-> tool result{tag}{error}: {}... [+{} chars truncated]",
            take_utf16_units(body, TOOL_RESULT_BODY_CAP),
            length - TOOL_RESULT_BODY_CAP
        )
    } else {
        format!("-> tool result{tag}{error}: {body}")
    }
}

/// A turn's text from its content (a string, or an array of blocks). The markers are ASCII on purpose: a rendered transcript is read on
/// Windows too, where a char-slice of a non-ASCII glyph that does not round-trip cp1252 crashes a downstream print.
fn extract_text(content: Option<&Value>) -> String {
    let blocks = match content {
        Some(Value::String(text)) => return text.clone(),
        Some(Value::Array(blocks)) => blocks,
        _ => return String::new(),
    };
    let mut parts: Vec<String> = Vec::new();
    for block in blocks {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(text) = block.get("text").and_then(Value::as_str) {
                    parts.push(text.to_owned());
                }
            }
            Some("tool_use") => {
                let name = block.get("name").map(js_string).unwrap_or_default();
                let input = block.get("input").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| Value::Object(serde_json::Map::new()));
                let input = serde_json::to_string(&js_json_round_trip(&input)).unwrap_or_default();
                parts.push(format!("[tool]{} {name}({input})", short_tool_tag(block.get("id"))));
            }
            Some("image") => parts.push("[image]".to_owned()),
            Some("tool_result") => parts.push(render_tool_result(block)),
            _ => {}
        }
    }
    parts.join("\n")
}

/// A `type:"user"` line whose content is only `tool_result` blocks is the engine handing a tool's output back, not something a human typed.
fn is_only_tool_results(content: Option<&Value>) -> bool {
    matches!(content, Some(Value::Array(blocks)) if !blocks.is_empty() && blocks.iter().all(|b| b.is_object() && b.get("type").and_then(Value::as_str) == Some("tool_result")))
}

fn turn_of(line: &Value, with_ts: bool) -> Option<TranscriptTurn> {
    let engine_type = line.get("type").and_then(Value::as_str).filter(|t| matches!(*t, "user" | "assistant"))?;
    let content = line.get("message").and_then(|m| m.get("content"));
    let text = extract_text(content);
    if js_trim(&text).is_empty() {
        return None;
    }
    let role = match engine_type {
        "assistant" => TurnRole::Assistant,
        _ if is_only_tool_results(content) => TurnRole::ToolResult,
        _ => TurnRole::User,
    };
    let ts = with_ts.then(|| line_timestamp(line)).flatten();
    Some(TranscriptTurn { role, text, ts })
}

/// The line's own `timestamp` when it is a string `Date.parse` reads (see [`parse_iso_ms`]).
pub fn line_timestamp(line: &Value) -> Option<String> {
    line.get("timestamp").and_then(Value::as_str).filter(|t| parse_iso_ms(t).is_some()).map(str::to_owned)
}

/// The turns of one transcript file, in order. Lines that are blank, not JSON (a half-written last line included) or not a `user` or
/// `assistant` record are skipped; a file that cannot be read whole is no turns.
pub fn parse_transcript_file(file: &Path, with_ts: bool) -> Vec<TranscriptTurn> {
    let Ok(opened) = fs::File::open(file) else { return Vec::new() };
    let mut reader = BufReader::new(opened);
    let mut turns = Vec::new();
    let mut raw = Vec::new();
    loop {
        raw.clear();
        match reader.read_until(b'\n', &mut raw) {
            Ok(0) => return turns,
            Ok(_) => {}
            Err(_) => return Vec::new(),
        }
        let line = String::from_utf8_lossy(&raw);
        if js_trim(&line).is_empty() {
            continue;
        }
        if let Some(turn) = parse_js_value(&line).and_then(|v| turn_of(&v, with_ts)) {
            turns.push(turn);
        }
    }
}

/// A session's transcript as turns; no session, no file or an unreadable one is none.
pub fn read_transcript(
    resolver: &TranscriptResolver,
    dirs: &ClaudeDirs,
    cwd: &Path,
    engine_session_id: &str,
    with_ts: bool,
) -> Vec<TranscriptTurn> {
    resolver.resolve(dirs, cwd, engine_session_id).map_or_else(Vec::new, |file| parse_transcript_file(&file, with_ts))
}

#[cfg(test)]
mod tests;
