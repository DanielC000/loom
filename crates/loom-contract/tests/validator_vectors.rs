//! The config validators against `validator_vectors.json`, which `gen-validator-vectors.mjs` writes from the TS reference
//! (`validateProjectConfigOverride`, `validateAgentProjectConfigOverride`, `validatePlatformConfigPatch`,
//! `validatePlatformConfigOverride`). Each case must come out byte for byte as TS answered: the value in its key order, or the error text.

use std::collections::HashSet;

use loom_contract::config::platform_schema::{validate_platform_config_override, validate_platform_config_patch};
use loom_contract::config::project_schema::{validate_agent_project_config_override, validate_project_config_override};
use loom_contract::config::schema::Env;
use serde_json::Value;

const VECTORS: &str = include_str!("validator_vectors.json");
const TS_DAEMON_PORT: u16 = 4317;

type Check = Result<(), serde_json::Error>;

fn answer(case: &Value, env: &Env) -> Result<Value, String> {
    let input = &case["i"];
    match case["k"].as_str().unwrap_or_default() {
        "human" => {
            let prior: Option<HashSet<String>> =
                case.get("p").and_then(Value::as_array).map(|p| p.iter().filter_map(Value::as_str).map(str::to_owned).collect());
            validate_project_config_override(input, prior.as_ref(), env)
        }
        "agent" => validate_agent_project_config_override(input, env),
        "platformPatch" => validate_platform_config_patch(input, env),
        _ => validate_platform_config_override(input, env),
    }
}

fn expected(case: &Value) -> Result<Value, String> {
    let r = &case["r"];
    if r["ok"] == Value::Bool(true) {
        Ok(r["v"].clone())
    } else {
        Err(r["e"].as_str().unwrap_or_default().to_owned())
    }
}

fn render(r: &Result<Value, String>) -> String {
    match r {
        Ok(v) => format!("ok {}", serde_json::to_string(v).unwrap_or_default()),
        Err(e) => format!("err {e}"),
    }
}

#[test]
fn every_validator_answers_exactly_as_ts_did() -> Check {
    let vectors: Value = serde_json::from_str(VECTORS)?;
    let cases = vectors["cases"].as_array().map_or(&[][..], Vec::as_slice);
    assert!(cases.len() > 5000, "the vector file is not the oracle's output");
    let env = Env { daemon_port: TS_DAEMON_PORT, home: "/home/u".into(), windows: cfg!(windows) };
    let mismatches: Vec<String> = cases
        .iter()
        .filter_map(|case| {
            let (got, want) = (answer(case, &env), expected(case));
            (render(&got) != render(&want))
                .then(|| format!("{} {}\n  rust: {}\n  ts:   {}", case["k"], case["i"], render(&got), render(&want)))
        })
        .collect();
    assert!(
        mismatches.is_empty(),
        "{} of {} cases differ; first ones:\n{}",
        mismatches.len(),
        cases.len(),
        mismatches.iter().take(40).cloned().collect::<Vec<_>>().join("\n")
    );
    Ok(())
}
