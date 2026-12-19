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

fn probe() -> FakeProbe {
    FakeProbe::default().repo(&abs("/r/a")).repo(&abs("/r/b")).repo(&abs("/p/main")).repo(&abs("/p/vault")).repo(&abs("/home/u/c"))
}

fn run(input: &Value, existing: &[&str]) -> Result<Registry, String> {
    let (repo, vault) = (abs("/p/main"), abs("/p/vault"));
    let existing_keys: HashSet<String> = existing.iter().map(|k| (*k).to_owned()).collect();
    let home = abs("/home/u");
    let ctx = RegistryContext { repo_path: &repo, vault_path: &vault, existing_keys: &existing_keys };
    validate_repo_registry(input, &ctx, Host { home: &home }, &probe())
}

fn entry(key: &str, path: &str) -> Value {
    json!({ "key": key, "path": abs(path) })
}

fn err(input: Value) -> String {
    run(&input, &[]).unwrap_err()
}

#[test]
fn a_registry_path_is_stored_and_compared_in_its_real_form() {
    let probe = FakeProbe {
        real: [(abs("/link/main"), abs("/p/main")), (abs("/link/a"), abs("/real/a")), (abs("/p/main"), abs("/p/main"))].into(),
        ..probe().repo(&abs("/link/main")).repo(&abs("/link/a"))
    };
    let (repo, vault, home) = (abs("/p/main"), abs("/p/vault"), abs("/home/u"));
    let keys = HashSet::new();
    let ctx = RegistryContext { repo_path: &repo, vault_path: &vault, existing_keys: &keys };
    let run = |input: Value| validate_repo_registry(&input, &ctx, Host { home: &home }, &probe);
    assert!(run(json!([{"key": "x", "path": abs("/link/main")}])).unwrap_err().contains("aliases the project's primary repoPath"));
    assert_eq!(run(json!([{"key": "x", "path": abs("/link/a")}])).unwrap().value, vec![json!({"key": "x", "path": abs("/real/a")})]);
}

#[test]
fn the_registry_must_be_an_array_of_objects() {
    assert_eq!(err(json!({})), "repos must be an array");
    assert_eq!(err(json!(null)), "repos must be an array");
    for bad in [json!(1), json!("s"), json!(null), json!(true)] {
        assert_eq!(err(json!([bad])), "each repos entry must be an object with key + path");
    }
    assert_eq!(err(json!([[]])), "each repos entry needs a non-empty string key", "an array is an object in the reference, with no fields");
    assert_eq!(run(&json!([]), &[]), Ok(Registry { value: vec![], warnings: vec![] }));
}

#[test]
fn a_key_must_be_a_non_blank_string() {
    for bad in [
        json!({"path": abs("/r/a")}),
        json!({"key": "  ", "path": abs("/r/a")}),
        json!({"key": 5, "path": abs("/r/a")}),
        json!({"key": null}),
    ] {
        assert_eq!(err(json!([bad])), "each repos entry needs a non-empty string key");
    }
}

#[test]
fn a_key_that_is_reserved_or_not_a_path_segment_is_refused() {
    assert_eq!(err(json!([entry("primary", "/r/a")])), "repos entry key \"primary\" is reserved (it always means repoPath)");
    assert_eq!(err(json!([entry(".", "/r/a")])), "repos entry key \".\" is reserved — a filesystem path segment cannot be \".\" or \"..\"");
    assert_eq!(
        err(json!([entry("..", "/r/a")])),
        "repos entry key \"..\" is reserved — a filesystem path segment cannot be \".\" or \"..\""
    );
    for bad in ["a/b", "a\\b", "a b", "é", "a:b"] {
        let e = err(json!([entry(bad, "/r/a")]));
        assert!(
            e.starts_with(&format!("repos entry key \"{bad}\" must match [A-Za-z0-9._-]+ — it is used as a filesystem path segment")),
            "{e}"
        );
    }
}

#[test]
fn a_key_shaped_like_a_stale_leftover_or_a_task_worktree_is_refused_unless_it_is_already_stored() {
    let stale = err(json!([entry("old.stale-17", "/r/a")]));
    assert!(stale.starts_with("repos entry key \"old.stale-17\" looks like a renamed-aside stale worktree leftover"), "{stale}");
    let task = err(json!([entry("0123456789ab", "/r/a")]));
    assert!(task.starts_with("repos entry key \"0123456789ab\" matches the shape of a task worktree key (12 hex characters)"), "{task}");
    assert!(run(&json!([entry("old.stale-17", "/r/a")]), &["old.stale-17"]).is_ok());
    assert!(run(&json!([entry("0123456789ab", "/r/a")]), &["0123456789ab"]).is_ok());
}

