use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::http::StatusCode;
use loom_authz::Tier;
use loom_contract::project::Project;
use loom_skills::inject::{InjectArgs, InjectEnv, Injector, TrackedCheck};
use serde_json::{json, Value};

use crate::fixture::{link_dir, link_file, rig_with, scratch, send_full, skip, Rig, Scratch, LOOPBACK};
use crate::remote_tier::{remote_tier, RemoteTier};
use crate::tier::Verb;

const NAME: &str = "a";
const ZERO: &str = "0000000000000000000000000000000000000000000000000000000000000000";
const FINGERPRINT_REQUIRED: &str = "fingerprint required (re-open the diff to get one)";

/// A fixed answer for the git-tracked listing of every directory.
struct Listing(Option<Vec<String>>);

impl TrackedCheck for Listing {
    fn tracked_files(&self, _: &Path, _: &str) -> Option<Vec<String>> {
        self.0.clone()
    }
}

fn md(body: &str) -> String {
    format!("---\nname: {NAME}\ndescription: {NAME} skill\n---\n\n{body}\n")
}

struct Site {
    r: Rig,
    cwd: PathBuf,
    id: &'static str,
    _tmp: Scratch,
}

async fn insert(r: &Rig, id: &str, repo_path: &str, config: Value) {
    let project = Project {
        id: id.into(),
        name: id.into(),
        repo_path: repo_path.into(),
        vault_path: "/v".into(),
        config,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        archived_at: None,
        reserved: false,
        reference_repos: vec![],
        no_gate_by_design: false,
        deny_globs: vec![],
        repos: vec![],
        vault_only: repo_path.is_empty(),
    };
    r.state.store.project_insert(project, loom_store::Walks::new()).await.unwrap();
}

/// A project whose repository is a fresh directory, over an injector whose tracked check is `tracked` (the production fail-closed one when absent).
async fn site_with(tracked: Option<Arc<dyn TrackedCheck>>, config: Value) -> Site {
    let r = rig_with(move |s| {
        if let Some(check) = tracked {
            let mut env = InjectEnv::for_home(s.skills.store.clone(), s.skills.store.home().join("worktrees"));
            env.tracked = check;
            s.skills.injector = Injector::new(env);
        }
    })
    .await;
    let tmp = scratch("rel");
    let cwd = tmp.0.join("repo");
    std::fs::create_dir_all(&cwd).unwrap();
    insert(&r, "p1", cwd.to_str().unwrap(), config).await;
    Site { r, cwd, id: "p1", _tmp: tmp }
}

async fn site() -> Site {
    site_with(None, json!({})).await
}

impl Site {
    fn base(&self) -> String {
        format!("/api/projects/{}/skills", self.id)
    }

    fn placed(&self, name: &str) -> PathBuf {
        self.cwd.join(".claude").join("skills").join(name)
    }

    fn put(&self, name: &str, rel: &str, text: &str) {
        let file = self.r.state.skills.store.skills_dir().join(name).join(rel);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    }

    fn inject(&self, session: &str) {
        let args = InjectArgs {
            cwd: &self.cwd,
            session_id: session,
            subset: None,
            role: None,
            obsidian_enabled: false,
            is_session_live: None,
            granted_capabilities: &[],
            capability_bindings: &[],
        };
        self.r.state.skills.injector.inject_skills(&args).unwrap();
    }

    /// `name` placed by a session, hand-edited to `edit`, and released by that session's next call.
    fn release(&self, name: &str, edit: &str) {
        self.put(name, "SKILL.md", &md("v1"));
        self.put(name, "references/r.md", "ref");
        self.inject("s1");
        std::fs::write(self.placed(name).join("SKILL.md"), edit).unwrap();
        self.inject("s1");
    }

    async fn get(&self, tail: &str) -> (StatusCode, Value) {
        self.r.call("GET", &format!("{}{tail}", self.base()), "").await
    }

    async fn readopt(&self, name: &str, body: Value) -> (StatusCode, Value) {
        self.r.call("POST", &format!("{}/{name}/readopt", self.base()), &body.to_string()).await
    }

