//! The readopt route's `obsidian.autoStart` answer (TS server.ts:4977), and the case where it is NOT what a spawn reads: the TS spawn reads the
//! merged `sessionEnv`'s `LOOM_OBSIDIAN_AUTOSTART` (host.ts:9654), which a raw human-set entry can carry while autoStart is off (card fa1ec761).

use loom_contract::config::{obsidian_auto_start, resolve_config, EnvLayer, ObsidianOverride, ProjectConfigOverride};
use serde_json::Value;

fn project(auto_start: Option<bool>) -> ProjectConfigOverride {
    ProjectConfigOverride { obsidian: Some(ObsidianOverride { auto_start, path: None }), ..ProjectConfigOverride::default() }
}

#[test]
fn it_is_off_by_default_and_follows_the_projects_own_override() {
    let env = EnvLayer::default();
    assert!(!obsidian_auto_start(None, &env), "no project config: the platform default is off");
    assert!(!obsidian_auto_start(Some(&ProjectConfigOverride::default()), &env), "an empty override changes nothing");
    assert!(!obsidian_auto_start(Some(&project(None)), &env), "an obsidian group that leaves autoStart unset");
    assert!(obsidian_auto_start(Some(&project(Some(true))), &env));
    assert!(!obsidian_auto_start(Some(&project(Some(false))), &env));
}

fn merged_autostart_value(config: &ProjectConfigOverride) -> Option<String> {
    let resolved = resolve_config(Some(config), None, &EnvLayer::default());
    (&resolved.session_env)
        .into_iter()
        .find(|(key, _)| key.as_str() == "LOOM_OBSIDIAN_AUTOSTART")
        .and_then(|(_, value)| value.as_str().map(str::to_owned))
}

#[test]
fn a_raw_session_env_autostart_survives_the_merge_while_the_resolved_flag_is_off_so_the_spawn_must_read_the_merged_value() {
    let raw = [("LOOM_OBSIDIAN_AUTOSTART".to_owned(), Value::String("1".to_owned()))];
    let mut config = project(Some(false));
    config.session_env = Some(raw.into_iter().collect());
    assert!(!obsidian_auto_start(Some(&config), &EnvLayer::default()), "the readopt route's answer is off");
    assert_eq!(merged_autostart_value(&config).as_deref(), Some("1"), "the merged sessionEnv a spawn reads still says 1");
    assert_eq!(merged_autostart_value(&project(Some(false))), None);
    assert_eq!(merged_autostart_value(&project(Some(true))).as_deref(), Some("1"));
}

#[test]
fn the_helper_is_resolve_configs_own_obsidian_auto_start_for_every_override_shape() {
    let env = EnvLayer::default();
    for config in [None, Some(project(None)), Some(project(Some(true))), Some(project(Some(false)))] {
        assert_eq!(
            obsidian_auto_start(config.as_ref(), &env),
            resolve_config(config.as_ref(), None, &env).obsidian.auto_start,
            "{config:?}"
        );
    }
}