#[test]
fn keys_must_be_unique_and_not_differ_only_by_case() {
    assert_eq!(err(json!([entry("x", "/r/a"), entry("x", "/r/b")])), "repos entry key \"x\" is duplicated — keys must be unique");
    let fold = err(json!([entry("Api", "/r/a"), entry("api", "/r/b")]));
    assert!(fold.starts_with("repos entry key \"api\" differs only in case from entry key \"Api\""), "{fold}");
    assert!(run(&json!([entry("Api", "/r/a"), entry("api", "/r/b")]), &["Api", "api"]).is_ok(), "a legacy pair is carried forward");
    assert!(run(&json!([entry("Api", "/r/a"), entry("api", "/r/b")]), &["Api"]).is_err(), "one stored key does not exempt the other");
}

#[test]
fn a_path_must_be_non_blank_absolute_an_existing_repo_and_distinct() {
    assert_eq!(err(json!([{"key": "x"}])), "repos entry \"x\" needs a non-empty string path");
    assert_eq!(err(json!([{"key": "x", "path": " "}])), "repos entry \"x\" needs a non-empty string path");
    assert_eq!(err(json!([{"key": "x", "path": 3}])), "repos entry \"x\" needs a non-empty string path");
    assert_eq!(err(json!([{"key": "x", "path": "rel/dir"}])), "repos entry \"x\" path must be absolute: rel/dir");
    assert_eq!(
        err(json!([entry("x", "/r/none")])),
        format!("repos entry \"x\" path is not an existing git repository: {}", abs("/r/none"))
    );
    assert_eq!(
        err(json!([entry("x", "/p/main")])),
        "repos entry \"x\" path aliases the project's primary repoPath — give it a distinct repo or drop it (use the reserved \"primary\" key implicitly instead)"
    );
    assert_eq!(err(json!([entry("x", "/p/vault")])), "repos entry \"x\" path aliases the project's vaultPath");
    assert_eq!(
        err(json!([entry("x", "/r/a"), entry("y", "/r/a")])),
        format!("repos entry \"y\" path duplicates another registry entry's path: {}", abs("/r/a"))
    );
}

#[test]
fn a_path_is_expanded_and_stored_in_its_canonical_form_with_the_key_trimmed() {
    let got = run(&json!([{"key": " c ", "path": "~/c"}]), &[]).unwrap();
    assert_eq!(got.value, vec![json!({"key": "c", "path": abs("/home/u/c")})]);
}

#[test]
fn a_gate_command_is_a_non_blank_string_with_a_step_and_a_state_only_step_draws_a_warning() {
    let gate = |v: Value| err(json!([{"key": "x", "path": abs("/r/a"), "gateCommand": v}]));
    assert_eq!(gate(json!(5)), "repos entry \"x\" gateCommand must be a non-empty string when given");
    assert_eq!(gate(json!(null)), "repos entry \"x\" gateCommand must be a non-empty string when given");
    assert_eq!(gate(json!("  ")), "repos entry \"x\" gateCommand must be a non-empty string when given");
    assert_eq!(
        gate(json!("&& &&")),
        "repos entry \"x\" gateCommand must split into at least one non-empty step (via top-level \"&&\" joins) — a whitespace-only or \"&&\"-only command is not a valid gate"
    );
    let ok = run(&json!([{"key": "x", "path": abs("/r/a"), "gateCommand": "cd web && npm test", "noGateByDesign": false}]), &[]).unwrap();
    assert_eq!(ok.value[0], json!({"key": "x", "path": abs("/r/a"), "gateCommand": "cd web && npm test", "noGateByDesign": false}));
    assert_eq!(ok.warnings.len(), 1);
    assert!(
        ok.warnings[0].starts_with("repos entry \"x\" gateCommand: gate step(s) \"cd web\" only change shell state"),
        "{}",
        ok.warnings[0]
    );
}

#[test]
fn the_landing_check_command_has_its_own_refusals_and_warning_and_comes_after_no_gate_by_design() {
    let check = |v: Value| err(json!([{"key": "x", "path": abs("/r/a"), "ungatedLandingCheckCommand": v}]));
    assert_eq!(check(json!(1)), "repos entry \"x\" ungatedLandingCheckCommand must be a non-empty string when given");
    assert_eq!(
        check(json!("&&")),
        "repos entry \"x\" ungatedLandingCheckCommand must split into at least one non-empty step (via top-level \"&&\" joins) — a whitespace-only or \"&&\"-only command is not a valid check"
    );
    assert_eq!(
        err(json!([{"key": "x", "path": abs("/r/a"), "noGateByDesign": "yes"}])),
        "repos entry \"x\" noGateByDesign must be a boolean when given"
    );
    let both = err(json!([{"key": "x", "path": abs("/r/a"), "noGateByDesign": 1, "ungatedLandingCheckCommand": 1}]));
    assert_eq!(both, "repos entry \"x\" noGateByDesign must be a boolean when given", "noGateByDesign is checked first");
    let warned =
        run(&json!([{"key": "x", "path": abs("/r/a"), "gateCommand": "cd a && b", "ungatedLandingCheckCommand": "cd c && d"}]), &[])
            .unwrap();
    assert_eq!(warned.warnings.len(), 2);
    assert!(warned.warnings[1].starts_with("repos entry \"x\" ungatedLandingCheckCommand: gate step(s)"));
}

