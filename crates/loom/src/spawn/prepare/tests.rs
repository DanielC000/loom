//! The prepare step against real temp directories: a fixture of its own home, engine home, working directory and hook assets, and a closure run the
//! way `start_with` runs it (on this thread, with a `Written` the test holds).

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use loom_contract::secret::Secret;
use loom_engine::{ClaudeDirs, EnvPlatform, HostLockPlatform, TrustError, TrustLock};
use loom_skills::inject::{InjectEnv, Injector};
use loom_skills::SkillStore;
use serde_json::{json, Value};

use super::*;
use crate::spawn::canonical_root::GitMainCheckoutRoot;
use crate::spawn::testing::{capture, Scratch};
use crate::spawn::trust_pause::TrustPause;
use crate::spawn::world::SpawnWorld;

mod deny;
mod env;
mod skills;
mod unsafe_roots;

const HOOK_TOKEN: &str = "hook-token-5f3a91";
const MCP_TOKEN: &str = "mcp-token-77c20b";

pub(crate) struct Fx {
    pub scratch: Scratch,
    pub cwd: PathBuf,
    pub assets: PathBuf,
    pub settings_dir: PathBuf,
    pub loom_home: PathBuf,
    pub claude_home: PathBuf,
}

impl Fx {
    pub fn new(name: &str) -> Self {
        let scratch = Scratch::new(name);
        let root = scratch.path().to_path_buf();
        let fx = Fx {
            cwd: root.join("work"),
            assets: root.join("assets"),
            settings_dir: root.join("loom").join("tmp").join("settings"),
            loom_home: root.join("loom"),
            claude_home: root.join("user"),
            scratch,
        };
        for dir in [&fx.cwd, &fx.assets, &fx.loom_home, &fx.claude_home] {
            fs::create_dir_all(dir).unwrap();
        }
        fx
    }

    pub fn claude_json(&self) -> PathBuf {
        self.claude_home.join(".claude.json")
    }

    pub fn claude_bin(&self) -> PathBuf {
        self.scratch.path().join("claude")
    }
}

pub(super) fn host_platform() -> EnvPlatform {
    if cfg!(windows) {
        EnvPlatform::Windows
    } else {
        EnvPlatform::Posix
    }
}

/// A pause that records what it was asked to sleep and sleeps not at all, with a fixed entropy.
pub(super) fn recorded_pause(entropy: u64) -> (TrustPause, Arc<Mutex<Vec<Duration>>>) {
    let slept = Arc::new(Mutex::new(Vec::new()));
    let record = Arc::clone(&slept);
    let pause = TrustPause { entropy: Box::new(move || entropy), sleep: Box::new(move |d| record.lock().unwrap().push(d)) };
    (pause, slept)
}

pub(super) fn raw_ctx(fx: &Fx, pause: TrustPause) -> PrepareCtx<HostLockPlatform> {
    let store = SkillStore::new(fx.loom_home.clone(), fx.assets.join("skills")).with_package_assets(Some(fx.assets.clone()));
    PrepareCtx {
        platform: host_platform(),
        dirs: ClaudeDirs::new(None, fx.claude_home.clone()),
        trust_lock: TrustLock::new(HostLockPlatform, 100, 2),
        trust_pause: pause,
        resolver: Box::new(GitMainCheckoutRoot),
        injector: Injector::new(InjectEnv::for_home(store, fx.scratch.path().join("worktrees"))),
        is_session_live: Box::new(|_| false),
        env_warnings: Default::default(),
        process_env: Vec::new(),
        settings_dir: fx.settings_dir.clone(),
        loom_home: fx.loom_home.clone(),
        project_work_root: fx.loom_home.join("project-work"),
        fs_retry_limit: 2,
        allow_unsafe_deny_roots: false,
    }
}

pub(crate) fn ctx(fx: &Fx) -> Arc<PrepareCtx<HostLockPlatform>> {
    Arc::new(raw_ctx(fx, recorded_pause(0).0))
}

struct NoRecorder;

impl loom_session::SessionRecorder for NoRecorder {
    fn record_busy(&self, _session_id: &str, _busy: bool) {}

