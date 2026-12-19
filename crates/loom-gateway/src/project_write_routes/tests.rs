use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use serde_json::{json, Value};

use crate::fixture::{rig_with, Rig};
use crate::project_dirs::RegistryNotifier;
use crate::project_validate::probe::fake::FakeProbe;
use crate::project_validate::PathProbe;

/// A probe whose answers a test changes between requests.
#[derive(Default)]
struct Switch(Mutex<FakeProbe>);

impl Switch {
    fn repo(&self, path: &str, toplevel: &str) {
        let mut probe = self.0.lock().unwrap();
        probe.repos.push(path.to_owned());
        probe.dirs.push(path.to_owned());
        probe.toplevels.insert(path.to_owned(), toplevel.to_owned());
    }

    fn dir(&self, path: &str) {
        self.0.lock().unwrap().dirs.push(path.to_owned());
    }

    fn alias(&self, path: &str, real: &str) {
        self.0.lock().unwrap().real.insert(path.to_owned(), real.to_owned());
    }

    fn toplevel(&self, path: &str, toplevel: &str) {
        self.0.lock().unwrap().toplevels.insert(path.to_owned(), toplevel.to_owned());
    }
}

impl PathProbe for Switch {
    fn trusted_toplevel(&self, path: &str) -> Result<String, String> {
        self.0.lock().unwrap().trusted_toplevel(path)
    }
    fn is_dir(&self, path: &str) -> bool {
        self.0.lock().unwrap().is_dir(path)
    }
    fn is_git_repo(&self, path: &str) -> bool {
        self.0.lock().unwrap().is_git_repo(path)
    }
    fn git_toplevel(&self, path: &str) -> Option<String> {
        self.0.lock().unwrap().git_toplevel(path)
    }
    fn realpath(&self, path: &str) -> Option<String> {
        self.0.lock().unwrap().realpath(path)
    }
}

#[derive(Default)]
struct Recorder {
    sent: Mutex<Vec<(String, String)>>,
    fail: bool,
}

impl RegistryNotifier for Recorder {
    fn nudge(&self, session_id: &str, note: &str) -> Result<(), String> {
        self.sent.lock().unwrap().push((session_id.to_owned(), note.to_owned()));
        if self.fail {
            Err("no such session".into())
        } else {
            Ok(())
        }
    }
}

struct World {
    r: Rig,
    probe: Arc<Switch>,
    notes: Arc<Recorder>,
}

async fn world_with(fail_notes: bool) -> World {
    let probe = Arc::new(Switch::default());
    let notes = Arc::new(Recorder { fail: fail_notes, ..Recorder::default() });
    let (p, n) = (probe.clone(), notes.clone());
    let r = rig_with(move |state| {
        state.projects.probe = p;
        state.projects.notifier = n;
    })
    .await;
    World { r, probe, notes }
}

async fn world() -> World {
    world_with(false).await
}

/// An absolute path on either platform.
fn abs(p: &str) -> String {
    if cfg!(windows) {
        format!("C:\\{}", p.replace('/', "\\"))
    } else {
        format!("/{p}")
    }
}

impl World {
    async fn post(&self, body: Value) -> (StatusCode, Value) {
        self.r.call("POST", "/api/projects", &body.to_string()).await
    }

    async fn patch(&self, id: &str, body: Value) -> (StatusCode, Value) {
        self.r.call("PATCH", &format!("/api/projects/{id}"), &body.to_string()).await
    }

    /// A code project whose repo is a git repository the probe knows.
    async fn code_project(&self, name: &str, repo: &str) -> String {
        self.probe.repo(repo, repo);
        let (status, body) = self.post(json!({ "name": name, "repoPath": repo })).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        body["id"].as_str().unwrap().to_owned()
    }

    async fn stored(&self, id: &str) -> Value {
        let (_, list) = self.r.call("GET", "/api/projects", "").await;
        list.as_array().unwrap().iter().find(|p| p["id"] == id).cloned().unwrap_or(Value::Null)
    }

    async fn session(&self, project: &str, id: &str, role: &str, worktree: bool) {
        let tree = if worktree { "'/wt'" } else { "NULL" };
        let sql = format!(
            "INSERT OR IGNORE INTO agents (id, project_id, name, startup_prompt) VALUES ('ag-{project}', '{project}', 'a', 'work in {{{{vaultPath}}}}');
             INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, process_state, role, worktree_path, branch) VALUES ('{id}', '{project}', 'ag-{project}', '/c', 't', 't', 'live', '{role}', {tree}, 'loom/{id}');"
        );
        self.r.state.store.call(move |c| Ok(c.execute_batch(&sql)?)).await.unwrap();
    }
}

fn error(body: &Value) -> &str {
    body["error"].as_str().unwrap_or_else(|| panic!("no error in {body}"))
}

fn is_uuid(id: &str) -> bool {
    crate::project_dirs::is_uuid_shape(id)
}

