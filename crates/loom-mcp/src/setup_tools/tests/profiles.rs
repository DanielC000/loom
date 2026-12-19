//! The profile writers' refusals, each in the reference's order, and what a landed write records.

use super::*;

const KEY_ERROR: &str = "vaultWrite may not be set via an agent MCP tool — it grants write access into a human-reviewed vault corpus (human-only, via the Profiles UI / REST)";

async fn insert_agent_with_grant(f: &Fixture, id: &str, profile: &str) {
    let mut a = agent(id, &f.alpha, Some(profile));
    a.connections = vec!["conn-1".into()];
    a.capabilities = vec![CapabilityGrant { slug: "slug".into(), connection_id: None }];
    f.store.agent_insert(a).await.unwrap();
}

async fn events_of(f: &Fixture, kind: &str) -> Vec<Value> {
    let all = f.store.events_since(0, 1000).await.unwrap();
    all.into_iter().filter(|e| e.event.kind == kind).filter_map(|e| e.event.detail).collect()
}

#[tokio::test]
async fn profile_create_checks_the_forbidden_keys_before_anything_else() {
    let f = fixture().await;
    let before = f.store.profiles_list().await.unwrap().len();
    let both = f.error_text("profile_create", json!({"profile": {"name": "X", "role": "platform", "vaultWrite": true}})).await;
    assert_eq!(both, KEY_ERROR, "a body tripping the key error AND the role error answers the key error");
    assert_eq!(f.store.profiles_list().await.unwrap().len(), before);
}

#[tokio::test]
async fn profile_create_refuses_an_invalid_profile_before_the_role_check() {
    let f = fixture().await;
    let refused = f.error_text("profile_create", json!({"profile": {"role": "platform"}})).await;
    assert!(refused.starts_with("invalid profile: "), "{refused}");
}

#[tokio::test]
async fn profile_create_and_profile_update_refuse_a_model_with_a_cmd_exe_operator_and_keep_the_stored_one() {
    let f = fixture().await;
    let before = f.store.profiles_list().await.unwrap().len();
    let created = f.error_text("profile_create", json!({"profile": {"name": "X", "model": "x&calc"}})).await;
    assert!(created.starts_with("invalid profile: model: model may only contain"), "{created}");
    assert_eq!(f.store.profiles_list().await.unwrap().len(), before);
    add_profile_with(&f, "rig-model", |p| {
        p.role = Some(SessionRole::Worker);
        p.model = Some("claude-opus-4-8[1m]".to_owned());
    })
    .await;
    let updated = f.error_text("profile_update", json!({"profileId": "rig-model", "patch": {"model": "x|calc"}})).await;
    assert!(updated.starts_with("invalid profile: model: model may only contain"), "{updated}");
    let kept = f.data("profile_update", json!({"profileId": "rig-model", "patch": {"description": "d"}})).await;
    assert_eq!(kept["model"], "claude-opus-4-8[1m]");
    let changed = f.data("profile_update", json!({"profileId": "rig-model", "patch": {"model": "opus"}})).await;
    assert_eq!(changed["model"], "opus");
}

#[tokio::test]
async fn a_stored_legacy_model_with_an_operator_blocks_an_unrelated_update_until_the_model_is_fixed() {
    let f = fixture().await;
    add_profile_with(&f, "rig-legacy", |p| {
        p.role = Some(SessionRole::Worker);
        p.model = Some("x&calc".to_owned());
    })
    .await;
    let blocked = f.error_text("profile_update", json!({"profileId": "rig-legacy", "patch": {"description": "d"}})).await;
    assert!(blocked.starts_with("invalid profile: model: model may only contain"), "{blocked}");
    let fixed = f.data("profile_update", json!({"profileId": "rig-legacy", "patch": {"model": "opus"}})).await;
    assert_eq!(fixed["model"], "opus");
}

