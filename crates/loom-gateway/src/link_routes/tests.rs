use serde_json::{json, Value};

use super::*;
use crate::fixture::{rig, Rig, LOOPBACK};

const A: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
const B: &str = "1f8fad5b-d9cb-469f-a165-70867728950e";

async fn two() -> Rig {
    let r = rig().await;
    r.add_project(A, "a", "").await;
    r.add_project(B, "b", "").await;
    r
}

fn error(body: &Value) -> &str {
    body["error"].as_str().unwrap()
}

#[tokio::test]
async fn a_link_is_created_once_listed_and_deleted_whichever_side_asks() {
    let r = two().await;
    assert_eq!(r.call("GET", "/api/project-links", "").await, (StatusCode::OK, json!([])));
    let (status, made) = r.call("POST", "/api/project-links", &json!({ "projectA": B, "projectB": A }).to_string()).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    assert_eq!((&made["projectAId"], &made["projectBId"]), (&json!(A), &json!(B)), "the smaller id is stored first");
    assert!(made["id"].is_string() && made["createdAt"].is_string());
    let (_, listed) = r.call("GET", "/api/project-links", "").await;
    assert_eq!(listed, json!([made]));
    for (x, y) in [(A, B), (B, A)] {
        let (status, body) = r.call("POST", "/api/project-links", &json!({ "projectA": x, "projectB": y }).to_string()).await;
        assert_eq!((status, error(&body)), (StatusCode::BAD_REQUEST, "these projects are already linked"));
    }
    let id = made["id"].as_str().unwrap();
    assert_eq!(r.call("DELETE", &format!("/api/project-links/{id}"), "").await, (StatusCode::OK, json!({ "ok": true })));
    assert_eq!(r.call("GET", "/api/project-links", "").await.1, json!([]));
    assert_eq!(
        r.call("DELETE", &format!("/api/project-links/{id}"), "").await,
        (StatusCode::OK, json!({ "ok": true })),
        "a delete is idempotent"
    );
    assert_eq!(r.call("DELETE", "/api/project-links/never-existed", "").await.0, StatusCode::OK);
}

#[tokio::test]
async fn an_invalid_pair_is_a_400_with_the_reason_in_the_order_the_checks_run() {
    let r = two().await;
    let post = |body: Value| {
        let r = &r;
        async move {
            let (status, body) = r.call("POST", "/api/project-links", &body.to_string()).await;
            (status, body["error"].as_str().unwrap_or_default().to_owned())
        }
    };
    let bad = (StatusCode::BAD_REQUEST, "projectA and projectB must be strings".to_owned());
    for body in [
        json!({}),
        json!({ "projectA": A }),
        json!({ "projectA": A, "projectB": 5 }),
        json!({ "projectA": null, "projectB": B }),
        json!([A, B]),
        json!("x"),
    ] {
        assert_eq!(post(body.clone()).await, bad, "{body}");
    }
    assert_eq!(
        post(json!({ "projectA": "", "projectB": B })).await,
        (StatusCode::BAD_REQUEST, "projectAId and projectBId are required".into())
    );
    assert_eq!(post(json!({ "projectA": "", "projectB": "" })).await.1, "projectAId and projectBId are required");
    assert_eq!(post(json!({ "projectA": A, "projectB": A })).await, (StatusCode::BAD_REQUEST, "cannot link a project to itself".into()));
    assert_eq!(
        post(json!({ "projectA": "ghost", "projectB": "ghost" })).await.1,
        "cannot link a project to itself",
        "self comes before existence"
    );
    assert_eq!(post(json!({ "projectA": "ghost", "projectB": B })).await, (StatusCode::BAD_REQUEST, "project not found: ghost".into()));
    assert_eq!(post(json!({ "projectA": A, "projectB": "ghost2" })).await.1, "project not found: ghost2");
    assert_eq!(r.call("GET", "/api/project-links", "").await.1, json!([]), "no refusal stored a link");
}

#[tokio::test]
async fn an_empty_body_is_the_must_be_strings_refusal() {
    let r = two().await;
    let (status, body) = r.call("POST", "/api/project-links", "").await;
    assert_eq!((status, error(&body)), (StatusCode::BAD_REQUEST, "projectA and projectB must be strings"));
}

#[tokio::test]
async fn many_requests_for_one_pair_make_exactly_one_link_and_the_rest_are_the_already_linked_400() {
    let r = std::sync::Arc::new(two().await);
    let body = json!({ "projectA": A, "projectB": B }).to_string();
    let mut tasks = Vec::new();
    for _ in 0..8 {
        let (r, body) = (r.clone(), body.clone());
        tasks.push(tokio::spawn(async move { r.call("POST", "/api/project-links", &body).await }));
    }
    let mut answers = Vec::new();
    for t in tasks {
        answers.push(t.await.unwrap());
    }
    assert_eq!(answers.iter().filter(|(s, _)| *s == StatusCode::CREATED).count(), 1, "{answers:?}");
    for (status, body) in answers.iter().filter(|(s, _)| *s != StatusCode::CREATED) {
        assert_eq!((*status, error(body)), (StatusCode::BAD_REQUEST, "these projects are already linked"));
    }
    assert_eq!(r.call("GET", "/api/project-links", "").await.1.as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn the_writes_are_human_only_and_the_list_needs_no_secret_on_loopback() {
    let r = two().await;
    for (method, path, body) in
        [("POST", "/api/project-links", r#"{"projectA":"x","projectB":"y"}"#), ("DELETE", "/api/project-links/x", "")]
    {
        let headers: &[(&str, &str)] = &[("authorization", &r.bearer), ("content-type", "application/json")];
        let (status, _, _) = crate::fixture::send_full(&r.router, method, path, headers, body, Some("10.0.0.7:5000")).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path} from a remote peer");
        let (status, _, _) =
            crate::fixture::send_full(&r.router, method, path, &[("content-type", "application/json")], body, Some(LOOPBACK)).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {path} with no credential");
    }
    let (status, _, _) = crate::fixture::send_full(&r.router, "GET", "/api/project-links", &[], "", Some(LOOPBACK)).await;
    assert_eq!(status, StatusCode::OK, "the list is a Public read");
}

#[tokio::test]
async fn a_body_the_reference_refuses_is_refused_before_a_link_is_deleted() {
    let r = two().await;
    let (_, made) = r.call("POST", "/api/project-links", &json!({ "projectA": A, "projectB": B }).to_string()).await;
    let id = made["id"].as_str().unwrap();
    r.refuses_a_bad_body("DELETE", &format!("/api/project-links/{id}")).await;
    assert_eq!(r.call("GET", "/api/project-links", "").await.1, json!([made]), "the link is still there");
}
