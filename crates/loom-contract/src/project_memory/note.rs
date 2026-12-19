//! One note rendered into the digest: its header, its body cut to a lead or a floor rule, and the live annotation lines. TS: `noteBlock`,
//! `floorRuleLine`, `leadOrWhole`, `closeOpenFence` (sessions/project-memory-recall.ts:174-258). Title, body and annotations are agent-written, so each
//! is neutralised after its cut and before it is sized; the stored note is never edited.
//! @decision 7c74acd8 — a never-drop note guarantees reachability (title, one rule line, key), not its full body; a note the kickoff cites renders whole.

use crate::current_plan::{neutralise_relayed, slice_by_code_points};
use crate::memory::ProjectMemoryEntry;
use crate::number::{is_js_space, js_length, js_trim};

use super::text::{collapse_whitespace, js_trim_end};

pub const NEVER_DROP_TAG: &str = "never-drop";
pub const FLOOR_RULE_MAX_CHARS: usize = 240;
pub const FLOOR_SHORT_NOTE_MAX_CHARS: usize = 400;
/// A non-floor note longer than this renders as its lead plus a pointer.
pub const DIGEST_NOTE_TRUNCATE_OVER_CHARS: usize = 1500;
pub const DIGEST_NOTE_LEAD_TARGET_CHARS: usize = 500;
pub const DIGEST_NOTE_LEAD_MAX_CHARS: usize = 900;

pub fn is_never_drop(note: &ProjectMemoryEntry) -> bool {
    note.tags.iter().any(|tag| tag == NEVER_DROP_TAG)
}

/// `[v{version}, {YYYY-MM-DD}]` content: the note's own counter and the day it was last updated.
fn version_stamp(note: &ProjectMemoryEntry) -> String {
    format!("v{}, {}", note.version, slice_by_code_points(&note.updated_at, 10))
}

/// A key as the digest shows it. Keys are agent-written like the rest of a note; the write path's charset keeps a frame out of one, and this keeps it
/// out of one that reached the store another way.
pub fn safe_key(key: &str) -> String {
    neutralise_relayed(key)
}

/// The title as the header shows it: one line, neutralised, and the key when nothing is left.
pub fn header_title(note: &ProjectMemoryEntry) -> String {
    let title = neutralise_relayed(&collapse_whitespace(&note.title));
    if title.is_empty() {
        safe_key(&note.key)
    } else {
        title
    }
}

/// `full` renders the whole body (a note the kickoff cites by key); otherwise a never-drop note is its floor rule and any other is its lead.
pub fn note_block(note: &ProjectMemoryEntry, annotations: &[String], full: bool) -> String {
    let text = js_trim(&note.text);
    let body = if full {
        text.to_owned()
    } else if is_never_drop(note) {
        floor_rule_line(note)
    } else {
        lead_or_whole(text, &note.key)
    };
    let mut lines =
        vec![format!("### {} ({}) [{}]", header_title(note), safe_key(&note.key), version_stamp(note)), neutralise_relayed(&body)];
    lines.extend(annotations.iter().map(|line| neutralise_relayed(line)));
    lines.join("\n")
}

/// Closes a code fence a cut left open (an odd count of three-backtick markers) so an excerpt cannot swallow the rest of the kickoff.
fn close_open_fence(excerpt: String) -> String {
    if excerpt.matches("```").count() % 2 == 1 {
        format!("{excerpt}\n```")
    } else {
        excerpt
    }
}

fn is_word_byte(byte: Option<&u8>) -> bool {
    byte.is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

/// `/^\*\*\s*(?:v\d+\b|Est\.|Established\b|\d{4}-\d{2}-\d{2})|^\d{4}-\d{2}-\d{2}\s*$/i`: a provenance stamp line, which is never a rule.
fn is_provenance_line(line: &str) -> bool {
    let is_date = |s: &str| {
        let b = s.as_bytes();
        b.len() >= 10 && b[..10].iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() })
    };
    if is_date(line) && line[10..].chars().all(is_js_space) {
        return true;
    }
    let Some(rest) = line.strip_prefix("**") else { return false };
    let rest = rest.trim_start_matches(is_js_space);
    let b = rest.as_bytes();
    let lower = |len: usize| rest.get(..len).map(str::to_ascii_lowercase);
    if b.first().is_some_and(|c| c.eq_ignore_ascii_case(&b'v')) {
        let digits = b[1..].iter().take_while(|c| c.is_ascii_digit()).count();
        if digits > 0 && !is_word_byte(b.get(1 + digits)) {
            return true;
        }
    }
    lower(4).as_deref() == Some("est.") || (lower(11).as_deref() == Some("established") && !is_word_byte(b.get(11))) || is_date(rest)
}