#[tokio::test]
async fn a_code_project_is_created_with_every_default_and_listed() {
    let w = world().await;
    let repo = abs("code/a");
    w.probe.repo(&repo, &repo);
    let (status, body) = w.post(json!({ "name": "a", "repoPath": &repo })).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert!(is_uuid(body["id"].as_str().unwrap()), "{body}");
    let id = body["id"].as_str().unwrap().to_owned();
    let created = body["createdAt"].as_str().unwrap();
    assert!(created.ends_with('Z') && created.len() == 24, "{created}");
    let expected = json!({
        "id": id, "name": "a", "repoPath": repo, "vaultPath": "", "config": {}, "createdAt": created, "archivedAt": null,
        "reserved": false, "referenceRepos": [], "noGateByDesign": false, "denyGlobs": ["mockups/**"], "repos": [], "vaultOnly": false
    });
    assert_eq!(body, expected);
    assert_eq!(w.stored(&id).await, expected, "the list shows what was stored");
}

#[tokio::test]
async fn a_vault_only_project_binds_the_vault_as_its_repo_and_says_so() {
    let w = world().await;
    let vault = abs("notes/v");
    w.probe.dir(&vault);
    let (status, body) = w.post(json!({ "name": "v", "vaultPath": &vault })).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!((&body["repoPath"], &body["vaultPath"], &body["vaultOnly"]), (&json!(vault), &json!(vault), &json!(true)));
}

#[tokio::test]
async fn a_vault_only_project_may_be_a_git_repository_itself() {
    let w = world().await;
    let vault = abs("notes/vg");
    w.probe.repo(&vault, &vault);
    let (status, body) = w.post(json!({ "name": "vg", "vaultPath": &vault })).await;
    assert_eq!(status, StatusCode::CREATED, "the vault equals the repo on purpose: {body}");
    let other = abs("notes/vg2");
    w.probe.repo(&other, &other);
    let (status, body) = w.post(json!({ "name": "vg2", "repoPath": &other, "vaultPath": &other })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "a repoPath that is also given as the vault is an alias, not a pairing: {body}");
}

#[tokio::test]
async fn a_code_project_with_a_vault_keeps_both_and_is_not_vault_only() {
    let w = world().await;
    let (repo, vault) = (abs("code/b"), abs("notes/b"));
    w.probe.repo(&repo, &repo);
    let (status, body) = w.post(json!({ "name": "b", "repoPath": &repo, "vaultPath": &vault })).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!((&body["vaultPath"], &body["vaultOnly"]), (&json!(vault), &json!(false)));
}

#[tokio::test]
async fn a_create_applies_the_human_only_fields_and_surfaces_a_gate_warning() {
    let w = world().await;
    let (repo, other, extra) = (abs("code/c"), abs("code/c-ref"), abs("code/c-extra"));
    w.probe.repo(&repo, &repo);
    w.probe.repo(&other, &other);
    w.probe.repo(&extra, &extra);
    let (status, body) = w
        .post(json!({
            "name": "c", "repoPath": &repo, "referenceRepos": [&other], "noGateByDesign": true, "denyGlobs": [],
            "repos": [{ "key": "web", "path": &extra, "gateCommand": "cd web && npm test" }],
            "config": { "docLint": true }
        }))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(body["referenceRepos"], json!([other]));
    assert_eq!((&body["noGateByDesign"], &body["denyGlobs"], &body["config"]), (&json!(true), &json!([]), &json!({ "docLint": true })));
    assert_eq!(body["repos"][0]["key"], "web");
    assert!(warning_of(&body).contains("repos entry \"web\" gateCommand"), "{body}");
}

fn warning_of(body: &Value) -> &str {
    body["warning"].as_str().unwrap_or_else(|| panic!("no warning in {body}"))
}

