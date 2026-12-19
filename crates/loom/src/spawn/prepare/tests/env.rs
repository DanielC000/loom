//! The environment the prepare step builds and the log lines it writes while doing it. A log line is asserted at the call site that writes it,
//! by capturing what the thread logs, and never names a path or a value that is a secret.

use super::*;

fn env_of(spec: &SpawnSpec) -> BTreeMap<String, String> {
    spec.env.iter().cloned().collect()
}

fn autostart(value: &str) -> Vec<(String, String)> {
    vec![("LOOM_OBSIDIAN_AUTOSTART".to_owned(), value.to_owned())]
}

fn preflight_script(fx: &Fx) -> String {
    fx.assets.join("scripts").join("ensure-obsidian.mjs").to_str().unwrap().to_owned()
}

#[test]
fn the_session_env_autostart_flag_hands_the_session_the_preflight_script() {
    let fx = Fx::new("env-obsidian-on");
    let ctx = ctx(&fx);
    let mut input = input(&fx, "s1");
    input.session_env = autostart("1");
    let env = env_of(&run(&ctx, input).result.unwrap());
    assert_eq!(env.get("LOOM_OBSIDIAN_PREFLIGHT"), Some(&preflight_script(&fx)));
}

#[test]
fn with_autostart_off_or_not_exactly_one_there_is_no_preflight_script() {
    for session_env in [Vec::new(), autostart("0"), autostart("true"), autostart("")] {
        let fx = Fx::new("env-obsidian-off");
        let ctx = ctx(&fx);
        let mut input = input(&fx, "s1");
        input.session_env = session_env.clone();
        let env = env_of(&run(&ctx, input).result.unwrap());
        assert!(!env.contains_key("LOOM_OBSIDIAN_PREFLIGHT"), "{session_env:?}");
    }
}

#[test]
fn an_empty_preflight_is_replaced_and_a_deliberate_one_wins() {
    let fx = Fx::new("env-obsidian-override");
    let ctx = ctx(&fx);
    let mut empty = input(&fx, "s1");
    empty.session_env = [autostart("1"), vec![("LOOM_OBSIDIAN_PREFLIGHT".to_owned(), String::new())]].concat();
    assert_eq!(env_of(&run(&ctx, empty).result.unwrap()).get("LOOM_OBSIDIAN_PREFLIGHT"), Some(&preflight_script(&fx)));

    let mut chosen = input(&fx, "s2");
    chosen.session_env = [autostart("1"), vec![("LOOM_OBSIDIAN_PREFLIGHT".to_owned(), "/their/own.mjs".to_owned())]].concat();
    assert_eq!(env_of(&run(&ctx, chosen).result.unwrap()).get("LOOM_OBSIDIAN_PREFLIGHT").map(String::as_str), Some("/their/own.mjs"));
}

#[test]
fn the_preflight_flag_is_read_from_the_built_env_so_the_session_env_overrides_the_daemons() {
    let fx = Fx::new("env-obsidian-daemon");
    let mut raw = raw_ctx(&fx, recorded_pause(0).0);
    raw.process_env = autostart("1");
    let ctx = Arc::new(raw);
    let inherited = env_of(&run(&ctx, input(&fx, "s1")).result.unwrap());
    assert_eq!(
        inherited.get("LOOM_OBSIDIAN_PREFLIGHT"),
        Some(&preflight_script(&fx)),
        "`env.LOOM_OBSIDIAN_AUTOSTART` is the built env, inherited names included"
    );
    let mut off = input(&fx, "s2");
    off.session_env = autostart("0");
    assert!(!env_of(&run(&ctx, off).result.unwrap()).contains_key("LOOM_OBSIDIAN_PREFLIGHT"), "the project's value wins the merge");
}

#[test]
fn the_daemon_pinned_names_and_the_project_work_dir_are_set_after_the_merge() {
    let fx = Fx::new("env-pinned");
    let ctx = ctx(&fx);
    let mut input = input(&fx, "s1");
    input.project = Some(ProjectRef { id: "proj-1".to_owned(), name: Some("A project".to_owned()) });
    input.world.project_id = Some("proj-1".to_owned());
    input.session_env = vec![("LOOM_DAEMON_HOME".to_owned(), "/forged".to_owned())];
    let env = env_of(&run(&ctx, input).result.unwrap());
    assert_eq!(env.get("LOOM_DAEMON_HOME").map(String::as_str), fx.loom_home.to_str());
    assert_eq!(env.get("LOOM_PROJECT_WORK_DIR").map(String::as_str), fx.loom_home.join("project-work").join("proj-1").to_str());
    assert!(fx.loom_home.join("project-work").join("proj-1").join(".loom-project.json").is_file());
    assert!(fx.scratch.path().join("session-scratch").is_dir());
}

