//! The two structured `orchestration` lists a human sets: card policies and taskless-guarded paths (TS `parseCardPolicies`,
//! `parseTasklessGuardedPaths`), plus the gate-command step splitter the gate fields validate with.

use serde_json::Value;

use super::schema::{js_key_order, json_quote};
use crate::number::{is_js_space, js_length, js_trim};

pub const CONVENTIONAL_TYPES: &[&str] = &["feat", "fix", "docs", "style", "refactor", "perf", "test", "build", "ci", "chore", "revert"];

const POLICY_REQUIREMENT_KINDS: &[&str] = &["code-review-report", "approved-request", "investigate-checkpoint"];
const TASKLESS_MAX_ENTRIES: usize = 50;
const TASKLESS_MAX_ENTRY_LEN: usize = 200;
const MAX_POLICIES: usize = 50;
const MAX_REQUIREMENTS: usize = 10;
const MAX_MATCH_ENTRIES: usize = 100;
const MAX_ID_LEN: usize = 64;
const MAX_NAME_LEN: usize = 200;
const MAX_ENTRY_LEN: usize = 200;
const MIN_CARD_ID_LEN: usize = 8;

/// The error of `orchestration.tasklessGuardedPaths`, or `None` when it is an acceptable list (or absent).
pub fn taskless_guarded_paths_error(raw: &Value) -> Option<String> {
    let Value::Array(items) = raw else { return Some("tasklessGuardedPaths must be an array of glob strings".into()) };
    if items.len() > TASKLESS_MAX_ENTRIES {
        return Some(format!("tasklessGuardedPaths has more than {TASKLESS_MAX_ENTRIES} entries"));
    }
    for (i, item) in items.iter().enumerate() {
        let at = format!("tasklessGuardedPaths[{i}]");
        let Some(g) = item.as_str().filter(|g| !js_trim(g).is_empty()) else { return Some(format!("{at} must be a non-empty string")) };
        if g != js_trim(g) {
            return Some(format!("{at} must not have leading or trailing whitespace"));
        }
        if js_length(g) > TASKLESS_MAX_ENTRY_LEN {
            return Some(format!("{at} is longer than {TASKLESS_MAX_ENTRY_LEN} characters"));
        }
        if g.starts_with('/') {
            return Some(format!("{at} must be repo-relative (no leading \"/\")"));
        }
        if g.contains('\\') {
            return Some(format!("{at} must use forward slashes"));
        }
        if g.split('/').any(|s| s == "..") {
            return Some(format!("{at} must not contain a \"..\" segment"));
        }
    }
    None
}

/// A scope the title regex's `[^)]*` group can capture: non-empty, no whitespace, all lowercase, no `)`.
fn is_valid_scope(s: &str) -> bool {
    !s.is_empty() && !s.contains(')') && !s.chars().any(is_js_space) && s == s.to_lowercase()
}

fn match_entry_error(key: &str, entry: &str) -> Option<String> {
    match key {
        "scopes" if !is_valid_scope(entry) => Some(format!(
            "scope {} can never match a title scope (must be a non-empty lowercase token with no whitespace or \")\")",
            json_quote(entry)
        )),
        "cardIds" if js_length(entry) < MIN_CARD_ID_LEN => Some(format!(
            "card id {} is shorter than {MIN_CARD_ID_LEN} chars and can never match (use a full id or an {MIN_CARD_ID_LEN}+-char prefix)",
            json_quote(entry)
        )),
        _ => None,
    }
}

