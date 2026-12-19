//! `project_update`: the refusals in the reference's order, one atomic write, and the fresh-row recheck that closes the window the reference leaves.

use loom_store::ProjectPatch;

use super::project_writers::CHANGED_UNDER_UPDATE;
use super::*;

async fn add(f: &Fixture, id: &str, repo: &str, vault: &str, vault_only: bool, config: Value) {
    f.add_project(Project { repo_path: repo.into(), vault_path: vault.into(), vault_only, config, ..project(id, false) }).await;
}

async fn stored(f: &Fixture, id: &str) -> Project {
    f.store.project_get(id.into()).await.unwrap().unwrap()
}

fn repo_probe(paths: &[&str]) -> Arc<FakeProbe> {
    Arc::new(paths.iter().fold(FakeProbe::default(), |probe, path| probe.repo(path)))
}

#[tokio::test]
async fn a_rename_answers_the_project_fields_with_the_session_env_masked_and_stores_only_the_name() {
    let f = fixture().await;
    let config = json!({"sessionEnv": {"TOKEN": "s3cr3t"}, "codescape": {"enabled": true}});
    add(&f, "upd", &abs("/r/upd"), &abs("/v/upd"), false, config.clone()).await;
    let reply = f.data("project_update", json!({"projectId": "upd", "name": "Renamed"})).await;
    let row = stored(&f, "upd").await;
    assert_eq!(reply, project_fields(&row));
    assert_eq!(reply["config"]["sessionEnv"]["TOKEN"], "••••••", "a stored secret is never echoed");
    assert_eq!(
        (row.name.as_str(), row.repo_path.as_str(), row.vault_path.as_str()),
        ("Renamed", abs("/r/upd").as_str(), abs("/v/upd").as_str())
    );
    assert_eq!(row.config, config, "a rename leaves the config alone");
}

#[tokio::test]
async fn a_prefix_resolves_and_a_reserved_project_is_refused_before_any_path_is_judged() {
    let f = fixture().await;
    add(&f, "zz-update-target", &abs("/r/upd"), &abs("/v/upd"), false, json!({})).await;
    let reply = f.data("project_update", json!({"projectId": "zz-update", "name": "ByPrefix"})).await;
    assert_eq!(reply["id"], "zz-update-target");
    f.add_project(project("home", true)).await;
    let refused = f.error_text("project_update", json!({"projectId": "home", "vaultPath": "rel", "name": "x"})).await;
    assert!(refused.starts_with("the setup surface cannot touch a reserved/system project"), "{refused}");
    assert_eq!(stored(&f, "home").await.name, "project home");
}

#[tokio::test]
async fn the_vault_checks_run_in_the_references_order_and_a_refusal_writes_nothing() {
    let (repo, other) = (abs("/r/upd"), abs("/other/repo"));
    let f = fixture_with(repo_probe(&[&repo]), ScriptedGit::new()).await;
    add(&f, "upd", &repo, &abs("/v/upd"), false, json!({})).await;
    add(&f, "vo", &abs("/n"), &abs("/n"), true, json!({})).await;
    f.add_project(Project { repo_path: other.clone(), ..project("other-owner", false) }).await;
    let unpair = "moving a vault-only project's vaultPath away from its repoPath would unpair it (it has no separate repoPath) — move repoPath and vaultPath together to relocate it, or archive the project instead";
    let cases = [
        (
            json!({"projectId": "upd", "vaultPath": "rel", "config": {"notAKey": 1}}),
            "vaultPath must be an absolute path: rel".to_owned(),
            "the vault path before the config",
        ),
        (
            json!({"projectId": "vo", "vaultPath": ""}),
            "cannot unbind the vault of a vault-only project (it has no separate repoPath) — archive it instead".to_owned(),
            "an unbind that would strand a vault-only project",
        ),
        (json!({"projectId": "vo", "vaultPath": abs("/elsewhere")}), unpair.to_owned(), "the vault-only unpair guard"),
    ];
    for (args, expected, why) in cases {
        assert_eq!(f.error_text("project_update", args).await, expected, "{why}");
    }
    for (args, prefix, why) in [
        (json!({"projectId": "upd", "vaultPath": abs("/r/upd/docs")}), "vaultPath is inside the code repo at ", "the triple containment"),
        (
            json!({"projectId": "upd", "vaultPath": abs("/other/repo/notes")}),
            "vaultPath is inside another project's repo at ",
            "the foreign repo",
        ),
    ] {
        let error = f.error_text("project_update", args).await;
        assert!(error.starts_with(prefix), "{why}: {error}");
    }
    assert_eq!(stored(&f, "upd").await.vault_path, abs("/v/upd"));
    assert_eq!(stored(&f, "vo").await.vault_path, abs("/n"));
    let both = f.error_text("project_update", json!({"projectId": "upd", "name": "Never", "vaultPath": abs("/r/upd/docs")})).await;
    assert!(both.starts_with("vaultPath is inside the code repo at "), "{both}");
    assert_eq!(stored(&f, "upd").await.name, "project upd", "a refused vault leaves the name alone too");
}

