use serde_json::json;

use super::super::probe::fake::FakeProbe;
use super::*;

fn abs(p: &str) -> String {
    if cfg!(windows) {
        format!("C:{}", p.replace('/', "\\"))
    } else {
        p.to_owned()
    }
}

fn env() -> Env {
    Env { daemon_port: 4317, home: abs("/home/u"), windows: cfg!(windows) }
}

fn probe() -> FakeProbe {
    FakeProbe::default().repo(&abs("/p/main")).repo(&abs("/r/a")).repo(&abs("/r/ref"))
}

fn run(raw: &CreateRaw<'_>, foreign: &ForeignRepoContext) -> Result<Validated, String> {
    let (repo, vault, home, env) = (abs("/p/main"), abs("/p/vault"), abs("/home/u"), env());
    let ctx = CreateContext {
        repo_path: &repo,
        vault_path: &vault,
        pairing_is_intentional: false,
        host: Host { home: &home },
        env: &env,
        foreign,
    };
    validate_project_create_input(raw, &ctx, &probe())
}

#[test]
fn an_empty_create_takes_the_defaults() {
    let got = run(&CreateRaw::default(), &ForeignRepoContext::default()).unwrap();
    assert_eq!(
        got,
        Validated {
            reference_repos: vec![],
            no_gate_by_design: false,
            deny_globs: vec!["mockups/**".to_owned()],
            repos: vec![],
            warning: None,
            config: json!({}),
        }
    );
}

#[test]
fn only_a_literal_true_sets_no_gate_by_design() {
    let go = |v: Value| {
        run(&CreateRaw { no_gate_by_design: Some(&v), ..CreateRaw::default() }, &ForeignRepoContext::default()).unwrap().no_gate_by_design
    };
    assert!(go(json!(true)));
    for not in [json!(false), json!("true"), json!(1), json!(null), json!([])] {
        assert!(!go(not.clone()), "{not}");
    }
}

#[test]
fn the_chain_refuses_in_the_reference_order_one_fault_at_a_time() {
    let (refs, globs, repos, config) = (json!("not-an-array"), json!([1]), json!("not-an-array"), json!(7));
    let f = ForeignRepoContext::default();
    let raw = CreateRaw {
        reference_repos: Some(&refs),
        deny_globs: Some(&globs),
        repos: Some(&repos),
        config: Some(&config),
        ..CreateRaw::default()
    };
    assert_eq!(run(&raw, &f).unwrap_err(), "referenceRepos must be an array of strings");
    let raw = CreateRaw { reference_repos: None, ..raw };
    assert_eq!(run(&raw, &f).unwrap_err(), "denyGlobs must be an array of strings");
    let raw = CreateRaw { deny_globs: None, ..raw };
    assert_eq!(run(&raw, &f).unwrap_err(), "repos must be an array");
    let raw = CreateRaw { repos: None, ..raw };
    assert!(run(&raw, &f).unwrap_err().starts_with("invalid config: "));
}

#[test]
fn a_null_field_is_present_and_refused_not_defaulted() {
    let null = Value::Null;
    let f = ForeignRepoContext::default();
    assert_eq!(
        run(&CreateRaw { reference_repos: Some(&null), ..CreateRaw::default() }, &f).unwrap_err(),
        "referenceRepos must be an array of strings"
    );
    assert_eq!(
        run(&CreateRaw { deny_globs: Some(&null), ..CreateRaw::default() }, &f).unwrap_err(),
        "denyGlobs must be an array of strings"
    );
    assert_eq!(run(&CreateRaw { repos: Some(&null), ..CreateRaw::default() }, &f).unwrap_err(), "repos must be an array");
    assert!(run(&CreateRaw { config: Some(&null), ..CreateRaw::default() }, &f).is_ok(), "a null config is the empty override");
}

#[test]
fn a_registry_is_validated_against_the_new_project_and_its_warnings_are_joined() {
    let repos = json!([
        {"key": "a", "path": abs("/r/a"), "gateCommand": "cd x && y"},
        {"key": "b", "path": abs("/r/ref"), "ungatedLandingCheckCommand": "cd x && y"}
    ]);
    let got = run(&CreateRaw { repos: Some(&repos), ..CreateRaw::default() }, &ForeignRepoContext::default()).unwrap();
    assert_eq!(got.repos.len(), 2);
    let warning = got.warning.unwrap();
    assert!(warning.contains(" | repos entry \"b\" ungatedLandingCheckCommand: "), "{warning}");
    let alias = json!([{"key": "a", "path": abs("/p/main")}]);
    assert!(run(&CreateRaw { repos: Some(&alias), ..CreateRaw::default() }, &ForeignRepoContext::default())
        .unwrap_err()
        .contains("aliases the project's primary repoPath"));
}

#[test]
fn the_config_error_is_prefixed_and_a_card_policy_id_that_matches_no_card_is_refused() {
    let policy = json!({"orchestration": {"cardPolicies": [{"id": "p", "match": {"cardIds": ["abc12345"]}, "require": [{"kind": "code-review-report"}]}]}});
    let err = run(&CreateRaw { config: Some(&policy), ..CreateRaw::default() }, &ForeignRepoContext::default()).unwrap_err();
    assert_eq!(err, "invalid config: card policy 'p': card id 'abc12345' matches no card on this project");
}

#[test]
fn a_session_env_key_naming_a_human_only_opt_in_refuses_the_create() {
    for key in ["LOOM_ALLOW_REAL_HOME_IN_SESSION", "loom_allow_unsafe_deny_roots"] {
        let config = json!({"sessionEnv": {key: "1"}});
        let err = run(&CreateRaw { config: Some(&config), ..CreateRaw::default() }, &ForeignRepoContext::default()).unwrap_err();
        assert!(err.starts_with(&format!("invalid config: sessionEnv key \"{key}\" may not be set")), "{err}");
    }
}

#[test]
fn the_triple_check_runs_last_with_the_foreign_context() {
    let f = ForeignRepoContext { paths: vec![abs("/p/vault")], ..ForeignRepoContext::default() };
    let err = run(&CreateRaw::default(), &f).unwrap_err();
    assert!(err.starts_with("vaultPath equals another project's repo at "), "{err}");
    let bad_config = json!(7);
    assert!(
        run(&CreateRaw { config: Some(&bad_config), ..CreateRaw::default() }, &f).unwrap_err().starts_with("invalid config: "),
        "config is refused before containment"
    );
}