    async fn fingerprint(&self, name: &str) -> String {
        self.get(&format!("/{name}/released-diff")).await.1["currentFingerprint"].as_str().unwrap().to_owned()
    }

    fn disk(&self, name: &str) -> String {
        std::fs::read_to_string(self.placed(name).join("SKILL.md")).unwrap()
    }
}

fn error(body: &Value) -> &str {
    body["error"].as_str().unwrap_or_else(|| panic!("no error in {body}"))
}

#[test]
fn the_tiers_are_the_references_two_public_reads_and_a_human_readopt_and_none_is_reachable_remotely() {
    let f = crate::fixture::fixture(None, false);
    let g = crate::gateway(f.state.clone()).unwrap();
    let mut rows: Vec<_> = g
        .routes
        .iter()
        .filter(|r| r.pattern.contains("/skills/") && r.pattern.starts_with("/api/projects/"))
        .map(|r| (r.verb, r.pattern, r.tier))
        .collect();
    rows.sort_by_key(|(v, p, _)| (*p, format!("{v:?}")));
    let mut want = vec![
        (Verb::Get, "/api/projects/{id}/skills/released", Tier::Public),
        (Verb::Head, "/api/projects/{id}/skills/released", Tier::Public),
        (Verb::Get, "/api/projects/{id}/skills/{name}/released-diff", Tier::Public),
        (Verb::Head, "/api/projects/{id}/skills/{name}/released-diff", Tier::Public),
        (Verb::Post, "/api/projects/{id}/skills/{name}/readopt", Tier::Human),
    ];
    want.sort_by_key(|(v, p, _)| (*p, format!("{v:?}")));
    assert_eq!(rows, want);
    for (verb, pattern, _) in want {
        let method = format!("{verb:?}").to_uppercase();
        assert_eq!(remote_tier(&method, pattern), RemoteTier::Zero, "{method} {pattern}");
    }
}

#[tokio::test]
async fn a_human_credential_is_required_for_the_readopt_and_not_for_the_reads() {
    let s = site().await;
    let (status, _) = crate::fixture::send(
        &s.r.router,
        "POST",
        &format!("{}/{NAME}/readopt", s.base()),
        &[("content-type", "application/json")],
        "{}",
        Some(LOOPBACK),
    )
    .await;
    assert!(matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN), "{status}");
    let (status, _) = crate::fixture::send(&s.r.router, "GET", &format!("{}/released", s.base()), &[], "", Some(LOOPBACK)).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn an_unknown_project_is_a_404_on_all_three_routes_and_wins_over_an_invalid_name() {
    let s = site().await;
    let gone = "/api/projects/nope/skills";
    let cases = [
        s.r.call("GET", &format!("{gone}/released"), "").await,
        s.r.call("GET", &format!("{gone}/{NAME}/released-diff"), "").await,
        s.r.call("GET", &format!("{gone}/bad!name/released-diff"), "").await,
        s.r.call("POST", &format!("{gone}/{NAME}/readopt"), &json!({ "fingerprint": ZERO }).to_string()).await,
        s.r.call("POST", &format!("{gone}/bad!name/readopt"), "{}").await,
    ];
    for (status, body) in cases {
        assert_eq!((status, body), (StatusCode::NOT_FOUND, json!({ "error": "project not found" })));
    }
}

#[tokio::test]
async fn a_malformed_or_mistyped_readopt_body_is_refused_first_even_for_an_unknown_project() {
    let s = site().await;
    s.r.refuses_a_bad_body("POST", "/api/projects/nope/skills/a/readopt").await;
    s.release(NAME, "EDIT");
    s.r.refuses_a_bad_body("POST", &format!("{}/{NAME}/readopt", s.base())).await;
    assert_eq!(s.disk(NAME), "EDIT", "nothing was written");
}

