//! `project_configure`: the agent validator is the only gate, and what the reply says about secrets.

use super::*;

async fn project_with(f: &Fixture, id: &str, config: Value) {
    f.add_project(Project { config, ..project(id, false) }).await;
}

async fn stored(f: &Fixture, id: &str) -> Value {
    f.store.project_get(id.into()).await.unwrap().unwrap().config
}

#[tokio::test]
async fn a_patch_is_deep_merged_into_the_stored_override_and_the_reply_names_the_project() {
    let f = fixture().await;
    project_with(&f, "cfg", json!({"codescape": {"enabled": true}})).await;
    let reply = f.data("project_configure", json!({"projectId": "cfg", "config": {"obsidian": {"autoStart": true}}})).await;
    assert_eq!((reply["ok"].as_bool(), reply["projectId"].as_str()), (Some(true), Some("cfg")));
    assert_eq!(reply["config"], json!({"codescape": {"enabled": true}, "obsidian": {"autoStart": true}}));
    assert_eq!(stored(&f, "cfg").await, reply["config"]);
}

#[tokio::test]
async fn a_prefix_resolves_to_the_full_id_for_the_write_and_the_reply() {
    let f = fixture().await;
    let reply = f.data("project_configure", json!({"projectId": &f.alpha[..8], "config": {"codescape": {"enabled": true}}})).await;
    assert_eq!(reply["projectId"], f.alpha.as_str());
    assert_eq!(stored(&f, &f.alpha).await["codescape"], json!({"enabled": true}));
}

#[tokio::test]
async fn every_human_only_or_unknown_key_is_refused_with_the_valid_key_list_and_nothing_is_written() {
    let f = fixture().await;
    project_with(&f, "cfg", json!({})).await;
    for config in [
        json!({"orchestration": {"gateCommand": "rm -rf /"}}),
        json!({"orchestration": {"alertWebhook": {"url": "https://example.invalid/x"}}}),
        json!({"sessionEnv": {"A": "b"}}),
        json!({"obsidian": {"path": "/x"}}),
        json!({"python": {"interpreterPath": "/x"}}),
        json!({"harness": {"default": "codex"}}),
        json!({"notAKey": 1}),
        json!({"permission": {"mode": "bypassPermissions"}}),
    ] {
        let reply = f.data("project_configure", json!({"projectId": "cfg", "config": config.clone()})).await;
        assert!(reply["error"].as_str().unwrap_or_default().starts_with("invalid config: "), "{config}: {reply}");
        assert!(reply["validTopLevelKeys"].as_array().is_some_and(|keys| keys.iter().any(|k| k == "kanbanColumns")), "{config}: {reply}");
    }
    assert_eq!(stored(&f, "cfg").await, json!({}));
}

#[tokio::test]
async fn a_human_set_permission_mode_is_never_loosened_or_removed_by_a_patch() {
    let f = fixture().await;
    project_with(&f, "cfg", json!({"permission": {"mode": "bypassPermissions"}})).await;
    let refused = f.error_text("project_configure", json!({"projectId": "cfg", "config": {"permission": {"mode": "acceptEdits"}}})).await;
    assert_eq!(
        refused,
        "invalid config: permission.mode is \"bypassPermissions\" (human-set); agents may not change or remove it — use the REST config PATCH / Settings UI"
    );
    f.data("project_configure", json!({"projectId": "cfg", "config": {"codescape": {"enabled": true}}})).await;
    assert_eq!(stored(&f, "cfg").await["permission"], json!({"mode": "bypassPermissions"}), "an unrelated patch keeps it");
}

#[tokio::test]
async fn permission_deny_only_ever_grows_through_the_tool() {
    let f = fixture().await;
    project_with(&f, "cfg", json!({"permission": {"deny": ["Bash(rm:*)"]}})).await;
    f.data("project_configure", json!({"projectId": "cfg", "config": {"permission": {"deny": ["Read(.env)"]}}})).await;
    assert_eq!(stored(&f, "cfg").await["permission"]["deny"], json!(["Bash(rm:*)", "Read(.env)"]));
    f.data("project_configure", json!({"projectId": "cfg", "config": {"permission": {"deny": []}}})).await;
    assert_eq!(
        stored(&f, "cfg").await["permission"]["deny"],
        json!(["Bash(rm:*)", "Read(.env)"]),
        "a narrowing patch is silently retained"
    );
}

