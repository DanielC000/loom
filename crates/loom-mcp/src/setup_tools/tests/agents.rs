//! The agent writers' refusals, each in the reference's order, and what a landed write answers.

use super::*;

async fn prompt_of(f: &Fixture, id: &str) -> String {
    f.store.agent_get(id.into()).await.unwrap().unwrap().startup_prompt
}

#[tokio::test]
async fn agent_create_answers_the_reference_row_in_key_order_and_numbers_the_position() {
    let f = fixture().await;
    let before = f.store.agents_list(f.alpha.clone()).await.unwrap().len();
    let created = f.call("agent_create", json!({"projectId": f.alpha, "name": "  Scout ", "startupPrompt": "hi"})).await;
    let Ok(ToolOutput::Text(text)) = created else { panic!("{created:?}") };
    let row: Value = serde_json::from_str(&text).unwrap();
    let keys: Vec<&str> = row.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys, ["id", "projectId", "name", "startupPrompt", "position", "profileId", "endpoint", "ioSchema"]);
    assert_eq!(
        (row["name"].as_str(), row["startupPrompt"].as_str(), row["profileId"].clone(), row["endpoint"].as_bool()),
        (Some("Scout"), Some("hi"), Value::Null, Some(false))
    );
    assert_eq!(row["position"], before);
    let stored = f.store.agent_get(row["id"].as_str().unwrap().into()).await.unwrap().unwrap();
    assert!(stored.connections.is_empty() && stored.capabilities.is_empty(), "an agent minted here never carries a grant");
}

#[tokio::test]
async fn agent_create_refuses_an_empty_name_and_a_name_twin_and_writes_nothing() {
    let f = fixture().await;
    let before = f.store.agents_list(f.alpha.clone()).await.unwrap().len();
    assert_eq!(f.error_text("agent_create", json!({"projectId": f.alpha, "name": "   "})).await, "name must not be empty");
    f.data("agent_create", json!({"projectId": f.alpha, "name": "Twin"})).await;
    let twin = f.error_text("agent_create", json!({"projectId": f.alpha, "name": "twin"})).await;
    assert!(twin.contains("Twin"), "{twin}");
    assert_eq!(f.store.agents_list(f.alpha.clone()).await.unwrap().len(), before + 1);
}

#[tokio::test]
async fn agent_create_refuses_a_null_where_the_reference_schema_wants_a_string() {
    let f = fixture().await;
    for args in [
        json!({"projectId": f.alpha, "name": "N", "profileId": null}),
        json!({"projectId": f.alpha, "name": "N", "startupPrompt": null}),
        json!({"projectId": f.alpha, "name": null}),
    ] {
        assert!(f.call("agent_create", args.clone()).await.is_err(), "{args}");
    }
}

#[tokio::test]
async fn agent_update_refuses_what_the_agent_patch_validator_refuses_before_any_rebind_check() {
    let f = fixture().await;
    f.add_profile("rig-manager", Some("manager")).await;
    f.add_agent("one", &f.alpha, Some("rig-manager")).await;
    f.add_agent("two", &f.alpha, Some("rig-manager")).await;
    assert_eq!(f.error_text("agent_update", json!({"agentId": "one", "name": " "})).await, "name must not be empty");
    let twin = f.error_text("agent_update", json!({"agentId": "one", "name": "agent two"})).await;
    assert!(twin.contains("agent two"), "{twin}");
    assert_eq!(f.error_text("agent_update", json!({"agentId": "one", "profileId": "ghost"})).await, "profile not found");
}

#[tokio::test]
async fn agent_update_refuses_a_profile_that_is_locked_or_carries_a_human_only_field() {
    let f = fixture().await;
    f.add_profile("rig-manager", Some("manager")).await;
    f.add_profile("rig-platform", Some("platform")).await;
    add_profile_with(&f, "rig-vault", |p| p.vault_write = true).await;
    f.add_agent("one", &f.alpha, Some("rig-manager")).await;
    for (rig, needle) in [("rig-platform", "role \"platform\" is elevated/locked"), ("rig-vault", "it carries vaultWrite")] {
        let refused = f.error_text("agent_update", json!({"agentId": "one", "profileId": rig})).await;
        assert!(refused.contains(needle), "{rig}: {refused}");
    }
    assert_eq!(f.store.agent_get("one".into()).await.unwrap().and_then(|a| a.profile_id).as_deref(), Some("rig-manager"));
}

