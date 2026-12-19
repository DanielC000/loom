//! The bundled-profile routes: the customization state on a read, reset, update diff, merge preview and adopt.

use loom_contract::profile::bundled::bundled_profile_by_name;

use super::*;
use crate::remote_tier::{remote_tier, RemoteTier};

const NO_BUNDLED: &str = "no bundled version for this profile";

fn old(name: &str, role: &str, description: &str, icon: Option<&str>) -> String {
    json!({"name": name, "role": role, "description": description, "allowDelta": [], "skills": null, "model": null, "icon": icon})
        .to_string()
}

fn shipped(name: &str) -> &'static str {
    bundled_profile_by_name(name).expect("a bundled name").description
}

/// A stored copy of a bundled rig under a fresh id (its snapshot unset) and the id.
async fn rig_of(r: &Rig, name: &str, edit: impl FnOnce(&mut Profile)) -> String {
    let mut profile = bundled_profile_by_name(name).expect("a bundled name").into_profile(uniq("b"));
    edit(&mut profile);
    let id = profile.id.clone();
    r.state.store.profile_insert(profile).await.unwrap();
    id
}

async fn plant(r: &Rig, id: &str, snapshot: &str) {
    r.state.store.profile_set_base_snapshot(id.into(), Some(snapshot.into())).await.unwrap();
}

async fn snapshot(r: &Rig, id: &str) -> Option<String> {
    r.state.store.profile_base_snapshot(id.into()).await.unwrap()
}

async fn post_to(r: &Rig, id: &str, tail: &str, body: Value) -> (StatusCode, Value) {
    r.call("POST", &format!("/api/profiles/{id}/{tail}"), &body.to_string()).await
}

async fn read(r: &Rig, id: &str, tail: &str) -> (StatusCode, Value) {
    r.call("GET", &format!("/api/profiles/{id}/{tail}"), "").await
}

fn state_of(row: &Value) -> Value {
    json!([row["bundled"], row["customized"], row["updateAvailable"]])
}

