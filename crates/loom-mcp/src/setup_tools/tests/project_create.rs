//! `project_create`: every refusal in the reference's order, the row it stores and the reply it gives.

use super::*;

const MISSING_IDENTITY: &str =
    "no commit identity is configured for this repository (git user.name / user.email) — commits here will fail until one is set.";

fn repo_probe(paths: &[&str]) -> Arc<FakeProbe> {
    Arc::new(paths.iter().fold(FakeProbe::default(), |probe, path| probe.repo(path)))
}

async fn project_count(f: &Fixture) -> usize {
    f.store.projects_list_all().await.unwrap().len()
}

pub(super) const REPLY_KEYS: [&str; 13] = [
    "id",
    "name",
    "repoPath",
    "vaultPath",
    "config",
    "createdAt",
    "archivedAt",
    "reserved",
    "referenceRepos",
    "noGateByDesign",
    "denyGlobs",
    "repos",
    "vaultOnly",
];

pub(super) fn keys(reply: &Value) -> Vec<&str> {
    reply.as_object().unwrap().keys().map(String::as_str).collect()
}

#[tokio::test]
async fn a_code_project_binds_with_the_references_row_and_no_vault_unless_one_is_given() {
    let repo = abs("/r/code");
    let f = fixture_with(repo_probe(&[&repo]), ScriptedGit::new()).await;
    let reply = f.data("project_create", json!({"name": "Code", "repoPath": repo.clone()})).await;
    assert_eq!(keys(&reply), REPLY_KEYS, "the reference's object order, no advisory when the identity resolves");
    assert_eq!(
        (reply["name"].as_str(), reply["repoPath"].as_str(), reply["vaultPath"].as_str()),
        (Some("Code"), Some(repo.as_str()), Some(""))
    );
    assert_eq!(
        (&reply["config"], &reply["archivedAt"], &reply["reserved"], &reply["vaultOnly"], &reply["noGateByDesign"]),
        (&json!({}), &Value::Null, &json!(false), &json!(false), &json!(false))
    );
    assert_eq!((&reply["denyGlobs"], &reply["repos"], &reply["referenceRepos"]), (&json!(["mockups/**"]), &json!([]), &json!([])));
    let stored = f.store.project_get(reply["id"].as_str().unwrap().to_owned()).await.unwrap().unwrap();
    assert_eq!(serde_json::to_value(&stored).unwrap(), reply, "what is stored is what was answered");
}

#[tokio::test]
async fn a_vault_beside_the_repo_is_bound_and_its_root_is_made() {
    let base = unique_dir("create-vault");
    let (repo, vault) = (text(&base.join("code")), base.join("notes"));
    let f = fixture_with(repo_probe(&[&repo]), ScriptedGit::new()).await;
    let reply = f.data("project_create", json!({"name": "Both", "repoPath": repo, "vaultPath": text(&vault)})).await;
    assert_eq!((reply["vaultPath"].as_str(), reply["vaultOnly"].as_bool()), (Some(text(&vault).as_str()), Some(false)));
    assert!(vault.is_dir(), "the vault root is scaffolded so a first vault write finds it");
}

#[tokio::test]
async fn a_vault_inside_the_repo_is_refused_and_no_vault_root_is_made() {
    let base = unique_dir("create-inside");
    let (repo, vault) = (text(&base.join("code")), base.join("code").join("docs"));
    let f = fixture_with(repo_probe(&[&repo]), ScriptedGit::new()).await;
    let before = project_count(&f).await;
    let error = f.error_text("project_create", json!({"name": "Inside", "repoPath": repo, "vaultPath": text(&vault)})).await;
    assert!(error.starts_with("vaultPath is inside the code repo at "), "{error}");
    assert!(!vault.exists(), "the root is made only after the containment check passes");
    assert_eq!(project_count(&f).await, before);
}

#[tokio::test]
async fn a_vault_equal_to_the_repo_of_a_code_project_is_refused() {
    let repo = abs("/r/code");
    let f = fixture_with(repo_probe(&[&repo]), ScriptedGit::new()).await;
    let before = project_count(&f).await;
    let error = f.error_text("project_create", json!({"name": "Same", "repoPath": repo.clone(), "vaultPath": repo})).await;
    assert!(error.starts_with("vaultPath equals/aliases the code repo at "), "{error}");
    assert_eq!(project_count(&f).await, before);
}

#[tokio::test]
async fn an_empty_vault_path_binds_no_vault_and_is_not_validated() {
    let repo = abs("/r/code");
    let f = fixture_with(repo_probe(&[&repo]), ScriptedGit::new()).await;
    let reply = f.data("project_create", json!({"name": "NoVault", "repoPath": repo, "vaultPath": ""})).await;
    assert_eq!((reply["vaultPath"].as_str(), reply["vaultOnly"].as_bool()), (Some(""), Some(false)));
}

