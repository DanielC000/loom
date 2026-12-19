//! The boot's unsafe-deny-root warnings (card 8e5b85c0): one warn per unsafe root, once, right after the directories exist and before the skills
//! seed; a safe root says nothing; the opt-out only changes the wording.

use std::ffi::OsString;

use loom_engine::{claude_config_dir_unsafe_deny_root_boot_line, loom_home_unsafe_deny_root_boot_line, EnvPlatform};

use super::*;
use crate::spawn::testing::capture;

const HOME_LINE: &str = "[boot] LOOM_HOME \"";
const CONFIG_LINE: &str = "[boot] CLAUDE_CONFIG_DIR \"";

struct Scene {
    scratch: TempHome,
    env: Env,
    home: String,
    config_dir: String,
}

fn scene(name: &str, home_dir: &str, config_dir: Option<&str>, allow_unsafe: bool) -> Scene {
    let scratch = TempHome(std::env::temp_dir().join(format!("loom-denyroots-{name}-{}", std::process::id())));
    std::fs::remove_dir_all(&scratch.0).unwrap_or_default();
    let mut env = agent_env(&scratch.0, &scratch.0.join(home_dir), &scratch.0.join("real").join(".loom"));
    env.home = scratch.0.join(home_dir);
    env.allow_unsafe_deny_roots = allow_unsafe;
    let config_dir = config_dir.map(|dir| scratch.0.join(dir).to_string_lossy().into_owned());
    if let Some(dir) = &config_dir {
        env.inherited.0.push((OsString::from("CLAUDE_CONFIG_DIR"), OsString::from(dir)));
    }
    let home = env.home.to_string_lossy().into_owned();
    Scene { scratch, env, home, config_dir: config_dir.unwrap_or_default() }
}

async fn boot(scene: &Scene) -> (String, Vec<Step>) {
    let (log, _capture) = capture();
    let prepared = prepare_with(&scene.env, &BootProgress::default(), || {}, || {})
        .await
        .unwrap_or_else(|e| unreachable!("the boot was refused: {e:#}"));
    let trace = prepared.trace.clone();
    prepared.store.close().await;
    (log.text(), trace)
}

fn line_count(log: &str, marker: &str) -> usize {
    log.matches(marker).count()
}

fn follows_ensure_dirs(trace: &[Step]) -> bool {
    let at = |step| trace.iter().position(|s| *s == step);
    at(Step::EnsureDirs).map(|i| i + 1) == at(Step::WarnUnsafeDenyRoots) && at(Step::WarnUnsafeDenyRoots) < at(Step::SeedGlobalSkills)
}

#[tokio::test]
async fn an_unsafe_home_warns_once_with_the_refusal_wording_and_after_ensure_dirs() {
    let scene = scene("home-off", "hom[e]", None, false);
    let (log, trace) = boot(&scene).await;
    let expected = loom_home_unsafe_deny_root_boot_line(&[&scene.home], EnvPlatform::current(), false).unwrap();
    assert_eq!(line_count(&log, &expected), 1, "{log}");
    assert_eq!(line_count(&log, HOME_LINE), 1, "{log}");
    assert!(log.contains("will be REFUSED"), "{log}");
    assert_eq!(line_count(&log, CONFIG_LINE), 0, "{log}");
    assert!(follows_ensure_dirs(&trace), "{trace:?}");
    drop(scene.scratch);
}

#[tokio::test]
async fn an_unsafe_config_dir_warns_once_and_the_opt_out_changes_only_the_wording() {
    let scene = scene("config-on", "home", Some("#c"), false);
    let (log, trace) = boot(&scene).await;
    let expected = claude_config_dir_unsafe_deny_root_boot_line(Some(&scene.config_dir), EnvPlatform::current(), false).unwrap();
    assert_eq!(line_count(&log, &expected), 1, "{log}");
    assert_eq!(line_count(&log, CONFIG_LINE), 1, "{log}");
    assert_eq!(line_count(&log, HOME_LINE), 0, "{log}");
    assert!(follows_ensure_dirs(&trace), "{trace:?}");

    let allowed = self::scene("config-allowed", "home", Some("#c"), true);
    let (log, _) = boot(&allowed).await;
    let expected = claude_config_dir_unsafe_deny_root_boot_line(Some(&allowed.config_dir), EnvPlatform::current(), true).unwrap();
    assert_eq!(line_count(&log, &expected), 1, "{log}");
    assert!(log.contains("sessions will spawn"), "{log}");
    drop((scene.scratch, allowed.scratch));
}

#[tokio::test]
async fn both_unsafe_roots_warn_home_first_and_the_opt_out_still_warns() {
    let scene = scene("both-on", "hom[e]", Some("#c"), true);
    let (log, _) = boot(&scene).await;
    let home = loom_home_unsafe_deny_root_boot_line(&[&scene.home], EnvPlatform::current(), true).unwrap();
    let config = claude_config_dir_unsafe_deny_root_boot_line(Some(&scene.config_dir), EnvPlatform::current(), true).unwrap();
    let (at_home, at_config) = (log.find(&home), log.find(&config));
    assert!(at_home.is_some() && at_config.is_some() && at_home < at_config, "{log}");
    assert_eq!(line_count(&log, HOME_LINE) + line_count(&log, CONFIG_LINE), 2, "{log}");
    drop(scene.scratch);
}

#[tokio::test]
async fn safe_roots_say_nothing() {
    let scene = scene("safe", "home", Some("config"), false);
    let (log, trace) = boot(&scene).await;
    assert_eq!(line_count(&log, HOME_LINE) + line_count(&log, CONFIG_LINE), 0, "{log}");
    assert!(follows_ensure_dirs(&trace), "the step runs even when it has nothing to say: {trace:?}");
    drop(scene.scratch);
}

/// The glob character is only in the realpath: the raw home is safe and is a link to a directory whose name holds `[`.
#[tokio::test]
async fn a_safe_home_that_is_a_link_to_an_unsafe_directory_names_its_realpath() {
    let scratch = TempHome(std::env::temp_dir().join(format!("loom-denyroots-link-{}", std::process::id())));
    std::fs::remove_dir_all(&scratch.0).unwrap_or_default();
    let (target, link) = (scratch.0.join("ta[r]get"), scratch.0.join("x"));
    std::fs::create_dir_all(&target).unwrap();
    if !link_dir(&target, &link) {
        return;
    }
    let mut env = agent_env(&scratch.0, &link.join(".loom"), &scratch.0.join("real").join(".loom"));
    env.home = link.join(".loom");
    let raw = env.home.to_string_lossy().into_owned();
    let scene = Scene { scratch, env, home: raw.clone(), config_dir: String::new() };
    let (log, _trace) = boot(&scene).await;
    assert_eq!(line_count(&log, HOME_LINE), 1, "{log}");
    assert!(log.contains("ta[r]get") && log.contains("contains the character '['"), "the realpath is named: {log}");
    assert!(!log.contains(&format!("{HOME_LINE}{raw}\"")), "not the raw spelling: {log}");
    drop(scene.scratch);
}