    fn record_exit(&self, _session_id: &str, _exit: loom_session::ExitRecord) -> loom_session::RecordFuture {
        Box::pin(async { Ok(()) })
    }

    fn record_exit_failed(
        self: Arc<Self>,
        _session_id: &str,
        _exit: loom_session::ExitRecord,
        _info: loom_session::SpawnFailureInfo,
    ) -> loom_session::RecordFuture {
        Box::pin(async { Ok(()) })
    }
}

/// The boot-time `PrepareCtx` for a `LOOM_HOME` spelled `<root>/link/../.loom`, where `<root>/link` points into `<root>/target/sub`: `..` is
/// `<root>/target` on disk and `<root>` lexically, and both have a `.loom`. Returns the real `<root>`, or `None` when the host refuses the link.
pub(super) fn spelled_home_ctx(fx: &Fx) -> Option<(PathBuf, Arc<PrepareCtx<HostLockPlatform>>)> {
    let root = loom_engine::canonical_or_resolved(fx.scratch.path());
    let sub = root.join("target").join("sub");
    fs::create_dir_all(&sub).unwrap();
    fs::create_dir_all(root.join("target").join(".loom")).unwrap();
    fs::create_dir_all(root.join(".loom")).unwrap();
    if !loom_contract::test_support::link_dir(&sub, &root.join("link")) {
        return None;
    }
    let spelled = root.join("link").join("..").join(".loom").into_os_string();
    Some((root, ctx_from_env(fx, &spelled, &[])))
}

/// The context production builds (`start::prepare_ctx`) from an environment holding `LOOM_HOME=<home>` and `extra`.
pub(super) fn ctx_from_env(fx: &Fx, home: &std::ffi::OsStr, extra: &[(&str, &str)]) -> Arc<PrepareCtx<HostLockPlatform>> {
    let mut vars = vec![
        (std::ffi::OsString::from("LOOM_HOME"), home.to_owned()),
        (std::ffi::OsString::from(if cfg!(windows) { "USERPROFILE" } else { "HOME" }), fx.claude_home.as_os_str().to_owned()),
    ];
    vars.extend(extra.iter().map(|(name, value)| (std::ffi::OsString::from(name), std::ffi::OsString::from(value))));
    let env = crate::env::Env::from_vars(vars, None).unwrap();
    let skills = SkillStore::new(env.home.clone(), fx.assets.join("skills")).with_package_assets(Some(fx.assets.clone()));
    let registry = loom_session::SessionRegistry::new(Arc::new(NoRecorder));
    Arc::new(crate::start::prepare_ctx(&env, &skills, registry))
}

pub(crate) fn input(fx: &Fx, session_id: &str) -> PrepareInput {
    PrepareInput {
        session_id: session_id.to_owned(),
        role: Some(SessionRole::Worker),
        cwd: fx.cwd.clone(),
        project: None,
        vault_path: None,
        doc_lint: false,
        port: 4317,
        hook_token: Secret::from(HOOK_TOKEN.to_owned()),
        mcp_token: Some(Secret::from(MCP_TOKEN.to_owned())),
        claude_bin: Some(fx.claude_bin()),
        claude_version: Some("2.1.200".to_owned()),
        hook_assets: Some(fx.assets.clone()),
        skills: None,
        granted_capabilities: Vec::new(),
        permission: PermissionInput {
            mode: loom_contract::enums::PermissionMode::AcceptEdits,
            allow: vec!["Read".to_owned()],
            deny: vec!["Bash(rm:*)".to_owned()],
        },
        extra_allow: Vec::new(),
        startup_mode_cycles: None,
        resume_mode_target: None,
        resume: None,
        model: None,
        session_name: None,
        disallow: DisallowInput::default(),
        mcp_servers: json!({ "loom-tasks": { "type": "http", "url": "http://127.0.0.1:4317/mcp/s" } }),
        session_env: Vec::new(),
        credential_env: BTreeMap::new(),
        scratch_dir: fx.scratch.path().join("session-scratch"),
        now_iso: "2026-01-01T00:00:00.000Z".to_owned(),
        cols: 120,
        rows: 40,
        world: SpawnWorld { role: Some(SessionRole::Worker), ..SpawnWorld::default() },
    }
}