#[tokio::test]
async fn a_vault_only_project_may_keep_its_vault_on_its_own_repo_even_when_that_folder_is_a_git_repo() {
    let notes = abs("/n");
    let f = fixture_with(repo_probe(&[&notes]), ScriptedGit::new()).await;
    add(&f, "vo", &notes, &notes, true, json!({})).await;
    let reply = f.data("project_update", json!({"projectId": "vo", "vaultPath": notes.clone()})).await;
    assert_eq!((reply["vaultPath"].as_str(), reply["vaultOnly"].as_bool()), (Some(notes.as_str()), Some(true)));
}

#[tokio::test]
async fn a_stored_vault_that_does_not_change_is_not_judged_against_other_projects_again() {
    let (other, legacy) = (abs("/other/repo"), abs("/other/repo/notes"));
    let f = fixture().await;
    f.add_project(Project { repo_path: other, ..project("other-owner", false) }).await;
    add(&f, "upd", &abs("/r/upd"), &legacy, false, json!({})).await;
    let reply = f.data("project_update", json!({"projectId": "upd", "name": "Same", "vaultPath": legacy.clone()})).await;
    assert_eq!((reply["name"].as_str(), reply["vaultPath"].as_str()), (Some("Same"), Some(legacy.as_str())));
}

#[tokio::test]
async fn an_unbind_clears_the_vault_of_an_ordinary_project() {
    let f = fixture().await;
    add(&f, "upd", &abs("/r/upd"), &abs("/v/upd"), false, json!({})).await;
    let reply = f.data("project_update", json!({"projectId": "upd", "vaultPath": ""})).await;
    assert_eq!(reply["vaultPath"], "");
    assert_eq!(stored(&f, "upd").await.vault_path, "");
}

#[tokio::test]
async fn the_config_is_judged_by_the_agent_validator_merged_into_the_stored_one_and_never_loosens_a_human_mode() {
    let f = fixture().await;
    let config = json!({"codescape": {"enabled": true}, "permission": {"deny": ["Bash(rm:*)"]}});
    add(&f, "upd", &abs("/r/upd"), "", false, config).await;
    let invalid = f.error_text("project_update", json!({"projectId": "upd", "config": {"notAKey": 1}})).await;
    assert!(invalid.starts_with("invalid config: "), "{invalid}");
    let human_only =
        f.error_text("project_update", json!({"projectId": "upd", "config": {"orchestration": {"gateCommand": "rm -rf /"}}})).await;
    assert!(human_only.starts_with("invalid config: "), "{human_only}");
    let reply = f
        .data("project_update", json!({"projectId": "upd", "config": {"obsidian": {"autoStart": true}, "permission": {"deny": []}}}))
        .await;
    assert_eq!(
        reply["config"],
        json!({"codescape": {"enabled": true}, "permission": {"deny": ["Bash(rm:*)"]}, "obsidian": {"autoStart": true}}),
        "deep-merged, and a deny list only ever grows"
    );
    assert_eq!(stored(&f, "upd").await.config, reply["config"]);
}