#[tokio::test]
async fn a_vault_only_project_lists_nothing_and_answers_the_no_doctrine_dir_refusal_after_the_name_check() {
    let s = site().await;
    insert(&s.r, "vo", "", json!({})).await;
    let base = "/api/projects/vo/skills";
    assert_eq!(s.r.call("GET", &format!("{base}/released"), "").await, (StatusCode::OK, json!({ "released": [] })));
    let no_dir = (StatusCode::NOT_FOUND, json!({ "error": "this project has no shared doctrine dir" }));
    assert_eq!(s.r.call("GET", &format!("{base}/{NAME}/released-diff"), "").await, no_dir);
    assert_eq!(s.r.call("GET", &format!("{base}/{NAME}/released-diff?path=SKILL.md"), "").await, no_dir);
    assert_eq!(s.r.call("POST", &format!("{base}/{NAME}/readopt"), "{}").await, no_dir, "the directory is checked before the fingerprint");
    let bad = (StatusCode::BAD_REQUEST, json!({ "error": "invalid skill name" }));
    assert_eq!(s.r.call("GET", &format!("{base}/Bad_Name/released-diff"), "").await, bad);
    assert_eq!(s.r.call("POST", &format!("{base}/Bad_Name/readopt"), "{}").await, bad, "the name is checked before the directory");
}

#[tokio::test]
async fn an_invalid_name_is_a_400_before_anything_is_read() {
    let s = site().await;
    let bad = (StatusCode::BAD_REQUEST, json!({ "error": "invalid skill name" }));
    assert_eq!(s.get("/not-a-valid-name!!/released-diff").await, bad);
    assert_eq!(s.readopt("not-a-valid-name!!", json!({ "fingerprint": ZERO })).await, bad);
    assert_eq!(s.readopt("not-a-valid-name!!", json!({})).await, bad, "the name is checked before the fingerprint");
}

#[tokio::test]
async fn a_readopt_needs_a_non_empty_string_fingerprint_and_reads_any_other_body_as_none() {
    let s = site().await;
    s.release(NAME, "EDIT");
    let required = (StatusCode::BAD_REQUEST, json!({ "error": FINGERPRINT_REQUIRED }));
    for body in [
        json!({}),
        json!({ "fingerprint": "" }),
        json!({ "fingerprint": 5 }),
        json!({ "fingerprint": null }),
        json!({ "fingerprint": ["x"] }),
    ] {
        assert_eq!(s.readopt(NAME, body.clone()).await, required, "{body}");
    }
    let path = format!("{}/{NAME}/readopt", s.base());
    for raw in ["null", "[]", "[\"fingerprint\"]", "7"] {
        assert_eq!(s.r.call("POST", &path, raw).await, required, "{raw}");
    }
    let headers = [("authorization", s.r.bearer.as_str()), ("content-type", "text/plain")];
    let (status, _, text) = send_full(&s.r.router, "POST", &path, &headers, "fingerprint", Some(LOOPBACK)).await;
    assert_eq!((status, serde_json::from_str::<Value>(&text).unwrap()), required);
    let (status, _, text) = send_full(&s.r.router, "POST", &path, &[("authorization", s.r.bearer.as_str())], "", Some(LOOPBACK)).await;
    assert_eq!((status, serde_json::from_str::<Value>(&text).unwrap()), required, "no body at all");
    assert_eq!(s.disk(NAME), "EDIT");
}

#[tokio::test]
async fn a_project_with_nothing_released_lists_none_and_a_diff_or_readopt_for_a_skill_that_is_not_released_is_a_404() {
    let s = site().await;
    assert_eq!(s.get("/released").await, (StatusCode::OK, json!({ "released": [] })));
    let not_diff = (StatusCode::NOT_FOUND, json!({ "error": "this skill is not currently released at this project" }));
    assert_eq!(s.get("/worker/released-diff").await, not_diff);
    assert_eq!(
        s.readopt("worker", json!({ "fingerprint": ZERO })).await,
        (StatusCode::NOT_FOUND, json!({ "error": "'worker' is not currently released from Loom management at this project" }))
    );
    let file = s.get("/worker/released-diff?path=SKILL.md").await;
    assert_eq!(file, (StatusCode::NOT_FOUND, json!({ "error": "not a tracked file of this released skill" })));
}