#[test]
fn the_stored_entry_keeps_the_reference_key_order_and_drops_unknown_fields() {
    let got = run(
        &json!([{"extra": 1, "ungatedLandingCheckCommand": "t", "noGateByDesign": true, "gateCommand": "g", "path": abs("/r/a"), "key": "x"}]),
        &[],
    )
    .unwrap();
    assert_eq!(
        serde_json::to_string(&got.value[0]).unwrap(),
        serde_json::to_string(
            &json!({"key": "x", "path": abs("/r/a"), "gateCommand": "g", "noGateByDesign": true, "ungatedLandingCheckCommand": "t"})
        )
        .unwrap()
    );
}

#[test]
fn a_diff_lists_added_removed_and_changed_keys_sorted_as_javascript_sorts() {
    let before = vec![entry("b", "/r/a"), entry("a", "/r/b"), entry("gone", "/r/c")];
    let mut changed = entry("b", "/r/a");
    changed["gateCommand"] = json!("x");
    let after = vec![changed, entry("a", "/r/b"), entry("z", "/r/d"), entry("Y", "/r/e")];
    assert_eq!(
        diff_repo_registry(&before, &after),
        RegistryDiff { added: vec!["Y".into(), "z".into()], removed: vec!["gone".into()], updated: vec!["b".into()] }
    );
    assert_eq!(diff_repo_registry(&before, &before), RegistryDiff::default());
    assert_eq!(
        diff_repo_registry(&["\u{1f600}".to_string(), "\u{ffff}".to_string()].map(|k| entry(&k, "/x")), &[]).removed,
        vec!["\u{1f600}", "\u{ffff}"],
        "UTF-16 order: a surrogate pair sorts before U+FFFF"
    );
}

#[test]
fn the_nudge_names_what_changed_and_a_lead_also_names_the_project() {
    let diff = RegistryDiff { added: vec!["a".into()], removed: vec!["r".into()], updated: vec!["u".into(), "v".into()] };
    let note = compose_repo_registry_change_note(&diff, None);
    assert!(note.starts_with("[loom:repo-registry-changed] This project's repo registry changed (added: `a`; removed: `r`; reconfigured (path/gateCommand/noGateByDesign/ungatedLandingCheckCommand changed): `u`, `v`). Cards are routed"), "{note}");
    assert!(note.ends_with("applies to any card routed there going forward."));
    assert!(compose_repo_registry_change_note(&diff, Some("Seismo"))
        .starts_with("[loom:repo-registry-changed] Project \"Seismo\"'s repo registry changed"));
    assert!(compose_repo_registry_change_note(&RegistryDiff::default(), None).contains("changed (its entries were updated)."));
    assert!(
        compose_repo_registry_change_note(&diff, Some("")).starts_with("[loom:repo-registry-changed] This project's repo registry"),
        "an empty name is falsy in the reference, so the note does not name it"
    );
}

#[cfg(windows)]
mod windows_alias {
    use super::super::super::probe::RealProbe;
    use super::*;

    struct Scratch(std::path::PathBuf);

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn registry_of(path: &str) -> Result<Registry, String> {
        let existing = HashSet::new();
        let ctx = RegistryContext { repo_path: r"C:\p\main", vault_path: "", existing_keys: &existing };
        validate_repo_registry(&json!([{ "key": "a", "path": path }]), &ctx, Host { home: r"C:\home" }, &RealProbe)
    }

    /// Temp dir: `std::env::temp_dir()` plus the process id, removed on drop, the pattern this crate's other tests use (no `tempfile` crate).
    /// "No git child" is proved by RESULT: a child run in the stripped directory would report a repository, so `is_git_repo` would be true.
    /// A mutant that moves the refusal AFTER the git launch but still returns false is NOT caught here.
    #[test]
    fn a_registry_path_that_windows_would_strip_to_a_real_repo_is_not_accepted_or_stored() {
        let dir = std::env::temp_dir().join(format!("loom-gw-alias-{}", std::process::id()));
        let _scratch = Scratch(dir.clone());
        let repo = dir.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        assert!(std::process::Command::new("git").args(["init", "-q"]).arg(&repo).status().unwrap().success());
        let real = repo.to_str().unwrap();

        let stored = registry_of(real).unwrap();
        assert_eq!(stored.value.len(), 1, "the real spelling is accepted");
        for alias in [format!("{real}."), format!("{real} ")] {
            let error = registry_of(&alias).unwrap_err();
            assert!(error.ends_with(&format!("is not an existing git repository: {alias}")), "{alias:?}: {error}");
        }
    }
}