#[tokio::test]
async fn a_human_set_permission_mode_is_never_changed_through_an_update() {
    let f = fixture().await;
    add(&f, "upd", &abs("/r/upd"), "", false, json!({"permission": {"mode": "bypassPermissions"}})).await;
    let refused = f
        .error_text("project_update", json!({"projectId": "upd", "name": "Never", "config": {"permission": {"mode": "acceptEdits"}}}))
        .await;
    assert_eq!(
        refused,
        "invalid config: permission.mode is \"bypassPermissions\" (human-set); agents may not change or remove it — use the REST config PATCH / Settings UI"
    );
    let row = stored(&f, "upd").await;
    assert_eq!((row.name.as_str(), &row.config), ("project upd", &json!({"permission": {"mode": "bypassPermissions"}})));
}

#[tokio::test]
async fn a_refused_config_leaves_the_name_and_vault_alone() {
    let f = fixture().await;
    add(&f, "upd", &abs("/r/upd"), &abs("/v/upd"), false, json!({})).await;
    let error = f
        .error_text(
            "project_update",
            json!({"projectId": "upd", "name": "Never", "vaultPath": abs("/v/never"), "config": {"kanbanColumns": [{"key": "only", "label": "Only"}]}}),
        )
        .await;
    assert!(error.starts_with("invalid config: kanbanColumns: the board must have exactly one default-landing column"), "{error}");
    let row = stored(&f, "upd").await;
    assert_eq!((row.name.as_str(), row.vault_path.as_str(), &row.config), ("project upd", abs("/v/upd").as_str(), &json!({})));
}

#[tokio::test]
async fn a_config_and_a_name_land_together_with_one_history_row() {
    let f = fixture().await;
    add(&f, "upd", &abs("/r/upd"), "", false, json!({})).await;
    let reply = f.data("project_update", json!({"projectId": "upd", "name": "Both", "config": {"codescape": {"enabled": true}}})).await;
    assert_eq!((reply["name"].as_str(), &reply["config"]), (Some("Both"), &json!({"codescape": {"enabled": true}})));
    let history = f.store.project_config_history("upd".into(), 10).await.unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].actor, "setup:s", "the actor names the calling setup session");
}

/// Runs one `project_update` of a project whose row `change` rewrites after the update's vault checks have read it and before its write, and
/// returns the answer and the row.
async fn raced(change: ProjectPatch, walks: Walks) -> (Value, Project) {
    let (repo, vault) = (abs("/r/upd"), abs("/v/upd"));
    let store_cell = Arc::new(std::sync::Mutex::new(None::<Store>));
    let (handle, hook_cell, fired) =
        (tokio::runtime::Handle::current(), store_cell.clone(), Arc::new(std::sync::atomic::AtomicBool::new(false)));
    let probe = HookProbe::new(FakeProbe::default().repo(&repo)).on_git_repo(move |_| {
        let Some(store) = hook_cell.lock().unwrap().clone() else { return };
        if !fired.swap(true, Ordering::SeqCst) {
            handle.block_on(store.project_update("upd".into(), change.clone(), walks.clone())).unwrap();
        }
    });
    let f = fixture_with(Arc::new(probe), ScriptedGit::new()).await;
    *store_cell.lock().unwrap() = Some(f.store.clone());
    add(&f, "upd", &repo, &vault, false, json!({})).await;
    let reply = f
        .data(
            "project_update",
            json!({"projectId": "upd", "name": "Never", "vaultPath": abs("/v/new"), "config": {"codescape": {"enabled": true}}}),
        )
        .await;
    (reply, stored(&f, "upd").await)
}

