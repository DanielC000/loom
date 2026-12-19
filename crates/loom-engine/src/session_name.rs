//! The `-n <name>` a fresh claude session is given so it is legible in the resume picker. TS: `pty/session-name.ts` (card f9b47cd1). Loom resumes by
//! engine session id, never by this name, so nothing depends on the exact string; the version gate on the flag is `session_name_gate`.

use loom_contract::enums::SessionRole;
use loom_contract::number::{is_js_space, js_trim};
use unicode_normalization::UnicodeNormalization;

const PREFIX: &str = "loom";
const MAX_PROJECT_SEG: usize = 16;
const MAX_AGENT_SEG: usize = 12;
const MAX_TASK_SEG: usize = 16;

/// The canonical worker rig names and their short slug (matched on the trimmed, lower-cased agent name).
const AGENT_SHORT_SLUG: [(&str, &str); 8] = [
    ("dev", "dev"),
    ("bugfix", "bugfix"),
    ("qa tester", "qa"),
    ("web designer", "webdesign"),
    ("code reviewer", "review"),
    ("planning & triage", "planning"),
    ("docs & vault", "docs"),
    ("content strategy", "content"),
];

/// Lower-case, ASCII-fold (NFKD, then drop the combining marks U+0300-U+036F), every run of non `[a-z0-9]` to one `-`, trim the dashes, cap to
/// `max_len` (re-trimming a dash the cut leaves). An empty result is `fallback`.
pub fn slugify(input: &str, max_len: usize, fallback: &str) -> String {
    let folded: String = input.nfkd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)).collect::<String>().to_lowercase();
    let mut slug = String::new();
    for c in folded.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            slug.push(c);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let mut slug = slug.trim_matches('-').to_owned();
    slug.truncate(max_len);
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() {
        fallback.to_owned()
    } else {
        slug.to_owned()
    }
}

fn role_tag(role: Option<&SessionRole>) -> &'static str {
    match role {
        Some(SessionRole::Manager) => "mgr",
        Some(SessionRole::Assistant) => "comp",
        Some(SessionRole::Setup) => "setup",
        Some(SessionRole::Auditor) => "audit",
        Some(SessionRole::WorkspaceAuditor) => "wsaudit",
        _ => "run",
    }
}

/// `loom-<project>-<tag>`: every role but worker and platform. No role (a plain session) and an unlisted role are the `run` tag.
pub fn role_session_name(role: Option<&SessionRole>, project_name: &str) -> String {
    format!("{PREFIX}-{}-{}", slugify(project_name, MAX_PROJECT_SEG, "project"), role_tag(role))
}

/// `loom-<project>-<agent>-<task>`; a missing or empty task title is the fixed segment `adhoc`.
pub fn worker_session_name(project_name: &str, agent_name: &str, task_title: Option<&str>) -> String {
    let agent_key = js_trim(agent_name).to_lowercase();
    let agent = match AGENT_SHORT_SLUG.iter().find(|(name, _)| *name == agent_key) {
        Some((_, slug)) => (*slug).to_owned(),
        None => slugify(agent_name, MAX_AGENT_SEG, "agent"),
    };
    let task = match task_title.filter(|title| !title.is_empty()) {
        Some(title) => {
            let words: Vec<&str> = js_trim(title).split(is_js_space).filter(|word| !word.is_empty()).take(3).collect();
            slugify(&words.join(" "), MAX_TASK_SEG, "task")
        }
        None => "adhoc".to_owned(),
    };
    format!("{PREFIX}-{}-{agent}-{task}", slugify(project_name, MAX_PROJECT_SEG, "project"))
}

#[cfg(test)]
mod tests;
