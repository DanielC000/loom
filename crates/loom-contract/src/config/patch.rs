//! The pure halves of a project-config PATCH: deep merge onto the stored override, unset by dot-path, and the write/unset collision
//! refusal (TS `mergeConfigOverride`, `unsetConfigPath`, `findConfigPatchUnsetCollisions`).

use serde_json::{Map, Value};

use super::bounds::ROTATION_MARKERS_MAX_LEN;

#[derive(Debug, Clone, Copy, Default)]
pub struct MergeOptions {
    /// Rotation markers only grow, the floor only rises, a set heading or marker is never cleared or re-pointed. Set on the ordinary
    /// agent write paths; TS leaves it OFF for the human REST PATCH (the release valve for a legitimate retirement) AND for the elevated
    /// Lead's `project_configure`, which is an agent path.
    pub additive_only_rotation_guard: bool,
    /// `permission.deny` only grows. Same asymmetry as above.
    pub additive_only_permission_deny_guard: bool,
}

fn as_map(v: &Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

/// Plain objects recurse; arrays and scalars replace. New keys append, existing keys keep their position.
fn deep_merge(base: &Map<String, Value>, patch: &Map<String, Value>) -> Map<String, Value> {
    let mut out = base.clone();
    for (k, v) in patch {
        let merged = match (out.get(k), v) {
            (Some(Value::Object(prev)), Value::Object(next)) => Value::Object(deep_merge(prev, next)),
            _ => v.clone(),
        };
        out.insert(k.clone(), merged);
    }
    out
}

fn number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        Value::from(n as i64)
    } else {
        serde_json::Number::from_f64(n).map_or(Value::Null, Value::Number)
    }
}

fn orchestration_of(v: &Value) -> Option<&Map<String, Value>> {
    v.get("orchestration").and_then(Value::as_object)
}

/// A string field that is only ever set once: from absent or empty to non-empty.
fn set_once(merged: &mut Map<String, Value>, existing: Option<&Map<String, Value>>, patch: &Map<String, Value>, key: &str) {
    let Some(new) = patch.get(key) else { return };
    let current = existing.and_then(|o| o.get(key)).and_then(Value::as_str).unwrap_or("");
    merged.insert(key.to_owned(), if current.is_empty() { new.clone() } else { Value::String(current.to_owned()) });
}

fn apply_rotation_guard(existing: &Value, patch: &Value, merged: Map<String, Value>) -> Map<String, Value> {
    let Some(patch_orch) = orchestration_of(patch) else { return merged };
    let existing_orch = orchestration_of(existing);
    let mut orch = merged.get("orchestration").map(as_map).unwrap_or_default();
    if let Some(Value::Array(added)) = patch_orch.get("rotationMarkers") {
        let mut markers: Vec<Value> =
            existing_orch.and_then(|o| o.get("rotationMarkers")).and_then(Value::as_array).cloned().unwrap_or_default();
        let tokens: Vec<Value> = markers.iter().map(|m| m.get("token").cloned().unwrap_or(Value::Null)).collect();
        markers.extend(added.iter().filter(|m| !tokens.contains(&m.get("token").cloned().unwrap_or(Value::Null))).cloned());
        markers.truncate(ROTATION_MARKERS_MAX_LEN);
        orch.insert("rotationMarkers".into(), Value::Array(markers));
    }
    if let Some(new) = patch_orch.get("rotationLiveCommitmentsFloor").and_then(Value::as_f64) {
        let current = existing_orch.and_then(|o| o.get("rotationLiveCommitmentsFloor")).and_then(Value::as_f64).unwrap_or(0.0);
        orch.insert("rotationLiveCommitmentsFloor".into(), number(current.max(new)));
    }
    set_once(&mut orch, existing_orch, patch_orch, "rotationLiveCommitmentsHeading");
    set_once(&mut orch, existing_orch, patch_orch, "rotationLiveCommitmentsMarker");
    let mut out = merged;
    out.insert("orchestration".into(), Value::Object(orch));
    out
}

