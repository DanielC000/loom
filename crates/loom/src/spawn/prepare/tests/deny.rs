//! The deny union the prepare step builds from what the async caller read: other projects' transcripts, the settings directory, the home and a
//! rebound platform home.

use std::path::PathBuf;

use loom_contract::enums::SessionRole;
use loom_engine::PlatformHomePaths;

use super::*;
use crate::spawn::world::OtherProject;

fn deny_of(run: Run) -> Vec<String> {
    let settings = run.outcome.unwrap().files.unwrap().settings;
    strings(&settings_of(&settings)["permissions"]["deny"])
}

fn world_with_another_project(role: SessionRole) -> SpawnWorld {
    SpawnWorld {
        role: Some(role),
        other_projects: vec![OtherProject { id: "other-id-42".to_owned(), repo_path: PathBuf::from("/srv/other-repo") }],
        ..SpawnWorld::default()
    }
}

#[test]
fn a_worker_is_denied_every_other_projects_transcripts_and_the_reserved_homes_are_among_them() {
    let fx = Fx::new("deny-worker");
    let ctx = ctx(&fx);
    let mut input = input(&fx, "s1");
    input.world = world_with_another_project(SessionRole::Worker);
    let deny = deny_of(run(&ctx, input));
    assert!(deny.iter().any(|rule| rule.contains("other-id-42") && rule.starts_with("Read(")), "{deny:?}");
    assert!(deny.iter().any(|rule| rule.contains("-srv-other-repo")), "{deny:?}");
    assert_eq!(deny[0], "Bash(rm:*)", "the project's own rules keep their place");
}

#[test]
fn another_role_gets_no_other_project_rules() {
    let fx = Fx::new("deny-manager");
    let ctx = ctx(&fx);
    let mut input = input(&fx, "s1");
    input.role = Some(SessionRole::Manager);
    input.world = world_with_another_project(SessionRole::Manager);
    let deny = deny_of(run(&ctx, input));
    assert!(!deny.iter().any(|rule| rule.contains("other-id-42")), "{deny:?}");
}

#[test]
fn the_settings_directory_and_the_home_are_denied_to_every_role() {
    let fx = Fx::new("deny-dirs");
    let ctx = ctx(&fx);
    let mut input = input(&fx, "s1");
    input.role = None;
    input.world.role = None;
    let deny = deny_of(run(&ctx, input));
    assert!(deny.iter().any(|rule| rule.starts_with("Read(") && rule.contains("tmp/settings")), "{deny:?}");
    assert!(deny.iter().any(|rule| rule.starts_with("Edit(")), "{deny:?}");
}

#[test]
fn a_rebound_platform_home_is_denied_at_its_own_root_for_a_role_that_is_not_exempt() {
    let fx = Fx::new("deny-platform");
    let ctx = ctx(&fx);
    let rebound = fx.scratch.path().join("rebound-lead-home");
    fs::create_dir_all(&rebound).unwrap();
    let mut input = input(&fx, "s1");
    input.role = Some(SessionRole::Setup);
    input.world.role = Some(SessionRole::Setup);
    input.world.platform_home = PlatformHomePaths { repo_paths: vec![rebound], vault_path: None };
    let deny = deny_of(run(&ctx, input));
    assert!(
        deny.iter().any(|rule| rule.starts_with("Edit(") && rule.contains("rebound-lead-home") && rule.contains("CLAUDE.md")),
        "{deny:?}"
    );
}

#[test]
fn no_platform_home_adds_no_rebound_rule() {
    let fx = Fx::new("deny-noplatform");
    let ctx = ctx(&fx);
    let mut input = input(&fx, "s1");
    input.role = Some(SessionRole::Setup);
    input.world.role = Some(SessionRole::Setup);
    let deny = deny_of(run(&ctx, input));
    assert!(!deny.iter().any(|rule| rule.contains("rebound-lead-home")), "{deny:?}");
}

