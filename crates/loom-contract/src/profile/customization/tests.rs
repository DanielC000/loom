use super::*;

fn fields(over: Value) -> Fields {
    let mut base = json!({});
    if let (Value::Object(target), Value::Object(extra)) = (&mut base, over) {
        target.extend(extra);
    }
    normalize_value(&base).expect("an object normalizes")
}

fn dev() -> Profile {
    bundled_profile_by_name("Dev").expect("Dev is bundled").into_profile("p".into())
}

fn resolutions(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

fn names(conflicts: &[FieldMerge]) -> Vec<&str> {
    conflicts.iter().map(|c| c.field.as_str()).collect()
}

#[test]
fn the_merge_set_is_the_thirteen_fields_without_the_name() {
    assert_eq!(MERGEABLE_PROFILE_FIELDS.len(), 13);
    assert!(MERGEABLE_PROFILE_FIELDS.contains(&"harness") && MERGEABLE_PROFILE_FIELDS.contains(&"codexProvider"));
    assert!(!MERGEABLE_PROFILE_FIELDS.contains(&"name") && !MERGEABLE_PROFILE_FIELDS.contains(&"id"));
    assert_eq!(normalize_value(&json!({})).unwrap().keys().map(String::as_str).collect::<Vec<_>>(), MERGEABLE_PROFILE_FIELDS);
}

#[test]
fn a_missing_or_null_member_takes_its_default_and_harness_defaults_to_claude() {
    let n = normalize_value(&json!({"role": null, "skills": null, "icon": "x"})).unwrap();
    assert_eq!(n["role"], Value::Null);
    assert_eq!(n["description"], json!(""));
    assert_eq!(n["allowDelta"], json!([]));
    assert_eq!(n["skills"], Value::Null);
    assert_eq!(n["icon"], json!("x"));
    assert_eq!(n["noCommit"], json!(false));
    assert_eq!(n["harness"], json!("claude"));
    assert_eq!(n["codexProvider"], Value::Null);
}

#[test]
fn only_a_null_snapshot_throws_and_a_primitive_or_array_reads_as_all_defaults() {
    let all_default = normalize_value(&json!({})).unwrap();
    for snapshot in [json!("x"), json!([]), json!(5), json!(true)] {
        assert_eq!(normalize_value(&snapshot).unwrap(), all_default, "{snapshot}");
    }
    assert_eq!(normalize_value(&Value::Null), Err(SnapshotFault("Cannot read properties of null (reading 'role')".into())));
}

#[test]
fn an_untouched_field_fast_forwards_to_shipped() {
    let m = merge_profile(&fields(json!({"model": "m1"})), &fields(json!({"model": "m1"})), &fields(json!({"model": "m2"})));
    assert!(m.clean && m.conflicts.is_empty());
    assert_eq!(m.merged["model"], json!("m2"));
}

#[test]
fn edits_that_do_not_collide_merge_clean_and_keep_the_users_side() {
    let base = fields(json!({"description": "B", "model": "m1"}));
    let mine = fields(json!({"description": "MINE", "model": "m1"}));
    let shipped = fields(json!({"description": "B", "model": "m2"}));
    let m = merge_profile(&base, &mine, &shipped);
    assert!(m.clean);
    assert_eq!((m.merged["description"].clone(), m.merged["model"].clone()), (json!("MINE"), json!("m2")));
}

#[test]
fn a_field_that_differs_all_three_ways_conflicts_and_stays_at_mine() {
    let m =
        merge_profile(&fields(json!({"description": "B"})), &fields(json!({"description": "MINE"})), &fields(json!({"description": "S"})));
    assert!(!m.clean);
    assert_eq!(m.conflicts, vec![FieldMerge { field: "description".into(), mine: json!("MINE"), base: json!("B"), shipped: json!("S") }]);
    assert_eq!(m.merged["description"], json!("MINE"));
}

#[test]
fn mine_equal_to_shipped_is_no_conflict_even_when_base_differs() {
    let m = merge_profile(&fields(json!({"icon": "a"})), &fields(json!({"icon": "z"})), &fields(json!({"icon": "z"})));
    assert!(m.clean);
    assert_eq!(m.merged["icon"], json!("z"));
}

#[test]
fn a_reordered_list_is_no_edit_and_null_skills_is_not_an_empty_list() {
    let m = merge_profile(
        &fields(json!({"allowDelta": ["a", "b"]})),
        &fields(json!({"allowDelta": ["b", "a"]})),
        &fields(json!({"allowDelta": ["a", "b", "c"]})),
    );
    assert!(m.clean);
    assert_eq!(m.merged["allowDelta"], json!(["a", "b", "c"]));
    let shipped_empty = merge_profile(&fields(json!({})), &fields(json!({})), &fields(json!({"skills": []})));
    assert_eq!(shipped_empty.merged["skills"], json!([]));
    let user_empty = merge_profile(&fields(json!({})), &fields(json!({"skills": []})), &fields(json!({})));
    assert_eq!(user_empty.merged["skills"], json!([]));
}

#[test]
fn a_provider_compares_as_an_object_whatever_its_key_order() {
    let a = json!({"id": "x", "baseUrl": "u", "connectionId": "c"});
    let b = json!({"connectionId": "c", "baseUrl": "u", "id": "x"});
    assert!(field_equal("codexProvider", &a, &b));
    assert!(!field_equal("codexProvider", &a, &Value::Null));
}

#[test]
fn harness_is_compared_and_the_name_is_not() {
    let base = fields(json!({"harness": "codex"}));
    let m = merge_profile(&base, &fields(json!({"harness": "codex"})), &fields(json!({})));
    assert_eq!(m.merged["harness"], json!("claude"));
    assert!(!m.merged.contains_key("name"));
    let mut renamed = dev();
    renamed.name = "Dev".into();
    assert!(versions(&renamed, None).unwrap().is_some());
    renamed.name = "Dev2".into();
    assert!(versions(&renamed, None).unwrap().is_none());
}

#[test]
fn a_user_made_name_has_no_versions_and_a_missing_or_empty_snapshot_reads_as_shipped() {
    let mut custom = dev();
    custom.name = "My Rig".into();
    assert!(versions(&custom, Some("{}")).unwrap().is_none());
    for snapshot in [None, Some("")] {
        let v = versions(&dev(), snapshot).unwrap().unwrap();
        assert_eq!(v.base, v.shipped);
        assert_eq!(v.state(), CustomizationState { customized: false, update_available: false });
    }
}

#[test]
fn the_state_matrix_reads_pristine_customized_update_and_both() {
    let shipped = bundled_profile_by_name("Dev").unwrap().snapshot_json();
    let old = json!({"name": "Dev", "role": "worker", "description": "OLD", "allowDelta": [], "skills": null, "model": null, "icon": null})
        .to_string();
    let edited = Profile { icon: Some("🔧".into()), ..dev() };
    let state = |mine: &Profile, snapshot: &str| versions(mine, Some(snapshot)).unwrap().unwrap().state();
    assert_eq!(state(&dev(), &shipped), CustomizationState { customized: false, update_available: false });
    assert_eq!(state(&edited, &shipped), CustomizationState { customized: true, update_available: false });
    let behind = Profile { description: "OLD".into(), ..dev() };
    assert_eq!(state(&behind, &old), CustomizationState { customized: false, update_available: true });
    let both = Profile { description: "OLD".into(), icon: Some("🔧".into()), ..dev() };
    assert_eq!(state(&both, &old), CustomizationState { customized: true, update_available: true });
}

#[test]
fn a_snapshot_that_throws_in_the_reference_is_a_fault_here() {
    assert_eq!(versions(&dev(), Some("null")).unwrap_err(), SnapshotFault("Cannot read properties of null (reading 'role')".into()));
    assert!(versions(&dev(), Some("{")).is_err());
    assert!(versions(&dev(), Some("\"x\"")).unwrap().is_some());
    assert!(versions(&dev(), Some("[]")).unwrap().is_some());
}

fn behind(description: &str) -> Versions {
    let old = json!({"name": "Dev", "role": "worker", "description": "OLD", "allowDelta": [], "skills": null, "model": null, "icon": null});
    let mine = Profile { description: description.into(), ..dev() };
    versions(&mine, Some(&old.to_string())).unwrap().unwrap()
}

#[test]
fn the_update_diff_lists_only_the_base_to_shipped_changes_in_field_order() {
    let v = behind("OLD");
    let diff = v.update_diff();
    assert_eq!(names(&diff), ["description"]);
    assert_eq!((&diff[0].mine, &diff[0].base), (&json!("OLD"), &json!("OLD")));
    assert_eq!(diff[0].shipped, json!(bundled_profile_by_name("Dev").unwrap().description));
    let pristine = versions(&dev(), None).unwrap().unwrap();
    assert!(pristine.update_diff().is_empty());
}

#[test]
fn adopting_with_no_update_is_refused() {
    assert_eq!(versions(&dev(), None).unwrap().unwrap().plan_adopt(&Map::new()), AdoptPlan::NoUpdate);
}

#[test]
fn a_clean_adopt_writes_every_field_and_keeps_the_users_edit() {
    let old = json!({"name": "Dev", "role": "worker", "description": "OLD", "allowDelta": [], "skills": null, "model": null, "icon": null});
    let mine = Profile { icon: Some("🔧".into()), description: "OLD".into(), ..dev() };
    let v = versions(&mine, Some(&old.to_string())).unwrap().unwrap();
    let AdoptPlan::Apply(patch) = v.plan_adopt(&Map::new()) else { panic!("a non-overlapping update adopts clean") };
    assert_eq!(patch["description"], json!(bundled_profile_by_name("Dev").unwrap().description));
    assert_eq!(patch["icon"], json!("🔧"));
    assert_eq!(patch.keys().map(String::as_str).collect::<Vec<_>>(), MERGEABLE_PROFILE_FIELDS);
}

#[test]
fn a_conflicting_adopt_names_each_unchosen_field_and_a_bad_choice_is_no_choice() {
    let v = behind("MINE");
    assert_eq!(v.plan_adopt(&Map::new()), AdoptPlan::Unresolved(vec!["description".into()]));
    for bad in [json!({"description": "other"}), json!({"description": 5}), json!({"description": null}), json!({"icon": "mine"})] {
        assert_eq!(v.plan_adopt(&resolutions(bad.clone())), AdoptPlan::Unresolved(vec!["description".into()]), "{bad}");
    }
}

#[test]
fn a_conflict_takes_the_chosen_side_wholesale() {
    let v = behind("MINE");
    let pick = |choice: &str| match v.plan_adopt(&resolutions(json!({"description": choice}))) {
        AdoptPlan::Apply(patch) => patch["description"].clone(),
        other => panic!("{other:?}"),
    };
    assert_eq!(pick("mine"), json!("MINE"));
    assert_eq!(pick("shipped"), json!(bundled_profile_by_name("Dev").unwrap().description));
}

#[test]
fn a_reset_takes_every_shipped_field_including_the_ones_the_entry_omits() {
    let reset = normalized_shipped_fields(bundled_profile_by_name("Dev").unwrap());
    assert_eq!(reset["browserTesting"], json!(false));
    assert_eq!(reset["vaultWrite"], json!(false));
    assert_eq!(reset["harness"], json!("claude"));
    assert_eq!(reset["codexProvider"], Value::Null);
    assert_eq!(reset.len(), 13);
}

#[test]
fn the_shipped_fields_of_a_flagged_entry_carry_its_flag() {
    assert_eq!(normalized_shipped_fields(bundled_profile_by_name("QA Tester").unwrap())["browserTesting"], json!(true));
    assert_eq!(normalized_shipped_fields(bundled_profile_by_name("Companion").unwrap())["restrictedTools"], json!(true));
    assert_eq!(normalized_shipped_fields(bundled_profile_by_name("Docs & Vault").unwrap())["noCommit"], json!(true));
}

fn renamed_unbundled() -> Profile {
    Profile { name: "Elevated Operator".into(), ..dev() }
}

#[test]
fn a_profile_equals_its_own_snapshot_even_when_its_name_is_no_longer_bundled() {
    let mine = renamed_unbundled();
    assert!(versions(&mine, None).unwrap().is_none(), "the name is not bundled, so versions() has nothing to say");
    assert_eq!(equals_own_snapshot(&mine, Some(&serde_json::to_string(&mine).unwrap())), Ok(true));
}

#[test]
fn a_missing_or_empty_snapshot_reads_as_customized() {
    let mine = Profile {
        id: "p".into(),
        name: "x".into(),
        role: None,
        description: String::new(),
        allow_delta: Vec::new(),
        skills: None,
        model: None,
        icon: None,
        browser_testing: false,
        document_conversion: false,
        vault_write: false,
        restricted_tools: false,
        no_commit: false,
        harness: None,
        codex_provider: None,
    };
    assert_eq!(equals_own_snapshot(&mine, Some("{}")), Ok(true), "a profile of all defaults equals the empty snapshot");
    assert_eq!(equals_own_snapshot(&mine, None), Ok(false));
    assert_eq!(equals_own_snapshot(&mine, Some("")), Ok(false));
}

#[test]
fn one_edited_merge_field_breaks_equality_and_a_reordered_list_does_not() {
    let snapshot = serde_json::to_string(&Profile { allow_delta: vec!["a".into(), "b".into()], ..dev() }).unwrap();
    let reordered = Profile { allow_delta: vec!["b".into(), "a".into()], ..dev() };
    assert_eq!(equals_own_snapshot(&reordered, Some(&snapshot)), Ok(true));
    let edited = Profile { description: "edited".into(), allow_delta: vec!["a".into(), "b".into()], ..dev() };
    assert_eq!(equals_own_snapshot(&edited, Some(&snapshot)), Ok(false));
}

#[test]
fn a_snapshot_the_reference_would_throw_on_is_a_fault() {
    assert!(equals_own_snapshot(&dev(), Some("{not json")).is_err());
    assert!(equals_own_snapshot(&dev(), Some("null")).is_err());
}