#[tokio::test]
async fn agent_update_refuses_a_rebind_that_would_widen_an_agent_carrying_its_own_grant_and_reports_the_reach_otherwise() {
    let f = fixture().await;
    f.add_profile("rig-worker", Some("worker")).await;
    f.add_profile("rig-manager", Some("manager")).await;
    let mut granted = agent("granted", &f.alpha, Some("rig-worker"));
    granted.connections = vec!["conn-1".into()];
    f.store.agent_insert(granted).await.unwrap();
    let refused = f.error_text("agent_update", json!({"agentId": "granted", "profileId": "rig-manager"})).await;
    assert!(
        refused.starts_with("cannot rebind: this agent carries its own connections grant, and this rebind would change its resolved role"),
        "{refused}"
    );
    let cleared = f.error_text("agent_update", json!({"agentId": "granted", "profileId": null})).await;
    assert!(cleared.starts_with("cannot rebind"), "clearing is a rebind too: {cleared}");
    f.add_agent("plain", &f.alpha, Some("rig-worker")).await;
    let moved = f.data("agent_update", json!({"agentId": "plain", "profileId": "rig-manager"})).await;
    assert_eq!(moved["rebindReach"]["addedKeys"], json!(["role"]));
}

#[tokio::test]
async fn agent_update_rebind_demotes_the_agents_human_schedules_and_no_bystanders() {
    let f = fixture().await;
    f.add_profile("rig-worker", Some("worker")).await;
    f.add_profile("rig-manager", Some("manager")).await;
    f.add_agent("plain", &f.alpha, Some("rig-worker")).await;
    f.add_agent("bystander", &f.alpha, Some("rig-worker")).await;
    f.store
        .call(|c| {
            for (id, agent, by) in [("s-own", "plain", "human"), ("s-other", "bystander", "human")] {
                c.execute(
                    "INSERT INTO schedules (id, agent_id, cron, next_fire_at, created_at, created_by) VALUES (?, ?, '* * * * *', 'n', 'c', ?)",
                    [id, agent, by],
                )?;
            }
            Ok(())
        })
        .await
        .unwrap();
    f.data("agent_update", json!({"agentId": "plain", "name": "Renamed"})).await;
    assert_eq!(
        schedule_owners(&f).await,
        [("s-other".into(), "human".into()), ("s-own".into(), "human".into())],
        "a plain edit is no rebind"
    );
    f.data("agent_update", json!({"agentId": "plain", "profileId": "rig-manager"})).await;
    assert_eq!(schedule_owners(&f).await, [("s-other".into(), "human".into()), ("s-own".into(), "agent".into())]);
}

