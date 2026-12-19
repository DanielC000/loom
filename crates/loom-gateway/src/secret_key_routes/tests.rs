use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use axum::http::StatusCode;
use loom_keys::MISSING_SINCE_META;
use serde_json::{json, Value};

use crate::fixture::{rig, Rig};
use crate::observe_secret_key_health;

const SECRET: &str = "PLAINTEXT-SECRET-5e19";
const PHRASE: &str = "start a fresh key";

fn key_file(r: &Rig) -> PathBuf {
    r.state.projects.dirs.home.join("secret.key")
}

async fn save_connection(r: &Rig, name: &str) {
    let body = json!({ "name": name, "host": "api.example.com", "authScheme": "bearer", "secret": SECRET });
    let (status, view) = r.call("POST", "/api/connections", &body.to_string()).await;
    assert_eq!(status, StatusCode::CREATED, "{view}");
}

async fn get_status(r: &Rig) -> Value {
    let (status, body) = r.call("GET", "/api/secret-key", "").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body
}

async fn fresh(r: &Rig, confirm: Value) -> (StatusCode, Value) {
    r.call("POST", "/api/secret-key/fresh", &json!({ "confirm": confirm }).to_string()).await
}

async fn onset(r: &Rig) -> Option<String> {
    r.state.store.meta_get(MISSING_SINCE_META.to_owned()).await.expect("meta read")
}

/// Counts the store jobs that run while `f` is awaited.
async fn jobs_during<F: std::future::Future>(r: &Rig, f: F) -> (usize, F::Output) {
    let count = Arc::new(AtomicUsize::new(0));
    let seen = count.clone();
    r.state.store.set_job_hook(move || {
        seen.fetch_add(1, Ordering::SeqCst);
    });
    let out = f.await;
    r.state.store.set_job_hook(|| {});
    (count.load(Ordering::SeqCst), out)
}

#[tokio::test]
async fn the_status_has_the_reference_keys_in_order_and_names_no_path() {
    let r = rig().await;
    let body = get_status(&r).await;
    let keys: Vec<&str> = body.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys, ["state", "reason", "file", "checkedAt", "freshKeyStartedAt", "missingSince", "rows", "canStartFresh"]);
    assert_eq!(
        (body["state"].as_str(), body["file"].as_str(), body["canStartFresh"].as_bool()),
        (Some("missing"), Some("<LOOM_HOME>/secret.key"), Some(false))
    );
    let (_, _, text) = r.call_full("GET", "/api/secret-key", &[], "").await;
    assert!(!text.contains(&*r.state.projects.dirs.home.to_string_lossy()), "{text}");
}

#[tokio::test]
async fn a_lost_key_over_a_saved_row_raises_once_clears_when_the_key_returns_and_flags_nothing_until_then() {
    let r = rig().await;
    save_connection(&r, "conn").await;
    let original = std::fs::read(key_file(&r)).unwrap();
    assert_eq!(get_status(&r).await["state"], "present");
    assert_eq!(onset(&r).await, None);
    std::fs::remove_file(key_file(&r)).unwrap();
    let first = get_status(&r).await;
    let stamped = onset(&r).await.expect("the read raised the episode");
    assert_eq!(
        (first["state"].as_str(), first["missingSince"].as_str(), first["canStartFresh"].as_bool()),
        (Some("missing"), Some(stamped.as_str()), Some(true))
    );
    let row = &first["rows"][0];
    assert_eq!(
        (row["kind"].as_str(), row["name"].as_str(), row["reenterable"].as_bool(), row["reenter"].as_bool()),
        (Some("connection"), Some("conn"), Some(true), Some(false))
    );
    assert_eq!(get_status(&r).await["missingSince"].as_str(), Some(stamped.as_str()), "a second read keeps the first onset");
    std::fs::write(key_file(&r), original).unwrap();
    let back = get_status(&r).await;
    assert_eq!(
        (back["state"].as_str(), back["missingSince"].clone(), back["rows"][0]["reenter"].as_bool()),
        (Some("present"), Value::Null, Some(false))
    );
    assert_eq!(onset(&r).await, None, "the file coming back cleared the episode");
}

