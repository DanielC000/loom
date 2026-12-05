//! Resolves each `match.cardIds` entry of a card-policy list being WRITTEN to the full id of one card on the writing project, so a stored
//! entry always names one real card (TS `resolveWrittenCardPolicyIds`, `resolveCardPolicyCardIds`, `resolveIdPrefix`).

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};

use super::policies::card_policies_error;
use crate::task::MIN_ID_PREFIX_LEN;

enum Resolved<'a> {
    Found(&'a str),
    Ambiguous(Vec<&'a str>),
    None,
}

/// An exact id, else an unambiguous prefix of at least `MIN_ID_PREFIX_LEN` characters.
fn resolve_prefix<'a>(ids: &'a [String], reference: &str) -> Resolved<'a> {
    if let Some(exact) = ids.iter().find(|id| *id == reference) {
        return Resolved::Found(exact);
    }
    if reference.chars().count() < MIN_ID_PREFIX_LEN {
        return Resolved::None;
    }
    let matches: Vec<&str> = ids.iter().filter(|id| id.starts_with(reference)).map(String::as_str).collect();
    match matches.as_slice() {
        [one] => Resolved::Found(one),
        [] => Resolved::None,
        _ => Resolved::Ambiguous(matches),
    }
}

fn is_full_task_id(s: &str) -> bool {
    s.len() == 36 && s.bytes().enumerate().all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() })
}

/// The parsed form of one policy: `id`, `name`, `match` (`types`, `scopes`, `cardIds`) and `require`, in that key order, whatever order
/// the input had.
fn canonical(policy: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    let pick = |from: &Value, keys: &[&str]| {
        let mut m = Map::new();
        keys.iter().filter_map(|k| from.get(*k).map(|v| (*k, v))).for_each(|(k, v)| {
            m.insert(k.to_owned(), v.clone());
        });
        m
    };
    out.insert("id".into(), policy["id"].clone());
    if let Some(name) = policy.get("name") {
        out.insert("name".into(), name.clone());
    }
    out.insert("match".into(), Value::Object(pick(&policy["match"], &["types", "scopes", "cardIds"])));
    let require = policy["require"].as_array().into_iter().flatten().map(|r| Value::Object(pick(r, &["kind", "requestKind"])));
    out.insert("require".into(), Value::Array(require.collect()));
    out
}

/// The card ids each stored policy already lists, by policy id; an unreadable stored list contributes none.
fn stored_card_ids(stored_config: &Value) -> HashMap<String, HashSet<String>> {
    let Some(list) = stored_config.pointer("/orchestration/cardPolicies").filter(|l| card_policies_error(l).is_none()) else {
        return HashMap::new();
    };
    list.as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| {
            let ids = p.pointer("/match/cardIds")?.as_array()?;
            Some((p["id"].as_str()?.to_owned(), ids.iter().filter_map(|i| i.as_str().map(str::to_owned)).collect()))
        })
        .collect()
}

