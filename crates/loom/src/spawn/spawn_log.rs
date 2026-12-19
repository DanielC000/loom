//! The `[pty] spawn` line a claude spawn logs. TS: host.ts:9951-9959, which prints the binary, the working directory and the argument vector with
//! every capability secret redacted. This port's logs name no path (`Never log a path, token or file content`), so it differs on purpose: the binary
//! and the working directory are left out, and the two arguments that carry a path (`--settings`, and `--mcp-config` when it is a file and not
//! inline JSON) print as `<path>`. An inline `--mcp-config` prints with every string that is an absolute path (a wrapped server's `command` and
//! `args`, an output directory, an `env` value) elided too, and as `<mcp-config>` when it is not a JSON object. Everything else prints as the
//! reference does, with each secret literal replaced by `[REDACTED]`. Not covered: a path that is only part of a string (`KEY=/p`, a `PATH`-style
//! list whose first entry is not a path) prints as it is.

const REDACTED: &str = "[REDACTED]";
const PATH_ELIDED: &str = "<path>";
const MCP_CONFIG_ELIDED: &str = "<mcp-config>";

use serde_json::Value;

/// The flags whose value is a file path. `--mcp-config` carries inline JSON when no secret forced a file, which names no path.
fn value_is_path(flag: &str, value: &str) -> bool {
    match flag {
        "--settings" => true,
        "--mcp-config" => !value.starts_with('{'),
        _ => false,
    }
}

/// Every occurrence of every secret replaced, each run of occurrences that touch or overlap as ONE `[REDACTED]`; an empty secret is skipped. The
/// spans are all found on the ORIGINAL text, so a secret that contains another, or two that overlap, leave no tail behind however the list is
/// ordered. Applied to one argument's own text: the reference redacts the serialized JSON, where a secret with a quote or a backslash is spelled
/// differently and is missed (a deliberate, safer difference).
fn redact_secrets(text: &str, secrets: &[String]) -> String {
    let mut spans: Vec<(usize, usize)> = Vec::new();
    for (at, _) in text.char_indices() {
        let longest = secrets.iter().filter(|secret| !secret.is_empty() && text[at..].starts_with(secret.as_str())).map(String::len).max();
        spans.extend(longest.map(|len| (at, at + len)));
    }
    let mut redacted = String::with_capacity(text.len());
    let mut copied = 0;
    let mut spans = spans.into_iter().peekable();
    while let Some((start, mut end)) = spans.next() {
        while let Some((_, next_end)) = spans.next_if(|(next_start, _)| *next_start <= end) {
            end = end.max(next_end);
        }
        redacted.push_str(&text[copied..start]);
        redacted.push_str(REDACTED);
        copied = end;
    }
    redacted.push_str(&text[copied..]);
    redacted
}

/// A path by its spelling alone, on every host: POSIX rooted (`/x`), rooted or UNC Windows (`\x`, `\\h\s`), or a drive (`C:\x`, `C:/x`).
fn is_absolute_path_text(text: &str) -> bool {
    let mut chars = text.chars();
    match (chars.next(), chars.next(), chars.next()) {
        (Some('/' | '\\'), _, _) => true,
        (Some(drive), Some(':'), Some('/' | '\\')) => drive.is_ascii_alphabetic(),
        _ => false,
    }
}

/// `<path>` for a whole string that is an absolute path, and `--flag=<path>` for a flag whose value is one; `None` for any other text.
fn elided_path_text(text: &str) -> Option<String> {
    if is_absolute_path_text(text) {
        return Some(PATH_ELIDED.to_owned());
    }
    let (flag, value) = text.split_once('=').filter(|(flag, _)| flag.starts_with('-'))?;
    is_absolute_path_text(value).then(|| format!("{flag}={PATH_ELIDED}"))
}

fn is_http_url(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    (lower.starts_with("http://") || lower.starts_with("https://")) && !text.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn elide_paths(value: &mut Value, key: Option<&str>) {
    match value {
        Value::String(text) => {
            if !(key == Some("url") && is_http_url(text)) {
                if let Some(elided) = elided_path_text(text) {
                    *text = elided;
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|item| elide_paths(item, None)),
        Value::Object(fields) => fields.iter_mut().for_each(|(name, field)| elide_paths(field, Some(name))),
        _ => {}
    }
}

/// An inline `--mcp-config` with every string leaf that is an absolute path elided (a launcher's `command` and `args`, an output directory, a value
/// in `env` or `headers`), except an http(s) `url`. Anything that is not a JSON object prints as `<mcp-config>`: what cannot be read cannot be
/// shown safely.
fn inline_mcp_config_shown(text: &str) -> String {
    match serde_json::from_str::<Value>(text) {
        Ok(mut config @ Value::Object(_)) => {
            elide_paths(&mut config, None);
            config.to_string()
        }
        _ => MCP_CONFIG_ELIDED.to_owned(),
    }
}

/// `resume_id` is the engine session being resumed or forked, `None` for a fresh session. `secrets` are the capability secrets of the spawn
/// (`collect_mcp_env_secrets`); they should already be off argv, so this is a backstop that finds nothing in the common case.
pub fn spawn_log_line(session_id: &str, resume_id: Option<&str>, args: &[String], secrets: &[String]) -> String {
    let shown: Vec<String> = args
        .iter()
        .enumerate()
        .map(|(i, arg)| match i.checked_sub(1).and_then(|previous| args.get(previous)) {
            Some(flag) if value_is_path(flag, arg) => PATH_ELIDED.to_owned(),
            Some(flag) if flag == "--mcp-config" => redact_secrets(&inline_mcp_config_shown(arg), secrets),
            _ => redact_secrets(arg, secrets),
        })
        .collect();
    let json = serde_json::to_string(&shown).unwrap_or_else(|_| "[]".to_owned());
    format!("[pty] spawn {session_id} resume={} args={json}", resume_id.unwrap_or("none"))
}

#[cfg(test)]
mod tests;