/// One closure run: what it returned, what it sent, and the guard that removes the tracked files when it drops.
pub(super) struct Run {
    pub result: Result<SpawnSpec, PrepareError>,
    pub outcome: Option<PrepareOutcome>,
    pub written: Written,
}

pub(super) fn run(ctx: &Arc<PrepareCtx<HostLockPlatform>>, input: PrepareInput) -> Run {
    let (prepare, receiver) = prepare_claude_spawn(Arc::clone(ctx), input, |_| {});
    let mut written = Written::default();
    let result = prepare(&mut written);
    Run { result, outcome: receiver.try_recv().ok(), written }
}

pub(super) fn settings_of(path: &Path) -> Value {
    serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
}

pub(super) fn strings(value: &Value) -> Vec<String> {
    value.as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_owned()).collect()
}

fn value_after<'a>(args: &'a [String], flag: &str) -> &'a str {
    let at = args.iter().position(|a| a == flag).unwrap_or_else(|| panic!("no {flag} in {args:?}"));
    &args[at + 1]
}

fn files_in(dir: &Path) -> Vec<String> {
    match fs::read_dir(dir) {
        Ok(entries) => entries.map(|e| e.unwrap().file_name().into_string().unwrap()).collect(),
        Err(_) => Vec::new(),
    }
}

#[test]
fn a_spawn_trusts_the_directory_writes_both_files_and_returns_the_spec() {
    let fx = Fx::new("prep-ok");
    let ctx = ctx(&fx);
    let run = run(&ctx, input(&fx, "s1"));
    let spec = run.result.unwrap();
    let files = run.outcome.unwrap().files.unwrap();
    assert!(files.settings.is_file() && files.mcp_config.is_file());
    assert_eq!((spec.program.clone(), spec.cwd.clone(), spec.cols, spec.rows), (fx.claude_bin(), fx.cwd.clone(), 120, 40));
    assert_eq!(value_after(&spec.args, "--settings"), files.settings.to_str().unwrap());
    assert_eq!(value_after(&spec.args, "--mcp-config"), files.mcp_config.to_str().unwrap());
    assert_eq!(value_after(&spec.args, "--permission-mode"), "acceptEdits");
    assert!(!spec.args.iter().any(|a| a.contains(MCP_TOKEN) || a.contains(HOOK_TOKEN)), "a token reached the command line");

    let settings = settings_of(&files.settings);
    assert_eq!(settings["permissions"]["defaultMode"], "acceptEdits");
    assert_eq!(strings(&settings["permissions"]["allow"]), ["Read", "mcp__loom-orchestration"]);
    assert_eq!(strings(&settings["permissions"]["deny"])[0], "Bash(rm:*)");
    assert!(settings["hooks"]["SessionStart"].is_array());

    let key = loom_engine::resolve(&fx.cwd).to_str().unwrap().replace('\\', "/");
    let config: Value = serde_json::from_str(&fs::read_to_string(fx.claude_json()).unwrap()).unwrap();
    assert_eq!(config["projects"][key.as_str()]["hasTrustDialogAccepted"], true);
}

#[test]
fn a_missing_claude_executable_refuses_before_anything_is_written() {
    let fx = Fx::new("prep-nobin");
    let ctx = ctx(&fx);
    let mut input = input(&fx, "s1");
    input.claude_bin = None;
    let Run { result, outcome, written } = run(&ctx, input);
    drop(written);
    assert!(matches!(result, Err(PrepareError::ClaudeBinMissing)));
    assert!(outcome.unwrap().files.is_none());
    assert!(!fx.claude_json().exists() && files_in(&fx.settings_dir).is_empty());
}

