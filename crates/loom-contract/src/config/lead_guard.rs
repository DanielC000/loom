//! What the elevated Platform Lead's `project_configure` refuses even though it validates with the full human schema (TS
//! `project_configure` in `mcp/platform.ts`). The Lead may set `gateCommand`, `deployCommand`, `alertWebhook`, `sessionEnv`,
//! `python.interpreterPath` and `obsidian.path` (decision 3ad2b286), so these refusals are the only wall between it and the keys that
//! stay human-only: the lists in `project_schema` decide, this module applies them to a write, an unset and a replace.

use serde_json::Value;

use super::patch::normalize_config_path;
use super::project_schema::{
    agent_permission_mode_rejection_message, human_set_permission_mode_rejection_message, is_human_set_permission_mode,
    AGENT_PERMISSION_MODE_ALLOWLIST, HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS, HUMAN_ONLY_PROJECT_CONFIG_KEYS,
    NON_CLEARABLE_NESTED_PROJECT_CONFIG_KEYS,
};

const HUMAN_VIA: &str = "via the REST config PATCH / Settings UI";

/// The value at a dot-path: every step must be an own key of a plain object; a `null` leaf is present.
pub fn nested_value<'a>(obj: Option<&'a Value>, dot_path: &str) -> Option<&'a Value> {
    dot_path.split('.').try_fold(obj?, |cur, seg| cur.as_object()?.get(seg))
}

pub fn has_nested_key(obj: Option<&Value>, dot_path: &str) -> bool {
    nested_value(obj, dot_path).is_some()
}

fn is_non_blank(v: Option<&Value>) -> bool {
    v.and_then(Value::as_str).is_some_and(|s| !crate::number::js_trim(s).is_empty())
}

/// Does this `unset` list drop `k`: name it, name an ancestor of it while it is stored, or name a path inside it while it is stored.
/// Paths are compared on their normalised text, so `"orchestration..mergeGate."` cannot slip past.
pub fn unset_drops_config_path(k: &str, stored: bool, unset: &[String]) -> bool {
    unset.iter().any(|u| {
        let nu = normalize_config_path(u);
        if nu.is_empty() || nu == k {
            return nu == k;
        }
        stored && (k.starts_with(&format!("{nu}.")) || nu.starts_with(&format!("{k}.")))
    })
}

/// One Lead `project_configure` call, as the guard sees it.
pub struct LeadWrite<'a> {
    /// The raw `config` argument, before validation.
    pub config: Option<&'a Value>,
    /// The project's stored override.
    pub stored: &'a Value,
    pub unset: &'a [String],
    pub replace: bool,
}

fn human_only_paths() -> impl Iterator<Item = &'static str> {
    HUMAN_ONLY_PROJECT_CONFIG_KEYS.iter().chain(HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS).copied()
}

fn non_clearable_refusal(w: &LeadWrite, k: &str) -> Option<String> {
    let human = "a human can still clear it via the REST config PATCH / Settings UI";
    let written = nested_value(w.config, k);
    if written.is_some_and(|v| !v.is_string()) {
        return None;
    }
    if written.is_some() && !is_non_blank(written) {
        return Some(format!(
            "invalid config: {k} may not be set to an empty/blank value via an agent MCP tool — that gives the unverified \"no gateCommand\" merge path; set another non-empty command ({human})"
        ));
    }
    let stored = is_non_blank(nested_value(Some(w.stored), k));
    if stored && unset_drops_config_path(k, stored, w.unset) {
        return Some(format!(
            "invalid config: {k} may not be removed via an agent MCP tool (unset) — set another non-empty command instead ({human})"
        ));
    }
    (stored && w.replace && !is_non_blank(written))
        .then(|| format!("invalid config: replace:true would drop the stored {k} — include a non-empty {k} in the replacement, or use a merge write ({human})"))
}

fn permission_mode_refusal(w: &LeadWrite) -> Option<String> {
    let written = nested_value(w.config, "permission.mode");
    if let Some(mode) = written.and_then(Value::as_str).filter(|m| !AGENT_PERMISSION_MODE_ALLOWLIST.contains(m)) {
        return Some(format!("invalid config: {} ({HUMAN_VIA})", agent_permission_mode_rejection_message(mode)));
    }
    let existing = is_human_set_permission_mode(nested_value(Some(w.stored), "permission.mode"))?;
    let rejection = format!("invalid config: {}", human_set_permission_mode_rejection_message(existing));
    let touched = written.is_some() || unset_drops_config_path("permission.mode", true, w.unset) || (w.replace && written.is_none());
    touched.then_some(rejection)
}

