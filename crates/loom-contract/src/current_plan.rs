//! The text rules of the per-project "current plan" block (`orchestration.kickoffPlanFile`): which configured paths are acceptable, how a file's
//! text is capped, and how it is framed so it cannot forge a Loom frame. TS: `sessions/current-plan.ts` (the pure half); the read-time confinement
//! lives in the `loom` crate. Lengths are UTF-16 units, as JavaScript counts them.

use crate::control_chars::strip_control_chars;
use crate::number::{js_length, js_trim};

mod frame_tables;
mod neutralise;

use neutralise::neutralise_loom_frames;

/// Agent-written text relayed under a Loom frame: stripped of control characters, then made unable to forge a frame. The ONLY way outside this crate to
/// neutralise, so no caller can skip the strip. Escape the body only, never Loom's own prefix. No length cap: the caller's producer owns it.
/// @decision 53ac8b8c — never re-widen `neutralise_loom_frames`; a new caller goes through here.
pub fn neutralise_relayed(text: &str) -> String {
    neutralise_loom_frames(&strip_control_chars(text))
}

/// Max chars of the plan injected; a fixed constant, never a config knob.
pub const KICKOFF_PLAN_MAX_CHARS: usize = 8000;
/// Bytes read from disk before the char cap applies.
pub const READ_CAP_BYTES: u64 = 1024 * 1024;
const MAX_PATH_CHARS: usize = 512;
const STAMP_SEPARATOR: &str = " \u{b7} ";
pub const CURRENT_PLAN_CLOSE: &str = "[/loom:current-plan]";
pub const CURRENT_PLAN_FRAME: &str = "This is the project's CURRENT plan, read live from the primary checkout. Authority order: hard limits (the project's CLAUDE.md, your \
brief) > this plan > project memory notes. If a memory note conflicts with this plan, follow the plan and name the conflict in your report.";

/// Why a plan is not injected; the note names exactly one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unavailable {
    Missing,
    OutsideRepo,
    Ignored,
    NotAFile,
    Hardlinked,
    Unreadable,
}

impl Unavailable {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::OutsideRepo => "outside-repo",
            Self::Ignored => "ignored",
            Self::NotAFile => "not-a-file",
            Self::Hardlinked => "hardlinked",
            Self::Unreadable => "unreadable",
        }
    }
}

/// Zero-width, bidi and format characters: invisible in a diff review, so none may sit in a path or survive in a plan body.
fn is_invisible(c: char) -> bool {
    matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{2069}' | '\u{feff}')
}

/// A character that may not appear in a configured path, since the path is echoed into the stamp.
fn is_unsafe_path_char(c: char) -> bool {
    matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}' | '\u{2028}' | '\u{2029}' | ']') || is_invisible(c)
}

pub fn has_unsafe_path_chars(s: &str) -> bool {
    s.chars().any(is_unsafe_path_char) || s.contains(STAMP_SEPARATOR)
}

/// The refusals of a configured path, in the order they are checked; the first one that holds is the one reported.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathProblem {
    UnsafeChars,
    Blank,
    NotRelative,
    DotDot,
    DotGit,
    TooLong,
}

impl PathProblem {
    pub fn message(self) -> &'static str {
        match self {
            Self::UnsafeChars => "kickoffPlanFile must not contain control, invisible/bidi format or ` \u{b7} ` characters, or a `]`",
            Self::Blank => "kickoffPlanFile must be a non-blank path without leading/trailing whitespace",
            Self::NotRelative => "kickoffPlanFile must be repo-relative (an absolute or drive-qualified path is not allowed)",
            Self::DotDot => "kickoffPlanFile must not contain a `..` segment",
            Self::DotGit => "kickoffPlanFile must not point into the .git directory",
            Self::TooLong => "kickoffPlanFile is too long (max 512 chars)",
        }
    }
}

fn is_rooted_or_drive(raw: &str) -> bool {
    let mut chars = raw.chars();
    match (chars.next(), chars.next()) {
        (Some('/' | '\\'), _) => true,
        (Some(c), Some(':')) => c.is_ascii_alphabetic(),
        _ => false,
    }
}

fn segments(raw: &str) -> impl Iterator<Item = &str> {
    raw.split(['/', '\\']).filter(|s| !s.is_empty())
}

/// `None` when `raw` is an acceptable configured path. Syntactic only: the realpath, regular-file and not-ignored checks run at read time.
pub fn path_problem(raw: &str) -> Option<PathProblem> {
    if has_unsafe_path_chars(raw) {
        return Some(PathProblem::UnsafeChars);
    }
    if js_trim(raw) != raw || raw.is_empty() {
        return Some(PathProblem::Blank);
    }
    if is_rooted_or_drive(raw) {
        return Some(PathProblem::NotRelative);
    }
    if segments(raw).any(|s| s == "..") {
        return Some(PathProblem::DotDot);
    }
    if segments(raw).any(|s| s.to_lowercase() == ".git") {
        return Some(PathProblem::DotGit);
    }
    (js_length(raw) > MAX_PATH_CHARS).then_some(PathProblem::TooLong)
}

/// The one-line note for a plan that cannot be injected. A path with unsafe characters is never echoed.
pub fn unavailable_note(rel: &str, class: Unavailable) -> String {
    let shown = if has_unsafe_path_chars(rel) { "<unprintable path>" } else { rel };
    format!("[loom:current-plan {shown} unavailable: {}]", class.as_str())
}

/// The longest prefix of at most `max` UTF-16 units that does not split a surrogate pair.
pub fn slice_by_code_points(text: &str, max: usize) -> &str {
    let mut units = 0;
    for (at, c) in text.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &text[..at];
        }
    }
    text
}

/// What was read of the file, ready to frame: its decoded text and whether the read stopped at the byte cap.
pub struct PlanRead<'a> {
    pub rel: &'a str,
    pub mtime_iso: &'a str,
    pub head: &'a str,
    pub text: &'a str,
    pub oversize: bool,
}

/// The framed block: stripped, capped with an in-band marker, neutralised, stamped.
pub fn assemble_block(read: &PlanRead<'_>) -> String {
    let text = strip_control_chars(read.text);
    let total = js_length(&text);
    let body = if total > KICKOFF_PLAN_MAX_CHARS || read.oversize {
        let kept = slice_by_code_points(&text, KICKOFF_PLAN_MAX_CHARS);
        format!("{kept}\n[truncated: showing {} of {total}{} chars]", js_length(kept), if read.oversize { "+" } else { "" })
    } else {
        text
    };
    let body = neutralise_loom_frames(&body);
    format!(
        "[loom:current-plan {} \u{b7} mtime {} \u{b7} HEAD {}] {CURRENT_PLAN_FRAME}\n\n{body}\n{CURRENT_PLAN_CLOSE}",
        read.rel, read.mtime_iso, read.head
    )
}

#[cfg(test)]
mod tests;