#[tokio::test]
async fn a_project_that_moves_on_a_judged_fact_between_the_checks_and_the_write_is_refused_and_nothing_is_written() {
    let moved = abs("/r/moved");
    let registry = vec![json!({"key": "web", "path": abs("/w/web")})];
    let races = [
        ("vaultPath", ProjectPatch { vault_path: Some(abs("/v/other")), ..ProjectPatch::default() }, Walks::new()),
        ("vaultOnly", ProjectPatch { vault_only: Some(true), ..ProjectPatch::default() }, Walks::new()),
        (
            "repoPath",
            ProjectPatch { repo_path: Some(moved.clone()), ..ProjectPatch::default() },
            Walks::from([(moved.clone(), Ok(moved.clone()))]),
        ),
        (
            "repos",
            ProjectPatch { repos: Some(registry.clone()), ..ProjectPatch::default() },
            Walks::from([(abs("/w/web"), Ok(abs("/w/web")))]),
        ),
    ];
    for (fact, change, walks) in races {
        let (reply, row) = raced(change, walks).await;
        assert_eq!(reply["error"], CHANGED_UNDER_UPDATE, "{fact}");
        assert_eq!(row.name, "project upd", "{fact}: nothing of the update was written");
        assert_eq!(row.config, json!({}), "{fact}");
    }
}

#[tokio::test]
async fn a_project_that_moves_on_a_fact_the_checks_never_read_is_updated() {
    let (reply, row) = raced(ProjectPatch { no_gate_by_design: Some(true), ..ProjectPatch::default() }, Walks::new()).await;
    assert_eq!(reply["name"], "Never");
    assert_eq!((row.name.as_str(), row.vault_path.as_str(), row.no_gate_by_design), ("Never", abs("/v/new").as_str(), true));
}

#[tokio::test]
async fn a_project_deleted_between_the_checks_and_the_write_is_not_found() {
    let repo = abs("/r/upd");
    let store_cell = Arc::new(std::sync::Mutex::new(None::<Store>));
    let (handle, hook_cell) = (tokio::runtime::Handle::current(), store_cell.clone());
    let probe = HookProbe::new(FakeProbe::default().repo(&repo)).on_git_repo(move |_| {
        let Some(store) = hook_cell.lock().unwrap().take() else { return };
        handle.block_on(store.project_delete("upd".into())).unwrap();
    });
    let f = fixture_with(Arc::new(probe), ScriptedGit::new()).await;
    *store_cell.lock().unwrap() = Some(f.store.clone());
    add(&f, "upd", &repo, &abs("/v/upd"), false, json!({})).await;
    assert_eq!(f.error_text("project_update", json!({"projectId": "upd", "vaultPath": abs("/v/new")})).await, "project not found");
}

#[tokio::test]
async fn a_null_optional_or_unknown_argument_is_refused() {
    let f = fixture().await;
    for args in [
        json!({"projectId": "x", "name": null}),
        json!({"projectId": "x", "vaultPath": null}),
        json!({"projectId": "x", "config": null}),
        json!({"projectId": "x", "repoPath": "/y"}),
        json!({"name": "x"}),
    ] {
        assert!(f.call("project_update", args.clone()).await.is_err(), "{args}");
    }
}

#[tokio::test]
async fn a_store_fault_is_an_ordinary_error_result_with_no_store_text_and_writes_nothing() {
    let f = fixture().await;
    add(&f, "upd", &abs("/r/upd"), "", false, json!({})).await;
    f.fail_writes("UPDATE", "projects").await;
    let reply = f.data("project_update", json!({"projectId": "upd", "name": "Renamed"})).await;
    assert_eq!(reply, json!({"error": STORE_FAULT}));
    assert_eq!(stored(&f, "upd").await.name, "project upd");
}