/// The refusal text for a Lead write that touches a human-only key (set, unset or dropped by `replace`), or `None` to go on to the
/// full validator.
pub fn lead_refusal(w: &LeadWrite) -> Option<String> {
    let config = w.config.filter(|c| c.is_object());
    if let Some(k) = HUMAN_ONLY_PROJECT_CONFIG_KEYS.iter().find(|k| config.is_some_and(|c| c.get(**k).is_some())) {
        return Some(format!(
            "invalid config: {k} may not be set via an agent MCP tool — it selects which vendor CLI spawns (human-only, {HUMAN_VIA})"
        ));
    }
    if let Some(p) = HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS.iter().find(|p| has_nested_key(w.config, p)) {
        return Some(format!("invalid config: {p} may not be set via an agent MCP tool — it is human-only, {HUMAN_VIA}"));
    }
    for k in human_only_paths() {
        let stored = has_nested_key(Some(w.stored), k);
        if unset_drops_config_path(k, stored, w.unset) {
            return Some(format!("invalid config: {k} may not be cleared via an agent MCP tool (unset) — it is human-only, {HUMAN_VIA}"));
        }
        if w.replace && stored {
            return Some(format!(
                "invalid config: replace:true would drop the stored human-only {k} — it may not be cleared via an agent MCP tool (human-only, {HUMAN_VIA}); use a merge write instead"
            ));
        }
    }
    NON_CLEARABLE_NESTED_PROJECT_CONFIG_KEYS.iter().find_map(|k| non_clearable_refusal(w, k)).or_else(|| permission_mode_refusal(w))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn refuse(config: Value, stored: Value, unset: &[&str], replace: bool) -> Option<String> {
        let unset: Vec<String> = unset.iter().map(|s| (*s).to_owned()).collect();
        lead_refusal(&LeadWrite { config: Some(&config), stored: &stored, unset: &unset, replace })
    }

    #[test]
    fn every_human_only_key_is_refused_on_a_write() {
        for k in HUMAN_ONLY_PROJECT_CONFIG_KEYS {
            let r = refuse(json!({ *k: {"default": "codex"} }), json!({}), &[], false);
            assert!(r.is_some_and(|m| m.contains(k) && m.contains("selects which vendor CLI spawns")), "{k}");
        }
        for path in HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS {
            let (head, leaf) = path.split_once('.').unwrap();
            let r = refuse(json!({ head: { leaf: 1 } }), json!({}), &[], false);
            assert_eq!(r.as_deref(), Some(format!("invalid config: {path} may not be set via an agent MCP tool — it is human-only, via the REST config PATCH / Settings UI").as_str()));
        }
    }

    #[test]
    fn every_human_only_key_is_refused_on_unset_ancestor_unset_and_replace_only_while_stored() {
        for path in HUMAN_ONLY_PROJECT_CONFIG_KEYS.iter().chain(HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS) {
            let stored = path.split('.').rev().fold(json!(1), |inner, seg| json!({ seg: inner }));
            let head = path.split('.').next().unwrap();
            assert!(refuse(json!({}), stored.clone(), &[path], false).is_some_and(|m| m.contains("may not be cleared")), "{path}");
            assert!(
                refuse(json!({}), stored.clone(), &[head], false).is_some_and(|m| m.contains("may not be cleared")),
                "ancestor of {path}"
            );
            assert!(refuse(json!({}), stored.clone(), &[&format!(".{path}.")], false).is_some(), "odd separators for {path}");
            assert!(refuse(json!({}), stored.clone(), &[], true).is_some_and(|m| m.contains("replace:true would drop")), "{path}");
            assert!(
                refuse(json!({}), json!({}), &[path], false).is_some(),
                "{path}: naming the key itself is refused even when nothing is stored"
            );
            assert_eq!(refuse(json!({}), json!({}), &[], true), None, "{path}: a replace drops nothing when nothing is stored");
            if path.contains('.') {
                assert_eq!(
                    refuse(json!({}), json!({}), &[head], false),
                    None,
                    "{path}: an ancestor unset drops nothing when nothing is stored"
                );
            }
        }
        assert!(refuse(json!({}), json!({"harness": {"default": "codex", "scope": "workers"}}), &["harness.default"], false).is_some());
        assert_eq!(refuse(json!({}), json!({"harness": {"default": "codex"}}), &["harn"], false), None, "a text prefix is not an ancestor");
    }

    #[test]
    fn the_keys_the_lead_may_set_pass_through() {
        let config = json!({
            "orchestration": {"gateCommand": "pnpm test", "deployCommand": "x", "alertWebhook": {"url": "https://a.b", "events": []}},
            "sessionEnv": {"A": "b"}, "python": {"interpreterPath": "x"}, "obsidian": {"path": "y"}
        });
        assert_eq!(refuse(config, json!({}), &[], false), None);
        assert_eq!(
            refuse(json!({}), json!({"python": {"interpreterPath": "x"}, "sessionEnv": {"A": "b"}}), &["python", "sessionEnv"], true),
            None
        );
    }

    #[test]
    fn gate_commands_may_be_changed_but_never_blanked_or_dropped() {
        let stored = json!({"orchestration": {"gateCommand": "a", "ungatedLandingCheckCommand": "b"}});
        for k in NON_CLEARABLE_NESTED_PROJECT_CONFIG_KEYS {
            let leaf = k.split_once('.').unwrap().1;
            let blank = refuse(json!({"orchestration": {leaf: "  "}}), stored.clone(), &[], false);
            assert!(blank.is_some_and(|m| m.contains("empty/blank value")), "{k}");
            assert!(refuse(json!({}), stored.clone(), &[k], false).is_some_and(|m| m.contains("may not be removed")), "{k}");
            assert!(
                refuse(json!({}), stored.clone(), &["orchestration"], false).is_some_and(|m| m.contains("may not be removed")),
                "{k} via its parent"
            );
            assert!(
                refuse(json!({"orchestration": {}}), stored.clone(), &[], true).is_some_and(|m| m.contains("replace:true would drop")),
                "{k}"
            );
            assert_eq!(refuse(json!({"orchestration": {leaf: "new"}}), json!({}), &[], false), None, "{k}");
        }
        let kept = refuse(json!({"orchestration": {"gateCommand": "new", "ungatedLandingCheckCommand": "n"}}), stored.clone(), &[], true);
        assert_eq!(kept, None, "a replace that keeps both is fine");
        assert_eq!(refuse(json!({"orchestration": {"gateCommand": 5}}), stored, &[], false), None, "a type error is the validator's");
        assert_eq!(
            refuse(json!({}), json!({"orchestration": {"gateCommand": ""}}), &["orchestration.gateCommand"], false),
            None,
            "nothing non-blank stored"
        );
    }

    #[test]
    fn a_human_set_permission_mode_cannot_be_touched_in_either_direction() {
        let stored = json!({"permission": {"mode": "plan"}});
        for (config, unset, replace) in [
            (json!({"permission": {"mode": "acceptEdits"}}), vec![], false),
            (json!({}), vec!["permission.mode"], false),
            (json!({}), vec!["permission"], false),
            (json!({}), vec![], true),
        ] {
            let r = refuse(config, stored.clone(), &unset, replace);
            assert!(r.is_some_and(|m| m.contains("(human-set)")));
        }
        assert_eq!(refuse(json!({"docLint": true}), stored, &[], false), None);
        let bypass = refuse(json!({}), json!({"permission": {"mode": "bypassPermissions"}}), &["permission.mode"], false);
        assert!(bypass.is_some(), "tightening is refused too");
        assert_eq!(
            refuse(json!({"permission": {"mode": "acceptEdits"}}), json!({"permission": {"mode": "acceptEdits"}}), &[], false),
            None
        );
    }

    #[test]
    fn a_written_permission_mode_outside_the_allowlist_is_refused() {
        let r = refuse(json!({"permission": {"mode": "plan"}}), json!({}), &[], false);
        assert_eq!(r.as_deref(), Some("invalid config: permission.mode \"plan\" is human-only; agents may set only \"acceptEdits\" (via the REST config PATCH / Settings UI)"));
        assert_eq!(refuse(json!({"permission": {"mode": "acceptEdits"}}), json!({}), &[], false), None);
    }
}
