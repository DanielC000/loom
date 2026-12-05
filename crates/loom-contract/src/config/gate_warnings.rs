//! The advisory a config write returns for a gate-shaped command whose step only changes shell state (TS `gateCommandFieldWarnings`,
//! `gateStateOnlyStepWarning`). Each top-level `&&` step runs as its own process, so a lone `cd web` never reaches the step after it.

use super::policies::split_gate_steps;
use crate::number::{is_js_space, js_trim};

const STATE_ONLY_BUILTINS: [&str; 5] = ["cd", "pushd", "set", "export", "source"];

/// A step chains a second command after its first through a top-level `;` or `|` (outside quotes).
fn has_top_level_chain(step: &str) -> bool {
    let mut quote: Option<char> = None;
    for ch in step.chars() {
        match quote {
            Some(q) if ch == q => quote = None,
            Some(_) => {}
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None if ch == ';' || ch == '|' => return true,
            None => {}
        }
    }
    false
}

/// `^<builtin>\b`: the builtin, then end of text or a character that is not a word character.
fn starts_with_word(step: &str, word: &str) -> bool {
    step.strip_prefix(word).is_some_and(|rest| rest.chars().next().is_none_or(|c| !(c.is_ascii_alphanumeric() || c == '_')))
}

/// `^\.\s+\S`: the POSIX dot-source.
fn is_dot_source(step: &str) -> bool {
    let Some(rest) = step.strip_prefix('.') else { return false };
    let spaces = rest.chars().take_while(|c| is_js_space(*c)).count();
    spaces > 0 && rest.chars().nth(spaces).is_some()
}

fn is_state_only_step(step: &str) -> bool {
    let trimmed = js_trim(step);
    let builtin = STATE_ONLY_BUILTINS.iter().any(|b| starts_with_word(trimmed, b)) || is_dot_source(trimmed);
    builtin && !has_top_level_chain(trimmed)
}

/// The warning for one gate-shaped string, or `None`. The last step has no step after it to lose its effect on, so it is never named.
pub fn gate_state_only_step_warning(gate: &str) -> Option<String> {
    let steps = split_gate_steps(gate);
    if steps.len() < 2 {
        return None;
    }
    let named: Vec<String> = steps[..steps.len() - 1].iter().filter(|s| is_state_only_step(s)).map(|s| format!("\"{s}\"")).collect();
    if named.is_empty() {
        return None;
    }
    Some(format!(
        "gate step(s) {} only change shell state (working directory / environment) — each top-level \"&&\" step runs as its own process, so that change is discarded before the next step runs and never reaches it. Use a per-step form instead (e.g. \"npm --prefix web ...\" instead of \"cd web && npm ...\", or \"cargo --manifest-path <path>/Cargo.toml ...\"), or run the whole thing as one step (e.g. cmd /c \"cd web && npm ci && npm test\" on Windows, or a single shell -c string on POSIX).",
        named.join(", ")
    ))
}

/// Checks each named field that holds a non-empty string, prefixing any warning with its field name; the warnings join with ` | `.
pub fn gate_command_field_warnings(fields: &[(&str, Option<&str>)]) -> Option<String> {
    let parts: Vec<String> = fields
        .iter()
        .filter_map(|(name, value)| gate_state_only_step_warning(value.filter(|v| !v.is_empty())?).map(|w| format!("{name}: {w}")))
        .collect();
    (!parts.is_empty()).then(|| parts.join(" | "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_leading_state_only_step_is_named_and_the_last_step_never_is() {
        let w = gate_state_only_step_warning("cd web && npm ci && npm test").unwrap();
        assert!(w.starts_with("gate step(s) \"cd web\" only change shell state"), "{w}");
        assert_eq!(gate_state_only_step_warning("npm ci && cd web"), None);
        assert_eq!(gate_state_only_step_warning("cd web"), None);
    }

    #[test]
    fn a_chained_step_a_longer_word_and_a_plain_command_are_not_state_only() {
        for gate in
            ["cd web; npm ci && npm test", "cd web | tee x && npm test", "cdx web && npm test", "setup && npm test", "npm ci && npm test"]
        {
            assert_eq!(gate_state_only_step_warning(gate), None, "{gate}");
        }
        assert!(gate_state_only_step_warning(". ./env.sh && npm test").is_some());
        assert!(gate_state_only_step_warning("export A=1 && cd web && npm test").unwrap().contains("\"export A=1\", \"cd web\""));
    }

    #[test]
    fn the_field_wrapper_prefixes_each_warning_with_its_field_and_skips_empty_and_absent_ones() {
        let out = gate_command_field_warnings(&[
            ("gateCommand", Some("cd a && b")),
            ("deployCommand", Some("")),
            ("x", None),
            ("y", Some("cd c && d")),
        ])
        .unwrap();
        assert!(out.starts_with("gateCommand: gate step(s) \"cd a\"") && out.contains(" | y: gate step(s) \"cd c\""), "{out}");
        assert_eq!(gate_command_field_warnings(&[("gateCommand", Some("a && b"))]), None);
    }
}
