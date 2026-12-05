use loom_contract::project::Project;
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

fn strs(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| abs(s)).collect()
}

const HOST: Host<'static> = Host { home: "/home/u" };

fn project(repo: &str, vault: &str, vault_only: bool) -> Project {
    Project {
        id: "p".into(),
        name: "n".into(),
        repo_path: abs(repo),
        vault_path: abs(vault),
        config: json!({}),
        created_at: String::new(),
        archived_at: None,
        reserved: false,
        reference_repos: vec![],
        no_gate_by_design: false,
        deny_globs: vec![],
        repos: vec![],
        vault_only,
    }
}

#[test]
fn a_vault_path_must_be_absolute_and_a_tilde_is_expanded() {
    assert_eq!(validate_vault_path("rel/v", HOST), Err("vaultPath must be an absolute path: rel/v".to_owned()));
    assert_eq!(validate_vault_path(&abs("/v/notes"), HOST), Ok(abs("/v/notes")));
    if cfg!(unix) {
        assert_eq!(validate_vault_path("~/notes", HOST), Ok("/home/u/notes".to_owned()));
        assert_eq!(validate_vault_path("~other/n", HOST), Err("vaultPath must be an absolute path: ~other/n".to_owned()));
    }
}

#[cfg(windows)]
#[test]
fn a_drive_less_rooted_path_is_refused_on_windows_and_a_drive_or_unc_path_is_not() {
    let err = validate_vault_path(r"\notes", HOST).unwrap_err();
    assert!(err.starts_with("vaultPath is a drive-less rooted path on Windows (no drive letter or UNC prefix)"), "{err}");
    assert!(validate_vault_path(r"C:\notes", HOST).is_ok());
    assert!(validate_vault_path(r"\\srv\share\n", HOST).is_ok());
}

#[test]
fn a_vault_equal_to_inside_or_around_a_repo_is_refused_with_the_reason() {
    let probe = FakeProbe::default();
    let repos = strs(&["/r/code"]);
    let repo = abs("/r/code");
    let check = |vault: &str| check_vault_path_repo_containment(&probe, &abs(vault), &repos);
    assert_eq!(
        check("/r/code"),
        Err(format!("vaultPath equals/aliases the code repo at {repo} — the vault auto-committer would commit into the code repo"))
    );
    assert_eq!(
        check("/r/code/docs"),
        Err(format!("vaultPath is inside the code repo at {repo} — the vault auto-committer would commit into the code repo"))
    );
    assert_eq!(
        check("/r"),
        Err(format!("vaultPath would contain the code repo at {repo} — the vault auto-committer would embed the code repo as a gitlink"))
    );
    assert_eq!(check("/r/code-notes"), Ok(()), "a sibling that merely shares a prefix is outside");
    assert_eq!(check("/elsewhere"), Ok(()));
}

#[test]
fn an_alias_of_a_repo_through_a_link_is_equal() {
    let probe = FakeProbe { real: [(abs("/notes"), abs("/r/code"))].into(), ..FakeProbe::default() };
    assert!(check_vault_path_repo_containment(&probe, &abs("/notes"), &strs(&["/r/code"]))
        .unwrap_err()
        .starts_with("vaultPath equals/aliases the code repo"));
}

#[cfg(unix)]
#[test]
fn an_unsafe_form_is_refused_never_skipped() {
    let probe = FakeProbe::default();
    assert!(check_vault_path_repo_containment(&probe, "//srv/x", &strs(&["/r/code"]))
        .unwrap_err()
        .starts_with("path uses a network/device form"));
    assert!(check_vault_path_repo_containment(&probe, "/v", &["//srv/x".to_owned()])
        .unwrap_err()
        .starts_with("path uses a network/device form"));
}

#[test]
fn a_shared_vault_root_matches_by_real_path_and_ignores_blank_and_relative_entries() {
    let probe = FakeProbe { real: [(abs("/link"), abs("/shared"))].into(), ..FakeProbe::default() };
    let roots = vec![abs("/shared/"), String::new(), "  ".to_owned(), "rel".to_owned()];
    assert!(is_shared_vault_root(&probe, &abs("/shared"), &roots));
    assert!(is_shared_vault_root(&probe, &abs("/link"), &roots));
    assert!(!is_shared_vault_root(&probe, &abs("/other"), &roots));
    assert!(!is_shared_vault_root(&probe, &abs("/shared"), &[]));
    assert!(!is_shared_vault_root(&probe, "", &roots));
}

fn foreign(paths: &[&str], vaults: &[&str]) -> ForeignRepoContext {
    ForeignRepoContext { paths: strs(paths), vault_paths: strs(vaults), ..ForeignRepoContext::default() }
}

const HINT: &str = "(if it is a shared notes vault, add its git root under Settings → Platform → Shared vault roots)";