#[tokio::test]
async fn profile_update_checks_the_current_role_before_the_patch_and_the_keys_before_validation() {
    let f = fixture().await;
    f.add_profile("rig-locked", Some("platform")).await;
    let locked = f.error_text("profile_update", json!({"profileId": "rig-locked", "patch": {"vaultWrite": true, "bogus": 1}})).await;
    assert!(locked.starts_with("the setup surface cannot edit a profile — its role is \"platform\""), "{locked}");
    f.add_profile("rig-worker", Some("worker")).await;
    let keyed = f.error_text("profile_update", json!({"profileId": "rig-worker", "patch": {"vaultWrite": true, "bogus": 1}})).await;
    assert_eq!(keyed, KEY_ERROR, "the forbidden key is named before the unknown key");
    let invalid = f.error_text("profile_update", json!({"profileId": "rig-worker", "patch": {"bogus": 1}})).await;
    assert!(invalid.starts_with("invalid profile: "), "{invalid}");
}

#[tokio::test]
async fn profile_update_drops_the_id_from_the_patch_and_never_touches_a_human_only_field() {
    let f = fixture().await;
    add_profile_with(&f, "rig-vault", |p| {
        p.role = Some(SessionRole::Worker);
        p.vault_write = true;
    })
    .await;
    let kept = f.data("profile_update", json!({"profileId": "rig-vault", "patch": {"id": "other", "name": "Renamed"}})).await;
    assert_eq!(
        (kept["id"].as_str(), kept["name"].as_str(), kept["vaultWrite"].as_bool()),
        (Some("rig-vault"), Some("Renamed"), Some(true))
    );
}

#[tokio::test]
async fn a_role_change_is_refused_while_the_stored_profile_carries_a_human_set_capability() {
    let f = fixture().await;
    add_profile_with(&f, "rig-browser", |p| {
        p.role = Some(SessionRole::Worker);
        p.browser_testing = true;
    })
    .await;
    let refused = f.error_text("profile_update", json!({"profileId": "rig-browser", "patch": {"role": "manager"}})).await;
    assert!(refused.starts_with("cannot change role: this profile carries human-set browserTesting"), "{refused}");
    assert_eq!(f.store.profile_get("rig-browser".into()).await.unwrap().and_then(|p| p.role), Some(SessionRole::Worker));
}

#[tokio::test]
async fn a_role_change_or_a_relaxed_restriction_is_refused_while_a_bound_agent_carries_its_own_grant() {
    let f = fixture().await;
    f.add_profile("rig-worker", Some("worker")).await;
    insert_agent_with_grant(&f, "granted", "rig-worker").await;
    let role = f.error_text("profile_update", json!({"profileId": "rig-worker", "patch": {"role": "manager"}})).await;
    assert!(
        role.starts_with(
            "cannot change role: at least one agent bound to this profile carries its own human-set connections/capabilities grant"
        ),
        "{role}"
    );
    add_profile_with(&f, "rig-restricted", |p| p.restricted_tools = true).await;
    insert_agent_with_grant(&f, "granted-2", "rig-restricted").await;
    let relax = f.error_text("profile_update", json!({"profileId": "rig-restricted", "patch": {"restrictedTools": false}})).await;
    assert!(relax.starts_with("cannot remove the tool restriction: at least one agent bound to this profile carries"), "{relax}");
    assert!(f.store.profile_get("rig-restricted".into()).await.unwrap().unwrap().restricted_tools, "nothing was written");
}

#[tokio::test]
async fn a_locked_resulting_role_is_refused_and_a_skills_subset_on_one_names_the_skills_rule_first() {
    let f = fixture().await;
    f.add_profile("rig-worker", Some("worker")).await;
    let subset = f.error_text("profile_update", json!({"profileId": "rig-worker", "patch": {"role": "platform", "skills": ["a"]}})).await;
    assert!(
        subset.starts_with("skills may not be set to a non-empty subset via an agent MCP tool on a profile whose role is \"platform\""),
        "{subset}"
    );
    add_profile_with(&f, "rig-skilled", |p| {
        p.role = Some(SessionRole::Worker);
        p.skills = Some(vec!["kept".into()]);
    })
    .await;
    let carried = f.error_text("profile_update", json!({"profileId": "rig-skilled", "patch": {"role": "platform"}})).await;
    assert!(
        carried.starts_with("cannot change role to \"platform\": the resulting profile would carry a non-empty skills subset"),
        "{carried}"
    );
    let elevated = f.error_text("profile_update", json!({"profileId": "rig-worker", "patch": {"role": "platform"}})).await;
    assert!(elevated.starts_with("the setup surface cannot create or edit a profile with role \"platform\""), "{elevated}");
    assert_eq!(f.store.profile_get("rig-worker".into()).await.unwrap().and_then(|p| p.role), Some(SessionRole::Worker));
}

