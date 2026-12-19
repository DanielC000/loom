use axum::http::StatusCode;
use serde_json::{json, Value};

use crate::fixture::{rig, Rig};

fn error(body: &Value) -> &str {
    body["error"].as_str().unwrap_or_else(|| panic!("no error in {body}"))
}

async fn post(r: &Rig, path: &str, body: Value) -> (StatusCode, Value) {
    r.call("POST", path, &body.to_string()).await
}

async fn put(r: &Rig, path: &str, body: Value) -> (StatusCode, Value) {
    r.call("PUT", path, &body.to_string()).await
}

async fn preset(r: &Rig, label: &str) -> Value {
    let (status, row) = post(r, "/api/preset-prompts", json!({ "label": label, "prompt": format!("do {label}") })).await;
    assert_eq!(status, StatusCode::CREATED, "{row}");
    row
}

async fn suggestion(r: &Rig, prompt: &str) -> Value {
    let (status, row) = post(r, "/api/preset-prompt-suggestions", json!({ "label": "l", "prompt": prompt })).await;
    assert_eq!(status, StatusCode::CREATED, "{row}");
    row
}

fn keys(row: &Value) -> Vec<&str> {
    row.as_object().unwrap().keys().map(String::as_str).collect()
}

#[tokio::test]
async fn a_preset_is_created_trimmed_at_the_end_of_the_list_edited_and_deleted() {
    let r = rig().await;
    assert_eq!(r.call("GET", "/api/preset-prompts", "").await, (StatusCode::OK, json!([])));
    let (status, first) = post(&r, "/api/preset-prompts", json!({ "label": "  Go  ", "prompt": "  keep my spaces  " })).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(keys(&first), ["id", "label", "prompt", "position", "createdAt", "updatedAt"]);
    assert_eq!((&first["label"], &first["prompt"], &first["position"]), (&json!("Go"), &json!("  keep my spaces  "), &json!(0)));
    let second = preset(&r, "two").await;
    assert_eq!(second["position"], 1, "an append takes the next position");
    let id = first["id"].as_str().unwrap();
    let (status, edited) = put(&r, &format!("/api/preset-prompts/{id}"), json!({ "label": " New ", "position": 5.5 })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!((&edited["label"], &edited["prompt"], &edited["position"]), (&json!("New"), &first["prompt"], &json!(5.5)));
    let (_, listed) = r.call("GET", "/api/preset-prompts", "").await;
    let order: Vec<&str> = listed.as_array().unwrap().iter().map(|p| p["label"].as_str().unwrap()).collect();
    assert_eq!(order, ["two", "New"], "the list is ordered by position");
    assert_eq!(r.call("DELETE", &format!("/api/preset-prompts/{id}"), "").await, (StatusCode::OK, json!({ "ok": true })));
    assert_eq!(r.call("GET", "/api/preset-prompts", "").await.1.as_array().unwrap().len(), 1);
    assert_eq!(
        r.call("DELETE", &format!("/api/preset-prompts/{id}"), "").await,
        (StatusCode::OK, json!({ "ok": true })),
        "no 404 on a delete"
    );
}

#[tokio::test]
async fn a_create_refuses_the_label_before_the_prompt_and_stores_nothing() {
    let r = rig().await;
    let refused = |body: Value| {
        let r = &r;
        async move {
            let (status, answer) = post(r, "/api/preset-prompts", body).await;
            (status, error(&answer).to_owned())
        }
    };
    let bad = StatusCode::BAD_REQUEST;
    assert_eq!(refused(json!({})).await, (bad, "label must be a string".into()), "both missing: the label comes first");
    assert_eq!(refused(json!({ "label": 3, "prompt": "p" })).await, (bad, "label must be a string".into()));
    assert_eq!(refused(json!({ "label": null, "prompt": "p" })).await, (bad, "label must be a string".into()));
    assert_eq!(refused(json!({ "label": " \t", "prompt": "p" })).await, (bad, "label must not be empty".into()));
    assert_eq!(refused(json!({ "label": "l".repeat(201), "prompt": "p" })).await, (bad, "label must be at most 200 characters".into()));
    assert_eq!(refused(json!({ "label": "l" })).await, (bad, "prompt must be a string".into()));
    assert_eq!(refused(json!({ "label": "l", "prompt": "   " })).await, (bad, "prompt must not be empty".into()));
    assert_eq!(
        refused(json!({ "label": "l", "prompt": "p".repeat(10_001) })).await,
        (bad, "prompt must be at most 10000 characters".into())
    );
    assert_eq!(refused(json!(["l", "p"])).await, (bad, "label must be a string".into()), "an array body has no members");
    assert_eq!(r.call("GET", "/api/preset-prompts", "").await.1, json!([]));
    let (status, _) = post(&r, "/api/preset-prompts", json!({ "label": "l".repeat(200), "prompt": "p".repeat(10_000) })).await;
    assert_eq!(status, StatusCode::CREATED, "the bounds are inclusive");
}

#[tokio::test]
async fn an_update_answers_404_before_it_checks_the_bodys_members_and_then_checks_label_prompt_position_in_order() {
    let r = rig().await;
    let (status, body) = put(&r, "/api/preset-prompts/ghost", json!({ "label": 3 })).await;
    assert_eq!((status, error(&body)), (StatusCode::NOT_FOUND, "preset prompt not found"), "the missing id wins over a bad label");
    let row = preset(&r, "one").await;
    let path = format!("/api/preset-prompts/{}", row["id"].as_str().unwrap());
    let all_bad = json!({ "label": "", "prompt": "", "position": "x" });
    assert_eq!(error(&put(&r, &path, all_bad).await.1), "label must not be empty");
    assert_eq!(error(&put(&r, &path, json!({ "label": null })).await.1), "label must be a string", "null is a value, not an absent field");
    assert_eq!(error(&put(&r, &path, json!({ "prompt": "", "position": "x" })).await.1), "prompt must not be empty");
    for position in [json!("1"), json!(null), json!(true), json!([1]), json!({})] {
        let (status, body) = put(&r, &path, json!({ "label": "kept?", "position": position })).await;
        assert_eq!((status, error(&body)), (StatusCode::BAD_REQUEST, "position must be a finite number"), "{position}");
    }
    for literal in ["1e999", "-1e999", "1e400"] {
        let (status, body) = r.call("PUT", &path, &format!(r#"{{"position":{literal}}}"#)).await;
        assert_eq!(
            (status, error(&body)),
            (StatusCode::BAD_REQUEST, "position must be a finite number"),
            "an Infinity the reference parses is refused as one: {literal}"
        );
    }
    let (_, unchanged) = r.call("GET", "/api/preset-prompts", "").await;
    assert_eq!(unchanged[0], row, "a refused update writes nothing, the valid label before the bad position included");
    let (status, _) = r.call("PUT", &path, r#"{"position":1.7976931348623157e308}"#).await;
    assert_eq!(status, StatusCode::OK, "the largest finite double is a finite position, not the stand-in for an overflow");
}

#[tokio::test]
async fn an_update_with_nothing_to_change_answers_the_row_untouched_and_an_unknown_field_is_ignored() {
    let r = rig().await;
    let row = preset(&r, "one").await;
    let path = format!("/api/preset-prompts/{}", row["id"].as_str().unwrap());
    assert_eq!(put(&r, &path, json!({})).await, (StatusCode::OK, row.clone()));
    assert_eq!(put(&r, &path, json!({ "color": "red" })).await, (StatusCode::OK, row.clone()));
    assert_eq!(r.call("PUT", &path, "").await, (StatusCode::OK, row.clone()), "no body at all is an empty patch");
    let (_, moved) = put(&r, &path, json!({ "position": -2 })).await;
    assert_eq!(moved["position"], -2);
    assert_eq!(moved["label"], row["label"]);
}

#[tokio::test]
async fn a_body_the_framework_refuses_never_reaches_a_preset_handler() {
    let r = rig().await;
    let row = preset(&r, "one").await;
    let id = row["id"].as_str().unwrap();
    r.refuses_a_bad_body("POST", "/api/preset-prompts").await;
    r.refuses_a_bad_body("PUT", &format!("/api/preset-prompts/{id}")).await;
    r.refuses_a_bad_body("DELETE", &format!("/api/preset-prompts/{id}")).await;
    r.refuses_a_bad_body("POST", "/api/preset-prompt-suggestions").await;
    r.refuses_a_bad_body("POST", "/api/preset-prompt-suggestions/x/adopt").await;
    r.refuses_a_bad_body("POST", "/api/preset-prompt-suggestions/x/dismiss").await;
    assert_eq!(r.call("GET", "/api/preset-prompts", "").await.1, json!([row]), "the delete with a bad body deleted nothing");
}

#[tokio::test]
async fn the_writes_need_the_loopback_secret_and_the_reads_do_not() {
    let r = rig().await;
    let send = |method: &'static str, path: &'static str| {
        let router = r.router.clone();
        async move { crate::fixture::send(&router, method, path, &[], "", Some(crate::fixture::LOOPBACK)).await.0 }
    };
    for (method, path) in [
        ("POST", "/api/preset-prompts"),
        ("PUT", "/api/preset-prompts/x"),
        ("DELETE", "/api/preset-prompts/x"),
        ("POST", "/api/preset-prompt-suggestions"),
        ("POST", "/api/preset-prompt-suggestions/x/adopt"),
        ("POST", "/api/preset-prompt-suggestions/x/dismiss"),
    ] {
        assert_eq!(send(method, path).await, StatusCode::UNAUTHORIZED, "{method} {path}");
    }
    for path in ["/api/preset-prompts", "/api/preset-prompt-suggestions"] {
        assert_eq!(send("GET", path).await, StatusCode::OK, "{path}");
    }
}

#[tokio::test]
async fn a_suggestion_is_stored_trimmed_and_a_repeat_of_any_known_text_answers_deduped_with_200() {
    let r = rig().await;
    let (status, fresh) = post(
        &r,
        "/api/preset-prompt-suggestions",
        json!({ "label": "  Ship it ", "prompt": "run the release", "rationale": "  you keep typing it  " }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(keys(&fresh), ["id", "label", "prompt", "rationale", "status", "position", "createdAt", "updatedAt"]);
    assert_eq!(
        (&fresh["label"], &fresh["rationale"], &fresh["status"]),
        (&json!("Ship it"), &json!("you keep typing it"), &json!("pending"))
    );
    let (_, none) = post(&r, "/api/preset-prompt-suggestions", json!({ "label": "l", "prompt": "second", "rationale": null })).await;
    assert_eq!(none["rationale"], Value::Null);
    let (_, blank) = post(&r, "/api/preset-prompt-suggestions", json!({ "label": "l", "prompt": "third", "rationale": "   " })).await;
    assert_eq!(blank["rationale"], "", "a blank rationale is stored trimmed, not as null");
    let (_, absent) = post(&r, "/api/preset-prompt-suggestions", json!({ "label": "l", "prompt": "fourth" })).await;
    assert_eq!(absent["rationale"], Value::Null);
    let repeat = post(&r, "/api/preset-prompt-suggestions", json!({ "label": "x", "prompt": "  run the release  " })).await;
    assert_eq!(repeat, (StatusCode::OK, json!({ "deduped": true, "reason": "this prompt has already been suggested" })));
    preset(&r, "mine").await;
    let by_preset = post(&r, "/api/preset-prompt-suggestions", json!({ "label": "x", "prompt": "do mine" })).await;
    assert_eq!(by_preset, (StatusCode::OK, json!({ "deduped": true, "reason": "a preset prompt with this text already exists" })));
    assert_eq!(r.call("GET", "/api/preset-prompt-suggestions", "").await.1.as_array().unwrap().len(), 4);
}

#[tokio::test]
async fn a_suggestion_is_refused_label_then_prompt_then_rationale() {
    let r = rig().await;
    let refused = |body: Value| {
        let r = &r;
        async move {
            let (status, answer) = post(r, "/api/preset-prompt-suggestions", body).await;
            (status, error(&answer).to_owned())
        }
    };
    let bad = StatusCode::BAD_REQUEST;
    assert_eq!(refused(json!({ "rationale": 1 })).await, (bad, "label must be a string".into()));
    assert_eq!(refused(json!({ "label": "l", "rationale": 1 })).await, (bad, "prompt must be a string".into()));
    assert_eq!(refused(json!({ "label": "l", "prompt": "p", "rationale": 1 })).await, (bad, "rationale must be a string".into()));
    assert_eq!(
        refused(json!({ "label": "l", "prompt": "p", "rationale": "r".repeat(2001) })).await,
        (bad, "rationale must be at most 2000 characters".into())
    );
    assert_eq!(r.call("GET", "/api/preset-prompt-suggestions", "").await.1, json!([]));
}

/// Row (c) of the overflowing-number table: `Infinity` is not a string, and not `null`, so the rationale is refused like any other number.
#[tokio::test]
async fn a_suggestion_rationale_of_an_overflowing_number_is_refused() {
    let r = rig().await;
    for literal in ["1e400", "-1e400"] {
        let (status, answer) =
            r.call("POST", "/api/preset-prompt-suggestions", &format!(r#"{{"label":"l","prompt":"p","rationale":{literal}}}"#)).await;
        assert_eq!((status, error(&answer)), (StatusCode::BAD_REQUEST, "rationale must be a string"), "{literal}");
    }
    assert_eq!(r.call("GET", "/api/preset-prompt-suggestions", "").await.1, json!([]));
}

#[tokio::test]
async fn adopting_makes_a_preset_and_a_second_adopt_or_a_dismiss_is_a_409_naming_the_status() {
    let r = rig().await;
    let one = suggestion(&r, "alpha").await;
    let id = one["id"].as_str().unwrap();
    let (status, made) = r.call("POST", &format!("/api/preset-prompt-suggestions/{id}/adopt"), "").await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    assert_eq!((&made["label"], &made["prompt"]), (&one["label"], &one["prompt"]));
    assert_eq!(r.call("GET", "/api/preset-prompts", "").await.1, json!([made]));
    assert_eq!(r.call("GET", "/api/preset-prompt-suggestions", "").await.1, json!([]), "the list holds pending suggestions only");
    for action in ["adopt", "dismiss"] {
        let (status, body) = r.call("POST", &format!("/api/preset-prompt-suggestions/{id}/{action}"), "").await;
        assert_eq!((status, error(&body)), (StatusCode::CONFLICT, format!("suggestion {id} is already adopted").as_str()), "{action}");
    }
    assert_eq!(r.call("GET", "/api/preset-prompts", "").await.1.as_array().unwrap().len(), 1, "the refused adopt made no second preset");
}

#[tokio::test]
async fn dismissing_marks_it_and_a_second_dismiss_or_an_adopt_is_a_409_naming_the_status() {
    let r = rig().await;
    let one = suggestion(&r, "beta").await;
    let id = one["id"].as_str().unwrap();
    assert_eq!(r.call("POST", &format!("/api/preset-prompt-suggestions/{id}/dismiss"), "").await, (StatusCode::OK, json!({ "ok": true })));
    for action in ["dismiss", "adopt"] {
        let (status, body) = r.call("POST", &format!("/api/preset-prompt-suggestions/{id}/{action}"), "").await;
        assert_eq!((status, error(&body)), (StatusCode::CONFLICT, format!("suggestion {id} is already dismissed").as_str()), "{action}");
    }
    assert_eq!(r.call("GET", "/api/preset-prompts", "").await.1, json!([]));
    let again = post(&r, "/api/preset-prompt-suggestions", json!({ "label": "l", "prompt": "beta" })).await;
    assert_eq!(again.1["deduped"], true, "a dismissed text is still deduped");
}

#[tokio::test]
async fn an_unknown_suggestion_is_a_404_and_a_status_outside_the_three_is_named_as_stored() {
    let r = rig().await;
    for action in ["adopt", "dismiss"] {
        let (status, body) = r.call("POST", &format!("/api/preset-prompt-suggestions/ghost/{action}"), "").await;
        assert_eq!((status, error(&body)), (StatusCode::NOT_FOUND, "preset prompt suggestion not found"), "{action}");
    }
    let one = suggestion(&r, "gamma").await;
    let id = one["id"].as_str().unwrap().to_owned();
    r.state
        .store
        .call({
            let id = id.clone();
            move |c| Ok(c.execute("UPDATE preset_prompt_suggestions SET status = 'weird' WHERE id = ?", [id])?)
        })
        .await
        .unwrap();
    let (status, body) = r.call("POST", &format!("/api/preset-prompt-suggestions/{id}/adopt"), "").await;
    assert_eq!((status, error(&body)), (StatusCode::CONFLICT, format!("suggestion {id} is already weird").as_str()));
}
