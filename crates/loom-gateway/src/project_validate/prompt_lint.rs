//! `lintStalePromptsOnProjectChange` (projects/prompt-lint.ts 93, card 0597e092): after a rename or a repoPath/vaultPath change, which
//! agent startup prompts still quote the OLD value. Warn-only; it never edits a prompt. The reference matches with regular
//! expressions; these are the same matches written out, since the old name is user text.

use loom_contract::agent::Agent;
use loom_contract::project::Project;
use serde_json::{json, Value};

/// The fields of a write that carry a value; `None` was not in the write.
#[derive(Debug, Default)]
pub struct ProjectChange<'a> {
    pub name: Option<&'a str>,
    pub repo_path: Option<&'a str>,
    pub vault_path: Option<&'a str>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Field {
    Name,
    RepoPath,
    VaultPath,
}

impl Field {
    fn wire(self) -> &'static str {
        match self {
            Field::Name => "name",
            Field::RepoPath => "repoPath",
            Field::VaultPath => "vaultPath",
        }
    }
}

#[derive(Debug, PartialEq)]
pub struct StalePromptWarning {
    pub agent_id: String,
    pub agent_name: String,
    pub stale_fields: Vec<&'static str>,
}

impl StalePromptWarning {
    pub fn to_json(&self) -> Value {
        json!({ "agentId": self.agent_id, "agentName": self.agent_name, "staleFields": self.stale_fields })
    }
}

fn to_slashes(s: &str) -> String {
    s.replace('\\', "/")
}

/// A path as a literal substring, whichever slash style either side used.
fn matches_stale_path(prompt: &str, old_path: &str) -> bool {
    to_slashes(prompt).contains(&to_slashes(old_path))
}

fn is_line_end(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// JavaScript's `\s`.
fn is_js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}'
}

/// `(^|/)NAME(?=/|$)` with the multiline flag: the name as a whole path segment, or a whole line.
fn is_path_segment(normalized: &str, name: &str) -> bool {
    normalized.char_indices().filter(|(at, _)| normalized[*at..].starts_with(name)).any(|(at, _)| {
        let before = normalized[..at].chars().next_back();
        let after = normalized[at + name.len()..].chars().next();
        before.is_none_or(|c| c == '/' || is_line_end(c)) && after.is_none_or(|c| c == '/' || is_line_end(c))
    })
}

/// `/pickup\s+NAME\b`: the skill invocation that orients a session by project name.
fn is_pickup_reference(prompt: &str, name: &str) -> bool {
    let name_ends_word = name.chars().next_back().is_some_and(is_word);
    prompt.match_indices("/pickup").any(|(at, m)| {
        let rest = &prompt[at + m.len()..];
        let spaces = rest.chars().take_while(|c| is_js_space(*c)).count();
        (1..=spaces).any(|k| {
            let from = rest.char_indices().nth(k).map_or(rest.len(), |(i, _)| i);
            rest[from..].strip_prefix(name).is_some_and(|after| after.chars().next().is_some_and(is_word) != name_ends_word)
        })
    })
}

/// The name only in a load-bearing shape, never as a bare substring (a short name would match ordinary prose).
fn matches_stale_name(prompt: &str, old_name: &str) -> bool {
    is_path_segment(&to_slashes(prompt), old_name) || is_pickup_reference(prompt, old_name)
}

/// Which fields actually changed value (old non-empty, old differs from new).
fn changes(old: &Project, change: &ProjectChange<'_>) -> Vec<(Field, String)> {
    let moved = |new: Option<&str>, old: &str| new.is_some_and(|n| !old.is_empty() && n != old);
    let mut out = Vec::new();
    if moved(change.name, &old.name) {
        out.push((Field::Name, old.name.clone()));
    }
    if moved(change.repo_path, &old.repo_path) {
        out.push((Field::RepoPath, old.repo_path.clone()));
    }
    if moved(change.vault_path, &old.vault_path) {
        out.push((Field::VaultPath, old.vault_path.clone()));
    }
    out
}

/// `old` is the project as it was BEFORE the write.
pub fn lint_stale_prompts(old: &Project, change: &ProjectChange<'_>, agents: &[Agent]) -> Vec<StalePromptWarning> {
    let changed = changes(old, change);
    if changed.is_empty() {
        return Vec::new();
    }
    agents
        .iter()
        .filter(|a| !a.startup_prompt.is_empty())
        .filter_map(|a| {
            let stale: Vec<&'static str> = changed
                .iter()
                .filter(|(field, old_value)| match field {
                    Field::Name => matches_stale_name(&a.startup_prompt, old_value),
                    _ => matches_stale_path(&a.startup_prompt, old_value),
                })
                .map(|(field, _)| field.wire())
                .collect();
            (!stale.is_empty()).then(|| StalePromptWarning { agent_id: a.id.clone(), agent_name: a.name.clone(), stale_fields: stale })
        })
        .collect()
}

#[cfg(test)]
mod tests;