/// `written` is the validated incoming override, never the stored one; `task_ids` are the writing project's own cards in board order.
/// An override that writes no list, or one the structural parser rejects, passes through untouched. An exact full id already stored for the
/// same policy stays valid after its card is deleted, so one dead entry never blocks every later whole-list save.
pub fn resolve_written_card_policy_ids(written: &Value, task_ids: &[String], stored_config: &Value) -> Result<Value, String> {
    let Some(list) = written.pointer("/orchestration/cardPolicies").filter(|l| card_policies_error(l).is_none()) else {
        return Ok(written.clone());
    };
    let stored = stored_card_ids(stored_config);
    let mut policies = Vec::new();
    for policy in list.as_array().into_iter().flatten() {
        let mut policy = canonical(policy);
        let id = policy["id"].as_str().unwrap_or_default().to_owned();
        if let Some(Value::Array(refs)) = policy.get_mut("match").and_then(|m| m.get_mut("cardIds")) {
            let mut full: Vec<String> = Vec::new();
            for reference in refs.iter().filter_map(Value::as_str) {
                let resolved = match resolve_prefix(task_ids, reference) {
                    Resolved::None if is_full_task_id(reference) && stored.get(&id).is_some_and(|s| s.contains(reference)) => reference,
                    Resolved::Ambiguous(ids) => {
                        return Err(format!(
                            "card policy '{id}': card id '{reference}' is ambiguous (matches {}); use more characters or the full id",
                            ids.join(", ")
                        ));
                    }
                    Resolved::None => return Err(format!("card policy '{id}': card id '{reference}' matches no card on this project")),
                    Resolved::Found(found) => found,
                };
                if !full.iter().any(|f| f == resolved) {
                    full.push(resolved.to_owned());
                }
            }
            *refs = full.into_iter().map(Value::String).collect();
        }
        policies.push(Value::Object(policy));
    }
    let mut out = written.clone();
    if let Some(slot) = out.pointer_mut("/orchestration/cardPolicies") {
        *slot = Value::Array(policies);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const A: &str = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const B: &str = "11111111-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const C: &str = "22222222-cccc-4ccc-8ccc-cccccccccccc";

    fn written(ids: &[&str]) -> Value {
        json!({"orchestration": {"cardPolicies": [{"require": [{"kind": "code-review-report"}], "match": {"cardIds": ids}, "id": "p"}]}})
    }

    fn tasks() -> Vec<String> {
        [A, B, C].map(str::to_owned).to_vec()
    }

    fn resolved(ids: &[&str], stored: &Value) -> Result<Vec<String>, String> {
        resolve_written_card_policy_ids(&written(ids), &tasks(), stored).map(|v| {
            v.pointer("/orchestration/cardPolicies/0/match/cardIds")
                .unwrap()
                .as_array()
                .unwrap()
                .iter()
                .map(|i| i.as_str().unwrap().to_owned())
                .collect()
        })
    }

    #[test]
    fn a_prefix_resolves_to_the_full_id_and_duplicates_collapse() {
        assert_eq!(resolved(&["22222222", C, "22222222-cc"], &json!({})), Ok(vec![C.to_owned()]));
    }

    #[test]
    fn an_ambiguous_or_unknown_entry_refuses_the_whole_list() {
        assert_eq!(
            resolved(&["11111111"], &json!({})),
            Err(format!("card policy 'p': card id '11111111' is ambiguous (matches {A}, {B}); use more characters or the full id"))
        );
        assert_eq!(resolved(&["33333333"], &json!({})), Err("card policy 'p': card id '33333333' matches no card on this project".into()));
    }

    #[test]
    fn a_dead_full_id_survives_only_when_the_same_policy_already_stored_it() {
        let gone = "99999999-9999-4999-8999-999999999999";
        let stored = json!({"orchestration": {"cardPolicies": [{"id": "p", "match": {"cardIds": [gone]}, "require": [{"kind": "code-review-report"}]}]}});
        assert_eq!(resolved(&[gone], &stored), Ok(vec![gone.to_owned()]));
        assert!(resolved(&[gone], &json!({})).is_err());
        assert!(resolved(&["99999999"], &stored).is_err(), "a short prefix is never carried forward");
    }

    #[test]
    fn a_dead_full_id_stored_by_another_policy_is_not_carried_forward() {
        let gone = "99999999-9999-4999-8999-999999999999";
        let stored = json!({"orchestration": {"cardPolicies": [{"id": "q", "match": {"cardIds": [gone]}, "require": [{"kind": "code-review-report"}]}]}});
        assert!(resolved(&[gone], &stored).is_err(), "policy p never stored it; only q did");
    }

    #[test]
    fn an_override_with_no_list_or_an_unparseable_one_passes_through() {
        let none = json!({"pty": {"cols": 1}});
        assert_eq!(resolve_written_card_policy_ids(&none, &tasks(), &json!({})), Ok(none));
        let bad = json!({"orchestration": {"cardPolicies": "x"}});
        assert_eq!(resolve_written_card_policy_ids(&bad, &tasks(), &json!({})), Ok(bad));
    }

    #[test]
    fn the_stored_policy_has_the_parsers_key_order() {
        let out = resolve_written_card_policy_ids(&written(&[C]), &tasks(), &json!({})).unwrap();
        assert_eq!(
            serde_json::to_string(&out["orchestration"]["cardPolicies"]).unwrap(),
            format!(r#"[{{"id":"p","match":{{"cardIds":["{C}"]}},"require":[{{"kind":"code-review-report"}}]}}]"#)
        );
    }
}