#[test]
fn a_corrupt_engine_config_is_refused_once_after_one_pause_and_left_untouched() {
    let fx = Fx::new("prep-corrupt");
    fs::write(fx.claude_json(), "{ \"projects\": ").unwrap();
    let (pause, slept) = recorded_pause(7);
    let ctx = Arc::new(raw_ctx(&fx, pause));
    let Run { result, outcome, written } = run(&ctx, input(&fx, "s1"));
    drop(written);
    assert!(
        matches!(result, Err(PrepareError::TrustConfig(TrustFailure::Unreadable))),
        "a corrupt config is the one refusal: {:?}",
        result.as_ref().err()
    );
    let error = result.map(|_| ()).unwrap_err();
    assert!(!error.to_string().contains(fx.claude_home.to_str().unwrap()), "{error}");
    assert_eq!(slept.lock().unwrap().clone(), [Duration::from_millis(157)], "ONE pause before the one retry");
    assert_eq!(fs::read_to_string(fx.claude_json()).unwrap(), "{ \"projects\": ");
    assert!(outcome.unwrap().files.is_none());
    assert!(files_in(&fx.settings_dir).is_empty(), "no file is written once the trust write is refused");
}

#[test]
fn the_retry_pause_is_the_entropy_mapped_onto_150_to_400_milliseconds() {
    for (entropy, expected) in [(0, 150), (250, 400), (251, 150), (u64::MAX, 150 + u64::MAX % 251)] {
        let fx = Fx::new(&format!("prep-pause-{entropy}"));
        fs::write(fx.claude_json(), "not json").unwrap();
        let (pause, slept) = recorded_pause(entropy);
        let ctx = Arc::new(raw_ctx(&fx, pause));
        drop(run(&ctx, input(&fx, "s1")));
        assert_eq!(slept.lock().unwrap().clone(), [Duration::from_millis(expected)], "entropy {entropy}");
    }
}

#[test]
fn a_config_that_heals_during_the_pause_lets_the_second_attempt_succeed() {
    let fx = Fx::new("prep-heal");
    fs::write(fx.claude_json(), "{ broken").unwrap();
    let claude_json = fx.claude_json();
    let pause = TrustPause { entropy: Box::new(|| 0), sleep: Box::new(move |_| fs::write(&claude_json, "{}").unwrap()) };
    let ctx = Arc::new(raw_ctx(&fx, pause));
    let run = run(&ctx, input(&fx, "s1"));
    run.result.unwrap();
    assert!(fs::read_to_string(fx.claude_json()).unwrap().contains("hasTrustDialogAccepted"));
}

#[test]
fn a_lock_that_cannot_be_taken_is_reported_as_data_and_the_spawn_still_goes() {
    let fx = Fx::new("prep-degraded");
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis();
    let lock = format!("{}.loom-lock", fx.claude_json().display());
    fs::write(&lock, format!("{{\"pid\":{},\"acquiredAt\":{now}}}", std::process::id())).unwrap();
    let ctx = ctx(&fx);
    let run = run(&ctx, input(&fx, "s1"));
    run.result.unwrap();
    let degraded = run.outcome.unwrap().report.trust_lock_degraded;
    assert!(degraded.as_ref().is_some_and(|d| !d.reason.is_empty()), "the degrade is reported with its reason: {degraded:?}");
    assert!(fs::read_to_string(fx.claude_json()).unwrap().contains("hasTrustDialogAccepted"), "the trust write still happened");
}

#[test]
fn a_free_lock_reports_no_degrade() {
    let fx = Fx::new("prep-undegraded");
    let ctx = ctx(&fx);
    let run = run(&ctx, input(&fx, "s1"));
    run.result.unwrap();
    assert_eq!(run.outcome.unwrap().report.trust_lock_degraded, None);
}

#[test]
fn missing_hook_assets_refuse_once_and_leave_no_settings_file() {
    let fx = Fx::new("prep-noassets");
    let ctx = ctx(&fx);
    let mut input = input(&fx, "s1");
    input.hook_assets = None;
    let Run { result, written, .. } = run(&ctx, input);
    drop(written);
    assert!(matches!(result, Err(PrepareError::HookAssetsMissing)));
    assert!(files_in(&fx.settings_dir).is_empty());
}

