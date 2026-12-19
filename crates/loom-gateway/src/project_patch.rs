//! The request-body grammar of `PATCH /api/projects/{id}/config`: from the body and the stored config, the merged config to hand to the
//! one safe writer (`Store::project_config_set_safe`, which owns the echo rejects and the board re-key) and what the response carries
//! beyond the project (TS gateway/server.ts 5946-6016). It reads nothing itself; the route runs it inside the transaction that holds the
//! stored config, so a concurrent write is merged over, never overwritten.

use std::collections::HashSet;

use loom_contract::config::card_policy_ids::resolve_written_card_policy_ids;
use loom_contract::config::gate_warnings::gate_command_field_warnings;
use loom_contract::config::patch::{find_config_patch_unset_collisions, merge_config_override, unset_config_path, MergeOptions};
use loom_contract::config::project_schema::validate_project_config_override_with;
use loom_contract::config::schema::Env;
use loom_contract::number::Infinities;
use serde_json::Value;

/// What the response carries beyond the stored project, scoped to what THIS patch wrote.
#[derive(Debug, Default, PartialEq)]
pub struct Advisory {
    pub warning: Option<String>,
    pub codescape_newly_enabled: bool,
}

#[derive(Debug, PartialEq)]
pub struct Plan {
    /// The merged config to store.
    pub next: Value,
    pub advisory: Advisory,
}

fn invalid(error: impl std::fmt::Display) -> String {
    format!("invalid config: {error}")
}

fn advisory(validated: &Value, before: &Value) -> Advisory {
    let field = |name: &str| validated.pointer(&format!("/orchestration/{name}")).and_then(Value::as_str);
    let enabled = |config: &Value| config.pointer("/codescape/enabled").and_then(Value::as_bool) == Some(true);
    Advisory {
        warning: gate_command_field_warnings(&[
            ("gateCommand", field("gateCommand")),
            ("ungatedLandingCheckCommand", field("ungatedLandingCheckCommand")),
            ("deployCommand", field("deployCommand")),
        ]),
        codescape_newly_enabled: enabled(validated) && !enabled(before),
    }
}