#[tokio::test]
async fn the_list_and_the_diff_carry_the_reference_keys_in_the_reference_order() {
    let s = site().await;
    s.release(NAME, "EDIT");
    let (status, list) = s.get("/released").await;
    assert_eq!(status, StatusCode::OK);
    let entry = &list["released"][0];
    let keys = |v: &Value| v.as_object().unwrap().keys().cloned().collect::<Vec<_>>();
    assert_eq!(keys(&list), ["released"]);
    assert_eq!(keys(entry), ["name", "reason", "firstSeenAt", "tracked"]);
    assert_eq!(
        (entry["name"].as_str(), entry["reason"].as_str(), entry["tracked"].as_str()),
        (Some(NAME), Some("modified"), Some("untracked"))
    );
    assert!(entry["firstSeenAt"].is_u64(), "an integer, as JavaScript prints it: {entry}");

    let (status, diff) = s.get(&format!("/{NAME}/released-diff")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(keys(&diff), ["name", "reason", "firstSeenAt", "currentFingerprint", "tracked", "files"]);
    assert_eq!(
        (&diff["name"], &diff["reason"], &diff["firstSeenAt"], &diff["tracked"]),
        (&json!(NAME), &json!("modified"), &entry["firstSeenAt"], &json!("untracked"))
    );
    assert_eq!(diff["currentFingerprint"].as_str().map(str::len), Some(64));
    assert_eq!(diff["files"], json!([{ "path": "SKILL.md", "differs": true }, { "path": "references/r.md", "differs": false }]));
    assert_eq!(keys(&diff["files"][0]), ["path", "differs"]);
}

#[tokio::test]
async fn a_file_diff_serves_both_sides_of_a_tracked_path_and_refuses_any_other_with_the_not_tracked_text() {
    let s = site().await;
    s.release(NAME, "EDIT");
    let (status, file) = s.get(&format!("/{NAME}/released-diff?path=SKILL.md")).await;
    assert_eq!((status, &file), (StatusCode::OK, &json!({ "path": "SKILL.md", "onDisk": "EDIT", "store": md("v1") })));
    assert_eq!(file.as_object().unwrap().keys().collect::<Vec<_>>(), ["path", "onDisk", "store"]);
    let (_, other) = s.get(&format!("/{NAME}/released-diff?path=references%2Fr.md")).await;
    assert_eq!(other, json!({ "path": "references/r.md", "onDisk": "ref", "store": "ref" }));
    let refused = (StatusCode::NOT_FOUND, json!({ "error": "not a tracked file of this released skill" }));
    for path in ["../../../../etc/passwd", "references/not-a-real-file.md", "references", "SKILL.MD"] {
        let tail = format!("/{NAME}/released-diff?path={}", path.replace('/', "%2F"));
        assert_eq!(s.get(&tail).await, refused, "{path}");
    }
    std::fs::write(s.placed(NAME).join("notes.md"), "mine").unwrap();
    let (_, mine) = s.get(&format!("/{NAME}/released-diff?path=notes.md")).await;
    assert_eq!(mine, json!({ "path": "notes.md", "onDisk": "mine", "store": null }), "a file only the copy has has no store side");
}

#[tokio::test]
async fn an_empty_or_repeated_path_is_the_summary_not_a_file_diff() {
    let s = site().await;
    s.release(NAME, "EDIT");
    for tail in ["?path=", "?path", "?path=SKILL.md&path=SKILL.md", "?other=SKILL.md"] {
        let (status, body) = s.get(&format!("/{NAME}/released-diff{tail}")).await;
        assert_eq!(status, StatusCode::OK, "{tail}");
        assert!(body.get("files").is_some() && body.get("onDisk").is_none(), "{tail}: {body}");
    }
}

#[tokio::test]
async fn a_readopt_refuses_a_wrong_fingerprint_with_the_disk_untouched_then_restores_the_store_copy_and_unlists_it() {
    let s = site().await;
    s.release(NAME, "EDIT");
    let stale = s.readopt(NAME, json!({ "fingerprint": ZERO })).await;
    let message = "the on-disk copy has changed since you reviewed it — re-open the diff and try again";
    assert_eq!(stale, (StatusCode::CONFLICT, json!({ "error": message })));
    assert_eq!(s.disk(NAME), "EDIT");

    let fingerprint = s.fingerprint(NAME).await;
    assert_eq!(s.readopt(NAME, json!({ "fingerprint": fingerprint })).await, (StatusCode::OK, json!({ "ok": true })));
    assert_eq!(s.disk(NAME), md("v1"));
    assert_eq!(s.get("/released").await.1, json!({ "released": [] }));
    let again = s.readopt(NAME, json!({ "fingerprint": fingerprint })).await;
    assert_eq!(
        again,
        (StatusCode::NOT_FOUND, json!({ "error": format!("'{NAME}' is not currently released from Loom management at this project") }))
    );
}

#[tokio::test]
async fn a_copy_inside_a_repository_reads_unknown_under_the_fail_closed_check_and_its_readopt_is_a_409_that_says_so() {
    let s = site().await;
    std::fs::create_dir_all(s.cwd.join(".git")).unwrap();
    s.release(NAME, "EDIT");
    assert_eq!(s.get("/released").await.1["released"][0]["tracked"], "unknown");
    let (_, diff) = s.get(&format!("/{NAME}/released-diff")).await;
    assert_eq!(diff["tracked"], "unknown");
    let refused = s.readopt(NAME, json!({ "fingerprint": diff["currentFingerprint"] })).await;
    let text = format!("'{NAME}' at this project: could not verify whether the copy is git-tracked — re-open the diff and try again once that can be checked");
    assert_eq!(refused, (StatusCode::CONFLICT, json!({ "error": text })));
    assert_eq!(s.disk(NAME), "EDIT");
}

#[tokio::test]
async fn a_git_tracked_copy_reads_tracked_and_its_readopt_is_a_409_that_names_it() {
    let tracked: Arc<dyn TrackedCheck> = Arc::new(Listing(Some(vec![format!(".claude/skills/{NAME}/SKILL.md")])));
    let s = site_with(Some(tracked), json!({})).await;
    std::fs::create_dir_all(s.cwd.join(".git")).unwrap();
    s.release(NAME, "EDIT");
    let (_, diff) = s.get(&format!("/{NAME}/released-diff")).await;
    assert_eq!(diff["tracked"], "tracked");
    let refused = s.readopt(NAME, json!({ "fingerprint": diff["currentFingerprint"] })).await;
    let text = format!("'{NAME}' at this project has at least one git-tracked file under it — refusing to overwrite repo-owned content");
    assert_eq!(refused, (StatusCode::CONFLICT, json!({ "error": text })));
    assert_eq!(s.disk(NAME), "EDIT");
}

#[tokio::test]
async fn a_repository_that_tracks_nothing_under_the_copy_reads_untracked_and_the_readopt_goes_through() {
    let tracked: Arc<dyn TrackedCheck> = Arc::new(Listing(Some(vec![])));
    let s = site_with(Some(tracked), json!({})).await;
    std::fs::create_dir_all(s.cwd.join(".git")).unwrap();
    s.release(NAME, "EDIT");
    let fingerprint = s.fingerprint(NAME).await;
    assert_eq!(s.readopt(NAME, json!({ "fingerprint": fingerprint })).await, (StatusCode::OK, json!({ "ok": true })));
    assert_eq!(s.disk(NAME), md("v1"));
}

#[tokio::test]
async fn the_projects_obsidian_setting_decides_whether_the_readopt_appends_the_preflight_fragment() {
    for (config, appended) in
        [(json!({ "obsidian": { "autoStart": true } }), true), (json!({}), false), (json!({ "obsidian": { "autoStart": false } }), false)]
    {
        let s = site_with(None, config.clone()).await;
        let fragment = s.r.state.skills.store.package_assets().unwrap().join("skill-fragments").join("obsidian-preflight.md");
        std::fs::create_dir_all(fragment.parent().unwrap()).unwrap();
        std::fs::write(&fragment, "FRAGMENT-TEXT\n").unwrap();
        let name = "loom-pickup";
        s.put(name, "SKILL.md", &md("v1"));
        s.inject("s1");
        std::fs::write(s.placed(name).join("SKILL.md"), "EDIT").unwrap();
        s.inject("s1");
        let fingerprint = s.fingerprint(name).await;
        assert_eq!(s.readopt(name, json!({ "fingerprint": fingerprint })).await.0, StatusCode::OK, "{config}");
        assert_eq!(s.disk(name).contains("FRAGMENT-TEXT"), appended, "{config}");
    }
}

#[tokio::test]
async fn a_file_symlink_inside_the_copy_is_never_served_by_the_diff() {
    let s = site().await;
    s.release(NAME, "EDIT");
    let secret = s._tmp.0.join("secret.txt");
    std::fs::write(&secret, md("v1")).unwrap();
    let leaf = s.placed(NAME).join("SKILL.md");
    std::fs::remove_file(&leaf).unwrap();
    if !link_file(&secret, &leaf) {
        skip("no file symlink can be made here");
        return;
    }
    let (status, file) = s.get(&format!("/{NAME}/released-diff?path=SKILL.md")).await;
    assert_eq!((status, &file["onDisk"], &file["store"]), (StatusCode::OK, &Value::Null, &json!(md("v1"))));
    let (_, diff) = s.get(&format!("/{NAME}/released-diff")).await;
    assert_eq!(
        diff["files"][0],
        json!({ "path": "SKILL.md", "differs": true }),
        "a linked file reads as missing, not as the store's own text"
    );
}

#[tokio::test]
async fn a_directory_link_inside_the_copy_is_never_served_by_the_diff() {
    let s = site().await;
    s.release(NAME, "EDIT");
    let outside = s._tmp.0.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("r.md"), "ref").unwrap();
    let refs = s.placed(NAME).join("references");
    std::fs::remove_dir_all(&refs).unwrap();
    if !link_dir(&outside, &refs) {
        skip("no directory link can be made here");
        return;
    }
    let (status, file) = s.get(&format!("/{NAME}/released-diff?path=references%2Fr.md")).await;
    assert_eq!((status, &file["onDisk"], &file["store"]), (StatusCode::OK, &Value::Null, &json!("ref")));
    let (_, diff) = s.get(&format!("/{NAME}/released-diff")).await;
    assert!(diff["files"].as_array().unwrap().contains(&json!({ "path": "references/r.md", "differs": true })), "{diff}");
}