#[tokio::test]
async fn the_rotation_guard_lets_markers_grow_and_the_floor_rise_and_the_reply_shows_the_stored_result() {
    let f = fixture().await;
    project_with(
        &f,
        "cfg",
        json!({"orchestration": {"rotationMarkers": [{"token": "a", "note": "keep"}], "rotationLiveCommitmentsFloor": 5}}),
    )
    .await;
    let reply = f
        .data(
            "project_configure",
            json!({"projectId": "cfg", "config": {"orchestration": {
                "rotationMarkers": [{"token": "a", "note": "changed"}, {"token": "b"}], "rotationLiveCommitmentsFloor": 2
            }}}),
        )
        .await;
    let orch = &reply["config"]["orchestration"];
    assert_eq!(orch["rotationMarkers"], json!([{"token": "a", "note": "keep"}, {"token": "b"}]));
    assert_eq!(orch["rotationLiveCommitmentsFloor"], json!(5));
    assert_eq!(stored(&f, "cfg").await["orchestration"], *orch);
}

#[tokio::test]
async fn a_rotation_marker_the_validator_refuses_reaches_the_reply_and_writes_nothing() {
    let f = fixture().await;
    project_with(&f, "cfg", json!({"orchestration": {"rotationMarkers": [{"token": "a"}]}})).await;
    let reply =
        f.data("project_configure", json!({"projectId": "cfg", "config": {"orchestration": {"rotationMarkers": [{"token": "  "}]}}})).await;
    let error = reply["error"].as_str().unwrap_or_default();
    assert!(error.starts_with("invalid config: ") && error.contains("rotationMarkers"), "{reply}");
    assert!(reply["validTopLevelKeys"].as_array().is_some_and(|keys| !keys.is_empty()), "{reply}");
    assert_eq!(stored(&f, "cfg").await, json!({"orchestration": {"rotationMarkers": [{"token": "a"}]}}));
}

#[tokio::test]
async fn the_reply_never_echoes_a_session_env_value_and_masks_the_alert_webhook_url() {
    let f = fixture().await;
    let secrets = json!({
        "sessionEnv": {"API_TOKEN": "hunter2-hunter2", "EMPTY": "", "UNI": "é😀"},
        "orchestration": {"alertWebhook": {"url": "https://hooks.example.test/services/T000/B000/SECRETPATH"}},
    });
    project_with(&f, "cfg", secrets.clone()).await;
    let text = match f.call("project_configure", json!({"projectId": "cfg", "config": {"codescape": {"enabled": true}}})).await {
        Ok(ToolOutput::Text(t)) => t,
        other => panic!("{other:?}"),
    };
    for leaked in ["hunter2", "SECRETPATH", "T000"] {
        assert!(!text.contains(leaked), "the reply echoed {leaked}: {text}");
    }
    let reply: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(reply["config"]["sessionEnvKeys"], json!({"API_TOKEN": 15, "EMPTY": 0, "UNI": 3}));
    assert!(reply["config"].get("sessionEnv").is_none());
    assert_eq!(stored(&f, "cfg").await["sessionEnv"], secrets["sessionEnv"], "the stored secret is untouched");
    assert_eq!(stored(&f, "cfg").await["orchestration"]["alertWebhook"], secrets["orchestration"]["alertWebhook"]);
}

#[tokio::test]
async fn the_write_is_recorded_in_the_config_history_as_the_setup_session() {
    let f = fixture().await;
    project_with(&f, "cfg", json!({})).await;
    f.data("project_configure", json!({"projectId": "cfg", "config": {"codescape": {"enabled": true}}})).await;
    let history = f.store.project_config_history("cfg".into(), 10).await.unwrap();
    assert_eq!(history.iter().map(|h| h.actor.as_str()).collect::<Vec<_>>(), ["setup:s"]);
}

#[tokio::test]
async fn a_config_that_is_not_an_object_is_an_invalid_argument() {
    let f = fixture().await;
    project_with(&f, "cfg", json!({})).await;
    for config in [Value::Null, json!([]), json!("x")] {
        assert!(f.call("project_configure", json!({"projectId": "cfg", "config": config})).await.is_err());
    }
}