fn match_list_error(value: Option<&Value>, label: &str, key: &str) -> Option<String> {
    let value = value?;
    let Value::Array(items) = value else { return Some(format!("{label} must be an array of strings")) };
    if items.is_empty() {
        return Some(format!("{label} must not be empty (an empty list can never match)"));
    }
    if items.len() > MAX_MATCH_ENTRIES {
        return Some(format!("{label} has more than {MAX_MATCH_ENTRIES} entries"));
    }
    for item in items {
        let Some(entry) = item.as_str().filter(|e| !js_trim(e).is_empty() && js_length(e) <= MAX_ENTRY_LEN) else {
            return Some(format!("{label} entries must be non-empty strings up to {MAX_ENTRY_LEN} chars"));
        };
        if let Some(bad) = match_entry_error(key, entry) {
            return Some(format!("{label}: {bad}"));
        }
    }
    None
}

fn unknown_key(map: &serde_json::Map<String, Value>, allowed: &[&str], at: &str) -> Option<String> {
    js_key_order(map.keys()).into_iter().find(|k| !allowed.contains(&k.as_str())).map(|k| format!("{at}: unknown key \"{k}\""))
}

fn requirement_error(r: &Value, at: &str) -> Option<String> {
    let kinds = POLICY_REQUIREMENT_KINDS.join(", ");
    let Some(map) = r.as_object() else { return Some(format!("{at}.kind must be one of {kinds}")) };
    let Some(kind) = map.get("kind").and_then(Value::as_str).filter(|k| POLICY_REQUIREMENT_KINDS.contains(k)) else {
        return Some(format!("{at}.kind must be one of {kinds}"));
    };
    let allowed: &[&str] = if kind == "approved-request" { &["kind", "requestKind"] } else { &["kind"] };
    if let Some(e) = unknown_key(map, allowed, at) {
        return Some(e);
    }
    let bad_request_kind =
        kind == "approved-request" && map.get("requestKind").is_some_and(|k| !matches!(k.as_str(), Some("mockup" | "any")));
    bad_request_kind.then(|| format!("{at}.requestKind must be \"mockup\" or \"any\""))
}

fn policy_error(p: &Value, i: usize, seen: &mut Vec<String>) -> Option<String> {
    let at = format!("cardPolicies[{i}]");
    let Some(map) = p.as_object() else { return Some(format!("{at} must be an object")) };
    if let Some(e) = unknown_key(map, &["id", "name", "match", "require"], &at) {
        return Some(e);
    }
    let id = map.get("id").and_then(Value::as_str).filter(|id| {
        !id.is_empty() && js_length(id) <= MAX_ID_LEN && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    });
    let Some(id) = id else { return Some(format!("{at}.id must match [A-Za-z0-9._-]+ (max {MAX_ID_LEN} chars)")) };
    if seen.iter().any(|s| s == id) {
        return Some(format!("{at}: duplicate policy id {}", json_quote(id)));
    }
    seen.push(id.to_owned());
    if map.get("name").is_some_and(|n| n.as_str().is_none_or(|n| js_length(n) > MAX_NAME_LEN)) {
        return Some(format!("{at}.name must be a string up to {MAX_NAME_LEN} chars"));
    }
    let Some(matcher) = map.get("match").and_then(Value::as_object) else { return Some(format!("{at}.match must be an object")) };
    if let Some(e) = unknown_key(matcher, &["types", "scopes", "cardIds"], &format!("{at}.match")) {
        return Some(e);
    }
    for key in ["types", "scopes", "cardIds"] {
        if let Some(e) = match_list_error(matcher.get(key), &format!("{at}.match.{key}"), key) {
            return Some(e);
        }
    }
    if !["types", "scopes", "cardIds"].iter().any(|k| matcher.contains_key(*k)) {
        return Some(format!("{at}.match must set at least one of types, scopes, cardIds"));
    }
    let Some(require) = map.get("require").and_then(Value::as_array).filter(|r| (1..=MAX_REQUIREMENTS).contains(&r.len())) else {
        return Some(format!("{at}.require must be an array of 1..{MAX_REQUIREMENTS} requirements"));
    };
    require.iter().enumerate().find_map(|(j, r)| requirement_error(r, &format!("{at}.require[{j}]")))
}