#[tokio::test]
async fn a_dot_claude_link_out_of_the_working_directory_lists_nothing_diffs_as_a_404_and_is_refused_by_the_readopt_with_the_target_untouched(
) {
    let s = site().await;
    let target = s._tmp.0.join("elsewhere");
    let skills = target.join("skills");
    std::fs::create_dir_all(skills.join(NAME)).unwrap();
    std::fs::write(skills.join(NAME).join("SKILL.md"), "SEEDED AT THE ESCAPED TARGET").unwrap();
    let sidecar = skills.join(".loom-skills-fingerprints.json");
    let seeded = json!({ "__released": { NAME: { "reason": "modified", "firstSeenAt": 1_700_000_000_000_u64 } } }).to_string();
    std::fs::write(&sidecar, &seeded).unwrap();
    if !link_dir(&target, &s.cwd.join(".claude")) {
        skip("no directory link can be made here");
        return;
    }
    assert_eq!(s.get("/released").await, (StatusCode::OK, json!({ "released": [] })));
    assert_eq!(s.get(&format!("/{NAME}/released-diff")).await.0, StatusCode::NOT_FOUND);
    let (status, body) = s.readopt(NAME, json!({ "fingerprint": ZERO })).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(
        error(&body),
        "this project's skills directory could not be safely resolved (a symlink/junction escapes its working directory) — refusing"
    );
    assert_eq!(std::fs::read_to_string(skills.join(NAME).join("SKILL.md")).unwrap(), "SEEDED AT THE ESCAPED TARGET");
    assert_eq!(std::fs::read_to_string(&sidecar).unwrap(), seeded);
}