/// `<root>/link` points into `<root>/target/sub`, so `link/..` is `target` on disk and `root` lexically. The data lives at the lexical `.loom`
/// (every derived path joins the folded home), so the Edit deny must name that one: a deny rooted at the physical `target/.loom` protects a
/// directory no file of the daemon is in. Built from the real boot-time `prepare_ctx`, so the home string is followed all the way to the rule.
#[test]
fn the_edit_deny_names_the_directory_the_data_lives_in_for_a_home_spelled_through_a_link_and_dotdot() {
    let fx = Fx::new("deny-home-fold");
    let Some((root, ctx)) = spelled_home_ctx(&fx) else { return };
    let mut input = input(&fx, "s1");
    input.role = None;
    input.world.role = None;
    let deny = deny_of(run(&ctx, input));
    let slash = |path: &Path| path.to_string_lossy().replace('\\', "/");
    let data = slash(&root.join(".loom").join("loom.db"));
    let elsewhere = slash(&root.join("target").join(".loom"));
    assert!(deny.iter().any(|rule| rule.starts_with("Edit(") && rule.contains(&data)), "no Edit deny names {data}: {deny:?}");
    assert!(
        !deny.iter().any(|rule| rule.contains(&elsewhere)),
        "an Edit deny names {elsewhere}, which holds none of the daemon's files: {deny:?}"
    );
}

#[cfg(unix)]
#[test]
fn a_settings_directory_that_is_a_symlink_is_denied_under_its_real_path_too() {
    let fx = Fx::new("deny-realpath");
    let real = fx.scratch.path().join("real-settings-dir");
    fs::create_dir_all(&real).unwrap();
    let link = fx.scratch.path().join("link-settings-dir");
    std::os::unix::fs::symlink(&real, &link).unwrap();
    let mut raw = raw_ctx(&fx, recorded_pause(0).0);
    raw.settings_dir = link;
    let deny = deny_of(run(&Arc::new(raw), input(&fx, "s1")));
    assert!(deny.iter().any(|rule| rule.contains("link-settings-dir")), "{deny:?}");
    assert!(deny.iter().any(|rule| rule.contains("real-settings-dir")), "{deny:?}");
}

#[cfg(unix)]
fn link_dir(link: &Path, target: &Path) {
    std::os::unix::fs::symlink(target, link).unwrap();
}

#[cfg(windows)]
fn link_dir(link: &Path, target: &Path) {
    let made = std::process::Command::new("cmd").arg("/C").arg("mklink").arg("/J").arg(link).arg(target).output().unwrap();
    assert!(made.status.success(), "mklink /J: {}", String::from_utf8_lossy(&made.stdout));
}

/// The spawn's own realpath is what turns a link at `projects` into a rule: an identity realpath at the call site passes every unit test of the
/// builders, so this runs the whole prepare step with a relocated `CLAUDE_CONFIG_DIR` whose `projects` is a real link (decision e0d5fefd).
#[test]
fn a_relocated_config_dir_whose_projects_is_a_link_is_denied_under_its_real_target_for_a_worker_and_a_manager() {
    let slash = |path: &Path| path.to_string_lossy().replace('\\', "/");
    for (role, other) in [(SessionRole::Worker, true), (SessionRole::Manager, false)] {
        let fx = Fx::new(&format!("deny-cfg-link-{}", role.as_str()));
        let scratch = fx.scratch.path().to_string_lossy().into_owned();
        let unsafe_reason = loom_engine::unsafe_glob_root_reason(&scratch, host_platform());
        assert!(
            unsafe_reason.is_none(),
            "the scratch dir {scratch} holds {unsafe_reason:?}: run these tests with TMPDIR or TEMP on a plain path"
        );
        let (cfg, store) = (fx.scratch.path().join("cfg"), fx.scratch.path().join("store"));
        fs::create_dir_all(&cfg).unwrap();
        fs::create_dir_all(&store).unwrap();
        link_dir(&cfg.join("projects"), &store);
        let mut raw = raw_ctx(&fx, recorded_pause(0).0);
        raw.dirs = ClaudeDirs::new(cfg.to_str(), fx.claude_home.clone());
        let mut input = input(&fx, "s1");
        input.role = Some(role.clone());
        // production gives only a worker other projects (`read_spawn_world`), so the manager's world has none and its rule must come from the role alone
        input.world = if other { world_with_another_project(role) } else { SpawnWorld { role: Some(role), ..SpawnWorld::default() } };
        let deny = deny_of(run(&Arc::new(raw), input));
        let real = slash(&loom_engine::canonical_or_resolved(&store));
        let tail = if other { "/*-other-id-42-*/**)" } else { "/**)" };
        let raw_rule = format!("{}/projects{tail}", slash(&cfg));
        let real_rule = format!("{real}{tail}");
        assert!(deny.iter().any(|rule| rule.starts_with("Read(") && rule.ends_with(&raw_rule)), "no raw rule {raw_rule}: {deny:?}");
        assert!(deny.iter().any(|rule| rule.starts_with("Read(") && rule.ends_with(&real_rule)), "no realpath rule {real_rule}: {deny:?}");
    }
}