/// The structural error of `orchestration.cardPolicies`, or `None`.
pub fn card_policies_error(raw: &Value) -> Option<String> {
    let Value::Array(items) = raw else { return Some("cardPolicies must be an array".into()) };
    if items.len() > MAX_POLICIES {
        return Some(format!("cardPolicies has more than {MAX_POLICIES} policies"));
    }
    let mut seen = Vec::new();
    items.iter().enumerate().find_map(|(i, p)| policy_error(p, i, &mut seen))
}

/// The ids of the policies' `match.types` that are not a Conventional Commits type, as the write-time schema words them.
pub fn unknown_policy_types(raw: &Value) -> Vec<String> {
    let policies = raw.as_array().into_iter().flatten();
    let types = policies.flat_map(|p| {
        let id = p.get("id").and_then(Value::as_str).unwrap_or_default();
        p.get("match")
            .and_then(|m| m.get("types"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(move |t| (id, t))
    });
    types
        .filter(|(_, t)| !CONVENTIONAL_TYPES.contains(t))
        .map(|(id, t)| format!("cardPolicies \"{id}\": unknown type \"{t}\" (allowed: {})", CONVENTIONAL_TYPES.join(", ")))
        .collect()
}

/// A `gateCommand` split on its top-level `&&` joins (outside single or double quotes) into non-empty steps.
pub fn split_gate_steps(gate: &str) -> Vec<String> {
    let mut steps = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut chars = gate.chars().peekable();
    while let Some(ch) = chars.next() {
        if let Some(q) = quote {
            current.push(ch);
            if ch == q {
                quote = None;
            }
        } else if ch == '"' || ch == '\'' {
            quote = Some(ch);
            current.push(ch);
        } else if ch == '&' && chars.peek() == Some(&'&') {
            chars.next();
            steps.push(js_trim(&current).to_owned());
            current.clear();
        } else {
            current.push(ch);
        }
    }
    steps.push(js_trim(&current).to_owned());
    steps.into_iter().filter(|s| !s.is_empty()).collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn gate_steps_split_on_top_level_joins_only() {
        assert_eq!(split_gate_steps("a && b&&c"), ["a", "b", "c"]);
        assert_eq!(split_gate_steps("a \"x && y\" && 'p&&q'"), ["a \"x && y\"", "'p&&q'"]);
        assert!(split_gate_steps("&& &&").is_empty());
        assert!(split_gate_steps("   ").is_empty());
    }

    #[test]
    fn card_policies_reject_what_can_never_match() {
        let ok = json!([{"id": "a.b-c", "match": {"types": ["feat"]}, "require": [{"kind": "code-review-report"}]}]);
        assert_eq!(card_policies_error(&ok), None);
        let short = json!([{"id": "a", "match": {"cardIds": ["abc"]}, "require": [{"kind": "code-review-report"}]}]);
        assert!(card_policies_error(&short).is_some_and(|e| e.contains("shorter than 8 chars")));
        let dup = json!([ok[0].clone(), ok[0].clone()]);
        assert_eq!(card_policies_error(&dup).as_deref(), Some("cardPolicies[1]: duplicate policy id \"a.b-c\""));
        assert_eq!(card_policies_error(&json!("x")).as_deref(), Some("cardPolicies must be an array"));
        assert_eq!(unknown_policy_types(&json!([{"id": "a", "match": {"types": ["zz"]}}])).len(), 1);
    }

    #[test]
    fn taskless_paths_must_be_repo_relative_globs() {
        assert_eq!(taskless_guarded_paths_error(&json!(["src/**", "a/b"])), None);
        let slash = taskless_guarded_paths_error(&json!(["/a"]));
        assert_eq!(slash.as_deref(), Some("tasklessGuardedPaths[0] must be repo-relative (no leading \"/\")"));
        assert!(taskless_guarded_paths_error(&json!(["a/../b"])).is_some());
        assert!(taskless_guarded_paths_error(&json!([" a"])).is_some());
    }
}