#[test]
fn a_relative_hook_assets_directory_is_refused_and_leaves_no_settings_file() {
    let fx = Fx::new("prep-relassets");
    let ctx = ctx(&fx);
    let mut input = input(&fx, "s1");
    input.hook_assets = Some(PathBuf::from("assets"));
    let Run { result, written, .. } = run(&ctx, input);
    drop(written);
    assert!(matches!(result, Err(PrepareError::SettingsRejected(_))), "{:?}", result.as_ref().err());
    assert!(files_in(&fx.settings_dir).is_empty());
}

#[test]
fn a_failing_mcp_config_write_removes_the_settings_file_already_written() {
    let fx = Fx::new("prep-mcpfail");
    let ctx = ctx(&fx);
    fs::create_dir_all(fx.settings_dir.join("s1.mcp-config.json")).unwrap();
    let Run { result, written, .. } = run(&ctx, input(&fx, "s1"));
    assert!(matches!(result, Err(PrepareError::FileWrite(_))), "{:?}", result.as_ref().err());
    assert!(fx.settings_dir.join("s1.json").exists(), "the settings file was written before the failing step");
    drop(written);
    assert!(!fx.settings_dir.join("s1.json").exists(), "a failed start leaves no settings file (it holds the hook token)");
}

#[test]
fn a_real_mcp_token_forces_the_file_even_with_no_capability_secret() {
    let fx = Fx::new("prep-mcpfile");
    let ctx = ctx(&fx);
    let run = run(&ctx, input(&fx, "s1"));
    let spec = run.result.unwrap();
    assert!(value_after(&spec.args, "--mcp-config").ends_with("s1.mcp-config.json"));
    assert!(fx.settings_dir.join("s1.mcp-config.json").is_file());
}

#[test]
fn with_no_token_and_no_secret_the_servers_ride_the_command_line_and_a_stale_file_goes() {
    let fx = Fx::new("prep-mcpinline");
    let ctx = ctx(&fx);
    fs::create_dir_all(&fx.settings_dir).unwrap();
    let stale = fx.settings_dir.join("s1.mcp-config.json");
    fs::write(&stale, "stale").unwrap();
    let mut input = input(&fx, "s1");
    input.mcp_token = None;
    let run = run(&ctx, input);
    let spec = run.result.unwrap();
    assert!(value_after(&spec.args, "--mcp-config").starts_with("{\"mcpServers\":"), "{:?}", spec.args);
    assert!(!stale.exists(), "a secret-free spawn removes the file a prior spawn of this id left");
}

#[test]
fn a_secret_in_the_map_alone_forces_the_file_whether_it_is_an_env_value_or_a_header() {
    let carriers = [
        ("env", json!({ "cap": { "type": "stdio", "command": "x", "env": { "API_KEY": "env-secret-4471" } } })),
        (
            "headers",
            json!({ "cap": { "type": "http", "url": "http://127.0.0.1:1/mcp", "headers": { "Authorization": "Bearer hdr-secret-9102" } } }),
        ),
    ];
    for (block, servers) in carriers {
        let fx = Fx::new(&format!("prep-mcpsecret-{block}"));
        let ctx = ctx(&fx);
        let mut input = input(&fx, "s1");
        input.mcp_token = None;
        input.mcp_servers = servers;
        let run = run(&ctx, input);
        let spec = run.result.as_ref().unwrap();
        assert!(value_after(&spec.args, "--mcp-config").ends_with("s1.mcp-config.json"), "{block}: {:?}", spec.args);
        assert!(!spec.args.iter().any(|a| a.contains("-secret-")), "{block}: a secret reached the command line");
        let file = fx.settings_dir.join("s1.mcp-config.json");
        assert!(fs::read_to_string(&file).unwrap().contains("-secret-"), "{block}: the file carries the map");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600, "{block}");
        }
    }
}