#[tokio::test]
async fn a_create_refusal_names_the_field_and_stores_nothing() {
    let w = world().await;
    let (repo, plain, vault) = (abs("code/d"), abs("code/not-a-repo"), abs("notes/missing"));
    w.probe.repo(&repo, &repo);
    w.probe.dir(&plain);
    let relative = if cfg!(windows) { "notes\\rel" } else { "notes/rel" };
    let drive_less = "\\drive-less";
    let cases: Vec<(Value, String)> = vec![
        (json!({ "repoPath": &repo }), "name required, plus at least one of repoPath or vaultPath".into()),
        (json!({ "name": "", "repoPath": &repo }), "name required, plus at least one of repoPath or vaultPath".into()),
        (json!({ "name": "d" }), "name required, plus at least one of repoPath or vaultPath".into()),
        (json!({ "name": "d", "repoPath": "   ", "vaultPath": null }), "name required, plus at least one of repoPath or vaultPath".into()),
        (json!({ "name": "d", "vaultPath": relative }), format!("vaultPath must be an absolute path: {relative}")),
        (json!({ "name": "d", "repoPath": &plain }), format!("repoPath is not an existing git repository: {plain}")),
        (json!({ "name": "d", "vaultPath": &vault }), format!("vaultPath is not an existing directory: {vault}")),
        (json!({ "name": "d", "repoPath": &repo, "referenceRepos": "x" }), "referenceRepos must be an array of strings".into()),
        (
            json!({ "name": "d", "repoPath": &repo, "referenceRepos": [&plain] }),
            format!("referenceRepos entry is not an existing git repository: {plain}"),
        ),
        (json!({ "name": "d", "repoPath": &repo, "denyGlobs": [" "] }), "denyGlobs entries must be non-empty strings".into()),
        (json!({ "name": "d", "repoPath": &repo, "repos": "x" }), "repos must be an array".into()),
        (
            json!({ "name": "d", "repoPath": &repo, "config": "x" }),
            "invalid config: (root): Invalid input: expected object, received string".into(),
        ),
    ];
    for (body, expected) in cases {
        let (status, got) = w.post(body.clone()).await;
        assert_eq!((status, error(&got)), (StatusCode::BAD_REQUEST, expected.as_str()), "{body}");
    }
    let (status, got) = w.post(json!({ "name": "d", "vaultPath": drive_less })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{got}");
    let (_, list) = w.r.call("GET", "/api/projects", "").await;
    assert!(list.as_array().unwrap().iter().all(|p| p["name"] != "d"), "no refused create stored a row");
}

#[tokio::test]
async fn a_vault_inside_the_code_repo_is_refused_at_create() {
    let w = world().await;
    let repo = abs("code/e");
    w.probe.repo(&repo, &repo);
    let inside = format!("{repo}{}notes", std::path::MAIN_SEPARATOR);
    let (status, body) = w.post(json!({ "name": "e", "repoPath": &repo, "vaultPath": inside })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(
        error(&body),
        format!("vaultPath is inside the code repo at {repo} — the vault auto-committer would commit into the code repo")
    );
}

#[tokio::test]
async fn a_vault_that_is_another_projects_repo_is_refused_at_create() {
    let w = world().await;
    let other = abs("code/f-other");
    w.code_project("other", &other).await;
    let (status, body) = w.post(json!({ "name": "f", "vaultPath": other.clone() })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(error(&body), foreign_repo_refusal(&other));
}

fn foreign_repo_refusal(repo: &str) -> String {
    format!("vaultPath equals another project's repo at {repo} — the vault auto-committer would commit into that project's repo (if it is a shared notes vault, add its git root under Settings → Platform → Shared vault roots)")
}

#[tokio::test]
async fn an_input_that_would_throw_in_the_reference_is_a_400_here() {
    let w = world().await;
    let repo = abs("code/g");
    w.probe.repo(&repo, &repo);
    for (body, field) in [
        (json!({ "name": "g", "repoPath": 5 }), "repoPath"),
        (json!({ "name": "g", "repoPath": true }), "repoPath"),
        (json!({ "name": "g", "repoPath": [&repo] }), "repoPath"),
        (json!({ "name": "g", "repoPath": &repo, "vaultPath": 7 }), "vaultPath"),
        (json!({ "name": "g", "repoPath": &repo, "vaultPath": { "a": 1 } }), "vaultPath"),
    ] {
        let (status, got) = w.post(body.clone()).await;
        assert_eq!((status, error(&got)), (StatusCode::BAD_REQUEST, format!("{field} must be a string").as_str()), "{body}");
    }
    for name in [json!(5), json!(true), json!({ "a": 1 }), json!(["g"])] {
        let (status, got) = w.post(json!({ "name": name, "repoPath": &repo })).await;
        assert_eq!((status, error(&got)), (StatusCode::BAD_REQUEST, "name must be a string"), "{name}");
    }
    let (_, list) = w.r.call("GET", "/api/projects", "").await;
    assert!(list.as_array().unwrap().iter().all(|p| p["repoPath"] != json!(repo)), "none of them stored a row");
}

/// `1e400` is `Infinity`: truthy and not text, so it is refused exactly as the finite `5` is, never read as an absent (`null`) or empty member.
#[tokio::test]
async fn a_number_too_large_for_a_double_is_refused_as_any_other_number_is_for_name_and_paths() {
    let w = world().await;
    let repo = abs("code/inf");
    w.probe.repo(&repo, &repo);
    let create = |members: String| format!("{{{members}}}");
    for literal in ["1e400", "-1e400"] {
        for (members, want) in [
            (format!(r#""name":{literal},"repoPath":{}"#, json!(&repo)), "name must be a string"),
            (format!(r#""name":"g","repoPath":{literal}"#), "repoPath must be a string"),
            (format!(r#""name":"g","repoPath":{},"vaultPath":{literal}"#, json!(&repo)), "vaultPath must be a string"),
        ] {
            let (status, got) = w.r.call("POST", "/api/projects", &create(members.clone())).await;
            assert_eq!((status, error(&got)), (StatusCode::BAD_REQUEST, want), "{members}");
        }
    }
    for (config, want) in [
        (r#"{"pty":{"cols":1e400}}"#, "invalid config: pty.cols: Invalid input: expected number, received number"),
        (r#"{"pty":{"cols":-1e400}}"#, "invalid config: pty.cols: Invalid input: expected number, received number"),
        ("1e400", "invalid config: (root): Invalid input: expected object, received number"),
    ] {
        let body = format!(r#"{{"name":"g","repoPath":{},"config":{config}}}"#, json!(&repo));
        let (status, got) = w.r.call("POST", "/api/projects", &body).await;
        assert_eq!((status, error(&got)), (StatusCode::BAD_REQUEST, want), "config {config}");
    }
    let (_, list) = w.r.call("GET", "/api/projects", "").await;
    assert!(list.as_array().unwrap().iter().all(|p| p["repoPath"] != json!(repo)), "none of them stored a row");
}

#[tokio::test]
async fn a_path_pinned_to_another_toplevel_refuses_the_create_with_a_409_and_stores_nothing() {
    let w = world().await;
    let repo = abs("code/h");
    let first = w.code_project("first", &repo).await;
    let elsewhere = abs("code/elsewhere");
    w.probe.toplevel(&repo, &elsewhere);
    let (status, body) = w.post(json!({ "name": "second", "repoPath": &repo })).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(
        error(&body),
        format!("cannot bind repoKey \"primary\" to {repo}: this path is already pinned to project {first} (repoKey \"primary\", toplevel {repo}), and a live walk from here resolves to a DIFFERENT toplevel ({elsewhere}) — refusing to silently overwrite another project's commondir-trust pin. To proceed, delete or rebind project {first} away from this path first (restore it from the archive first if it is archived).")
    );
    let (_, list) = w.r.call("GET", "/api/projects", "").await;
    assert!(list.as_array().unwrap().iter().all(|p| p["name"] != "second"));
}

#[tokio::test]
async fn a_path_with_no_walk_is_a_failed_walk_that_pins_nothing_but_still_binds() {
    let w = world().await;
    let repo = abs("code/i");
    w.probe.0.lock().unwrap().repos.push(repo.clone());
    w.probe.0.lock().unwrap().dirs.push(repo.clone());
    let (status, body) = w.post(json!({ "name": "i", "repoPath": &repo })).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let walked = abs("code/i-walked");
    w.code_project("walked", &walked).await;
    let pins = |path: String| {
        let key = format!("commondir-trust-pin:{}", loom_store::literal_repo_path_key(&path));
        let store = w.r.state.store.clone();
        async move {
            store
                .call(move |c| Ok(c.query_row("SELECT count(*) FROM app_meta WHERE key = ?", [&key], |r| r.get::<_, i64>(0))?))
                .await
                .unwrap()
        }
    };
    assert_eq!(pins(walked).await, 1, "a resolved walk pins its toplevel");
    assert_eq!(pins(repo).await, 0, "an unresolved walk pins nothing");
}

#[tokio::test]
async fn both_routes_are_human_only() {
    let w = world().await;
    let (status, _, _) = crate::fixture::send_full(
        &w.r.router,
        "POST",
        "/api/projects",
        &[("content-type", "application/json")],
        "{}",
        Some(crate::fixture::LOOPBACK),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _, _) = crate::fixture::send_full(
        &w.r.router,
        "PATCH",
        "/api/projects/x",
        &[("content-type", "application/json")],
        "{}",
        Some(crate::fixture::LOOPBACK),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_body_the_reference_refuses_is_refused_before_either_route_acts() {
    let w = world().await;
    w.r.refuses_a_bad_body("POST", "/api/projects").await;
    w.r.refuses_a_bad_body("PATCH", "/api/projects/x").await;
}

#[tokio::test]
async fn a_patch_of_an_unknown_project_is_a_404() {
    let w = world().await;
    let (status, body) = w.patch("0f8fad5b-d9cb-469f-a165-70867728950e", json!({ "name": "x" })).await;
    assert_eq!((status, error(&body)), (StatusCode::NOT_FOUND, "project not found"));
}

#[tokio::test]
async fn a_patch_field_of_the_wrong_type_is_refused_with_its_own_message() {
    let w = world().await;
    let id = w.code_project("t", &abs("code/t")).await;
    let cases = [
        (json!({ "name": "  " }), "name must be a non-empty string"),
        (json!({ "name": 5 }), "name must be a non-empty string"),
        (json!({ "name": null }), "name must be a non-empty string"),
        (json!({ "vaultPath": 5 }), "vaultPath must be a string"),
        (json!({ "vaultPath": null }), "vaultPath must be a string"),
        (json!({ "repoPath": " " }), "repoPath must be a non-empty string"),
        (json!({ "repoPath": 5 }), "repoPath must be a non-empty string"),
        (json!({ "noGateByDesign": "yes" }), "noGateByDesign must be a boolean"),
        (json!({ "noGateByDesign": null }), "noGateByDesign must be a boolean"),
        (json!({ "referenceRepos": "x" }), "referenceRepos must be an array of strings"),
        (json!({ "denyGlobs": "x" }), "denyGlobs must be an array of strings"),
        (json!({ "denyGlobs": [""] }), "denyGlobs entries must be non-empty strings"),
        (json!({ "repos": 5 }), "repos must be an array"),
    ];
    for (body, expected) in cases {
        let (status, got) = w.patch(&id, body.clone()).await;
        assert_eq!((status, error(&got)), (StatusCode::BAD_REQUEST, expected), "{body}");
    }
}

#[tokio::test]
async fn a_rename_trims_the_name_and_answers_the_project_with_an_empty_stale_prompt_list() {
    let w = world().await;
    let id = w.code_project("old", &abs("code/r")).await;
    let (status, body) = w.patch(&id, json!({ "name": "  new name  " })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!((&body["name"], &body["staleStartupPrompts"]), (&json!("new name"), &json!([])));
    assert!(body.get("warning").is_none());
    assert_eq!(w.stored(&id).await["name"], "new name");
}

#[tokio::test]
async fn an_empty_patch_changes_nothing_and_still_answers_the_project() {
    let w = world().await;
    let id = w.code_project("same", &abs("code/s")).await;
    let before = w.stored(&id).await;
    let (status, body) = w.patch(&id, json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["staleStartupPrompts"], json!([]));
    assert_eq!(w.stored(&id).await, before);
}

#[tokio::test]
async fn a_rename_tells_the_viewport_only_when_the_project_has_questions() {
    let w = world().await;
    let id = w.code_project("asker", &abs("code/q")).await;
    w.session(&id, "s-q", "worker", false).await;
    let mut feed = w.r.state.fleet.connect().expect("a fleet slot");
    let kinds = |feed: &mut crate::fleet::Connection| {
        let mut seen = Vec::new();
        while let Ok(frame) = feed.frames.try_recv() {
            seen.push(serde_json::from_str::<Value>(&frame).unwrap()["t"].as_str().unwrap_or_default().to_owned());
        }
        seen
    };
    assert_eq!(w.patch(&id, json!({ "name": "one" })).await.0, StatusCode::OK);
    assert!(!kinds(&mut feed).contains(&"questions".to_owned()), "no question row, no frame");
    let sql = format!("INSERT INTO questions (id, session_id, project_id, title, created_at) VALUES ('q1', 's-q', '{id}', 'q', 't');");
    w.r.state.store.call(move |c| Ok(c.execute_batch(&sql)?)).await.unwrap();
    assert_eq!(w.patch(&id, json!({ "noGateByDesign": true })).await.0, StatusCode::OK);
    assert!(!kinds(&mut feed).contains(&"questions".to_owned()), "a patch without a name does not retitle the inbox");
    assert_eq!(w.patch(&id, json!({ "name": "two" })).await.0, StatusCode::OK);
    assert!(kinds(&mut feed).contains(&"questions".to_owned()), "the inbox row joins the project name");
}

#[tokio::test]
async fn a_rename_names_the_agents_whose_prompt_still_quotes_the_old_name() {
    let w = world().await;
    let id = w.code_project("Atlas", &abs("code/l")).await;
    let sql = format!(
        "INSERT INTO agents (id, project_id, name, startup_prompt) VALUES ('ag-l', '{id}', 'lead', 'Start with /pickup Atlas now.');"
    );
    w.r.state.store.call(move |c| Ok(c.execute_batch(&sql)?)).await.unwrap();
    let (status, body) = w.patch(&id, json!({ "name": "Borealis" })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["staleStartupPrompts"], json!([{ "agentId": "ag-l", "agentName": "lead", "staleFields": ["name"] }]));
}

#[tokio::test]
async fn the_human_only_fields_are_stored_by_a_patch() {
    let w = world().await;
    let id = w.code_project("h", &abs("code/hf")).await;
    let reference = abs("code/hf-ref");
    w.probe.repo(&reference, &reference);
    let (status, body) = w.patch(&id, json!({ "referenceRepos": [&reference], "noGateByDesign": true, "denyGlobs": ["a/**"] })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        (&body["referenceRepos"], &body["noGateByDesign"], &body["denyGlobs"]),
        (&json!([reference]), &json!(true), &json!(["a/**"]))
    );
    let (status, body) = w.patch(&id, json!({ "noGateByDesign": false, "denyGlobs": [], "referenceRepos": [] })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!((&body["referenceRepos"], &body["noGateByDesign"], &body["denyGlobs"]), (&json!([]), &json!(false), &json!([])));
    let (status, body) = w.patch(&id, json!({ "referenceRepos": [abs("code/not-there")] })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error(&body).starts_with("referenceRepos entry is not an existing git repository"));
}

#[tokio::test]
async fn a_vault_path_patch_is_validated_unbound_and_kept_out_of_the_repo() {
    let w = world().await;
    let repo = abs("code/v");
    let id = w.code_project("v", &repo).await;
    let vault = abs("notes/v");
    let (status, body) = w.patch(&id, json!({ "vaultPath": &vault })).await;
    assert_eq!((status, &body["vaultPath"]), (StatusCode::OK, &json!(vault)), "{body}");
    let (status, body) = w.patch(&id, json!({ "vaultPath": "rel/path" })).await;
    assert_eq!((status, error(&body)), (StatusCode::BAD_REQUEST, "vaultPath must be an absolute path: rel/path"));
    let inside = format!("{repo}{}notes", std::path::MAIN_SEPARATOR);
    let (status, body) = w.patch(&id, json!({ "vaultPath": inside })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, body) = w.patch(&id, json!({ "vaultPath": "  " })).await;
    assert_eq!((status, &body["vaultPath"]), (StatusCode::OK, &json!("")), "a blank vaultPath unbinds it");
}

#[tokio::test]
async fn a_vault_only_project_cannot_unbind_or_unpair_its_vault_but_can_move_both() {
    let w = world().await;
    let (vault, moved) = (abs("notes/vo"), abs("notes/vo-moved"));
    w.probe.dir(&vault);
    w.probe.dir(&moved);
    let (_, created) = w.post(json!({ "name": "vo", "vaultPath": &vault })).await;
    let id = created["id"].as_str().unwrap().to_owned();
    let (status, body) = w.patch(&id, json!({ "vaultPath": "" })).await;
    assert_eq!(
        (status, error(&body)),
        (StatusCode::BAD_REQUEST, "cannot unbind the vault of a vault-only project (it has no separate repoPath) — archive it instead")
    );
    let (status, body) = w.patch(&id, json!({ "vaultPath": &moved })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(error(&body).starts_with("moving a vault-only project's vaultPath away from its repoPath would unpair it"), "{body}");
    w.probe.toplevel(&moved, &moved);
    let (status, body) = w.patch(&id, json!({ "vaultPath": &moved, "repoPath": &moved })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "a repoPath rebind needs a git repository: {body}");
    w.probe.repo(&moved, &moved);
    let (status, body) = w.patch(&id, json!({ "vaultPath": &moved, "repoPath": &moved })).await;
    assert_eq!((status, &body["vaultOnly"]), (StatusCode::OK, &json!(true)), "a paired move keeps the fact: {body}");
}

#[tokio::test]
async fn a_repo_rebind_that_unpairs_a_vault_only_project_clears_the_fact() {
    let w = world().await;
    let (vault, repo) = (abs("notes/vp"), abs("code/vp"));
    w.probe.dir(&vault);
    w.probe.repo(&repo, &repo);
    let (_, created) = w.post(json!({ "name": "vp", "vaultPath": &vault })).await;
    let id = created["id"].as_str().unwrap().to_owned();
    let (status, body) = w.patch(&id, json!({ "repoPath": &repo })).await;
    assert_eq!((status, &body["vaultOnly"], &body["repoPath"]), (StatusCode::OK, &json!(false), &json!(repo)), "{body}");
}

#[tokio::test]
async fn a_repo_rebind_is_refused_for_a_reserved_project_a_non_repo_and_live_worktree_sessions() {
    let w = world().await;
    let id = w.code_project("rb", &abs("code/rb")).await;
    let target = abs("code/rb-new");
    let plain = abs("code/rb-plain");
    w.probe.dir(&plain);
    let (status, body) = w.patch(&id, json!({ "repoPath": &plain })).await;
    assert_eq!((status, error(&body)), (StatusCode::BAD_REQUEST, format!("repoPath is not an existing git repository: {plain}").as_str()));
    w.probe.repo(&target, &target);
    w.session(&id, "wt1", "worker", true).await;
    let (status, body) = w.patch(&id, json!({ "repoPath": &target })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(error(&body), "cannot rebind repoPath while 1 live worktree session(s) exist for this project — stop them first (wt1)");
    assert_eq!(body["liveSessions"], json!([{ "sessionId": "wt1", "branch": "loom/wt1", "worktreePath": "/wt" }]));
    assert_eq!(w.stored(&id).await["repoPath"], json!(abs("code/rb")), "nothing was written");
    w.r.state.store.call(|c| Ok(c.execute_batch("UPDATE projects SET reserved = 1")?)).await.unwrap();
    let (status, body) = w.patch(&id, json!({ "repoPath": &target })).await;
    assert_eq!(
        (status, error(&body)),
        (StatusCode::BAD_REQUEST, "cannot rebind the repoPath of a reserved/system project (your platform home board)")
    );
}

#[tokio::test]
async fn a_repo_rebind_with_no_live_session_moves_the_repo_and_its_pin() {
    let w = world().await;
    let (old, new) = (abs("code/mv"), abs("code/mv-new"));
    let id = w.code_project("mv", &old).await;
    w.probe.repo(&new, &new);
    let (status, body) = w.patch(&id, json!({ "repoPath": &new })).await;
    assert_eq!((status, &body["repoPath"]), (StatusCode::OK, &json!(new)), "{body}");
    let _ = w.code_project("takes-the-old-path", &old).await;
}

#[tokio::test]
async fn a_rebind_onto_a_path_pinned_elsewhere_is_a_409_and_writes_nothing() {
    let w = world().await;
    let (a, b) = (abs("code/pa"), abs("code/pb"));
    w.code_project("a", &a).await;
    let id = w.code_project("b", &b).await;
    w.probe.toplevel(&a, &abs("code/other-top"));
    let (status, body) = w.patch(&id, json!({ "repoPath": &a, "name": "renamed" })).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert!(error(&body).starts_with("cannot bind repoKey \"primary\" to"), "{body}");
    let stored = w.stored(&id).await;
    assert_eq!((&stored["repoPath"], &stored["name"]), (&json!(b), &json!("b")), "the whole patch was refused");
}

fn registry(entries: &[(&str, &str)]) -> Value {
    Value::Array(entries.iter().map(|(key, path)| json!({ "key": key, "path": path })).collect())
}

#[tokio::test]
async fn a_registry_edit_is_stored_and_a_real_change_nudges_live_managers_and_leads_best_effort() {
    let w = world_with(true).await;
    let id = w.code_project("reg", &abs("code/reg")).await;
    let (web, api) = (abs("code/reg-web"), abs("code/reg-api"));
    for p in [&web, &api] {
        w.probe.repo(p, p);
    }
    w.session(&id, "mgr", "manager", false).await;
    let other = w.code_project("other", &abs("code/reg-other")).await;
    w.session(&other, "lead", "platform", false).await;
    let (status, body) = w.patch(&id, json!({ "repos": registry(&[("web", &web)]), "name": "Renamed" })).await;
    assert_eq!(status, StatusCode::OK, "a nudge that fails never fails the write: {body}");
    assert_eq!(body["repos"], registry(&[("web", &web)]));
    let sent = w.notes.sent.lock().unwrap().clone();
    let mgr = sent.iter().find(|(s, _)| s == "mgr").expect("the project's manager was told");
    let lead = sent.iter().find(|(s, _)| s == "lead").expect("the Lead was told");
    assert!(mgr.1.starts_with("[loom:repo-registry-changed] This project's repo registry changed (added: `web`)."), "{}", mgr.1);
    assert!(lead.1.starts_with("[loom:repo-registry-changed] Project \"Renamed\"'s repo registry changed (added: `web`)."), "{}", lead.1);
    assert_eq!(sent.len(), 2);
    let (status, _) = w.patch(&id, json!({ "repos": registry(&[("web", &web), ("api", &api)]) })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(w.notes.sent.lock().unwrap().len(), 4);
}

#[tokio::test]
async fn an_echoed_registry_is_a_no_op_that_neither_nudges_nor_meets_the_live_worktree_guard() {
    let w = world().await;
    let id = w.code_project("echo", &abs("code/echo")).await;
    let web = abs("code/echo-web");
    w.probe.repo(&web, &web);
    assert_eq!(w.patch(&id, json!({ "repos": registry(&[("web", &web)]) })).await.0, StatusCode::OK);
    w.session(&id, "wt", "worker", true).await;
    w.session(&id, "mgr", "manager", false).await;
    let (status, body) = w.patch(&id, json!({ "repos": registry(&[("web", &web)]) })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(w.notes.sent.lock().unwrap().is_empty(), "an unchanged registry tells nobody");
    let (status, body) = w.patch(&id, json!({ "repos": registry(&[]) })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(error(&body), "cannot make this change while 1 live worktree session(s) exist for this project — stop them first (wt)");
    assert_eq!(body["liveSessions"][0]["sessionId"], "wt");
}

#[tokio::test]
async fn a_registry_entry_that_aliases_the_primary_is_refused_and_so_is_a_rebind_that_creates_the_alias() {
    let w = world().await;
    let (primary, web) = (abs("code/al"), abs("code/al-web"));
    let id = w.code_project("al", &primary).await;
    w.probe.repo(&web, &web);
    let (status, body) = w.patch(&id, json!({ "repos": registry(&[("main", &primary)]) })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(w.patch(&id, json!({ "repos": registry(&[("web", &web)]) })).await.0, StatusCode::OK);
    let (status, body) = w.patch(&id, json!({ "repoPath": &web })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(error(&body).starts_with("repoPath/vaultPath rebind conflicts with the existing repos registry: "), "{body}");
}

#[tokio::test]
async fn a_vault_patch_that_lands_inside_a_registered_repo_is_refused_though_the_vault_field_alone_looks_fine() {
    let w = world().await;
    let (primary, web) = (abs("code/tr"), abs("code/tr-web"));
    let id = w.code_project("tr", &primary).await;
    w.probe.repo(&web, &web);
    assert_eq!(w.patch(&id, json!({ "repos": registry(&[("web", &web)]) })).await.0, StatusCode::OK);
    let inside = format!("{web}{}docs", std::path::MAIN_SEPARATOR);
    let (status, body) = w.patch(&id, json!({ "vaultPath": inside })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(
        error(&body),
        format!("vaultPath is inside the code repo at {web} — the vault auto-committer would commit into the code repo")
    );
}

#[tokio::test]
async fn a_vault_that_is_another_projects_repo_is_refused_at_patch() {
    let w = world().await;
    let other = abs("code/fo-other");
    w.code_project("other", &other).await;
    let id = w.code_project("mine", &abs("code/fo-mine")).await;
    let (status, body) = w.patch(&id, json!({ "vaultPath": &other })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(error(&body), foreign_repo_refusal(&other));
}

async fn pin_count(w: &World, path: &str) -> i64 {
    let key = format!("commondir-trust-pin:{}", loom_store::literal_repo_path_key(path));
    w.r.state
        .store
        .call(move |c| Ok(c.query_row("SELECT count(*) FROM app_meta WHERE key = ?", [&key], |r| r.get::<_, i64>(0))?))
        .await
        .unwrap()
}

#[tokio::test]
async fn a_registry_entry_is_pinned_at_create_and_when_a_patch_adds_it() {
    let w = world().await;
    let (primary, web, api) = (abs("code/pn"), abs("code/pn-web"), abs("code/pn-api"));
    w.probe.repo(&primary, &primary);
    w.probe.repo(&web, &web);
    w.probe.repo(&api, &api);
    let (status, body) = w.post(json!({ "name": "pn", "repoPath": &primary, "repos": registry(&[("web", &web)]) })).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!((pin_count(&w, &primary).await, pin_count(&w, &web).await), (1, 1));
    let id = body["id"].as_str().unwrap().to_owned();
    assert_eq!(pin_count(&w, &api).await, 0);
    assert_eq!(w.patch(&id, json!({ "repos": registry(&[("web", &web), ("api", &api)]) })).await.0, StatusCode::OK);
    assert_eq!(pin_count(&w, &api).await, 1, "a registry entry the patch adds is pinned from the walk the route ran");
}

#[tokio::test]
async fn a_path_another_project_holds_with_the_same_toplevel_binds_at_create_and_at_rebind() {
    let w = world().await;
    let (held, own) = (abs("code/sh-held"), abs("code/sh-own"));
    w.code_project("holder", &held).await;
    let (status, body) = w.post(json!({ "name": "sharer", "repoPath": &held })).await;
    assert_eq!(status, StatusCode::CREATED, "the live walk confirms the pin, so the bind is allowed: {body}");
    let id = w.code_project("mover", &own).await;
    let (status, body) = w.patch(&id, json!({ "repoPath": &held })).await;
    assert_eq!((status, &body["repoPath"]), (StatusCode::OK, &json!(held)), "{body}");
}

#[tokio::test]
async fn a_registry_edit_that_draws_a_gate_warning_answers_it() {
    let w = world().await;
    let id = w.code_project("wn", &abs("code/wn")).await;
    let web = abs("code/wn-web");
    w.probe.repo(&web, &web);
    let (status, body) = w.patch(&id, json!({ "repos": [{ "key": "web", "path": &web, "gateCommand": "cd web && npm test" }] })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(warning_of(&body).starts_with("repos entry \"web\" gateCommand: "), "{body}");
}

/// An ARCHIVED project owning `repo` and `vault`, plus the paths' registration with the probe.
async fn archived_owner(w: &World, repo: &str, vault: &str) -> String {
    w.probe.repo(repo, repo);
    w.probe.dir(vault);
    let (status, body) = w.post(json!({ "name": "archived-owner", "repoPath": repo, "vaultPath": vault })).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let id = body["id"].as_str().unwrap().to_owned();
    let (status, body) = w.r.call("DELETE", &format!("/api/projects/{id}"), "").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    id
}

fn vault_refusal(repo: &str, vault: &str) -> String {
    format!("repo path {repo} equals another project's vault at {vault} — that project's vault auto-committer would be governed by this repo (if it is a shared notes vault, add its git root under Settings → Platform → Shared vault roots)")
}

#[tokio::test]
async fn an_archived_projects_repo_and_vault_are_still_foreign_at_create() {
    let w = world().await;
    let (repo, vault) = (abs("code/ar-repo"), abs("notes/ar-vault"));
    archived_owner(&w, &repo, &vault).await;
    let (status, body) = w.post(json!({ "name": "c1", "vaultPath": &repo })).await;
    assert_eq!((status, error(&body)), (StatusCode::BAD_REQUEST, foreign_repo_refusal(&repo).as_str()), "its repo as a vault");
    w.probe.repo(&vault, &vault);
    let (status, body) = w.post(json!({ "name": "c2", "repoPath": &vault })).await;
    assert_eq!((status, error(&body)), (StatusCode::BAD_REQUEST, vault_refusal(&vault, &vault).as_str()), "its vault as a repo");
}

#[tokio::test]
async fn an_archived_projects_repo_and_vault_are_still_foreign_at_patch() {
    let w = world().await;
    let (repo, vault) = (abs("code/ap-repo"), abs("notes/ap-vault"));
    archived_owner(&w, &repo, &vault).await;
    let id = w.code_project("live", &abs("code/ap-live")).await;
    let (status, body) = w.patch(&id, json!({ "vaultPath": &repo })).await;
    assert_eq!((status, error(&body)), (StatusCode::BAD_REQUEST, foreign_repo_refusal(&repo).as_str()), "vaultPath");
    w.probe.repo(&vault, &vault);
    let (status, body) = w.patch(&id, json!({ "repoPath": &vault })).await;
    assert_eq!((status, error(&body)), (StatusCode::BAD_REQUEST, vault_refusal(&vault, &vault).as_str()), "repoPath");
    let (status, body) = w.patch(&id, json!({ "repos": registry(&[("web", &vault)]) })).await;
    assert_eq!((status, error(&body)), (StatusCode::BAD_REQUEST, vault_refusal(&vault, &vault).as_str()), "repos[]");
}

#[tokio::test]
async fn a_vault_inside_a_live_and_an_archived_repo_names_the_live_one() {
    let w = world().await;
    let (live, archived) = (abs("code/lo"), abs("code/lo/sub"));
    let id = w.code_project("archived-sub", &archived).await;
    assert_eq!(w.r.call("DELETE", &format!("/api/projects/{id}"), "").await.0, StatusCode::OK);
    w.code_project("live-outer", &live).await;
    let vault = format!("{archived}{}notes", std::path::MAIN_SEPARATOR);
    w.probe.dir(&vault);
    let (status, body) = w.post(json!({ "name": "inside-both", "vaultPath": vault })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(
        error(&body),
        format!("vaultPath is inside another project's repo at {live} — the vault auto-committer would commit into that project's repo (if it is a shared notes vault, add its git root under Settings → Platform → Shared vault roots)"),
        "the live project's repo is listed, and so named, before the archived one's"
    );
}

#[tokio::test]
async fn patching_an_archived_project_keeps_its_own_stored_vault_exemption() {
    let w = world().await;
    let (repo, vault) = (abs("code/ae-repo"), abs("notes/ae-vault"));
    let id = archived_owner(&w, &repo, &vault).await;
    let other = abs("code/ae-other");
    w.code_project("other", &other).await;
    w.probe.alias(&other, &vault);
    let (status, body) = w.patch(&id, json!({ "vaultPath": &vault, "name": "renamed" })).await;
    assert_eq!((status, &body["name"]), (StatusCode::OK, &json!("renamed")), "{body}");
    let live = w.code_project("live", &abs("code/ae-live")).await;
    let (status, body) = w.patch(&live, json!({ "vaultPath": &vault })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "the exemption is the archived owner's own, not anyone's: {body}");
}