async fn schedule_owners(f: &Fixture) -> Vec<(String, String)> {
    f.store
        .call(|c| {
            let mut stmt = c.prepare("SELECT id, created_by FROM schedules ORDER BY id")?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await
        .unwrap()
}

#[tokio::test]
async fn agent_update_edits_the_prompt_in_exactly_one_of_three_ways() {
    let f = fixture().await;
    f.add_agent("one", &f.alpha, None).await;
    assert_eq!(f.data("agent_update", json!({"agentId": "one", "appendToStartupPrompt": "more"})).await["startupPrompt"], "brief\n\nmore");
    assert_eq!(
        f.data("agent_update", json!({"agentId": "one", "replaceInStartupPrompt": {"old": "more", "new": "less"}})).await["startupPrompt"],
        "brief\n\nless"
    );
    assert_eq!(f.data("agent_update", json!({"agentId": "one", "startupPrompt": "whole"})).await["startupPrompt"], "whole");
    let two = f.error_text("agent_update", json!({"agentId": "one", "startupPrompt": "a", "appendToStartupPrompt": "b"})).await;
    assert_eq!(two, "agent_update: pass at most ONE of startupPrompt (full replace), appendToStartupPrompt (append), or replaceInStartupPrompt (mid-document edit)");
    let missing = f.error_text("agent_update", json!({"agentId": "one", "replaceInStartupPrompt": {"old": "nope", "new": "x"}})).await;
    assert!(missing.starts_with("agent_update: replaceInStartupPrompt.old was not found"), "{missing}");
    assert_eq!(prompt_of(&f, "one").await, "whole", "a refused edit writes nothing");
}

#[tokio::test]
async fn agent_update_never_writes_a_prompt_too_large_to_answer_inline() {
    let f = fixture().await;
    f.add_agent("one", &f.alpha, None).await;
    let huge = "x".repeat(crate::output::INLINE_BUDGET_UNITS + 1);
    assert!(f.is_unsupported("agent_update", json!({"agentId": "one", "startupPrompt": huge})).await);
    assert_eq!(prompt_of(&f, "one").await, "brief");
}

#[tokio::test]
async fn agent_update_takes_no_human_only_key_and_no_null_where_a_string_is_wanted() {
    let f = fixture().await;
    f.add_agent("one", &f.alpha, None).await;
    for args in [
        json!({"agentId": "one", "endpoint": true}),
        json!({"agentId": "one", "ioSchema": {}}),
        json!({"agentId": "one", "connections": ["c"]}),
        json!({"agentId": "one", "capabilities": []}),
        json!({"agentId": "one", "name": null}),
        json!({"agentId": "one", "startupPrompt": null}),
        json!({"agentId": "one", "appendToStartupPrompt": null}),
        json!({"agentId": "one", "replaceInStartupPrompt": null}),
        json!({"agentId": "one", "replaceInStartupPrompt": {"old": "a"}}),
    ] {
        assert!(f.call("agent_update", args.clone()).await.is_err(), "{args}");
    }
    let stored = f.store.agent_get("one".into()).await.unwrap().unwrap();
    assert!(!stored.endpoint && stored.connections.is_empty() && stored.capabilities.is_empty());
}

#[tokio::test]
async fn a_locked_agent_is_refused_before_its_prompt_edit_is_judged() {
    let f = fixture().await;
    f.add_profile("rig-assistant", Some("assistant")).await;
    f.add_agent("standing", &f.alpha, Some("rig-assistant")).await;
    let refused = f
        .error_text("agent_update", json!({"agentId": "standing", "replaceInStartupPrompt": {"old": "not in the prompt", "new": "x"}}))
        .await;
    assert!(refused.starts_with("the setup surface cannot "), "{refused}");
}

#[tokio::test]
async fn a_replace_with_an_empty_or_a_repeated_old_text_is_refused_and_writes_nothing() {
    let f = fixture().await;
    f.add_agent("one", &f.alpha, None).await;
    f.data("agent_update", json!({"agentId": "one", "startupPrompt": "ab ab"})).await;
    assert_eq!(
        f.error_text("agent_update", json!({"agentId": "one", "replaceInStartupPrompt": {"old": "", "new": "x"}})).await,
        "agent_update: replaceInStartupPrompt.old must not be empty"
    );
    let repeated = f.error_text("agent_update", json!({"agentId": "one", "replaceInStartupPrompt": {"old": "ab", "new": "x"}})).await;
    assert!(repeated.starts_with("agent_update: replaceInStartupPrompt.old is not unique"), "{repeated}");
    assert_eq!(prompt_of(&f, "one").await, "ab ab");
}

#[tokio::test]
async fn a_refused_call_answers_its_refusal_even_when_the_stored_prompt_is_too_large_to_inline() {
    let f = fixture().await;
    f.add_profile("rig-worker", Some("worker")).await;
    f.add_profile("rig-manager", Some("manager")).await;
    let mut big = agent("big", &f.alpha, Some("rig-worker"));
    big.startup_prompt = "x".repeat(crate::output::INLINE_BUDGET_UNITS + 1);
    big.connections = vec!["conn-1".into()];
    f.store.agent_insert(big).await.unwrap();
    let refused = f.error_text("agent_update", json!({"agentId": "big", "profileId": "rig-manager"})).await;
    assert!(refused.starts_with("cannot rebind: this agent carries its own connections grant"), "{refused}");
    let twin = f.error_text("agent_update", json!({"agentId": "big", "name": "  "})).await;
    assert_eq!(twin, "name must not be empty");
    assert!(
        f.is_unsupported("agent_update", json!({"agentId": "big", "name": "Renamed"})).await,
        "a valid edit of an over-budget prompt stays unsupported"
    );
    let assigned = f.data("profile_assign", json!({"agentId": "big", "profileId": "rig-worker"})).await;
    assert_eq!(assigned["profileId"], "rig-worker", "profile_assign still rebinds it");
}

#[tokio::test]
async fn agent_update_may_rename_an_agent_to_a_casing_of_its_own_name() {
    let f = fixture().await;
    f.add_agent("one", &f.alpha, None).await;
    assert_eq!(f.data("agent_update", json!({"agentId": "one", "name": "AGENT ONE"})).await["name"], "AGENT ONE");
}