#[test]
fn a_vault_in_another_projects_repo_is_refused_naming_the_toplevel_when_git_knows_it() {
    let mut f = foreign(&["/other/repo"], &[]);
    let probe = FakeProbe { toplevels: [(abs("/other/repo"), abs("/other/top"))].into(), ..FakeProbe::default() };
    assert_eq!(
        check_vault_foreign_repo_containment(&probe, &abs("/other/repo"), &f),
        Err(format!(
            "vaultPath equals another project's repo at {} — the vault auto-committer would commit into that project's repo {HINT}",
            abs("/other/top")
        ))
    );
    assert_eq!(
        check_vault_foreign_repo_containment(&FakeProbe::default(), &abs("/other/repo/docs"), &f),
        Err(format!(
            "vaultPath is inside another project's repo at {} — the vault auto-committer would commit into that project's repo {HINT}",
            abs("/other/repo")
        ))
    );
    assert_eq!(check_vault_foreign_repo_containment(&FakeProbe::default(), &abs("/other/elsewhere"), &f), Ok(()));
    f.stored_vault_path = Some(abs("/other/repo/docs"));
    assert_eq!(
        check_vault_foreign_repo_containment(&FakeProbe::default(), &abs("/other/repo/docs"), &f),
        Ok(()),
        "an unchanged stored vault is not re-judged"
    );
}

#[test]
fn a_shared_vault_root_exempts_the_foreign_repo_it_governs() {
    let mut f = foreign(&["/shared/vault"], &[]);
    f.shared_vault_roots = strs(&["/shared"]);
    let probe = FakeProbe { toplevels: [(abs("/shared/vault"), abs("/shared"))].into(), ..FakeProbe::default() };
    assert_eq!(check_vault_foreign_repo_containment(&probe, &abs("/shared/vault"), &f), Ok(()));
    assert!(
        check_vault_foreign_repo_containment(&FakeProbe::default(), &abs("/shared/vault"), &f).is_err(),
        "no toplevel answer is a failed walk, so no exemption"
    );
}

#[test]
fn a_repo_that_equals_or_contains_another_projects_vault_is_refused() {
    let f = foreign(&[], &["/v/notes"]);
    let probe = FakeProbe::default();
    assert_eq!(
        check_repo_foreign_vault_containment(&probe, &strs(&["/v/notes"]), &f),
        Err(format!(
            "repo path {} equals another project's vault at {} — that project's vault auto-committer would be governed by this repo {HINT}",
            abs("/v/notes"),
            abs("/v/notes")
        ))
    );
    assert_eq!(
        check_repo_foreign_vault_containment(&probe, &strs(&["/v"]), &f),
        Err(format!("repo path {} would contain another project's vault at {} — that project's vault auto-committer would be governed by this repo {HINT}", abs("/v"), abs("/v/notes")))
    );
    assert_eq!(
        check_repo_foreign_vault_containment(&probe, &strs(&["/v/notes/inner"]), &f),
        Ok(()),
        "a repo INSIDE the vault is not governed by it"
    );
    assert_eq!(check_repo_foreign_vault_containment(&probe, &["".to_owned()], &f), Ok(()));
    assert_eq!(check_repo_foreign_vault_containment(&probe, &strs(&["/v"]), &foreign(&[], &[])), Ok(()));
}

#[test]
fn a_stored_repo_path_is_not_re_judged_and_a_shared_root_exempts_a_repo() {
    let mut f = foreign(&[], &["/v/notes"]);
    f.stored_repo_paths = strs(&["/v"]);
    assert_eq!(check_repo_foreign_vault_containment(&FakeProbe::default(), &strs(&["/v"]), &f), Ok(()));
    f.stored_repo_paths.clear();
    f.shared_vault_roots = strs(&["/v"]);
    let probe = FakeProbe { toplevels: [(abs("/v"), abs("/v"))].into(), ..FakeProbe::default() };
    assert_eq!(check_repo_foreign_vault_containment(&probe, &strs(&["/v"]), &f), Ok(()));
}

#[test]
fn the_triple_exempts_an_intentional_pairing_only_when_the_two_are_really_equal() {
    let probe = FakeProbe::default().repo(&abs("/p"));
    let (repo, vault) = (abs("/p"), abs("/p"));
    let triple = Triple { repo_path: &repo, vault_path: &vault, repos: &[] };
    assert_eq!(check_vault_repo_triple_containment(&probe, &triple, true, None), Ok(()));
    assert!(check_vault_repo_triple_containment(&probe, &triple, false, None)
        .unwrap_err()
        .starts_with("vaultPath equals/aliases the code repo"));
}

#[test]
fn the_triple_checks_the_vault_against_the_primary_and_every_registry_path() {
    let probe = FakeProbe::default().repo(&abs("/p"));
    let (repo, vault) = (abs("/p"), abs("/v"));
    let repos = strs(&["/v/inner"]);
    let triple = Triple { repo_path: &repo, vault_path: &vault, repos: &repos };
    assert!(check_vault_repo_triple_containment(&probe, &triple, false, None)
        .unwrap_err()
        .starts_with("vaultPath would contain the code repo at"));
    let plain = Triple { repo_path: &repo, vault_path: &vault, repos: &[] };
    assert_eq!(check_vault_repo_triple_containment(&probe, &plain, false, None), Ok(()));
}