#[test]
fn a_world_read_for_another_role_is_refused_before_anything_is_written() {
    let fx = Fx::new("prep-worldrole");
    let ctx = ctx(&fx);
    let mut input = input(&fx, "s1");
    input.world.role = Some(SessionRole::Manager);
    let Run { result, outcome, written } = run(&ctx, input);
    drop(written);
    assert!(matches!(result, Err(PrepareError::WorldRoleMismatch)), "{:?}", result.as_ref().err());
    assert!(outcome.unwrap().files.is_none());
    assert!(!fx.claude_json().exists() && files_in(&fx.settings_dir).is_empty());

    let mut no_role = self::input(&fx, "s2");
    no_role.role = None;
    assert!(matches!(run(&ctx, no_role).result, Err(PrepareError::WorldRoleMismatch)), "a roleless spawn is not served a worker's world");
}

#[test]
fn a_world_read_for_another_project_is_refused_before_anything_is_written() {
    let fx = Fx::new("prep-worldproject");
    let ctx = ctx(&fx);
    let project = |id: &str| Some(ProjectRef { id: id.to_owned(), name: None });
    let mut input = input(&fx, "s1");
    input.project = project("project-b");
    input.world.project_id = Some("project-a".to_owned());
    let Run { result, outcome, written } = run(&ctx, input);
    drop(written);
    assert!(matches!(result, Err(PrepareError::WorldProjectMismatch)), "{:?}", result.as_ref().err());
    assert!(outcome.unwrap().files.is_none());
    assert!(!fx.claude_json().exists() && files_in(&fx.settings_dir).is_empty());

    let mut unread = self::input(&fx, "s2");
    unread.project = project("project-b");
    assert!(
        matches!(run(&ctx, unread).result, Err(PrepareError::WorldProjectMismatch)),
        "a world read for no project does not serve a spawn bound to one"
    );

    let mut projectless = self::input(&fx, "s3");
    projectless.world.project_id = Some("project-a".to_owned());
    assert!(
        matches!(run(&ctx, projectless).result, Err(PrepareError::WorldProjectMismatch)),
        "a world read for a project does not serve a spawn bound to none"
    );
}

#[test]
fn a_world_read_for_the_spawns_own_project_is_accepted() {
    let fx = Fx::new("prep-worldown");
    let ctx = ctx(&fx);
    let mut input = input(&fx, "s1");
    input.project = Some(ProjectRef { id: "project-b".to_owned(), name: None });
    input.world.project_id = Some("project-b".to_owned());
    let run = run(&ctx, input);
    assert!(run.result.is_ok(), "{:?}", run.result.as_ref().err());
}

#[test]
fn the_skills_the_session_claims_are_carried_for_the_permission_scan() {
    let fx = Fx::new("prep-claims");
    let skill = fx.loom_home.join("skills").join("probe-skill");
    fs::create_dir_all(&skill).unwrap();
    fs::write(skill.join("SKILL.md"), "---\nname: probe-skill\ndescription: probe\n---\nbody\n").unwrap();
    let ctx = ctx(&fx);
    let report = run(&ctx, input(&fx, "s1")).outcome.unwrap().report;
    assert_eq!(report.claimed_names, ["probe-skill"]);
    assert_eq!(report.claimed_fingerprints.iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>(), ["probe-skill"]);
    assert!(report.claimed_fingerprints.iter().all(|(_, fingerprint)| !fingerprint.is_empty()));
}

#[test]
fn the_boot_mode_the_disallow_list_and_the_name_flag_follow_their_inputs() {
    let fx = Fx::new("prep-argv");
    let ctx = ctx(&fx);
    let mut input = input(&fx, "s1");
    input.startup_mode_cycles = Some(2.0);
    input.session_name = Some("my session".to_owned());
    let run = run(&ctx, input);
    let spec = run.result.unwrap();
    assert_eq!(value_after(&spec.args, "--permission-mode"), "auto");
    assert_eq!(settings_of(&run.outcome.unwrap().files.unwrap().settings)["permissions"]["defaultMode"], "auto");
    assert_eq!(value_after(&spec.args, "-n"), "my session");
    let disallowed = spec.args.iter().position(|a| a == "--disallowedTools").unwrap();
    assert_eq!(spec.args[disallowed + 1], "AskUserQuestion");
    assert!(spec.args.iter().position(|a| a == "--strict-mcp-config").unwrap() > disallowed);
}