#[tokio::test]
async fn flipping_a_profile_to_manager_is_refused_while_an_agent_of_it_lives_where_no_manager_can_start() {
    let f = fixture().await;
    f.add_project(project("reserved-home", true)).await;
    let mut at_home = project("at-home", false);
    at_home.repo_path = "/loom-home".into();
    f.add_project(at_home).await;
    for (home, agent_id) in [("reserved-home", "in-reserved"), ("at-home", "in-home")] {
        let rig = format!("rig-{agent_id}");
        f.add_profile(&rig, Some("worker")).await;
        f.add_agent(agent_id, home, Some(&rig)).await;
        let refused = f.error_text("profile_update", json!({"profileId": rig, "patch": {"role": "manager"}})).await;
        assert!(
            refused.starts_with(&format!("cannot set role to \"manager\": this profile is bound to agent \"agent {agent_id}\" ({agent_id}) in reserved/system project \"project {home}\" ({home})")),
            "{home}: {refused}"
        );
        assert_eq!(f.store.profile_get(rig).await.unwrap().and_then(|p| p.role), Some(SessionRole::Worker));
    }
    f.add_profile("rig-ordinary", Some("worker")).await;
    f.add_agent("ordinary", &f.alpha, Some("rig-ordinary")).await;
    assert_eq!(f.data("profile_update", json!({"profileId": "rig-ordinary", "patch": {"role": "manager"}})).await["role"], "manager");
}

#[tokio::test]
async fn a_manager_profile_already_bound_in_a_reserved_home_stays_editable_for_other_fields() {
    let f = fixture().await;
    f.add_project(project("reserved-home", true)).await;
    f.add_profile("rig-manager", Some("manager")).await;
    f.add_agent("in-reserved", "reserved-home", Some("rig-manager")).await;
    assert_eq!(f.data("profile_update", json!({"profileId": "rig-manager", "patch": {"name": "Still"}})).await["name"], "Still");
}

#[tokio::test]
async fn a_role_change_files_a_setup_reach_event_and_the_reply_lists_only_live_projects_with_the_true_count() {
    let f = fixture().await;
    f.add_project(project("gone", false)).await;
    f.add_profile("rig-worker", Some("worker")).await;
    f.add_agent("live-agent", &f.alpha, Some("rig-worker")).await;
    f.add_agent("gone-agent", "gone", Some("rig-worker")).await;
    f.store.project_archive("gone".into()).await.unwrap();
    let saved = f.data("profile_update", json!({"profileId": "rig-worker", "patch": {"role": "manager"}})).await;
    let reach = &saved["grantReach"];
    assert_eq!(reach["addedKeys"], json!(["role"]));
    assert_eq!(reach["agentCount"], 2, "the count is the true total");
    assert_eq!(reach["agents"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap()).collect::<Vec<_>>(), ["live-agent"]);
    let filed = events_of(&f, "profile_grant_reach").await;
    assert_eq!(filed.len(), 1);
    assert_eq!((filed[0]["source"].as_str(), filed[0]["profileId"].as_str()), (Some("setup"), Some("rig-worker")));
    assert_eq!(filed[0]["agentCount"], 2);
    let quiet = f.data("profile_update", json!({"profileId": "rig-worker", "patch": {"name": "Plain"}})).await;
    assert!(quiet.get("grantReach").is_none(), "a rename widens nothing");
    assert_eq!(events_of(&f, "profile_grant_reach").await.len(), 1);
}

#[tokio::test]
async fn profile_assign_refuses_a_rebind_that_would_widen_an_agent_carrying_its_own_grant() {
    let f = fixture().await;
    f.add_profile("rig-worker", Some("worker")).await;
    f.add_profile("rig-manager", Some("manager")).await;
    insert_agent_with_grant(&f, "granted", "rig-worker").await;
    let refused = f.error_text("profile_assign", json!({"agentId": "granted", "profileId": "rig-manager"})).await;
    assert_eq!(
        refused,
        "cannot rebind: this agent carries its own connections, capabilities grant, and this rebind would change its resolved role from \"worker\" to \"manager\" — ask the human to rebind this agent's profile in the Profiles/Agents UI"
    );
    assert_eq!(f.store.agent_get("granted".into()).await.unwrap().and_then(|a| a.profile_id).as_deref(), Some("rig-worker"));
    assert!(events_of(&f, "agent_profile_rebind").await.is_empty(), "a refused rebind files no event");
}