#[tokio::test]
async fn the_refusals_run_in_the_references_order_and_each_writes_nothing() {
    let (gone, vault_gone) = (abs("/no/such/repo"), abs("/no/such/notes"));
    let f = fixture().await;
    let before = project_count(&f).await;
    let cases = [
        (
            json!({"name": "n", "repoPath": gone.clone(), "vaultPath": "rel/v", "config": {"orchestration": {"gateCommand": "rm -rf /"}}}),
            "invalid config: ".to_owned(),
            "the config is judged before any path",
        ),
        (
            json!({"name": "n", "repoPath": gone.clone(), "vaultPath": "rel/v"}),
            "vaultPath must be an absolute path: rel/v".to_owned(),
            "the vault path is validated before the repo is looked at",
        ),
        (json!({"name": "n", "repoPath": gone.clone()}), format!("repoPath is not an existing git repository: {gone}"), "an unknown repo"),
        (
            json!({"name": "n"}),
            "provide repoPath (an existing git repo) or vaultPath (an existing notes folder for a vault-only project)".to_owned(),
            "neither path",
        ),
        (
            json!({"name": "n", "vaultPath": "rel/v"}),
            "vaultPath must be an absolute path: rel/v".to_owned(),
            "a relative vault-only path is refused before the directory check",
        ),
        (
            json!({"name": "n", "vaultPath": vault_gone.clone()}),
            format!("vaultPath is not an existing directory: {vault_gone}"),
            "a vault-only folder that is not there",
        ),
    ];
    for (args, expected, why) in cases {
        let error = f.error_text("project_create", args).await;
        if expected.ends_with(": ") {
            assert!(error.starts_with(&expected), "{why}: {error}");
        } else {
            assert_eq!(error, expected, "{why}");
        }
    }
    assert_eq!(project_count(&f).await, before, "no refusal writes a row");
}

#[tokio::test]
async fn a_vault_only_project_binds_the_folder_as_repo_and_vault_and_runs_no_git() {
    let vault = abs("/n/notes");
    let f = fixture_with(repo_probe(&[&vault]), ScriptedGit::new()).await;
    let reply = f.data("project_create", json!({"name": "Notes", "vaultPath": vault.clone()})).await;
    assert_eq!(keys(&reply), REPLY_KEYS);
    assert_eq!(
        (reply["repoPath"].as_str(), reply["vaultPath"].as_str(), reply["vaultOnly"].as_bool()),
        (Some(vault.as_str()), Some(vault.as_str()), Some(true)),
        "the pairing is intentional, so a notes folder that is itself a git repo is not refused as the vault being its own repo"
    );
    assert!(f.git.calls().is_empty(), "a notes folder takes no commits: no identity is read");
}

#[tokio::test]
async fn a_vault_inside_another_projects_repo_is_refused_on_both_branches() {
    let (other, code, notes) = (abs("/other/repo"), abs("/r/code"), abs("/other/repo/notes"));
    let probe = Arc::new(FakeProbe { dirs: vec![notes.clone()], ..FakeProbe::default() }.repo(&code));
    let f = fixture_with(probe, ScriptedGit::new()).await;
    f.add_project(Project { repo_path: other, ..project("other-owner", false) }).await;
    let before = project_count(&f).await;
    for args in [json!({"name": "A", "repoPath": code, "vaultPath": notes.clone()}), json!({"name": "B", "vaultPath": notes})] {
        let error = f.error_text("project_create", args.clone()).await;
        assert!(error.starts_with("vaultPath is inside another project's repo at "), "{args}: {error}");
    }
    assert_eq!(project_count(&f).await, before);
}

#[tokio::test]
async fn an_identity_the_repository_lacks_rides_the_reply_last_and_never_blocks_the_bind() {
    let repo = abs("/r/code");
    let git = ScriptedGit { name: None, ..ScriptedGit::new() };
    let f = fixture_with(repo_probe(&[&repo]), git).await;
    let reply = f.data("project_create", json!({"name": "NoWho", "repoPath": repo})).await;
    let mut expected = REPLY_KEYS.to_vec();
    expected.push("identityWarning");
    assert_eq!(keys(&reply), expected);
    assert_eq!(reply["identityWarning"], MISSING_IDENTITY);
    assert!(f.store.project_get(reply["id"].as_str().unwrap().to_owned()).await.unwrap().is_some(), "the project is bound all the same");
}