#[tokio::test]
async fn a_read_carries_the_state_for_a_bundled_name_and_bundled_false_alone_for_any_other() {
    let r = rig().await;
    let pristine = rig_of(&r, "Dev", |_| {}).await;
    let behind = rig_of(&r, "Bugfix", |_| {}).await;
    plant(&r, &behind, &old("Bugfix", "worker", "OLD", None)).await;
    let edited = rig_of(&r, "QA Tester", |p| p.icon = Some("x".into())).await;
    let custom = id(&make(&r, json!({ "name": uniq("Mine") })).await);
    let state = |id: &str, rows: &Value| state_of(rows.as_array().unwrap().iter().find(|p| p["id"] == id).unwrap());
    let (status, list) = r.call("GET", "/api/profiles", "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(state(&pristine, &list), json!([true, false, false]));
    assert_eq!(state(&behind, &list), json!([true, true, true]));
    assert_eq!(state(&edited, &list), json!([true, true, false]));
    assert_eq!(state(&custom, &list), json!([false, null, null]));
    let single = get(&r, &pristine).await.1;
    assert_eq!(keys(&single)[keys(&single).len() - 3..], ["bundled", "customized", "updateAvailable"]);
    assert_eq!(keys(&get(&r, &custom).await.1).last(), Some(&"bundled"));
    assert!(get(&r, &custom).await.1.get("customized").is_none());
}

#[tokio::test]
async fn a_profile_created_through_rest_with_a_bundled_name_reads_as_bundled() {
    let r = rig().await;
    let created = make(&r, json!({ "name": "Dev", "role": "worker" })).await;
    assert!(created.get("bundled").is_none(), "a create answers no state");
    let read = get(&r, &id(&created)).await.1;
    assert_eq!(state_of(&read), json!([true, true, false]), "its fields differ from the shipped entry");
}

#[tokio::test]
async fn a_reset_answers_404_for_an_unknown_id_and_for_a_user_made_name_and_writes_nothing() {
    let r = rig().await;
    let custom = id(&make(&r, json!({ "name": uniq("Mine"), "description": "KEEP" })).await);
    for target in ["no-such-profile", custom.as_str()] {
        assert_eq!(post_to(&r, target, "reset", json!({})).await, (StatusCode::NOT_FOUND, json!({ "error": NO_BUNDLED })));
    }
    assert_eq!(get(&r, &custom).await.1["description"], "KEEP");
    assert_eq!(snapshot(&r, &custom).await, None);
}

#[tokio::test]
async fn a_reset_restores_every_shipped_field_advances_the_snapshot_and_answers_pristine() {
    let r = rig().await;
    let pid = rig_of(&r, "QA Tester", |p| {
        p.description = "EDITED".into();
        p.document_conversion = true;
        p.no_commit = true;
        p.vault_write = true;
        p.harness = Some("codex".into());
    })
    .await;
    plant(&r, &pid, &old("QA Tester", "worker", "OLD", Some("🧪"))).await;
    let (status, row) = post_to(&r, &pid, "reset", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{row}");
    assert_eq!(
        keys(&row),
        [
            "id",
            "name",
            "role",
            "description",
            "allowDelta",
            "skills",
            "model",
            "icon",
            "browserTesting",
            "documentConversion",
            "vaultWrite",
            "restrictedTools",
            "noCommit",
            "harness",
            "bundled",
            "customized",
            "updateAvailable"
        ]
    );
    assert_eq!(
        json!([row["description"], row["browserTesting"], row["documentConversion"], row["noCommit"], row["vaultWrite"], row["harness"]]),
        json!([shipped("QA Tester"), true, false, false, false, "claude"])
    );
    assert_eq!(state_of(&row), json!([true, false, false]));
    assert_eq!(snapshot(&r, &pid).await, Some(bundled_profile_by_name("QA Tester").unwrap().snapshot_json()));
    assert_eq!(state_of(&get(&r, &pid).await.1), json!([true, false, false]));
}

#[tokio::test]
async fn a_reset_that_re_adds_a_shipped_grant_reaches_the_bound_agents_and_files_the_event_as_a_reset() {
    let r = rig().await;
    let pid = rig_of(&r, "QA Tester", |p| p.browser_testing = false).await;
    let agent = bind_agent(&r, &pid, 0).await;
    let (_, row) = post_to(&r, &pid, "reset", json!({})).await;
    assert_eq!(row["grantReach"]["addedKeys"], json!(["browserTesting"]));
    assert_eq!(row["grantReach"]["agentCount"], 1);
    assert_eq!(row["grantReach"]["agents"][0]["id"], json!(agent));
    assert_eq!(keys(&row).last(), Some(&"grantReach"));
    let events = reach_events(&r, &pid).await;
    assert_eq!((events.len(), events[0]["source"].clone()), (1, json!("reset")));
}

#[tokio::test]
async fn a_reset_that_narrows_files_no_reach() {
    let r = rig().await;
    let pid = rig_of(&r, "Dev", |p| p.browser_testing = true).await;
    bind_agent(&r, &pid, 0).await;
    let (status, row) = post_to(&r, &pid, "reset", json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert!(row.get("grantReach").is_none() && reach_events(&r, &pid).await.is_empty());
}

#[tokio::test]
async fn the_update_diff_is_a_404_for_an_unbundled_profile_and_lists_exactly_the_base_to_shipped_changes() {
    let r = rig().await;
    let custom = id(&make(&r, json!({ "name": uniq("Mine") })).await);
    assert_eq!(read(&r, "ghost", "update-diff").await, (StatusCode::NOT_FOUND, json!({ "error": NO_BUNDLED })));
    assert_eq!(read(&r, &custom, "update-diff").await, (StatusCode::NOT_FOUND, json!({ "error": NO_BUNDLED })));
    let pid = rig_of(&r, "Dev", |p| p.description = "OLD".into()).await;
    assert_eq!(read(&r, &pid, "update-diff").await, (StatusCode::OK, json!({ "changed": [] })), "no snapshot reads as shipped");
    plant(&r, &pid, &old("Dev", "worker", "OLD", Some("OLD-ICON"))).await;
    let (status, diff) = read(&r, &pid, "update-diff").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        diff,
        json!({ "changed": [
            { "field": "description", "mine": "OLD", "base": "OLD", "shipped": shipped("Dev") },
            { "field": "icon", "mine": null, "base": "OLD-ICON", "shipped": null }
        ] })
    );
}

#[tokio::test]
async fn the_merge_preview_refuses_in_order_404_then_409_then_answers_clean_or_with_conflicts() {
    let r = rig().await;
    let custom = id(&make(&r, json!({ "name": uniq("Mine") })).await);
    assert_eq!(read(&r, "ghost", "merge-preview").await, (StatusCode::NOT_FOUND, json!({ "error": NO_BUNDLED })));
    assert_eq!(read(&r, &custom, "merge-preview").await.0, StatusCode::NOT_FOUND);
    let pid = rig_of(&r, "Dev", |_| {}).await;
    assert_eq!(read(&r, &pid, "merge-preview").await, (StatusCode::CONFLICT, json!({ "error": "no update available" })));
    plant(&r, &pid, &old("Dev", "worker", "OLD", None)).await;
    let (status, clean) = read(&r, &pid, "merge-preview").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(keys(&clean), ["clean", "merged", "conflicts"]);
    assert_eq!((&clean["clean"], &clean["conflicts"], &clean["merged"]["description"]), (&json!(true), &json!([]), &json!(shipped("Dev"))));
    assert_eq!(
        keys(&clean["merged"]),
        [
            "role",
            "description",
            "allowDelta",
            "skills",
            "model",
            "icon",
            "browserTesting",
            "documentConversion",
            "restrictedTools",
            "noCommit",
            "vaultWrite",
            "harness",
            "codexProvider"
        ]
    );
    let clash = rig_of(&r, "Bugfix", |p| p.description = "MINE".into()).await;
    plant(&r, &clash, &old("Bugfix", "worker", "OLD", None)).await;
    let (_, conflict) = read(&r, &clash, "merge-preview").await;
    assert_eq!(
        (&conflict["clean"], &conflict["merged"]["description"], &conflict["conflicts"]),
        (&json!(false), &json!("MINE"), &json!([{ "field": "description", "mine": "MINE", "base": "OLD", "shipped": shipped("Bugfix") }]))
    );
}

#[tokio::test]
async fn an_adopt_refuses_404_then_409_no_update_and_writes_nothing() {
    let r = rig().await;
    let custom = id(&make(&r, json!({ "name": uniq("Mine") })).await);
    assert_eq!(post_to(&r, "ghost", "adopt", json!({})).await, (StatusCode::NOT_FOUND, json!({ "error": NO_BUNDLED })));
    assert_eq!(post_to(&r, &custom, "adopt", json!({})).await.0, StatusCode::NOT_FOUND);
    let pid = rig_of(&r, "Dev", |_| {}).await;
    assert_eq!(post_to(&r, &pid, "adopt", json!({})).await, (StatusCode::CONFLICT, json!({ "error": "no update available" })));
    assert_eq!(snapshot(&r, &pid).await, None);
}

#[tokio::test]
async fn an_adopt_with_an_unresolved_conflict_names_the_field_and_writes_nothing() {
    let r = rig().await;
    let pid = rig_of(&r, "Dev", |p| p.description = "MINE".into()).await;
    plant(&r, &pid, &old("Dev", "worker", "OLD", None)).await;
    let refused = json!({ "error": "merge has conflicts; resolve and resubmit", "unresolved": ["description"] });
    for body in [
        json!({}),
        json!(null),
        json!({ "resolutions": {} }),
        json!({ "resolutions": { "description": "other" } }),
        json!({ "resolutions": "mine" }),
        json!({ "resolutions": ["mine"] }),
        json!("mine"),
    ] {
        assert_eq!(post_to(&r, &pid, "adopt", body.clone()).await, (StatusCode::CONFLICT, refused.clone()), "{body}");
    }
    assert_eq!(get(&r, &pid).await.1["description"], "MINE");
    assert_eq!(snapshot(&r, &pid).await, Some(old("Dev", "worker", "OLD", None)));
}

#[tokio::test]
async fn a_clean_adopt_answers_the_row_with_the_new_state_and_advances_the_snapshot() {
    let r = rig().await;
    let pid = rig_of(&r, "Dev", |p| {
        p.description = "OLD".into();
        p.icon = Some("🔧".into());
    })
    .await;
    plant(&r, &pid, &old("Dev", "worker", "OLD", None)).await;
    let (status, row) = post_to(&r, &pid, "adopt", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{row}");
    assert_eq!((&row["description"], &row["icon"]), (&json!(shipped("Dev")), &json!("🔧")));
    assert_eq!(state_of(&row), json!([true, true, false]));
    assert_eq!(keys(&row).last(), Some(&"updateAvailable"));
    assert_eq!(snapshot(&r, &pid).await, Some(bundled_profile_by_name("Dev").unwrap().snapshot_json()));
    assert_eq!(post_to(&r, &pid, "adopt", json!({})).await.0, StatusCode::CONFLICT, "a repeat has no update");
}

#[tokio::test]
async fn a_conflict_adopts_the_chosen_side() {
    for (pick, want) in [("mine", "MINE"), ("shipped", shipped("Dev"))] {
        let r = rig().await;
        let pid = rig_of(&r, "Dev", |p| p.description = "MINE".into()).await;
        plant(&r, &pid, &old("Dev", "worker", "OLD", None)).await;
        let (status, row) = post_to(&r, &pid, "adopt", json!({ "resolutions": { "description": pick } })).await;
        assert_eq!((status, &row["description"]), (StatusCode::OK, &json!(want)), "{pick}");
    }
}

#[tokio::test]
async fn an_adopt_that_widens_a_grant_files_the_event_as_an_adopt() {
    let r = rig().await;
    let pid = rig_of(&r, "QA Tester", |p| {
        p.browser_testing = false;
        p.description = "OLD".into();
    })
    .await;
    plant(&r, &pid, &old("QA Tester", "worker", "OLD", Some("🧪"))).await;
    bind_agent(&r, &pid, 0).await;
    let (status, row) = post_to(&r, &pid, "adopt", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{row}");
    assert_eq!(row["grantReach"]["addedKeys"], json!(["browserTesting"]));
    assert_eq!(reach_events(&r, &pid).await[0]["source"], "adopt");
}

#[tokio::test]
async fn a_snapshot_the_reference_throws_on_is_its_unhandled_500_and_a_primitive_one_reads_as_defaults() {
    let r = rig().await;
    let pid = rig_of(&r, "Dev", |_| {}).await;
    plant(&r, &pid, "null").await;
    let thrown =
        json!({ "statusCode": 500, "error": "Internal Server Error", "message": "Cannot read properties of null (reading 'role')" });
    assert_eq!(get(&r, &pid).await, (StatusCode::INTERNAL_SERVER_ERROR, thrown.clone()));
    assert_eq!(r.call("GET", "/api/profiles", "").await, (StatusCode::INTERNAL_SERVER_ERROR, thrown.clone()));
    assert_eq!(read(&r, &pid, "update-diff").await, (StatusCode::INTERNAL_SERVER_ERROR, thrown.clone()));
    assert_eq!(read(&r, &pid, "merge-preview").await, (StatusCode::INTERNAL_SERVER_ERROR, thrown.clone()));
    assert_eq!(post_to(&r, &pid, "adopt", json!({})).await, (StatusCode::INTERNAL_SERVER_ERROR, thrown));
    let (status, reset) = post_to(&r, &pid, "reset", json!({})).await;
    assert_eq!(
        (status, state_of(&reset)),
        (StatusCode::OK, json!([true, false, false])),
        "a reset never parses the snapshot it replaces: {reset}"
    );
    assert_eq!(snapshot(&r, &pid).await, Some(bundled_profile_by_name("Dev").unwrap().snapshot_json()));
    for text in ["\"x\"", "[]"] {
        plant(&r, &pid, text).await;
        assert_eq!(get(&r, &pid).await.0, StatusCode::OK, "{text}");
    }
}

#[tokio::test]
async fn a_malformed_body_is_refused_before_reset_or_adopt_look_at_the_profile() {
    let r = rig().await;
    let pid = rig_of(&r, "Dev", |p| p.description = "KEEP".into()).await;
    for tail in ["reset", "adopt"] {
        let (status, _) = r.call("POST", &format!("/api/profiles/{pid}/{tail}"), "{not json").await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{tail}");
    }
    assert_eq!(get(&r, &pid).await.1["description"], "KEEP");
}

#[test]
fn the_four_routes_are_not_on_the_remote_tier_one_list() {
    for (method, pattern) in [
        ("POST", "/api/profiles/{id}/reset"),
        ("GET", "/api/profiles/{id}/update-diff"),
        ("GET", "/api/profiles/{id}/merge-preview"),
        ("POST", "/api/profiles/{id}/adopt"),
    ] {
        assert_eq!(remote_tier(method, pattern), RemoteTier::Zero, "{method} {pattern}");
    }
    assert_eq!(remote_tier("GET", "/api/profiles/{id}"), RemoteTier::One);
}