#[test]
fn an_installed_claude_too_old_for_the_name_flag_gets_none() {
    let fx = Fx::new("prep-oldname");
    let ctx = ctx(&fx);
    let mut input = input(&fx, "s1");
    input.claude_version = Some("2.1.10".to_owned());
    input.session_name = Some("my session".to_owned());
    assert!(!run(&ctx, input).result.unwrap().args.iter().any(|a| a == "-n"));
}

#[test]
fn a_command_line_over_the_windows_limit_is_refused_and_removes_its_files() {
    let fx = Fx::new("prep-toolong");
    let mut raw = raw_ctx(&fx, recorded_pause(0).0);
    raw.platform = EnvPlatform::Windows;
    let ctx = Arc::new(raw);
    let mut input = input(&fx, "s1");
    input.mcp_token = None;
    input.mcp_servers = json!({ "big": { "type": "http", "url": format!("http://127.0.0.1:1/{}", "x".repeat(40_000)) } });
    let Run { result, written, .. } = run(&ctx, input);
    assert!(matches!(result, Err(PrepareError::CommandLine(_))), "{:?}", result.as_ref().err());
    drop(written);
    assert!(files_in(&fx.settings_dir).is_empty());
}

#[test]
fn a_cmd_claude_with_a_cmd_exe_operator_in_its_model_is_refused_by_name_and_removes_its_files() {
    let fx = Fx::new("prep-cmdexe");
    let mut raw = raw_ctx(&fx, recorded_pause(0).0);
    raw.platform = EnvPlatform::Windows;
    let ctx = Arc::new(raw);
    let mut input = input(&fx, "s1");
    input.claude_bin = Some(PathBuf::from(r"C:\npm\claude.cmd"));
    input.model = Some("x&calc".to_owned());
    let Run { result, written, .. } = run(&ctx, input);
    let Err(PrepareError::CommandLine(refusal)) = result else {
        panic!("expected a command-line refusal, got {:?}", result.as_ref().err())
    };
    let shown = refusal.to_string();
    assert!(shown.contains("(the value of --model)") && shown.contains("cmd.exe") && !shown.contains("calc"), "{shown}");
    drop(written);
    assert!(files_in(&fx.settings_dir).is_empty());
}

#[test]
fn the_same_model_on_a_native_claude_exe_is_not_refused() {
    let fx = Fx::new("prep-exe-model");
    let mut raw = raw_ctx(&fx, recorded_pause(0).0);
    raw.platform = EnvPlatform::Windows;
    let ctx = Arc::new(raw);
    let mut input = input(&fx, "s1");
    input.claude_bin = Some(PathBuf::from(r"C:\bin\claude.exe"));
    input.model = Some("x&calc".to_owned());
    assert!(run(&ctx, input).result.is_ok());
}

#[test]
fn a_trust_error_names_its_kind_and_never_its_path() {
    let error = TrustError::Unreadable { path: PathBuf::from("/secret/home/.claude.json"), reason: "it is truncated".to_owned() };
    let shown = PrepareError::TrustConfig(TrustFailure::from(&error)).to_string();
    assert!(!shown.contains("secret") && !shown.contains("truncated"), "{shown}");
}

#[test]
fn a_shape_failure_is_logged_without_the_context_that_names_the_file() {
    let (log, _guard) = capture();
    let violations = loom_engine::hooks_shape_violations(&json!({ "Stop": "not an array" }));
    let refused = settings_refusal("sess-9")(SettingsError::InvalidHooks {
        context: format!("writeSessionSettings(sess-9) read-back from /secret/{HOOK_TOKEN}.json"),
        violations,
    });
    assert!(matches!(refused, PrepareError::SettingsInvalid));
    let text = log.text();
    assert!(text.contains("[pty][settings-invalid] sess-9") && text.contains("Stop: not an array of groups (got string)"), "{text}");
    assert!(!text.contains("secret") && !text.contains(HOOK_TOKEN), "{text}");
}