#[tokio::test]
async fn a_fresh_key_keeps_the_row_flags_it_for_re_entry_and_is_refused_a_second_time() {
    let r = rig().await;
    save_connection(&r, "conn").await;
    let original = std::fs::read(key_file(&r)).unwrap();
    std::fs::remove_file(key_file(&r)).unwrap();
    let (status, body) = fresh(&r, json!("start a fresh key please")).await;
    assert_eq!(
        (status, body),
        (StatusCode::BAD_REQUEST, json!({ "error": "type \"start a fresh key\" to confirm", "code": "CONFIRM_MISMATCH" }))
    );
    assert!(!key_file(&r).exists(), "a mismatched phrase creates nothing");
    let (status, body) = fresh(&r, json!(PHRASE)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        (body["state"].as_str(), body["rows"][0]["reenter"].as_bool(), body["canStartFresh"].as_bool()),
        (Some("present"), Some(true), Some(false))
    );
    assert!(body["freshKeyStartedAt"].is_string());
    assert_ne!(std::fs::read(key_file(&r)).unwrap(), original, "a different key");
    let (_, listed) = r.call("GET", "/api/connections", "").await;
    assert_eq!(listed.as_array().map(Vec::len), Some(1), "the sealed row was kept");
    let (status, body) = fresh(&r, json!(PHRASE)).await;
    assert_eq!(
        (status, body),
        (StatusCode::CONFLICT, json!({ "error": "the secret key file is present; there is nothing to replace", "code": "KEY_PRESENT" }))
    );
}

#[tokio::test]
async fn a_fresh_key_with_nothing_sealed_or_an_unreadable_key_is_refused_and_touches_nothing() {
    let r = rig().await;
    let (status, body) = fresh(&r, json!(PHRASE)).await;
    assert_eq!(
        (status, body),
        (StatusCode::CONFLICT, json!({ "error": "no secrets are stored yet; the next save creates the key", "code": "NOTHING_SEALED" }))
    );
    assert!(!key_file(&r).exists());
    save_connection(&r, "conn").await;
    std::fs::write(key_file(&r), [1u8; 5]).unwrap();
    let (status, body) = fresh(&r, json!(PHRASE)).await;
    assert_eq!((status, body["code"].as_str()), (StatusCode::CONFLICT, Some("KEY_UNREADABLE")));
    assert!(!body["error"].as_str().unwrap().contains(&*r.state.projects.dirs.home.to_string_lossy()));
    assert_eq!(std::fs::read(key_file(&r)).unwrap(), vec![1u8; 5], "an unreadable key is never overwritten");
    for bad in [Value::Null, json!(5), json!(["start a fresh key"])] {
        assert_eq!(fresh(&r, bad).await.1["code"], "CONFIRM_MISMATCH");
    }
    let (status, body) = r.call("POST", "/api/secret-key/fresh", "").await;
    assert_eq!((status, body["code"].as_str()), (StatusCode::BAD_REQUEST, Some("CONFIRM_MISMATCH")), "no body reads as no confirmation");
}

#[tokio::test]
async fn every_observation_is_one_store_job_so_two_observers_cannot_both_raise() {
    let r = rig().await;
    save_connection(&r, "conn").await;
    std::fs::remove_file(key_file(&r)).unwrap();
    let (jobs, health) = jobs_during(&r, observe_secret_key_health(&r.state.store, &key_file(&r))).await;
    assert_eq!((jobs, health.expect("observed").transition), (1, Some(loom_keys::Transition::Raised)));
    let (jobs, _) = jobs_during(&r, get_status(&r)).await;
    assert_eq!(jobs, 1, "the status read is one job");
    let (jobs, (status, _)) = jobs_during(&r, fresh(&r, json!(PHRASE))).await;
    assert_eq!((jobs, status), (1, StatusCode::OK), "starting a fresh key is one job");
}

#[tokio::test]
async fn concurrent_observers_raise_one_episode_with_one_onset() {
    let r = rig().await;
    save_connection(&r, "conn").await;
    std::fs::remove_file(key_file(&r)).unwrap();
    let path = key_file(&r);
    let observers: Vec<_> = (0..8)
        .map(|_| {
            let (store, path) = (r.state.store.clone(), path.clone());
            tokio::spawn(async move { observe_secret_key_health(&store, &path).await })
        })
        .collect();
    let mut results = Vec::new();
    for observer in observers {
        results.push(observer.await.expect("observer task"));
    }
    let raised = results.iter().filter(|h| h.as_ref().is_ok_and(|h| h.transition == Some(loom_keys::Transition::Raised))).count();
    assert_eq!(raised, 1, "{results:?}");
    let onsets: std::collections::HashSet<_> =
        results.iter().filter_map(|h| h.as_ref().ok().and_then(|h| h.missing_since.clone())).collect();
    assert_eq!(onsets.len(), 1);
}
