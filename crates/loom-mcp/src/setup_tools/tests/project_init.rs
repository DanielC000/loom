//! `project_init`: a brand-new project directory under the workspace base, in the reference's order.

use loom_setup_host::resolve_project_init_target;

use super::project_create::{keys, REPLY_KEYS};
use super::*;

fn target_of(f: &Fixture, name: &str, dir_name: Option<&str>) -> PathBuf {
    resolve_project_init_target(&f.workspaces, name, dir_name).unwrap()
}

fn leaf(path: &std::path::Path) -> String {
    path.file_name().unwrap().to_string_lossy().into_owned()
}

async fn named(f: &Fixture, name: &str) -> Vec<Project> {
    f.store.projects_list_all().await.unwrap().into_iter().filter(|p| p.name == name).collect()
}

#[tokio::test]
async fn a_git_project_gets_a_new_directory_a_git_init_the_decision_store_and_no_vault() {
    let f = fixture().await;
    let target = target_of(&f, "My App", None);
    let reply = f.data("project_init", json!({"name": "My App"})).await;
    assert_eq!(keys(&reply), REPLY_KEYS);
    assert_eq!(
        (reply["repoPath"].as_str(), reply["vaultPath"].as_str(), reply["vaultOnly"].as_bool()),
        (Some(text(&target).as_str()), Some(""), Some(false))
    );
    assert!(target.join("docs").join("decisions").join("README.md").is_file(), "the decision-record store is seeded");
    let leaf = leaf(&target);
    assert_eq!(
        f.git.calls(),
        [
            format!("{leaf}: init"),
            format!("{leaf}: config user.name"),
            format!("{leaf}: config user.email"),
            format!("{leaf}: remote get-url origin")
        ]
    );
    let stored = f.store.project_get(reply["id"].as_str().unwrap().to_owned()).await.unwrap().unwrap();
    assert_eq!(serde_json::to_value(&stored).unwrap(), reply);
}

#[tokio::test]
async fn a_vault_project_is_a_plain_folder_that_is_its_own_vault_and_runs_no_git() {
    let f = fixture().await;
    let target = target_of(&f, "Notes", None);
    let reply = f.data("project_init", json!({"name": "Notes", "kind": "vault"})).await;
    assert_eq!(
        (reply["repoPath"].as_str(), reply["vaultPath"].as_str(), reply["vaultOnly"].as_bool()),
        (Some(text(&target).as_str()), Some(text(&target).as_str()), Some(true))
    );
    assert!(target.is_dir() && !target.join(".git").exists());
    assert!(f.git.calls().is_empty(), "no git init and no identity read for a notes folder");
}

#[tokio::test]
async fn an_explicit_directory_name_names_the_directory_and_a_missing_identity_is_the_advisory_last() {
    let git = ScriptedGit { email: None, ..ScriptedGit::new() };
    let f = fixture_with(Arc::new(FakeProbe::default()), git).await;
    let target = target_of(&f, "Whatever", Some("custom-dir"));
    let reply = f.data("project_init", json!({"name": "Whatever", "dirName": "custom-dir"})).await;
    assert_eq!(reply["repoPath"], text(&target).as_str());
    assert_eq!(leaf(&target), "custom-dir");
    let mut expected = REPLY_KEYS.to_vec();
    expected.push("identityWarning");
    assert_eq!(keys(&reply), expected);
}

#[tokio::test]
async fn the_config_is_judged_before_the_target_and_a_refused_target_makes_nothing() {
    let f = fixture().await;
    let bad_config = json!({"orchestration": {"gateCommand": "rm -rf /"}});
    let error = f.error_text("project_init", json!({"name": "!!!", "config": bad_config})).await;
    assert!(error.starts_with("invalid config: "), "{error}");
    for (name, dir_name) in [("!!!", None), ("fine", Some("a/b")), ("fine", Some(".."))] {
        let expected = resolve_project_init_target(&f.workspaces, name, dir_name).unwrap_err();
        let mut args = json!({"name": name});
        if let Some(dir) = dir_name {
            args["dirName"] = json!(dir);
        }
        assert_eq!(f.error_text("project_init", args).await, expected, "{name} {dir_name:?}");
    }
    assert!(!f.workspaces.exists(), "nothing was made");
}

#[tokio::test]
async fn a_pin_held_on_the_predicted_directory_is_refused_before_anything_is_made() {
    let f = fixture().await;
    let target = target_of(&f, "Taken", None);
    add_pinned_project(&f.store, "pin-owner", &text(&target), &abs("/real/top")).await;
    let error = f.error_text("project_init", json!({"name": "Taken", "kind": "vault"})).await;
    assert!(error.contains("already pinned to project pin-owner"), "{error}");
    assert!(!f.workspaces.exists(), "the pre-flight runs before the base or the directory is made");
    assert!(named(&f, "Taken").await.is_empty());
}