/// TS hands the session `path.join(PROJECTS_WORK_ROOT, id)` (`paths.ts` `projectWorkDirEnv`), which folds a `..` in an explicit work root; the
/// directory the daemon makes is that folded one too, and a spelling the host cannot walk (`gone` does not exist) still reaches it.
#[test]
fn the_project_work_dir_a_session_is_handed_is_the_folded_spelling_of_a_dotdot_work_root() {
    let fx = Fx::new("env-work-fold");
    let mut raw = raw_ctx(&fx, recorded_pause(0).0);
    raw.project_work_root = fx.scratch.path().join("gone").join("..").join("folded");
    let ctx = Arc::new(raw);
    let mut input = input(&fx, "s1");
    input.project = Some(ProjectRef { id: "proj-1".to_owned(), name: Some("A project".to_owned()) });
    input.world.project_id = Some("proj-1".to_owned());
    let env = env_of(&run(&ctx, input).result.unwrap());
    let folded = fx.scratch.path().join("folded").join("proj-1");
    assert_eq!(env.get("LOOM_PROJECT_WORK_DIR").map(String::as_str), folded.to_str());
    assert!(folded.join(".loom-project.json").is_file(), "the directory made is the one named");
    assert!(!fx.scratch.path().join("gone").exists());
}

/// TS stamps `LOOM_HOME`, the folded value, never the raw spelling (`paths.ts` `{ LOOM_DAEMON_HOME: LOOM_HOME }`): a child that compares the stamp
/// with its own home must not see a `..` it cannot fold the way the daemon did.
#[test]
fn the_daemon_home_a_child_is_stamped_with_is_the_folded_home_of_a_dotdot_spelling() {
    let fx = Fx::new("env-stamp-fold");
    let Some((root, ctx)) = spelled_home_ctx(&fx) else { return };
    let env = env_of(&run(&ctx, input(&fx, "s1")).result.unwrap());
    assert_eq!(env.get("LOOM_DAEMON_HOME").map(String::as_str), root.join(".loom").to_str());
}

#[test]
fn a_project_id_that_is_not_a_plain_token_is_refused() {
    let fx = Fx::new("env-badproject");
    let ctx = ctx(&fx);
    let mut input = input(&fx, "s1");
    input.project = Some(ProjectRef { id: "../escape".to_owned(), name: None });
    input.world.project_id = Some("../escape".to_owned());
    let Run { result, written, .. } = run(&ctx, input);
    drop(written);
    assert!(matches!(result, Err(PrepareError::ProjectId(_))), "{:?}", result.as_ref().err());
}

#[test]
fn the_env_scrub_warnings_are_logged_by_name_and_never_with_a_value() {
    let fx = Fx::new("env-warn");
    let ctx = ctx(&fx);
    let mut input = input(&fx, "s1");
    input.session_env = vec![("ANTHROPIC_API_KEY".to_owned(), "sk-ant-secret-value".to_owned())];
    let (log, _guard) = capture();
    run(&ctx, input).result.unwrap();
    let text = log.text();
    assert!(text.contains("project sessionEnv sets ANTHROPIC_API_KEY"), "{text}");
    assert!(!text.contains("sk-ant-secret-value"), "{text}");
}

fn store_with_one_skill(fx: &Fx) {
    let skill = fx.loom_home.join("skills").join("probe-skill");
    fs::create_dir_all(&skill).unwrap();
    fs::write(skill.join("SKILL.md"), "---\nname: probe-skill\ndescription: probe\n---\nbody\n").unwrap();
}

#[test]
fn a_skills_failure_is_logged_without_a_path_reported_as_data_and_never_stops_the_spawn() {
    let fx = Fx::new("env-skills");
    store_with_one_skill(&fx);
    fs::write(fx.cwd.join(".claude"), "a file where the skills directory's parent must go").unwrap();
    let ctx = ctx(&fx);
    let (log, _guard) = capture();
    let run = run(&ctx, input(&fx, "s1"));
    assert!(run.result.is_ok(), "a skills failure must not stop the spawn: {:?}", run.result.as_ref().err());
    let reported = run.outcome.unwrap().report.skills_failed;
    assert!(reported.is_some(), "the failure is reported as data");
    let reported = reported.unwrap_or_default();
    let text = log.text();
    assert!(text.contains("[pty] injectSkills failed (non-fatal)"), "{text}");
    assert!(!text.contains(fx.cwd.to_str().unwrap()) && !reported.contains(fx.cwd.to_str().unwrap()), "{text} {reported}");
    assert!(fx.settings_dir.join("s1.json").is_file(), "the spawn went on to write its settings");
}

#[test]
fn a_clean_skills_delivery_reports_nothing() {
    let fx = Fx::new("env-skills-ok");
    store_with_one_skill(&fx);
    let ctx = ctx(&fx);
    let run = run(&ctx, input(&fx, "s1"));
    run.result.unwrap();
    assert_eq!(run.outcome.unwrap().report.skills_failed, None);
    assert!(fx.cwd.join(".claude").join("skills").join("probe-skill").join("SKILL.md").is_file());
}