fn apply_permission_deny_guard(existing: &Value, patch: &Value, merged: Map<String, Value>) -> Map<String, Value> {
    let Some(Value::Array(added)) = patch.get("permission").and_then(|p| p.get("deny")) else { return merged };
    let mut deny: Vec<Value> =
        existing.get("permission").and_then(|p| p.get("deny")).and_then(Value::as_array).cloned().unwrap_or_default();
    let current = deny.clone();
    deny.extend(added.iter().filter(|d| !current.contains(d)).cloned());
    let mut permission = merged.get("permission").map(as_map).unwrap_or_default();
    permission.insert("deny".into(), Value::Array(deny));
    let mut out = merged;
    out.insert("permission".into(), Value::Object(permission));
    out
}

/// Deep-merges `patch` onto the stored override. The caller validated `patch` with its own surface validator first; the merged whole
/// is deliberately not re-validated, since the agent validator would falsely refuse a human-only key the patch never touched.
pub fn merge_config_override(existing: &Value, patch: &Value, options: MergeOptions) -> Value {
    let mut merged = deep_merge(&as_map(existing), &as_map(patch));
    if options.additive_only_rotation_guard {
        merged = apply_rotation_guard(existing, patch, merged);
    }
    if options.additive_only_permission_deny_guard {
        merged = apply_permission_deny_guard(existing, patch, merged);
    }
    Value::Object(merged)
}

pub fn config_path_parts(dot_path: &str) -> Vec<&str> {
    dot_path.split('.').filter(|p| !p.is_empty()).collect()
}

pub fn normalize_config_path(dot_path: &str) -> String {
    config_path_parts(dot_path).join(".")
}

fn remove_at(map: &mut Map<String, Value>, parts: &[&str]) {
    match parts {
        [] => {}
        [leaf] => {
            map.shift_remove(*leaf);
        }
        [head, rest @ ..] => {
            let Some(Value::Object(inner)) = map.get_mut(*head) else { return };
            remove_at(inner, rest);
            if inner.is_empty() {
                map.shift_remove(*head);
            }
        }
    }
}

/// Removes a dot-path key and prunes each parent the removal leaves empty. An absent path, or one whose parent is not an object, is a
/// no-op: nothing is pruned either.
pub fn unset_config_path(config: &Value, dot_path: &str) -> Value {
    let parts = config_path_parts(dot_path);
    let mut out = as_map(config);
    let mut cur = &out;
    let parents_exist = parts.iter().take(parts.len().saturating_sub(1)).all(|seg| match cur.get(*seg) {
        Some(Value::Object(next)) => {
            cur = next;
            true
        }
        _ => false,
    });
    if parents_exist {
        remove_at(&mut out, &parts);
    }
    Value::Object(out)
}

/// The `unset` paths that name a key the same PATCH also writes: refused, never resolved either way.
pub fn find_config_patch_unset_collisions(patch: &Value, unset_paths: &[String]) -> Vec<String> {
    unset_paths
        .iter()
        .filter(|dot_path| {
            let parts = config_path_parts(dot_path);
            if parts.is_empty() {
                return false;
            }
            let mut node = patch;
            for part in parts {
                match node.as_object().and_then(|m| m.get(part)) {
                    Some(next) => node = next,
                    None => return false,
                }
            }
            true
        })
        .cloned()
        .collect()
}

/// Platform groups whose fields merge one by one; a shallow replace would wipe the siblings of the field a PATCH names.
const PLATFORM_DEEP_MERGE_GROUPS: [&str; 7] = ["rateLimit", "watchers", "timeouts", "backup", "gateRetry", "harness", "remoteAccess"];

/// Sets each field of `fields` on `group`; a `null` deletes it.
fn apply_fields(group: &mut Map<String, Value>, fields: &Map<String, Value>) {
    for (key, value) in fields {
        if value.is_null() {
            group.shift_remove(key);
        } else {
            group.insert(key.clone(), value.clone());
        }
    }
}

