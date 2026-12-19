use axum::http::StatusCode;
use serde_json::{json, Value};

use crate::fixture::{fixture, rig, rig_with, Rig};
use crate::tier::Verb;
use loom_authz::Tier;

fn md(name: &str, body: &str) -> String {
    format!("---\nname: {name}\ndescription: {name} skill\n---\n\n{body}\n")
}

fn ship(r: &Rig, name: &str, files: &[(&str, &str)]) {
    for (rel, text) in files {
        let p = r.state.skills.store.assets_dir().join(name).join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }
}

/// `w` seeded at v1 and shipped again at v2, with one reference file.
async fn behind() -> Rig {
    let r = rig().await;
    let (v1, v2) = (md("w", "v1"), md("w", "v2"));
    ship(&r, "w", &[("SKILL.md", v1.as_str()), ("references/r.md", "ref v1")]);
    r.state.skills.store.seed_global_skills().unwrap();
    ship(&r, "w", &[("SKILL.md", v2.as_str()), ("references/r.md", "ref v2")]);
    r
}

/// A directory link: a junction on Windows (no privilege needed), a symlink elsewhere.
#[cfg(windows)]
fn link_dir(target: &std::path::Path, link: &std::path::Path) -> bool {
    std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(link).arg(target).output().is_ok_and(|o| o.status.success())
}

