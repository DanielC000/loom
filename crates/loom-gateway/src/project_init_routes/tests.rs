use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use axum::http::StatusCode;
use serde_json::{json, Value};

use crate::fixture::{rig, rig_with, Rig};
use crate::project_validate::probe::RealProbe;
use crate::project_validate::PathProbe;

const INIT: &str = "/api/setup/project-init";

fn workspaces(r: &Rig) -> PathBuf {
    r.state.projects.dirs.workspaces.clone()
}

async fn init(r: &Rig, body: Value) -> (StatusCode, Value) {
    r.call("POST", INIT, &body.to_string()).await
}

fn entries(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir)
        .map(|d| d.filter_map(Result::ok).map(|e| e.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_default()
}

fn invalid(leaf: &str) -> Value {
    json!({ "error": format!("invalid directory name \"{leaf}\" — must be a single path segment (no separators, no \"..\", not absolute)") })
}

#[tokio::test]
async fn the_refusals_come_in_the_references_order_and_create_nothing() {
    let r = rig().await;
    for bad in [
        json!({}),
        json!({ "name": "" }),
        json!({ "name": "   " }),
        json!({ "name": null }),
        json!({ "name": 5 }),
        json!({ "name": ["x"] }),
    ] {
        assert_eq!(init(&r, bad.clone()).await, (StatusCode::BAD_REQUEST, json!({ "error": "name required" })), "{bad}");
    }
    assert_eq!(init(&r, json!({ "name": "x", "dirName": "../evil" })).await, (StatusCode::BAD_REQUEST, invalid("../evil")));
    assert_eq!(init(&r, json!({ "name": "x", "dirName": 5 })).await, (StatusCode::BAD_REQUEST, invalid("5")));
    for leaf in ["con", "NUL.txt", "a:b", "C:\\x", "name.", "a/b", ".."] {
        assert_eq!(init(&r, json!({ "name": "x", "dirName": leaf })).await, (StatusCode::BAD_REQUEST, invalid(leaf)), "{leaf}");
    }
    let derive =
        json!({ "error": "could not derive a directory name from the project name — pass an explicit dirName (letters, digits, dashes)" });
    assert_eq!(init(&r, json!({ "name": "!!!" })).await, (StatusCode::BAD_REQUEST, derive.clone()));
    assert_eq!(init(&r, json!({ "name": "fine", "dirName": "" })).await, (StatusCode::BAD_REQUEST, derive));
    assert!(entries(&workspaces(&r)).is_empty(), "no directory, not even the base, for a refused init");
}

/// `1e400` reads as the number it is for every other number here: a directory name that is not text is the leaf refusal (a 500 in the reference,
/// which cannot `trim` it), printed as `Infinity`, and a config member of it is refused like any number.
#[tokio::test]
async fn a_number_too_large_for_a_double_is_infinity_as_a_dir_name_and_in_the_config() {
    let r = rig().await;
    for (literal, printed) in [("1e400", "Infinity"), ("-1e400", "-Infinity")] {
        let (status, body) = r.call("POST", INIT, &format!(r#"{{"name":"x","dirName":{literal}}}"#)).await;
        assert_eq!((status, body), (StatusCode::BAD_REQUEST, invalid(printed)), "{literal}");
        let (status, body) = r.call("POST", INIT, &format!(r#"{{"name":"x","config":{{"pty":{{"cols":{literal}}}}}}}"#)).await;
        assert_eq!(
            (status, body["error"].as_str()),
            (StatusCode::BAD_REQUEST, Some("invalid config: pty.cols: Invalid input: expected number, received number")),
            "{literal}"
        );
    }
    assert!(entries(&workspaces(&r)).is_empty(), "nothing was created");
}

#[tokio::test]
async fn a_body_that_is_malformed_or_of_the_wrong_type_is_refused_before_anything_is_read() {
    let r = rig().await;
    r.refuses_a_bad_body("POST", INIT).await;
    assert!(entries(&workspaces(&r)).is_empty());
}

#[tokio::test]
async fn a_validation_refusal_leaves_no_directory_behind() {
    let r = rig().await;
    let (status, _) = init(&r, json!({ "name": "wont-exist", "denyGlobs": 5 })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(!workspaces(&r).join("wont-exist").exists());
}

#[tokio::test]
async fn a_git_project_is_a_repository_under_the_workspace_with_the_seed_and_is_listed() {
    let r = rig().await;
    let (status, body) = init(&r, json!({ "name": "My First App" })).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let dir = workspaces(&r).join("my-first-app");
    assert_eq!(body["repoPath"], json!(dir.to_string_lossy()));
    assert_eq!(
        (body["vaultOnly"].clone(), body["reserved"].clone(), body["vaultPath"].clone(), body["name"].clone()),
        (json!(false), json!(false), json!(""), json!("My First App"))
    );
    assert!(dir.join(".git").is_dir());
    assert_eq!(
        std::fs::read_to_string(dir.join("docs").join("decisions").join("README.md")).unwrap(),
        loom_setup_host::DECISION_RECORD_README
    );
    let (_, list) = r.call("GET", "/api/projects", "").await;
    assert!(list.as_array().unwrap().iter().any(|p| p["id"] == body["id"]));
    let stored = r.state.store.project_get(body["id"].as_str().unwrap().to_owned()).await.unwrap().unwrap();
    assert_eq!((stored.repo_path.as_str(), stored.vault_only), (dir.to_str().unwrap(), false));
}

#[tokio::test]
async fn a_vault_project_is_one_plain_directory_that_is_both_repo_and_vault() {
    let r = rig().await;
    let (status, body) = init(&r, json!({ "name": "Notes", "kind": "vault" })).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let dir = workspaces(&r).join("notes");
    assert_eq!(
        (body["vaultOnly"].clone(), body["repoPath"].clone(), body["vaultPath"].clone()),
        (json!(true), json!(dir.to_string_lossy()), json!(dir.to_string_lossy()))
    );
    assert!(!dir.join(".git").exists());
    assert_eq!(
        std::fs::read_to_string(dir.join("docs").join("decisions").join("README.md")).unwrap(),
        loom_setup_host::DECISION_RECORD_README
    );
    assert!(body.get("identityWarning").is_none(), "the identity advisory is for a code repository only");
}

#[tokio::test]
async fn any_kind_other_than_git_is_a_vault_as_in_the_reference() {
    let r = rig().await;
    for (i, kind) in [json!("foo"), json!(5), json!("GIT")].into_iter().enumerate() {
        let (status, body) = init(&r, json!({ "name": format!("odd-kind-{i}"), "kind": kind })).await;
        assert_eq!((status, body["vaultOnly"].clone()), (StatusCode::CREATED, json!(true)), "{kind}");
    }
    let (_, body) = init(&r, json!({ "name": "null-kind", "kind": null })).await;
    assert_eq!(body["vaultOnly"], false, "a null kind is the default");
}

#[tokio::test]
async fn an_explicit_dir_name_names_the_directory_and_an_existing_one_is_refused() {
    let r = rig().await;
    let (status, body) = init(&r, json!({ "name": "Whatever", "dirName": "  chosen_Dir.v2 ", "kind": "vault" })).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert!(workspaces(&r).join("chosen_Dir.v2").is_dir());
    let (status, again) = init(&r, json!({ "name": "Other", "dirName": "chosen_Dir.v2", "kind": "vault" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        again["error"],
        format!("a directory already exists at {} — choose a different name", workspaces(&r).join("chosen_Dir.v2").display())
    );
    assert_eq!(entries(&workspaces(&r)), ["chosen_Dir.v2"], "the refused init made nothing and removed nothing");
}

#[tokio::test]
async fn the_response_masks_a_delivered_secret_and_carries_the_registry_warning_only_when_there_is_one() {
    let r = rig().await;
    let (status, body) =
        init(&r, json!({ "name": "Masked", "kind": "vault", "config": { "sessionEnv": { "API_TOKEN": "hunter2-plaintext" } } })).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert!(!body.to_string().contains("hunter2-plaintext"), "{body}");
    assert!(body.get("warning").is_none());
}

#[tokio::test]
async fn a_pin_another_project_holds_on_the_target_is_a_409_before_anything_is_created() {
    let r = rig().await;
    let target = workspaces(&r).join("pinned").to_string_lossy().into_owned();
    let other = loom_contract::project::Project {
        id: "other-project".into(),
        name: "other".into(),
        repo_path: target.clone(),
        vault_path: String::new(),
        config: json!({}),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        archived_at: None,
        reserved: false,
        reference_repos: vec![],
        no_gate_by_design: false,
        deny_globs: vec![],
        repos: vec![],
        vault_only: false,
    };
    let walks = loom_store::Walks::from([(target.clone(), Ok("/somewhere/else".to_owned()))]);
    assert_eq!(r.state.store.project_insert(other, walks).await.unwrap(), loom_store::PinWrite::Done);
    let (status, body) = init(&r, json!({ "name": "pinned" })).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert!(
        body["error"]
            .as_str()
            .unwrap()
            .starts_with(&format!("cannot bind repoKey \"primary\" to {target}: this path is already pinned to project other-project")),
        "{body}"
    );
    assert!(!workspaces(&r).exists(), "the pre-flight runs before the base or the directory is made, so nothing is made and unmade");
}

/// Answers every walk as the real probe does, except that the SECOND walk of a path first plants another project's pin on it: the pin appears
/// between the pre-flight and the insert, which only the insert's own check can catch.
struct PinAppearsLate {
    real: RealProbe,
    walks: AtomicUsize,
    plant: Box<dyn Fn(&str) + Send + Sync>,
}

impl PathProbe for PinAppearsLate {
    fn trusted_toplevel(&self, path: &str) -> Result<String, String> {
        if self.walks.fetch_add(1, Ordering::SeqCst) == 1 {
            (self.plant)(path);
        }
        Ok(path.to_owned())
    }
    fn is_dir(&self, path: &str) -> bool {
        self.real.is_dir(path)
    }
    fn is_git_repo(&self, path: &str) -> bool {
        self.real.is_git_repo(path)
    }
    fn git_toplevel(&self, path: &str) -> Option<String> {
        self.real.git_toplevel(path)
    }
    fn realpath(&self, path: &str) -> Option<String> {
        self.real.realpath(path)
    }
}

#[tokio::test]
async fn a_pin_that_appears_after_the_directory_is_made_is_a_409_and_the_directory_is_left_because_another_project_binds_it() {
    let r = rig_with(|state| {
        let store = state.store.clone();
        let handle = tokio::runtime::Handle::current();
        let plant = move |path: &str| {
            let other = loom_contract::project::Project {
                id: "late-owner".into(),
                name: "late".into(),
                repo_path: path.to_owned(),
                vault_path: String::new(),
                config: json!({}),
                created_at: "2026-01-01T00:00:00.000Z".into(),
                archived_at: None,
                reserved: false,
                reference_repos: vec![],
                no_gate_by_design: false,
                deny_globs: vec![],
                repos: vec![],
                vault_only: false,
            };
            let walks = loom_store::Walks::from([(path.to_owned(), Ok("/somewhere/else".to_owned()))]);
            handle.block_on(store.project_insert(other, walks)).unwrap();
        };
        state.projects.probe = Arc::new(PinAppearsLate { real: RealProbe, walks: AtomicUsize::new(0), plant: Box::new(plant) });
    })
    .await;
    let (status, body) = init(&r, json!({ "name": "late-pin", "kind": "vault" })).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert!(body["error"].as_str().unwrap().contains("already pinned to project late-owner"), "{body}");
    assert!(workspaces(&r).join("late-pin").is_dir(), "the conflict proves another project now binds this path, so the directory stays");
    let (_, list) = r.call("GET", "/api/projects", "").await;
    assert!(!list.as_array().unwrap().iter().any(|p| p["name"] == "late-pin"), "and no project row exists");
}

#[tokio::test]
async fn a_fault_after_the_directory_is_made_removes_the_directory_and_creates_no_project() {
    let r = rig_with(|state| {
        let plant = |_: &str| panic!("the second walk faults");
        state.projects.probe = Arc::new(PinAppearsLate { real: RealProbe, walks: AtomicUsize::new(0), plant: Box::new(plant) });
    })
    .await;
    let (status, body) = init(&r, json!({ "name": "faulted", "kind": "vault" })).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "{body}");
    assert!(!workspaces(&r).join("faulted").exists(), "the directory this request made is removed");
    let (_, list) = r.call("GET", "/api/projects", "").await;
    assert!(!list.as_array().unwrap().iter().any(|p| p["name"] == "faulted"), "and no project row exists");
}

#[test]
fn the_identity_advisory_comes_before_the_registry_warning_and_each_only_when_there_is_one() {
    let mut both = json!({ "id": "p" });
    super::add_advisories(&mut both, Some("who".into()), Some("careful".into()));
    assert_eq!(both.as_object().unwrap().keys().collect::<Vec<_>>(), ["id", "identityWarning", "warning"]);
    assert_eq!((both["identityWarning"].clone(), both["warning"].clone()), (json!("who"), json!("careful")));
    let mut neither = json!({ "id": "p" });
    super::add_advisories(&mut neither, None, None);
    assert_eq!(neither, json!({ "id": "p" }));
}

#[tokio::test]
async fn the_route_needs_the_bearer_and_is_not_reachable_remotely() {
    let r = rig().await;
    let anon = crate::fixture::send_full(
        &r.router,
        "POST",
        INIT,
        &[("content-type", "application/json")],
        r#"{"name":"anon"}"#,
        Some(crate::fixture::LOOPBACK),
    )
    .await;
    assert_eq!(anon.0, StatusCode::UNAUTHORIZED);
    assert!(!workspaces(&r).join("anon").exists());
    assert_eq!(crate::remote_tier::remote_tier("POST", INIT), crate::remote_tier::RemoteTier::Zero);
}