/// The platform PATCH merge: each submitted top-level key is set on the stored override, a `null` deletes it, the deep-merge groups merge
/// field by field, and `integrations` merges two levels (integration, then field). An omitted key is left alone.
pub fn merge_platform_patch(before: &Value, patch: &Value) -> Value {
    let mut merged = as_map(before);
    for (key, value) in patch.as_object().into_iter().flatten() {
        if value.is_null() {
            merged.shift_remove(key);
        } else if PLATFORM_DEEP_MERGE_GROUPS.contains(&key.as_str()) {
            let mut group = merged.get(key).map(as_map).unwrap_or_default();
            apply_fields(&mut group, &as_map(value));
            merged.insert(key.clone(), Value::Object(group));
        } else if key == "integrations" {
            let mut integrations = merged.get(key).map(as_map).unwrap_or_default();
            for (name, fields) in value.as_object().into_iter().flatten() {
                if fields.is_null() {
                    integrations.shift_remove(name);
                } else {
                    let mut group = integrations.get(name).map(as_map).unwrap_or_default();
                    apply_fields(&mut group, &as_map(fields));
                    integrations.insert(name.clone(), Value::Object(group));
                }
            }
            merged.insert(key.clone(), Value::Object(integrations));
        } else {
            merged.insert(key.clone(), value.clone());
        }
    }
    Value::Object(merged)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_platform_patch_sets_deletes_and_merges_groups_field_by_field() {
        let merged = merge_platform_patch(
            &json!({"schedulerEnabled": true, "backup": {"keep": 3, "everyMinutes": 5}, "integrations": {"codescape": {"path": "p", "memoryCeilingMb": 1}, "other": {"x": 1}}}),
            &json!({"schedulerEnabled": null, "backup": {"keep": 4, "everyMinutes": null}, "rateLimit": {"a": 1},
                    "integrations": {"codescape": {"memoryCeilingMb": 2}, "other": null}, "attachmentRetentionDays": 9}),
        );
        assert_eq!(
            text(&merged),
            r#"{"backup":{"keep":4},"integrations":{"codescape":{"path":"p","memoryCeilingMb":2}},"rateLimit":{"a":1},"attachmentRetentionDays":9}"#
        );
    }

    #[test]
    fn an_all_null_group_patch_leaves_an_empty_group_and_a_whole_group_null_deletes_it() {
        let merged = merge_platform_patch(
            &json!({"backup": {"keep": 3}, "watchers": {"a": 1}}),
            &json!({"backup": {"keep": null}, "watchers": null}),
        );
        assert_eq!(text(&merged), r#"{"backup":{}}"#);
    }

    const AGENT: MergeOptions = MergeOptions { additive_only_rotation_guard: true, additive_only_permission_deny_guard: true };

    fn text(v: &Value) -> String {
        serde_json::to_string(v).unwrap()
    }

    #[test]
    fn a_merge_recurses_into_objects_and_replaces_arrays_and_scalars() {
        let merged = merge_config_override(
            &json!({"orchestration": {"a": 1, "b": 2}, "kanbanColumns": [1, 2], "docLint": true}),
            &json!({"orchestration": {"b": 3, "c": 4}, "kanbanColumns": [9], "pty": {"cols": 1}}),
            MergeOptions::default(),
        );
        assert_eq!(text(&merged), r#"{"orchestration":{"a":1,"b":3,"c":4},"kanbanColumns":[9],"docLint":true,"pty":{"cols":1}}"#);
    }

    #[test]
    fn the_rotation_guard_only_lets_markers_grow_and_the_floor_rise() {
        let existing = json!({"orchestration": {
            "rotationMarkers": [{"token": "a", "note": "keep"}], "rotationLiveCommitmentsFloor": 5,
            "rotationLiveCommitmentsHeading": "H", "rotationLiveCommitmentsMarker": ""
        }});
        let patch = json!({"orchestration": {
            "rotationMarkers": [{"token": "a", "note": "changed"}, {"token": "b"}], "rotationLiveCommitmentsFloor": 2,
            "rotationLiveCommitmentsHeading": "other", "rotationLiveCommitmentsMarker": "M"
        }});
        let orch = merge_config_override(&existing, &patch, AGENT)["orchestration"].clone();
        assert_eq!(orch["rotationMarkers"], json!([{"token": "a", "note": "keep"}, {"token": "b"}]));
        assert_eq!(orch["rotationLiveCommitmentsFloor"], json!(5));
        assert_eq!(orch["rotationLiveCommitmentsHeading"], json!("H"));
        assert_eq!(orch["rotationLiveCommitmentsMarker"], json!("M"));
        let human = merge_config_override(&existing, &patch, MergeOptions::default())["orchestration"].clone();
        assert_eq!(human["rotationLiveCommitmentsFloor"], json!(2));
        assert_eq!(human["rotationLiveCommitmentsHeading"], json!("other"));
    }

    #[test]
    fn the_union_of_markers_is_capped() {
        let existing =
            json!({"orchestration": {"rotationMarkers": (0..199).map(|i| json!({"token": format!("e{i}")})).collect::<Vec<_>>()}});
        let patch = json!({"orchestration": {"rotationMarkers": [{"token": "x"}, {"token": "y"}, {"token": "z"}]}});
        let markers = merge_config_override(&existing, &patch, AGENT)["orchestration"]["rotationMarkers"].clone();
        assert_eq!(markers.as_array().map(Vec::len), Some(200));
        assert_eq!(markers[199], json!({"token": "x"}));
    }

    #[test]
    fn the_deny_guard_only_adds() {
        let existing = json!({"permission": {"deny": ["a", "b"], "allow": ["x"]}});
        let patch = json!({"permission": {"deny": ["b", "c"], "allow": ["y"]}});
        let merged = merge_config_override(&existing, &patch, AGENT);
        assert_eq!(merged["permission"], json!({"deny": ["a", "b", "c"], "allow": ["y"]}));
        assert_eq!(merge_config_override(&existing, &patch, MergeOptions::default())["permission"]["deny"], json!(["b", "c"]));
    }

    #[test]
    fn unset_removes_the_leaf_and_prunes_only_emptied_parents() {
        let cfg = json!({"a": {"b": {"c": 1}}, "k": {"x": 1, "y": 2}});
        assert_eq!(unset_config_path(&cfg, "a.b.c"), json!({"k": {"x": 1, "y": 2}}));
        assert_eq!(unset_config_path(&cfg, "k.x"), json!({"a": {"b": {"c": 1}}, "k": {"y": 2}}));
        assert_eq!(
            unset_config_path(&cfg, "a..b."),
            json!({"k": {"x": 1, "y": 2}}),
            "separators are normalised, then the emptied chain is pruned"
        );
    }

    #[test]
    fn an_absent_path_changes_nothing_and_prunes_nothing() {
        let husk = json!({"a": {}, "b": 1});
        assert_eq!(unset_config_path(&husk, "a.b.c"), husk);
        assert_eq!(unset_config_path(&husk, "zz"), husk);
        assert_eq!(unset_config_path(&husk, "b.c"), husk);
        assert_eq!(unset_config_path(&husk, "..."), husk);
        assert_eq!(unset_config_path(&husk, "a.missing"), json!({"b": 1}));
    }

    #[test]
    fn collisions_name_every_unset_path_the_patch_also_writes() {
        let patch = json!({"orchestration": {"gateCommand": null, "x": 1}, "docLint": false});
        let unset: Vec<String> =
            ["orchestration.gateCommand", "orchestration.y", "docLint", "orchestration.x.deeper", "."].map(String::from).to_vec();
        assert_eq!(find_config_patch_unset_collisions(&patch, &unset), ["orchestration.gateCommand", "docLint"]);
    }
}