/// `body` is `req.body`: `None` when the request had none. A body with any of `config`, `unset`, `replace` is the wrapped form, anything else
/// is the config itself. An `Err` is the response's error text, and nothing is stored.
/// `infinities` records where `body` held a number too large for a double (`null` there), by path from the body's root.
pub fn plan(body: Option<&Value>, infinities: &Infinities, before: &Value, task_ids: &[String], env: &Env) -> Result<Plan, String> {
    let object = body.and_then(Value::as_object);
    let wrapped = object.is_some_and(|o| ["config", "unset", "replace"].iter().any(|k| o.contains_key(*k)));
    let member = |key: &str| object.filter(|_| wrapped).and_then(|o| o.get(key));
    let (input, input_infinities) = if wrapped {
        (member("config").cloned().unwrap_or(Value::Null), infinities.under("config"))
    } else {
        (body.cloned().unwrap_or(Value::Null), infinities.clone())
    };
    let prior_keys: HashSet<String> =
        before.get("sessionEnv").and_then(Value::as_object).map(|m| m.keys().cloned().collect()).unwrap_or_default();
    let validated = validate_project_config_override_with(&input, Some(&prior_keys), env, &input_infinities).map_err(invalid)?;
    let written = resolve_written_card_policy_ids(&validated, task_ids, before).map_err(invalid)?;
    let unset: Vec<String> = member("unset")
        .and_then(Value::as_array)
        .map(|paths| paths.iter().filter_map(Value::as_str).filter(|p| !p.is_empty()).map(str::to_owned).collect())
        .unwrap_or_default();
    let collisions = find_config_patch_unset_collisions(&written, &unset);
    if !collisions.is_empty() {
        return Err(format!(
            "config PATCH writes and unsets the same path(s): {} — the merge-then-unset order would silently discard the write; drop the colliding unset entr{} or remove the write",
            collisions.join(", "),
            if collisions.len() == 1 { "y" } else { "ies" }
        ));
    }
    let mut merged = if member("replace") == Some(&Value::Bool(true)) {
        written
    } else {
        merge_config_override(before, &written, MergeOptions::default())
    };
    for path in &unset {
        merged = unset_config_path(&merged, path);
    }
    Ok(Plan { next: merged, advisory: advisory(&validated, before) })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn env() -> Env {
        Env { daemon_port: 4317, home: "/home/u".into(), windows: false }
    }

    fn run(body: Value, before: Value) -> Result<Plan, String> {
        plan(Some(&body), &Infinities::default(), &before, &[], &env())
    }

    fn next(body: Value, before: Value) -> String {
        serde_json::to_string(&run(body, before).unwrap().next).unwrap()
    }

    #[test]
    fn a_bare_body_is_the_config_and_a_wrapped_one_carries_it_in_config() {
        assert_eq!(next(json!({"docLint": true}), json!({"pty": {"cols": 9}})), r#"{"pty":{"cols":9},"docLint":true}"#);
        assert_eq!(next(json!({"config": {"docLint": true}}), json!({"pty": {"cols": 9}})), r#"{"pty":{"cols":9},"docLint":true}"#);
        assert_eq!(next(json!({"unset": ["pty.cols"]}), json!({"pty": {"cols": 9}, "docLint": true})), r#"{"docLint":true}"#);
        assert_eq!(next(json!({"replace": true, "config": {"docLint": true}}), json!({"pty": {"cols": 9}})), r#"{"docLint":true}"#);
        let none = Infinities::default();
        assert_eq!(
            plan(None, &none, &json!({"docLint": true}), &[], &env()).unwrap().next,
            json!({"docLint": true}),
            "no body is an empty patch"
        );
        assert!(plan(Some(&json!("text")), &none, &json!({}), &[], &env()).unwrap_err().starts_with("invalid config: "));
    }

    #[test]
    fn a_write_and_an_unset_of_the_same_path_are_refused_whichever_order() {
        let both = run(json!({"config": {"pty": {"cols": 80}}, "unset": ["pty.cols", "docLint"]}), json!({}));
        assert!(both.unwrap_err().starts_with("config PATCH writes and unsets the same path(s): pty.cols — the merge-then-unset"));
    }

    #[test]
    fn a_session_env_rotation_merges_over_the_stored_value() {
        assert_eq!(
            next(json!({"sessionEnv": {"TOKEN": "n3w"}}), json!({"sessionEnv": {"TOKEN": "s3cr3t"}})),
            r#"{"sessionEnv":{"TOKEN":"n3w"}}"#
        );
    }

    #[test]
    fn a_session_env_key_naming_a_human_only_opt_in_is_refused_even_when_stored_before() {
        for key in ["LOOM_ALLOW_REAL_HOME_IN_SESSION", "loom_allow_unsafe_deny_roots"] {
            let err = run(json!({"sessionEnv": {key: "1"}}), json!({"sessionEnv": {key: "0"}})).unwrap_err();
            assert!(err.contains(&format!("sessionEnv key \"{key}\" may not be set")), "{err}");
        }
    }

    #[test]
    fn a_dotted_session_env_key_is_new_only_when_it_is_not_already_stored() {
        let before = json!({"sessionEnv": {"A.B": "x"}});
        assert!(run(json!({"sessionEnv": {"A.B": "y"}}), before.clone()).is_ok());
        assert!(run(json!({"sessionEnv": {"C.D": "y"}}), before).is_err());
    }

    #[test]
    fn the_advisory_covers_what_this_patch_wrote_and_a_newly_enabled_codescape() {
        let p = run(json!({"orchestration": {"gateCommand": "cd web && npm test"}, "codescape": {"enabled": true}}), json!({})).unwrap();
        assert!(p.advisory.warning.is_some_and(|w| w.starts_with("gateCommand: gate step(s) \"cd web\"")));
        assert!(p.advisory.codescape_newly_enabled);
        let stored = json!({"orchestration": {"gateCommand": "cd web && npm test"}, "codescape": {"enabled": true}});
        let quiet = run(json!({"docLint": true}), stored).unwrap().advisory;
        assert_eq!(quiet, Advisory::default());
    }
}