#[cfg(unix)]
fn link_dir(target: &std::path::Path, link: &std::path::Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

fn error(body: &Value) -> &str {
    body["error"].as_str().unwrap_or_else(|| panic!("no error in {body}"))
}

async fn post(r: &Rig, path: &str, body: Value) -> (StatusCode, Value) {
    r.call("POST", path, &body.to_string()).await
}

#[test]
fn the_twelve_routes_have_the_reference_tiers_five_public_reads_and_seven_human_writes() {
    let f = fixture(None, false);
    let g = crate::gateway(f.state.clone()).unwrap();
    let mut rows: Vec<_> = g.routes.iter().filter(|r| r.pattern.starts_with("/api/skills")).map(|r| (r.verb, r.pattern, r.tier)).collect();
    rows.sort_by_key(|(v, p, _)| (*p, format!("{v:?}")));
    let mut want = vec![
        (Verb::Get, "/api/skills", Tier::Public),
        (Verb::Post, "/api/skills", Tier::Human),
        (Verb::Get, "/api/skills/{name}", Tier::Public),
        (Verb::Put, "/api/skills/{name}", Tier::Human),
        (Verb::Delete, "/api/skills/{name}", Tier::Human),
        (Verb::Post, "/api/skills/{name}/reset", Tier::Human),
        (Verb::Get, "/api/skills/{name}/update-diff", Tier::Public),
        (Verb::Get, "/api/skills/{name}/file-diff", Tier::Public),
        (Verb::Post, "/api/skills/{name}/file-resolve", Tier::Human),
        (Verb::Get, "/api/skills/{name}/merge-preview", Tier::Public),
        (Verb::Post, "/api/skills/{name}/adopt", Tier::Human),
        (Verb::Post, "/api/skills/{name}/publish", Tier::Human),
    ];
    let heads: Vec<_> =
        want.iter().filter(|(v, _, t)| *v == Verb::Get && *t == Tier::Public).map(|(_, p, t)| (Verb::Head, *p, *t)).collect();
    want.extend(heads);
    want.sort_by_key(|(v, p, _)| (*p, format!("{v:?}")));
    assert_eq!(rows, want);
}

#[tokio::test]
async fn a_user_skill_goes_through_create_read_replace_and_delete() {
    let r = rig().await;
    let (s, list) = r.call("GET", "/api/skills", "").await;
    assert_eq!((s, list), (StatusCode::OK, json!([])));
    let (s, body) = post(&r, "/api/skills", json!({ "name": "mine", "content": "hello" })).await;
    assert_eq!((s, body), (StatusCode::CREATED, json!({ "name": "mine" })));
    let (s, body) = r.call("GET", "/api/skills/mine", "").await;
    assert_eq!((s, body.to_string()), (StatusCode::OK, r#"{"name":"mine","content":"hello"}"#.to_owned()));
    let (_, list) = r.call("GET", "/api/skills", "").await;
    assert_eq!(list[0].to_string(), r#"{"name":"mine","description":"","bundled":false,"provenance":"human"}"#);
    let (s, body) = r.call("PUT", "/api/skills/mine", &json!({ "content": "" }).to_string()).await;
    assert_eq!((s, body), (StatusCode::OK, json!({ "ok": true })));
    assert_eq!(r.call("GET", "/api/skills/mine", "").await.1["content"], "", "an empty string is a string");
    let (s, body) = r.call("DELETE", "/api/skills/mine", "").await;
    assert_eq!((s, body), (StatusCode::OK, json!({ "ok": true })));
    assert_eq!(r.call("DELETE", "/api/skills/mine", "").await.0, StatusCode::OK, "deleting an absent skill answers ok");
    let (s, body) = r.call("GET", "/api/skills/mine", "").await;
    assert_eq!((s, error(&body)), (StatusCode::NOT_FOUND, "skill not found"));
}

#[tokio::test]
async fn a_create_with_no_content_gets_the_template_and_a_null_content_too_but_an_empty_one_is_kept() {
    let r = rig().await;
    post(&r, "/api/skills", json!({ "name": "a" })).await;
    post(&r, "/api/skills", json!({ "name": "b", "content": null })).await;
    post(&r, "/api/skills", json!({ "name": "c", "content": "" })).await;
    let template =
        |n: &str| format!("---\nname: {n}\ndescription: \n---\n\n# {n}\n\nDescribe when this skill triggers and the steps to follow.\n");
    assert_eq!(r.call("GET", "/api/skills/a", "").await.1["content"], template("a"));
    assert_eq!(r.call("GET", "/api/skills/b", "").await.1["content"], template("b"));
    assert_eq!(r.call("GET", "/api/skills/c", "").await.1["content"], "");
}

#[tokio::test]
async fn every_refusal_of_the_create_read_replace_and_delete_routes_has_the_reference_status_and_text() {
    let r = rig().await;
    post(&r, "/api/skills", json!({ "name": "taken", "content": "x" })).await;
    let bad_name = "invalid skill name (kebab-case: a-z, 0-9, -)";
    for body in [
        json!({}),
        json!({ "name": "" }),
        json!({ "name": "Bad" }),
        json!({ "name": 0 }),
        json!({ "name": false }),
        json!({ "name": null }),
        json!({ "name": {} }),
        json!({ "name": ["a", "b"] }),
        json!({ "name": 1.5 }),
        json!([]),
    ] {
        let (s, b) = post(&r, "/api/skills", body.clone()).await;
        assert_eq!((s, error(&b)), (StatusCode::BAD_REQUEST, bad_name), "{body}");
    }
    let (s, b) = post(&r, "/api/skills", json!({ "name": "taken" })).await;
    assert_eq!((s, error(&b)), (StatusCode::CONFLICT, "skill already exists"));
    for (path, body, want) in [
        ("/api/skills/taken", json!({}), "content required"),
        ("/api/skills/taken", json!({ "content": 5 }), "content required"),
        ("/api/skills/taken", json!({ "content": null }), "content required"),
        ("/api/skills/Bad", json!({ "content": "x" }), "invalid skill name"),
    ] {
        let (s, b) = r.call("PUT", path, &body.to_string()).await;
        assert_eq!((s, error(&b)), (StatusCode::BAD_REQUEST, want), "{path} {body}");
    }
    let (s, b) = r.call("DELETE", "/api/skills/Bad", "").await;
    assert_eq!((s, error(&b)), (StatusCode::BAD_REQUEST, "invalid skill name"));
    let (s, b) = r.call("GET", "/api/skills/..", "").await;
    assert_eq!(s, StatusCode::NOT_FOUND, "a read of an invalid name is 404, not 400: {b}");
}

#[tokio::test]
async fn a_name_or_content_that_is_not_a_string_fails_where_the_reference_throws() {
    let r = rig().await;
    // Bodies measured on the reference (judge/runs/2d868448/r8/slice.txt): Node's own ERR_INVALID_ARG_TYPE, key order included.
    let path = "The \"path\" argument must be of type string. Received ";
    for (body, received) in [
        (json!({ "name": 5 }), "type number (5)"),
        (json!({ "name": 1152921504606846976u64 }), "type number (1152921504606847000)"),
        (json!({ "name": true }), "type boolean (true)"),
        (json!({ "name": ["a"] }), "an instance of Array"),
    ] {
        let (s, b) = post(&r, "/api/skills", body.clone()).await;
        assert_eq!(s, StatusCode::INTERNAL_SERVER_ERROR, "{body}");
        let want = json!({ "statusCode": 500, "code": "ERR_INVALID_ARG_TYPE", "error": "Internal Server Error", "message": format!("{path}{received}") });
        assert_eq!(b.to_string(), want.to_string(), "{body}");
    }
    assert!(r.call("GET", "/api/skills", "").await.1.as_array().unwrap().is_empty(), "nothing was created");
    let data = "The \"data\" argument must be of type string or an instance of Buffer, TypedArray, or DataView. Received ";
    for (content, received) in [(json!(5), "type number (5)"), (json!({}), "an instance of Object"), (json!(false), "type boolean (false)")]
    {
        let (s, b) = post(&r, "/api/skills", json!({ "name": "numeric-content", "content": content })).await;
        assert_eq!(s, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(b["message"], json!(format!("{data}{received}")));
        assert_eq!(b["code"], json!("ERR_INVALID_ARG_TYPE"));
    }
    assert!(
        r.call("GET", "/api/skills", "").await.1.as_array().unwrap().is_empty(),
        "the hollow directory the reference leaves is not a skill"
    );
}

/// `1e400` is `Infinity` to the reference: truthy and `String(...)`-ed as `Infinity` (not a valid name), and as `content` a non-string that
/// `writeFileSync` refuses, with `Infinity` in its message, where a `null` would have written the default template.
#[tokio::test]
async fn a_number_too_large_for_a_double_is_infinity_as_a_skill_name_and_as_content() {
    let r = rig().await;
    for literal in ["1e400", "-1e400"] {
        let (s, b) = r.call("POST", "/api/skills", &format!(r#"{{"name":{literal}}}"#)).await;
        assert_eq!((s, error(&b)), (StatusCode::BAD_REQUEST, "invalid skill name (kebab-case: a-z, 0-9, -)"), "name {literal}");
    }
    let data = "The \"data\" argument must be of type string or an instance of Buffer, TypedArray, or DataView. Received ";
    for (literal, text) in [("1e400", "Infinity"), ("-1e400", "-Infinity")] {
        let (s, b) = r.call("POST", "/api/skills", &format!(r#"{{"name":"big-content","content":{literal}}}"#)).await;
        assert_eq!(s, StatusCode::INTERNAL_SERVER_ERROR, "content {literal}");
        assert_eq!(b["message"], json!(format!("{data}type number ({text})")), "content {literal}");
    }
    let (s, b) = r.call("PUT", "/api/skills/big-content", r#"{"content":1e400}"#).await;
    assert_eq!((s, error(&b)), (StatusCode::BAD_REQUEST, "content required"));
    assert!(r.call("GET", "/api/skills", "").await.1.as_array().unwrap().is_empty(), "nothing was created");
}

#[tokio::test]
async fn a_write_that_would_follow_a_link_out_of_the_store_is_refused_not_followed() {
    let r = rig().await;
    let outside = r.state.skills.store.home().parent().unwrap().join("outside-skill");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("SKILL.md"), "outside").unwrap();
    std::fs::create_dir_all(r.state.skills.store.skills_dir()).unwrap();
    let link = r.state.skills.store.skills_dir().join("linked");
    assert!(link_dir(&outside, &link), "no directory link on this platform");
    let (s, _) = r.call("PUT", "/api/skills/linked", &json!({ "content": "pwned" }).to_string()).await;
    assert_eq!(s, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(std::fs::read_to_string(outside.join("SKILL.md")).unwrap(), "outside");
    let (s, _) = r.call("DELETE", "/api/skills/linked", "").await;
    assert_eq!(s, StatusCode::OK);
    assert!(outside.join("SKILL.md").exists(), "the delete went through the link");
    let _ = std::fs::remove_file(&link).or_else(|_| std::fs::remove_dir(&link));
    let _ = std::fs::remove_dir_all(&outside);
}

/// Eight PUTs at a time, six rounds, each name its own skill: without the store-wide lock they share the one `skill-provenance.json.tmp`
/// and read-modify-write the same map, so a stamp is lost.
#[tokio::test]
async fn concurrent_puts_of_many_skills_each_end_stamped_human() {
    let r = rig().await;
    let put = |name: String| {
        let r = &r;
        async move { r.call("PUT", &format!("/api/skills/{name}"), &json!({ "content": md(&name, "x") }).to_string()).await }
    };
    let mut names = Vec::new();
    for round in 0..6 {
        let n: Vec<String> = (0..8).map(|i| format!("c{round}-{i}")).collect();
        let answers = tokio::join!(
            put(n[0].clone()),
            put(n[1].clone()),
            put(n[2].clone()),
            put(n[3].clone()),
            put(n[4].clone()),
            put(n[5].clone()),
            put(n[6].clone()),
            put(n[7].clone())
        );
        for (s, b) in [answers.0, answers.1, answers.2, answers.3, answers.4, answers.5, answers.6, answers.7] {
            assert_eq!((s, b), (StatusCode::OK, json!({ "ok": true })));
        }
        names.extend(n);
    }
    let (_, list) = r.call("GET", "/api/skills", "").await;
    let rows = list.as_array().unwrap();
    assert_eq!(rows.len(), names.len());
    for name in &names {
        let row = rows.iter().find(|row| row["name"] == json!(name)).unwrap();
        assert_eq!(row["provenance"], json!("human"), "{name} lost its stamp");
    }
}

/// Deterministic exclusion through the route: a thread parked on a channel holds the store lock, a PUT is issued meanwhile and must not
/// finish, then the holder is released and the PUT must.
#[tokio::test]
async fn a_put_waits_while_the_store_lock_is_held_and_completes_once_it_is_released() {
    use std::sync::mpsc::channel;
    use std::time::Duration;
    let r = rig().await;
    let lock = r.state.skills.store.lock();
    let (held_tx, held_rx) = channel();
    let (release_tx, release_rx) = channel::<()>();
    let holder = std::thread::spawn(move || {
        lock.run(|| {
            held_tx.send(()).unwrap();
            release_rx.recv().unwrap();
        });
    });
    held_rx.recv().unwrap();
    let body = json!({ "content": md("waits", "x") }).to_string();
    let put = r.call("PUT", "/api/skills/waits", &body);
    tokio::pin!(put);
    assert!(tokio::time::timeout(Duration::from_millis(300), &mut put).await.is_err(), "the PUT finished while the lock was held");
    assert!(!r.state.skills.store.skills_dir().join("waits").exists(), "its write landed while the lock was held");
    release_tx.send(()).unwrap();
    assert_eq!(put.await, (StatusCode::OK, json!({ "ok": true })));
    holder.join().unwrap();
}

#[tokio::test]
async fn the_listed_and_read_skill_carry_the_permission_field_only_when_there_is_a_hazard() {
    let r = rig().await;
    post(&r, "/api/skills", json!({ "name": "risky", "content": "---\nname: risky\nallowed-tools: Bash\n---\nrun !`ls`\n" })).await;
    post(&r, "/api/skills", json!({ "name": "clean", "content": md("clean", "x") })).await;
    let (_, list) = r.call("GET", "/api/skills", "").await;
    assert_eq!(list[1]["permissionWidening"], json!(["allowed-tools", "shell-inline"]));
    assert!(list[0].get("permissionWidening").is_none());
    let (_, one) = r.call("GET", "/api/skills/risky", "").await;
    assert_eq!(one["permissionWidening"], json!(["allowed-tools", "shell-inline"]));
    assert!(r.call("GET", "/api/skills/clean", "").await.1.get("permissionWidening").is_none());
}

#[tokio::test]
async fn the_update_diff_the_file_diff_and_the_merge_preview_read_what_shipped() {
    let r = behind().await;
    let (s, d) = r.call("GET", "/api/skills/w/update-diff", "").await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(d["files"].as_array().unwrap().len(), 2);
    let (s, f) = r.call("GET", "/api/skills/w/file-diff?path=references%2Fr.md", "").await;
    assert_eq!((s, f["shipped"].as_str()), (StatusCode::OK, Some("ref v2")));
    let (s, m) = r.call("GET", "/api/skills/w/merge-preview", "").await;
    assert_eq!((s, m), (StatusCode::OK, json!({ "clean": true, "merged": md("w", "v2") })));
    for (path, want_status, want) in [
        ("/api/skills/Bad/update-diff", StatusCode::BAD_REQUEST, "invalid skill name"),
        ("/api/skills/nope/update-diff", StatusCode::NOT_FOUND, "no bundled version for this skill"),
        ("/api/skills/w/file-diff", StatusCode::BAD_REQUEST, "path required"),
        ("/api/skills/w/file-diff?path=", StatusCode::BAD_REQUEST, "path required"),
        ("/api/skills/w/file-diff?path=a&path=b", StatusCode::BAD_REQUEST, "path required"),
        ("/api/skills/Bad/file-diff?path=x", StatusCode::BAD_REQUEST, "invalid skill name"),
        ("/api/skills/w/file-diff?path=..%2Fx", StatusCode::NOT_FOUND, "not a tracked file of this skill"),
        ("/api/skills/w/file-diff?path=%2Fetc%2Fpasswd", StatusCode::NOT_FOUND, "not a tracked file of this skill"),
        ("/api/skills/Bad/merge-preview", StatusCode::BAD_REQUEST, "invalid skill name"),
        ("/api/skills/nope/merge-preview", StatusCode::CONFLICT, "no update available"),
    ] {
        let (s, b) = r.call("GET", path, "").await;
        assert_eq!((s, error(&b)), (want_status, want), "{path}");
    }
}

#[tokio::test]
async fn adopting_takes_the_clean_merge_a_given_text_or_refuses_a_conflict_and_a_second_adopt_a_409() {
    let r = behind().await;
    let (s, b) = post(&r, "/api/skills/w/adopt", json!({})).await;
    assert_eq!((s, b), (StatusCode::OK, json!({ "name": "w", "content": md("w", "v2") })));
    let (s, b) = post(&r, "/api/skills/w/adopt", json!({})).await;
    assert_eq!((s, error(&b)), (StatusCode::CONFLICT, "no update available"));
    assert_eq!(r.call("GET", "/api/skills", "").await.1[0]["updateAvailable"], json!(false));

    let r = behind().await;
    r.state.skills.store.write_skill("w", &md("w", "my edit of v1"), None).unwrap();
    let (s, m) = r.call("GET", "/api/skills/w/merge-preview", "").await;
    assert_eq!((s, m["clean"].clone(), m["conflicts"].as_array().map(Vec::len)), (StatusCode::OK, json!(false), Some(1)));
    let (s, b) = post(&r, "/api/skills/w/adopt", json!({ "content": "" })).await;
    assert_eq!((s, error(&b)), (StatusCode::CONFLICT, "merge has conflicts; resolve and resubmit content"));
    let (s, b) = post(&r, "/api/skills/w/adopt", json!({ "content": "resolved by hand" })).await;
    assert_eq!((s, b), (StatusCode::OK, json!({ "name": "w", "content": "resolved by hand" })));
    for (path, want_status, want) in [
        ("/api/skills/Bad/adopt", StatusCode::BAD_REQUEST, "invalid skill name"),
        ("/api/skills/nope/adopt", StatusCode::CONFLICT, "no update available"),
    ] {
        let (s, b) = post(&r, path, json!({})).await;
        assert_eq!((s, error(&b)), (want_status, want), "{path}");
    }
}

#[tokio::test]
async fn resolving_a_file_answers_each_refusal_with_its_status_and_a_stale_hash_with_the_current_one() {
    let r = behind().await;
    let file = r.state.skills.store.skills_dir().join("w").join("references").join("r.md");
    std::fs::write(&file, "my edit").unwrap();
    let path = "/api/skills/w/file-resolve";
    let hash = r.call("GET", "/api/skills/w/file-diff?path=references%2Fr.md", "").await.1["shippedHash"].as_str().unwrap().to_owned();
    for (body, want_status, want) in [
        (json!({}), StatusCode::BAD_REQUEST, "path required"),
        (json!({ "path": "references/r.md" }), StatusCode::BAD_REQUEST, "take must be \"mine\" or \"shipped\""),
        (json!({ "path": "references/r.md", "take": "both" }), StatusCode::BAD_REQUEST, "take must be \"mine\" or \"shipped\""),
        (
            json!({ "path": "references/r.md", "take": "mine" }),
            StatusCode::BAD_REQUEST,
            "shippedHash required (re-open the diff to get one)",
        ),
        (
            json!({ "path": "SKILL.md", "take": "mine", "shippedHash": hash }),
            StatusCode::BAD_REQUEST,
            "SKILL.md resolves through adopt / reset, not per-file resolve",
        ),
        (json!({ "path": "../x", "take": "mine", "shippedHash": hash }), StatusCode::BAD_REQUEST, "not a tracked file of this skill"),
    ] {
        let (s, b) = post(&r, path, body.clone()).await;
        assert_eq!((s, error(&b)), (want_status, want), "{body}");
    }
    let (s, b) = post(&r, path, json!({ "path": "references/r.md", "take": "shipped", "shippedHash": "deadbeefdeadbeef" })).await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(
        (error(&b), b["shippedHash"].as_str()),
        ("the shipped version of this file changed since you opened the diff — re-open it to see the current change", Some(hash.as_str()))
    );
    assert!(b.to_string().find("error").unwrap() < b.to_string().find("shippedHash").unwrap(), "error comes first");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "my edit");
    let (s, b) = post(&r, path, json!({ "path": "references/r.md", "take": "mine", "shippedHash": hash })).await;
    assert_eq!((s, b.to_string()), (StatusCode::OK, r#"{"ok":true,"path":"references/r.md","take":"mine"}"#.to_owned()));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "my edit", "keeping mine leaves the file as it was");
    let (s, b) = post(&r, path, json!({ "path": "references/r.md", "take": "shipped", "shippedHash": hash })).await;
    assert_eq!((s, b.to_string()), (StatusCode::OK, r#"{"ok":true,"path":"references/r.md","take":"shipped"}"#.to_owned()));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "ref v2");
    let (s, b) = post(&r, path, json!({ "path": "references/r.md", "take": "mine", "shippedHash": hash })).await;
    assert_eq!((s, error(&b)), (StatusCode::CONFLICT, "this file is already in sync — nothing to resolve"));
    let (s, b) = post(&r, "/api/skills/Bad/file-resolve", json!({})).await;
    assert_eq!((s, error(&b)), (StatusCode::BAD_REQUEST, "invalid skill name"));
    let (s, b) = post(&r, "/api/skills/nope/file-resolve", json!({ "path": "references/x.md", "take": "mine", "shippedHash": "h" })).await;
    assert_eq!((s, error(&b)), (StatusCode::BAD_REQUEST, "not a tracked file of this skill"));
}

#[tokio::test]
async fn a_reset_restores_the_shipped_skill_and_answers_the_skill_not_a_flag() {
    let r = behind().await;
    r.state.skills.store.write_skill("w", "my edit", None).unwrap();
    let (s, b) = post(&r, "/api/skills/w/reset", json!({})).await;
    assert_eq!((s, b), (StatusCode::OK, json!({ "name": "w", "content": md("w", "v2") })));
    for (path, want_status, want) in [
        ("/api/skills/Bad/reset", StatusCode::BAD_REQUEST, "invalid skill name"),
        ("/api/skills/nope/reset", StatusCode::NOT_FOUND, "no bundled version for this skill"),
    ] {
        let (s, b) = post(&r, path, json!({})).await;
        assert_eq!((s, error(&b)), (want_status, want), "{path}");
    }
}

#[tokio::test]
async fn publish_is_refused_outside_a_dev_build_and_writes_the_asset_inside_one() {
    let off = rig_with(|s| s.skills.dev = false).await;
    let shipped = md("w", "shipped");
    ship(&off, "w", &[("SKILL.md", shipped.as_str())]);
    off.state.skills.store.seed_global_skills().unwrap();
    let (s, b) = post(&off, "/api/skills/w/publish", json!({})).await;
    assert_eq!((s, error(&b)), (StatusCode::FORBIDDEN, "publish to repo is a dev/self-host-only feature"));
    let (s, b) = post(&off, "/api/skills/Bad/publish", json!({})).await;
    assert_eq!((s, error(&b)), (StatusCode::BAD_REQUEST, "invalid skill name"), "the name is checked before the edition");

    let on = behind().await;
    on.state.skills.store.write_skill("w", &md("w", "published edit"), None).unwrap();
    let (s, b) = post(&on, "/api/skills/w/publish", json!({})).await;
    assert_eq!((s, b), (StatusCode::OK, json!({ "ok": true })));
    assert_eq!(std::fs::read_to_string(on.state.skills.store.assets_dir().join("w").join("SKILL.md")).unwrap(), md("w", "published edit"));
    let (s, b) = post(&on, "/api/skills/nope/publish", json!({})).await;
    assert_eq!((s, error(&b)), (StatusCode::NOT_FOUND, "no bundled version for this skill"));
}

/// A home guard the test switches; its refusal names the home path, as the real one does.
struct SwitchHome(std::sync::atomic::AtomicBool);

const SECRET_HOME: &str = "/secret/home/loom";

impl loom_store::HomeAssert for SwitchHome {
    fn claim(&self) -> Option<loom_store::HomeClaim> {
        Some(Box::new(()))
    }

    fn assert(&self, _stage: &'static str) -> Result<(), loom_store::GuardRefused> {
        if self.0.load(std::sync::atomic::Ordering::SeqCst) {
            Err(loom_store::GuardRefused(format!("[run] REFUSING to write under LOOM_HOME {SECRET_HOME}").into()))
        } else {
            Ok(())
        }
    }

    fn assert_opened(&self, stage: &'static str, _opened: &loom_store::OpenedDb<'_>) -> Result<(), loom_store::GuardRefused> {
        self.assert(stage)
    }
}

#[tokio::test]
async fn a_skill_write_while_the_home_is_refused_writes_nothing_and_tells_the_client_nothing_of_the_home() {
    let home = std::sync::Arc::new(SwitchHome(std::sync::atomic::AtomicBool::new(true)));
    let guard = home.clone();
    let r = rig_with(move |state| {
        let store = state.skills.store.clone().guarded(guard);
        let worktrees = store.home().join("worktrees");
        state.skills = crate::SkillsContext::new(store, true, worktrees);
    })
    .await;
    let body = json!({ "content": md("n", "text") }).to_string();
    let (status, answer) = r.call("PUT", "/api/skills/n", &body).await;
    assert_eq!((status, error(&answer)), (StatusCode::INTERNAL_SERVER_ERROR, loom_skills::fs_guard::HOME_REFUSED_CLIENT_TEXT));
    assert!(
        !answer.to_string().contains(SECRET_HOME) && !answer.to_string().contains("REFUSING"),
        "the client was told where the home is: {answer}"
    );
    assert!(!r.state.skills.store.skills_dir().join("n").exists(), "a refused write created the skill");

    home.0.store(false, std::sync::atomic::Ordering::SeqCst);
    let (status, answer) = r.call("PUT", "/api/skills/n", &body).await;
    assert_eq!((status, answer), (StatusCode::OK, json!({ "ok": true })), "control: the same write with the home open was refused");
    assert!(r.state.skills.store.skills_dir().join("n").join("SKILL.md").exists());
}