#[tokio::test]
async fn profile_assign_reports_a_widening_rebind_files_its_event_and_demotes_the_agents_human_schedules() {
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
    let answered = f.data("profile_assign", json!({"agentId": "plain", "profileId": "rig-manager"})).await;
    assert_eq!(answered["rebindReach"], json!({"addedKeys": ["role"], "roleChange": {"from": "worker", "to": "manager"}}));
    let filed = events_of(&f, "agent_profile_rebind").await;
    assert_eq!(filed.len(), 1);
    assert_eq!((filed[0]["source"].as_str(), filed[0]["agentId"].as_str()), (Some("setup"), Some("plain")));
    let owners: Vec<(String, String)> = f
        .store
        .call(|c| {
            let mut stmt = c.prepare("SELECT id, created_by FROM schedules ORDER BY id")?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await
        .unwrap();
    assert_eq!(owners, [("s-other".into(), "human".into()), ("s-own".into(), "agent".into())]);
}

#[tokio::test]
async fn profile_assign_of_a_missing_agent_names_it() {
    let f = fixture().await;
    f.add_profile("rig-manager", Some("manager")).await;
    assert_eq!(f.error_text("profile_assign", json!({"agentId": "ghost", "profileId": "rig-manager"})).await, "agent not found");
}

#[tokio::test]
async fn profile_update_is_one_database_job_so_no_agent_can_be_bound_between_its_checks_and_its_write() {
    use std::sync::atomic::AtomicUsize;
    use std::sync::Arc;

    let f = fixture().await;
    f.add_project(project("reserved-home", true)).await;
    f.add_profile("rig-worker", Some("worker")).await;
    f.add_agent("home-agent", "reserved-home", Some("rig-worker")).await;
    let jobs = Arc::new(AtomicUsize::new(0));
    let counter = jobs.clone();
    f.store.set_job_hook(move || {
        counter.fetch_add(1, Ordering::SeqCst);
    });
    let refused = f.error_text("profile_update", json!({"profileId": "rig-worker", "patch": {"role": "manager"}})).await;
    let refused_jobs = jobs.swap(0, Ordering::SeqCst);
    let widened = f.data("profile_update", json!({"profileId": "rig-worker", "patch": {"name": "Plain"}})).await;
    let written_jobs = jobs.load(Ordering::SeqCst);
    f.store.set_job_hook(|| {});
    assert!(refused.starts_with("cannot set role to \"manager\""), "{refused}");
    assert_eq!(widened["name"], "Plain");
    assert_eq!((refused_jobs, written_jobs), (1, 1), "a refusal and a write are each one job");
}

#[tokio::test]
async fn profile_create_answers_the_stored_row_under_the_id_it_minted() {
    let f = fixture().await;
    let created = f.data("profile_create", json!({"profile": {"name": "Fresh", "role": "worker"}})).await;
    let id = created["id"].as_str().unwrap();
    let stored = f.store.profile_get(id.into()).await.unwrap().unwrap();
    assert_eq!((stored.name.as_str(), stored.role), ("Fresh", Some(SessionRole::Worker)));
}

#[tokio::test]
async fn a_patch_that_would_make_a_profile_assistant_is_refused_by_the_validator_before_the_setup_role_rule() {
    let f = fixture().await;
    f.add_profile("rig-worker", Some("worker")).await;
    let refused = f.error_text("profile_update", json!({"profileId": "rig-worker", "patch": {"role": "assistant"}})).await;
    assert!(refused.starts_with("invalid profile: restrictedTools must be stated explicitly"), "{refused}");
}

#[tokio::test]
async fn only_agents_bound_to_the_edited_profile_count_against_a_role_change() {
    let f = fixture().await;
    f.add_profile("rig-worker", Some("worker")).await;
    f.add_profile("rig-other", Some("worker")).await;
    insert_agent_with_grant(&f, "granted", "rig-other").await;
    assert_eq!(f.data("profile_update", json!({"profileId": "rig-worker", "patch": {"role": "manager"}})).await["role"], "manager");
}