fn starts_fence(line: &str) -> bool {
    line.starts_with("```") || line.starts_with("~~~")
}

/// `/^#{1,6}\s/`: a markdown heading line.
fn is_heading(line: &str) -> bool {
    let hashes = line.bytes().take_while(|b| *b == b'#').count();
    (1..=6).contains(&hashes) && line[hashes..].chars().next().is_some_and(is_js_space)
}

/// A never-drop note's body: the whole of a short note, else its first quote or content line (never a heading, a provenance stamp, a fence or anything
/// inside one), cut to {@link FLOOR_RULE_MAX_CHARS}, then a pointer to `memory_read`.
pub fn floor_rule_line(note: &ProjectMemoryEntry) -> String {
    let text = js_trim(&note.text);
    if js_length(text) <= FLOOR_SHORT_NOTE_MAX_CHARS {
        return text.to_owned();
    }
    let mut rule = String::new();
    let mut in_fence = false;
    for raw in text.split('\n') {
        let line = js_trim(raw);
        if line.is_empty() {
            continue;
        }
        if starts_fence(line) {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        let content = if line.starts_with('>') { line.trim_start_matches(|c: char| c == '>' || is_js_space(c)) } else { line };
        if content.is_empty() || is_heading(content) || is_provenance_line(content) || starts_fence(content) {
            continue;
        }
        rule = content.to_owned();
        break;
    }
    if js_length(&rule) > FLOOR_RULE_MAX_CHARS {
        rule = close_open_fence(format!("{}…", js_trim_end(slice_by_code_points(&rule, FLOOR_RULE_MAX_CHARS))));
    }
    let pointer = format!("[… `memory_read` {} for the full note]", safe_key(&note.key));
    if rule.is_empty() {
        pointer
    } else {
        format!("{rule}\n{pointer}")
    }
}

/// `text.split(/\r?\n[ \t]*\r?\n/)`.
fn paragraphs(text: &str) -> Vec<&str> {
    let bytes = text.as_bytes();
    let mut parts = Vec::new();
    let (mut start, mut at) = (0, 0);
    while at < bytes.len() {
        match blank_line_end(bytes, at) {
            Some(end) => {
                parts.push(&text[start..at]);
                start = end;
                at = end;
            }
            None => at += 1,
        }
    }
    parts.push(&text[start..]);
    parts
}

fn blank_line_end(bytes: &[u8], at: usize) -> Option<usize> {
    let mut i = at + usize::from(bytes.get(at) == Some(&b'\r'));
    if bytes.get(i) != Some(&b'\n') {
        return None;
    }
    i += 1;
    while matches!(bytes.get(i), Some(b' ' | b'\t')) {
        i += 1;
    }
    i += usize::from(bytes.get(i) == Some(&b'\r'));
    (bytes.get(i) == Some(&b'\n')).then_some(i + 1)
}

/// The lead of `text` (whole paragraphs until {@link DIGEST_NOTE_LEAD_TARGET_CHARS}, hard-cut at {@link DIGEST_NOTE_LEAD_MAX_CHARS} on a line
/// boundary past the half), then a pointer naming the omitted size; `text` itself when it is short or the lead would not be shorter.
pub fn lead_or_whole(text: &str, key: &str) -> String {
    let total = js_length(text);
    if total <= DIGEST_NOTE_TRUNCATE_OVER_CHARS {
        return text.to_owned();
    }
    let mut lead = String::new();
    for paragraph in paragraphs(text) {
        lead = if lead.is_empty() { paragraph.to_owned() } else { format!("{lead}\n\n{paragraph}") };
        if js_length(&lead) >= DIGEST_NOTE_LEAD_TARGET_CHARS {
            break;
        }
    }
    if js_length(&lead) > DIGEST_NOTE_LEAD_MAX_CHARS {
        let cut = slice_by_code_points(&lead, DIGEST_NOTE_LEAD_MAX_CHARS);
        let line_break = cut.rfind('\n').filter(|at| js_length(&cut[..*at]) > DIGEST_NOTE_LEAD_MAX_CHARS / 2);
        lead = js_trim_end(line_break.map_or(cut, |at| &cut[..at])).to_owned();
    }
    if js_length(&lead) >= total {
        return text.to_owned();
    }
    let lead = close_open_fence(lead);
    format!("{lead}\n[… {} more chars omitted — `memory_read` {} for the full note]", total as i64 - js_length(&lead) as i64, safe_key(key))
}
