//! A configured root the engine would read as a glob refuses the spawn before anything is written, unless the human-only opt-out is set
//! (decision 4719181f).

use super::*;
use crate::spawn::world::OtherProject;

fn ctx_with_settings_dir(fx: &Fx, settings_dir: PathBuf, allow: bool) -> Arc<PrepareCtx<HostLockPlatform>> {
    let mut ctx = raw_ctx(fx, recorded_pause(0).0);
    ctx.settings_dir = settings_dir;
    ctx.allow_unsafe_deny_roots = allow;
    Arc::new(ctx)
}

fn unsafe_settings_dir(fx: &Fx) -> PathBuf {
    fx.scratch.path().join("home[a]").join("tmp").join("settings")
}

fn untouched(fx: &Fx) -> bool {
    !fx.claude_json().exists() && !fx.cwd.join(".claude").exists() && !unsafe_settings_dir(fx).exists()
}

#[test]
fn a_settings_directory_with_a_glob_character_refuses_before_trust_skills_or_any_file() {
    let fx = Fx::new("unsafe-settings");
    let ctx = ctx_with_settings_dir(&fx, unsafe_settings_dir(&fx), false);
    let Run { result, outcome, written } = run(&ctx, input(&fx, "s1"));
    drop(written);
    let Err(PrepareError::UnsafeDenyRoot(refusal)) = result else { panic!("{:?}", result.err()) };
    assert_eq!((refusal.label.as_str(), refusal.reason.as_str()), ("settings directory (under LOOM_HOME)", "the character '['"));
    assert!(refusal.to_string().starts_with("Refusing to spawn: the configured settings directory (under LOOM_HOME) \""));
    let outcome = outcome.unwrap();
    assert!(outcome.files.is_none() && !outcome.report.scan_point_reached);
    assert!(untouched(&fx), "a refusal wrote the engine config, skills or a settings file");
}

#[test]
fn a_home_with_a_glob_character_refuses_by_its_own_label() {
    let fx = Fx::new("unsafe-home");
    let mut ctx = raw_ctx(&fx, recorded_pause(0).0);
    ctx.loom_home = fx.scratch.path().join("loom[x]");
    let Err(PrepareError::UnsafeDenyRoot(refusal)) = run(&Arc::new(ctx), input(&fx, "s1")).result else { panic!("not refused") };
    assert_eq!(refusal.label, "LOOM_HOME");
}

#[test]
fn the_opt_out_spawns_and_the_rule_is_emitted_unescaped() {
    let fx = Fx::new("unsafe-allowed");
    let ctx = ctx_with_settings_dir(&fx, unsafe_settings_dir(&fx), true);
    let run = run(&ctx, input(&fx, "s1"));
    let settings = run.outcome.unwrap().files.unwrap().settings;
    let deny = strings(&settings_of(&settings)["permissions"]["deny"]);
    assert!(deny.iter().any(|rule| rule.starts_with("Read(") && rule.contains("home[a]/tmp/settings")), "{deny:?}");
}

/// The relocated transcript root is checked only when a rule of the spawn splices it: a role in the blanket set, or another project's rules.
#[test]
fn a_glob_unsafe_config_dir_refuses_a_blanket_role_and_a_worker_with_another_project_but_spawns_a_worker_with_none() {
    let fx = Fx::new("unsafe-config-dir");
    let mut raw = raw_ctx(&fx, recorded_pause(0).0);
    let unsafe_dir = fx.scratch.path().join("cfg[a]");
    raw.dirs = ClaudeDirs::new(unsafe_dir.to_str(), fx.claude_home.clone());
    let ctx = Arc::new(raw);
    let world = |role: SessionRole, others: bool| SpawnWorld {
        role: Some(role),
        other_projects: if others {
            vec![OtherProject { id: "other-id-42".to_owned(), repo_path: PathBuf::from("/srv/other-repo") }]
        } else {
            Vec::new()
        },
        ..SpawnWorld::default()
    };
    let spawn = |role: SessionRole, others: bool| {
        let mut input = input(&fx, "s1");
        input.role = Some(role.clone());
        input.world = world(role, others);
        run(&ctx, input).result
    };
    for (role, others) in [(SessionRole::Manager, false), (SessionRole::Worker, true)] {
        let Err(PrepareError::UnsafeDenyRoot(refusal)) = spawn(role.clone(), others) else { panic!("{role:?} {others}: not refused") };
        assert_eq!(refusal.label, "CLAUDE_CONFIG_DIR", "{role:?} {others}");
    }
    assert!(
        spawn(SessionRole::Worker, false).is_ok(),
        "a worker with no other project splices no transcript rule, so the root is not checked"
    );
}

#[test]
fn a_safe_root_spawns_without_the_opt_out() {
    let fx = Fx::new("unsafe-safe");
    assert!(run(&ctx(&fx), input(&fx, "s1")).result.is_ok());
}

#[test]
fn a_project_repo_path_with_a_glob_character_still_spawns() {
    let mut fx = Fx::new("unsafe-repo");
    fx.cwd = fx.scratch.path().join("work[1]");
    fs::create_dir_all(&fx.cwd).unwrap();
    assert!(run(&ctx(&fx), input(&fx, "s1")).result.is_ok(), "no deny rule splices the project's own path");
}

#[test]
fn the_context_production_builds_refuses_an_unsafe_home_and_the_environments_opt_out_lets_it_through() {
    let fx = Fx::new("unsafe-env");
    let home = fx.scratch.path().join("loom[a]");
    let Err(PrepareError::UnsafeDenyRoot(refusal)) = run(&ctx_from_env(&fx, home.as_os_str(), &[]), input(&fx, "s1")).result else {
        panic!("a production context spawned on a home holding a glob character");
    };
    assert!(refusal.path.contains("loom[a]") && refusal.reason == "the character '['", "{refusal:?}");

    let allowed = ctx_from_env(&fx, home.as_os_str(), &[("LOOM_ALLOW_UNSAFE_DENY_ROOTS", "1")]);
    assert!(run(&allowed, input(&fx, "s2")).result.is_ok());
}

#[test]
fn the_opt_out_warns_with_its_name_the_path_and_the_fail_open_cost() {
    let fx = Fx::new("unsafe-warn");
    let ctx = ctx_with_settings_dir(&fx, unsafe_settings_dir(&fx), true);
    let (log, _guard) = capture();
    assert!(run(&ctx, input(&fx, "s1")).result.is_ok());
    let text = log.text();
    assert!(
        text.contains("LOOM_ALLOW_UNSAFE_DENY_ROOTS=1") && text.contains("home[a]") && text.contains("the deny may fail open"),
        "{text}"
    );
}