#[test]
fn a_primary_that_is_not_a_git_repo_is_not_a_containment_subject() {
    let (repo, vault) = (abs("/p"), abs("/p/notes"));
    let triple = Triple { repo_path: &repo, vault_path: &vault, repos: &[] };
    assert_eq!(
        check_vault_repo_triple_containment(&FakeProbe::default(), &triple, false, None),
        Ok(()),
        "a failed isGitRepo walk means no repo to commit into"
    );
    assert!(check_vault_repo_triple_containment(&FakeProbe::default().repo(&abs("/p")), &triple, false, None).is_err());
}

#[test]
fn with_no_vault_only_the_repo_against_other_vaults_is_checked_and_only_when_a_foreign_context_exists() {
    let (repo, vault) = (abs("/v/notes"), String::new());
    let triple = Triple { repo_path: &repo, vault_path: &vault, repos: &[] };
    let f = foreign(&[], &["/v/notes"]);
    assert!(check_vault_repo_triple_containment(&FakeProbe::default(), &triple, false, Some(&f)).unwrap_err().starts_with("repo path"));
    assert_eq!(check_vault_repo_triple_containment(&FakeProbe::default(), &triple, false, None), Ok(()));
}

#[test]
fn the_triple_runs_the_foreign_vault_check_then_the_foreign_repo_check() {
    let probe = FakeProbe::default();
    let (repo, vault) = (abs("/p"), abs("/o/repo/docs"));
    let triple = Triple { repo_path: &repo, vault_path: &vault, repos: &[] };
    let f = foreign(&["/o/repo"], &[]);
    assert!(check_vault_repo_triple_containment(&probe, &triple, false, Some(&f))
        .unwrap_err()
        .starts_with("vaultPath is inside another project's repo"));
}

#[test]
fn the_triple_also_refuses_a_registry_path_that_would_govern_another_projects_vault() {
    let probe = FakeProbe::default();
    let (repo, vault) = (abs("/p"), abs("/w"));
    let repos = strs(&["/v"]);
    let triple = Triple { repo_path: &repo, vault_path: &vault, repos: &repos };
    let f = foreign(&[], &["/v/notes"]);
    assert!(check_vault_repo_triple_containment(&probe, &triple, false, Some(&f))
        .unwrap_err()
        .starts_with(&format!("repo path {} would contain another project's vault at", abs("/v"))));
    assert_eq!(check_vault_repo_triple_containment(&probe, &triple, false, Some(&foreign(&[], &[]))), Ok(()));
}

#[test]
fn an_update_leaves_an_omitted_vault_alone_unbinds_a_blank_one_and_refuses_that_for_a_vault_only_project() {
    let p = project("/p", "/v", false);
    assert_eq!(check_vault_path_update(&p, None, HOST), Ok(None));
    assert_eq!(check_vault_path_update(&p, Some("  "), HOST), Ok(Some(String::new())));
    let only = project("/p", "/p", true);
    assert_eq!(
        check_vault_path_update(&only, Some(""), HOST),
        Err("cannot unbind the vault of a vault-only project (it has no separate repoPath) — archive it instead".to_owned())
    );
    assert_eq!(check_vault_path_update(&p, Some(" rel "), HOST), Err("vaultPath must be an absolute path: rel".to_owned()));
    assert_eq!(check_vault_path_update(&p, Some(&format!(" {} ", abs("/v2"))), HOST), Ok(Some(abs("/v2"))));
}

#[test]
fn the_vault_only_fact_is_kept_cleared_or_a_refusal_by_what_the_patch_moves() {
    let probe = FakeProbe::default();
    let only = project("/p", "/p", true);
    let (r2, v2, same) = (abs("/q"), abs("/q"), abs("/p"));
    let check = |p: &Project, repo: Option<&str>, vault: Option<&str>| {
        check_vault_only_on_update(&probe, p, &PairPatch { repo_path: repo, vault_path: vault })
    };
    assert_eq!(check(&project("/p", "/v", false), Some(&r2), None), Ok(None), "an ordinary project never changes the flag");
    assert_eq!(check(&only, None, None), Ok(None));
    assert_eq!(check(&only, Some(&r2), Some(&v2)), Ok(None), "a move that keeps them paired leaves it");
    assert_eq!(check(&only, Some(&same), None), Ok(None));
    assert_eq!(check(&only, Some(&r2), None), Ok(Some(false)), "a repoPath rebind that unpairs clears it");
    assert_eq!(
        check(&only, None, Some(&r2)),
        Err("moving a vault-only project's vaultPath away from its repoPath would unpair it (it has no separate repoPath) — move repoPath and vaultPath together to relocate it, or archive the project instead".to_owned())
    );
}