#[tokio::test]
async fn an_identity_wrong_for_the_origin_host_is_the_hosts_advisory() {
    let repo = abs("/r/code");
    let git = ScriptedGit { origin: Some("git@github.com:o/r.git"), ..ScriptedGit::new() };
    let f = fixture_with(repo_probe(&[&repo]), git).await;
    let reply = f.data("project_create", json!({"name": "Leaky", "repoPath": repo})).await;
    assert_eq!(
        reply["identityWarning"],
        "Commit identity ada@example.com is a real address being published to GitHub (github.com) — consider a @users.noreply.github.com identity to avoid leaking it."
    );
}

#[tokio::test]
async fn a_repo_another_project_pins_elsewhere_is_refused_with_the_pin_text_and_writes_nothing() {
    let repo = abs("/r/code");
    let f = fixture_with(repo_probe(&[&repo]), ScriptedGit::new()).await;
    add_pinned_project(&f.store, "pin-owner", &repo, &abs("/real/top")).await;
    let before = project_count(&f).await;
    let error = f.error_text("project_create", json!({"name": "Twin", "repoPath": repo})).await;
    assert!(error.contains("already pinned to project pin-owner"), "{error}");
    assert!(error.contains("refusing to silently overwrite another project's commondir-trust pin"), "{error}");
    assert_eq!(project_count(&f).await, before);
}

#[tokio::test]
async fn a_pin_that_appears_between_the_walk_and_the_insert_is_refused_by_the_insert_itself() {
    let repo = abs("/r/code");
    let store_cell = Arc::new(std::sync::Mutex::new(None::<Store>));
    let (handle, hook_cell) = (tokio::runtime::Handle::current(), store_cell.clone());
    let probe = HookProbe::new(FakeProbe::default().repo(&repo)).on_toplevel(move |_, path| {
        let Some(store) = hook_cell.lock().unwrap().clone() else { return };
        let owner = Project { repo_path: path.to_owned(), ..project("late-owner", false) };
        handle.block_on(store.project_insert(owner, Walks::from([(path.to_owned(), Ok(abs("/real/top")))]))).unwrap();
    });
    let f = fixture_with(Arc::new(probe), ScriptedGit::new()).await;
    *store_cell.lock().unwrap() = Some(f.store.clone());
    let error = f.error_text("project_create", json!({"name": "Late", "repoPath": repo})).await;
    assert!(error.contains("already pinned to project late-owner"), "{error}");
    assert!(!f.store.projects_list_all().await.unwrap().iter().any(|p| p.name == "Late"), "the insert wrote nothing");
}

#[tokio::test]
async fn a_null_optional_argument_is_refused_like_the_references_schema_refuses_it() {
    let f = fixture().await;
    for args in [
        json!({"name": "n", "repoPath": null}),
        json!({"name": "n", "vaultPath": null}),
        json!({"name": "n", "config": null}),
        json!({"repoPath": "/x"}),
        json!({"name": "n", "referenceRepos": []}),
    ] {
        assert!(f.call("project_create", args.clone()).await.is_err(), "{args}");
    }
}

#[tokio::test]
async fn a_valid_config_is_stored_and_no_session_env_key_ever_reaches_the_reply() {
    let repo = abs("/r/code");
    let f = fixture_with(repo_probe(&[&repo]), ScriptedGit::new()).await;
    let refused = f.error_text("project_create", json!({"name": "n", "repoPath": repo, "config": {"sessionEnv": {"A": "b"}}})).await;
    assert!(refused.starts_with("invalid config: "), "{refused}");
    let reply = f.data("project_create", json!({"name": "n", "repoPath": repo, "config": {"codescape": {"enabled": true}}})).await;
    assert_eq!(reply["config"], json!({"codescape": {"enabled": true}}));
    assert!(!reply.to_string().contains("sessionEnv"), "{reply}");
}

#[tokio::test]
async fn a_leading_tilde_is_expanded_before_the_repo_is_looked_at_and_before_it_is_stored() {
    let f = fixture_with(repo_probe(&[&abs("/home/u/code")]), ScriptedGit::new()).await;
    let reply = f.data("project_create", json!({"name": "Home", "repoPath": "~/code"})).await;
    assert_eq!(reply["repoPath"], abs("/home/u/code"));
}

#[tokio::test]
async fn a_store_fault_is_a_tool_error_with_no_store_text_and_binds_nothing() {
    let repo = abs("/r/fault");
    let f = fixture_with(repo_probe(&[&repo]), ScriptedGit::new()).await;
    f.fail_writes("INSERT", "projects").await;
    let before = project_count(&f).await;
    let answer = f.call("project_create", json!({"name": "Faulted", "repoPath": repo})).await;
    assert_eq!(answer.unwrap(), ToolOutput::Error(STORE_FAULT.to_owned()));
    assert_eq!(project_count(&f).await, before);
}