#[tokio::test]
async fn a_directory_that_already_exists_is_refused_and_left_alone() {
    let f = fixture().await;
    let target = target_of(&f, "Exists", None);
    std::fs::create_dir_all(&target).unwrap();
    let error = f.error_text("project_init", json!({"name": "Exists", "kind": "vault"})).await;
    assert_eq!(error, format!("a directory already exists at {} — choose a different name", target.display()));
    assert!(target.is_dir(), "it was not this call's to remove");
    assert!(named(&f, "Exists").await.is_empty());
}

#[tokio::test]
async fn a_failed_git_init_is_its_text_and_leaves_no_directory_and_no_project() {
    let git = ScriptedGit { init_exit: 1, init_stderr: "boom", ..ScriptedGit::new() };
    let f = fixture_with(Arc::new(FakeProbe::default()), git).await;
    let target = target_of(&f, "Broken", None);
    assert_eq!(f.error_text("project_init", json!({"name": "Broken"})).await, "git init failed: boom");
    assert!(!target.exists());
    assert!(named(&f, "Broken").await.is_empty());
}

#[tokio::test]
async fn a_pin_that_appears_after_the_directory_is_made_is_refused_and_the_directory_stays() {
    let store_cell = Arc::new(std::sync::Mutex::new(None::<Store>));
    let (handle, hook_cell) = (tokio::runtime::Handle::current(), store_cell.clone());
    let probe = HookProbe::new(FakeProbe::default()).on_toplevel(move |walk, path| {
        let Some(store) = hook_cell.lock().unwrap().clone().filter(|_| walk == 1) else { return };
        let owner = Project { repo_path: path.to_owned(), ..project("late-owner", false) };
        handle.block_on(store.project_insert(owner, Walks::from([(path.to_owned(), Ok(abs("/real/top")))]))).unwrap();
    });
    let f = fixture_with(Arc::new(probe), ScriptedGit::new()).await;
    *store_cell.lock().unwrap() = Some(f.store.clone());
    let target = target_of(&f, "Late", None);
    let error = f.error_text("project_init", json!({"name": "Late", "kind": "vault"})).await;
    assert!(error.contains("already pinned to project late-owner"), "{error}");
    assert!(target.is_dir(), "the conflict proves another project now binds this path, so the directory stays");
    assert!(named(&f, "Late").await.is_empty());
}

#[tokio::test]
async fn a_fault_after_the_directory_is_made_removes_it_and_creates_no_project() {
    let probe = HookProbe::new(FakeProbe::default()).on_toplevel(|walk, _| assert_ne!(walk, 1, "the second walk faults"));
    let f = fixture_with(Arc::new(probe), ScriptedGit::new()).await;
    let target = target_of(&f, "Faulted", None);
    let answer = f.call("project_init", json!({"name": "Faulted", "kind": "vault"})).await;
    assert_eq!(answer.unwrap(), ToolOutput::Error(STORE_FAULT.to_owned()), "the fault is a tool error, not a protocol error");
    assert!(!target.exists(), "the directory this call made is removed");
    assert!(named(&f, "Faulted").await.is_empty());
}

#[tokio::test]
async fn a_store_fault_on_the_insert_is_a_tool_error_with_no_store_text_and_removes_the_directory() {
    let f = fixture().await;
    f.fail_writes("INSERT", "projects").await;
    let target = target_of(&f, "Stored", None);
    let answer = f.call("project_init", json!({"name": "Stored"})).await;
    assert_eq!(answer.unwrap(), ToolOutput::Error(STORE_FAULT.to_owned()));
    assert!(!target.exists(), "the directory this call made is removed");
    assert!(named(&f, "Stored").await.is_empty());
}

#[tokio::test]
async fn a_fault_while_the_directory_is_being_made_removes_what_was_made() {
    let git = ScriptedGit { init_panics: true, ..ScriptedGit::new() };
    let f = fixture_with(Arc::new(FakeProbe::default()), git).await;
    let target = target_of(&f, "Panicked", None);
    let answer = f.call("project_init", json!({"name": "Panicked"})).await;
    assert_eq!(answer.unwrap(), ToolOutput::Error(STORE_FAULT.to_owned()));
    assert!(!target.exists(), "the directory made before git faulted is removed");
    assert!(named(&f, "Panicked").await.is_empty());
}

#[tokio::test]
async fn a_null_optional_or_unknown_argument_is_refused() {
    let f = fixture().await;
    for args in [
        json!({"name": "n", "kind": null}),
        json!({"name": "n", "dirName": null}),
        json!({"name": "n", "config": null}),
        json!({"name": "n", "kind": "svn"}),
        json!({"name": "n", "repoPath": "/x"}),
        json!({"kind": "git"}),
    ] {
        assert!(f.call("project_init", args.clone()).await.is_err(), "{args}");
    }
    assert!(!f.workspaces.exists());
}
