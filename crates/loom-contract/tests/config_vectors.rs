//! `resolve_config` against `config_vectors.json`, which `gen-config-vectors.mjs` writes from the TS reference (`packages/shared`, `resolveConfig`).

use std::collections::BTreeMap;

use loom_contract::config::{resolve_config, EnvLayer, PlatformConfigOverride, ProjectConfigOverride, ResolvedConfig};
use serde_json::{json, Map, Value};

const VECTORS: &str = include_str!("config_vectors.json");

type Check = Result<(), serde_json::Error>;

fn vectors() -> Result<Value, serde_json::Error> {
    serde_json::from_str(VECTORS)
}

fn leaves(value: &Value, prefix: &str, out: &mut BTreeMap<String, Value>) {
    match value {
        Value::Object(map) => {
            map.iter().for_each(|(k, v)| leaves(v, &if prefix.is_empty() { k.clone() } else { format!("{prefix}.{k}") }, out))
        }
        other => {
            out.insert(prefix.to_owned(), other.clone());
        }
    }
}

fn flatten(value: &Value) -> BTreeMap<String, Value> {
    let mut out = BTreeMap::new();
    leaves(value, "", &mut out);
    out
}

fn changes_from_default(
    resolved: &ResolvedConfig,
    defaults: &BTreeMap<String, Value>,
) -> Result<BTreeMap<String, Value>, serde_json::Error> {
    let now = flatten(&serde_json::to_value(resolved)?);
    Ok(now.into_iter().filter(|(k, v)| defaults.get(k) != Some(v)).collect())
}

fn from_case<T: serde::de::DeserializeOwned>(case: &Value, key: &str) -> Result<Option<T>, serde_json::Error> {
    case.get(key).map(|v| serde_json::from_value(v.clone())).transpose()
}

#[test]
fn the_default_values_equal_the_ts_platform_defaults_and_the_top_level_keys_keep_their_order() -> Check {
    let v = vectors()?;
    let rust = serde_json::to_value(ResolvedConfig::default())?;
    assert_eq!(rust, v["defaults"]);
    let keys: Vec<&String> = rust.as_object().expect("object").keys().collect();
    let ts_keys: Vec<&String> = v["defaults"].as_object().expect("object").keys().collect();
    assert_eq!(keys, ts_keys, "top-level key order");
    Ok(())
}

#[test]
fn the_served_platform_config_keeps_the_ts_key_order() -> Check {
    let v = vectors()?;
    let resolved = resolve_config(None, None, &EnvLayer::default());
    let mut served = serde_json::to_value(&resolved.platform)?;
    served.as_object_mut().expect("object").insert("remoteAccess".into(), serde_json::to_value(&resolved.remote_access)?);
    assert_eq!(serde_json::to_string(&served)?, v["served"].as_str().expect("served string"));
    Ok(())
}

#[test]
fn every_vector_case_resolves_like_the_ts_reference() -> Check {
    let v = vectors()?;
    let defaults = flatten(&v["defaults"]);
    let cases = v["cases"].as_array().expect("cases");
    assert!(cases.len() > 500, "the table is the whole default plus every layer: {}", cases.len());
    let mut failures = Vec::new();
    for case in cases {
        let project: Option<ProjectConfigOverride> = from_case(case, "project")?;
        let platform: Option<PlatformConfigOverride> = from_case(case, "platform")?;
        let env: Map<String, Value> = case.get("env").and_then(Value::as_object).cloned().unwrap_or_default();
        let layer = EnvLayer::from_lookup(|name| env.get(name).and_then(Value::as_str).map(str::to_owned));
        let resolved = resolve_config(project.as_ref(), platform.as_ref(), &layer);
        let got = changes_from_default(&resolved, &defaults)?;
        let want: BTreeMap<String, Value> =
            case["changes"].as_object().expect("changes").iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        if got != want {
            failures.push(format!("{}\n  want {want:?}\n  got  {got:?}", case["name"]));
        }
    }
    assert!(
        failures.is_empty(),
        "{} of {} cases differ:\n{}",
        failures.len(),
        cases.len(),
        failures.iter().take(8).cloned().collect::<Vec<_>>().join("\n")
    );
    Ok(())
}

#[test]
fn a_stored_card_policy_value_survives_untouched_even_when_ts_would_drop_it() -> Check {
    let stored = json!({ "orchestration": { "cardPolicies": "corrupt", "tasklessGuardedPaths": [1, "/abs"] } });
    let project: ProjectConfigOverride = serde_json::from_value(stored)?;
    let resolved = resolve_config(Some(&project), None, &EnvLayer::default());
    assert_eq!(resolved.orchestration.card_policies, json!("corrupt"));
    assert_eq!(resolved.orchestration.taskless_guarded_paths, json!([1, "/abs"]));
    Ok(())
}

#[test]
fn a_stale_partial_gate_retry_in_a_project_override_still_parses() {
    let stored = json!({ "orchestration": { "gateRetry": { "enabled": false } } });
    assert!(serde_json::from_value::<ProjectConfigOverride>(stored).is_ok());
}
