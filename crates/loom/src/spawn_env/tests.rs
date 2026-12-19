use std::cell::RefCell;

use loom_engine::SpawnEnvWarnings;
use loom_keys::{resolve_credential_session_env, CredentialSource, CredentialSourceStore};

use super::*;

const POSIX: EnvPlatform = EnvPlatform::Posix;
const WINDOWS: EnvPlatform = EnvPlatform::Windows;
const PINNED: [&str; 4] = [MCP_TOKEN_ENV_VAR, SCRATCH_DIR_ENV_VAR, DAEMON_HOME_ENV_VAR, PROJECT_WORK_DIR_ENV_VAR];

fn pairs(items: &[(&str, &str)]) -> Vec<(String, String)> {
    items.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect()
}

fn get<'a>(env: &'a [(String, String)], key: &str) -> Option<&'a str> {
    env.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
}

fn spellings(env: &[(String, String)], name: &str) -> Vec<String> {
    env.iter().filter(|(k, _)| k.to_uppercase() == name).map(|(k, v)| format!("{k}={v}")).collect()
}

struct Case {
    process: Vec<(String, String)>,
    credentials: BTreeMap<String, Secret>,
    session: Vec<(String, String)>,
    harness: Harness,
    platform: EnvPlatform,
    token: Option<Secret>,
    project: Option<&'static str>,
}

fn case(platform: EnvPlatform) -> Case {
    Case {
        process: Vec::new(),
        credentials: BTreeMap::new(),
        session: Vec::new(),
        harness: Harness::Claude,
        platform,
        token: Some(Secret::from("tok-REAL")),
        project: Some("/p/proj"),
    }
}

fn codex(platform: EnvPlatform) -> Case {
    Case { harness: Harness::Codex, ..case(platform) }
}

impl Case {
    fn process(mut self, items: &[(&str, &str)]) -> Self {
        self.process = pairs(items);
        self
    }

    fn session(mut self, items: &[(&str, &str)]) -> Self {
        self.session = pairs(items);
        self
    }

    fn build(&self) -> SpawnEnv {
        build_session_env(&SessionEnvInput {
            process_env: &self.process,
            credential_env: &self.credentials,
            session_env: &self.session,
            cwd: "/w/tree",
            harness: self.harness,
            platform: self.platform,
            mcp_token: self.token.as_ref(),
            scratch_dir: "/s/sess",
            loom_home: "/h/.loom",
            project_work_dir: self.project,
        })
    }

    fn env(&self) -> Vec<(String, String)> {
        self.build().env
    }
}

// ec605505: GIT_OPTIONAL_LOCKS=0, and no Loom-made GIT_CONFIG_*

#[test]
fn every_session_env_for_either_harness_on_either_os_disables_optional_git_locks_and_adds_no_git_config() {
    for platform in [POSIX, WINDOWS] {
        for c in [case(platform), codex(platform)] {
            let env = c.env();
            assert_eq!(get(&env, "GIT_OPTIONAL_LOCKS"), Some("0"), "{:?} {platform:?}", c.harness);
            let config: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).filter(|k| k.to_uppercase().starts_with("GIT_CONFIG_")).collect();
            assert!(config.is_empty(), "{:?} {platform:?}: {config:?}", c.harness);
        }
    }
}

#[test]
fn a_project_session_env_override_of_optional_git_locks_wins_for_either_harness() {
    for c in [case(POSIX), codex(POSIX), case(WINDOWS), codex(WINDOWS)] {
        let c = c.process(&[("GIT_OPTIONAL_LOCKS", "2")]).session(&[("GIT_OPTIONAL_LOCKS", "1")]);
        assert_eq!(get(&c.env(), "GIT_OPTIONAL_LOCKS"), Some("1"), "{:?} {:?}", c.harness, c.platform);
    }
}

// O14: LOOM_MCP_TOKEN

#[test]
fn a_claude_childs_token_rides_env_on_windows_only_and_only_when_there_is_one() {
    assert_eq!(get(&case(WINDOWS).env(), MCP_TOKEN_ENV_VAR), Some("tok-REAL"));
    assert_eq!(get(&case(POSIX).env(), MCP_TOKEN_ENV_VAR), None, "on POSIX the 0600 file carries it");
    for platform in [POSIX, WINDOWS] {
        let mut c = codex(platform);
        c.token = None;
        assert_eq!(get(&c.env(), MCP_TOKEN_ENV_VAR), None, "{platform:?} no token");
        c.token = Some(Secret::from(""));
        assert_eq!(get(&c.env(), MCP_TOKEN_ENV_VAR), None, "{platform:?} empty token");
    }
}

#[test]
fn a_codex_childs_token_rides_env_on_every_os_whenever_there_is_one() {
    for platform in [POSIX, WINDOWS] {
        assert_eq!(get(&codex(platform).env(), MCP_TOKEN_ENV_VAR), Some("tok-REAL"), "{platform:?}");
    }
    assert!(token_rides_env(Harness::Codex, POSIX));
    assert!(!token_rides_env(Harness::Claude, POSIX));
    assert!(token_rides_env(Harness::Claude, WINDOWS));
}

#[test]
fn a_token_that_does_not_ride_leaves_the_name_absent_whatever_the_daemon_or_session_env_hold() {
    let c = case(POSIX).process(&[("LOOM_MCP_TOKEN", "from-daemon")]).session(&[("LOOM_MCP_TOKEN", "from-session")]);
    assert!(spellings(&c.env(), MCP_TOKEN_ENV_VAR).is_empty());
    for platform in [POSIX, WINDOWS] {
        let mut c = codex(platform).process(&[("LOOM_MCP_TOKEN", "from-daemon")]).session(&[("LOOM_MCP_TOKEN", "from-session")]);
        c.token = None;
        assert!(spellings(&c.env(), MCP_TOKEN_ENV_VAR).is_empty(), "{platform:?} with no token");
    }
}

#[test]
fn a_spawn_envs_debug_names_its_variables_and_never_prints_a_secret() {
    let mut c = codex(POSIX);
    c.credentials.insert("GH_TOKEN".into(), Secret::from("cred-LEAK"));
    let shown = format!("{:?}", c.build());
    for secret in ["tok-REAL", "cred-LEAK"] {
        assert!(!shown.contains(secret), "{shown}");
    }
    assert!(shown.contains(MCP_TOKEN_ENV_VAR) && shown.contains("GH_TOKEN"), "the names stay: {shown}");
}

#[test]
fn the_log_lines_for_a_session_env_entry_the_spawn_drops_never_carry_its_value() {
    let c = case(WINDOWS).session(&[
        ("CLAUDE_CONFIG_DIR", "cfg-LEAK"),
        ("ANTHROPIC_API_KEY=sk-LEAK", "v-LEAK"),
        ("LOOM_ALLOW_REAL_HOME_IN_SESSION", "1-LEAK"),
        ("ANTHROPIC_BASE_URL", "base-LEAK"),
    ]);
    let spawn = c.build();
    let lines = SpawnEnvWarnings::default().lines(&spawn.notes, "/w/tree");
    assert!(lines.iter().any(|l| l.contains("CLAUDE_CONFIG_DIR")), "{lines:?}");
    assert!(lines.iter().any(|l| l.contains("ANTHROPIC_API_KEY=<…>")), "an invalid entry is named by its prefix: {lines:?}");
    assert!(lines.iter().any(|l| l.contains("LOOM_ALLOW_REAL_HOME_IN_SESSION")), "{lines:?}");
    for line in &lines {
        for leak in ["-LEAK", "sk-"] {
            assert!(!line.contains(leak), "{line}");
        }
    }
}

// O16: the pinned values win over the daemon env and sessionEnv

#[test]
fn every_pinned_name_is_overwritten_by_the_daemons_value_over_the_daemon_env_and_session_env() {
    for platform in [POSIX, WINDOWS] {
        let c = codex(platform).process(&PINNED.map(|n| (n, "from-daemon"))).session(&PINNED.map(|n| (n, "from-session")));
        let env = c.env();
        assert_eq!(spellings(&env, MCP_TOKEN_ENV_VAR), ["LOOM_MCP_TOKEN=tok-REAL"], "{platform:?}");
        assert_eq!(spellings(&env, SCRATCH_DIR_ENV_VAR), ["LOOM_SCRATCH_DIR=/s/sess"], "{platform:?}");
        assert_eq!(spellings(&env, DAEMON_HOME_ENV_VAR), ["LOOM_DAEMON_HOME=/h/.loom"], "{platform:?}");
        assert_eq!(spellings(&env, PROJECT_WORK_DIR_ENV_VAR), ["LOOM_PROJECT_WORK_DIR=/p/proj"], "{platform:?}");
    }
}

#[test]
fn a_session_with_no_project_has_no_project_work_dir_even_if_session_env_names_one() {
    for platform in [POSIX, WINDOWS] {
        let mut c = case(platform).session(&[("LOOM_PROJECT_WORK_DIR", "/evil")]);
        c.project = None;
        assert!(spellings(&c.env(), PROJECT_WORK_DIR_ENV_VAR).is_empty(), "{platform:?}");
    }
}

#[test]
fn on_windows_every_case_variant_of_a_pinned_name_is_removed_before_the_value_is_set() {
    let variants: Vec<(String, &str)> = PINNED.iter().flat_map(|n| [n.to_lowercase(), title_case(n)]).map(|k| (k, "stale")).collect();
    let items: Vec<(&str, &str)> = variants.iter().map(|(k, v)| (k.as_str(), *v)).collect();
    let env = case(WINDOWS).process(&items).session(&items).env();
    for name in PINNED {
        assert_eq!(spellings(&env, name).len(), 1, "exactly one spelling of {name}: {:?}", spellings(&env, name));
        assert!(get(&env, name).is_some(), "{name} keeps the canonical spelling");
    }
    assert_eq!(get(&env, MCP_TOKEN_ENV_VAR), Some("tok-REAL"));
    assert_eq!(get(&env, PROJECT_WORK_DIR_ENV_VAR), Some("/p/proj"));
}

#[test]
fn on_posix_a_differently_cased_name_is_a_different_variable_and_stays() {
    let env = case(POSIX).session(&[("loom_project_work_dir", "/mine")]).env();
    assert_eq!(get(&env, "loom_project_work_dir"), Some("/mine"));
    assert_eq!(get(&env, PROJECT_WORK_DIR_ENV_VAR), Some("/p/proj"));
}

fn title_case(name: &str) -> String {
    name.split('_').map(|w| format!("{}{}", &w[..1], w[1..].to_lowercase())).collect::<Vec<_>>().join("_")
}

// O16: TERM and PWD as node-pty sets them (POSIX only)

#[test]
fn on_posix_pwd_is_the_spawn_cwd_and_term_is_the_pty_name_over_anything_inherited_or_from_session_env() {
    let c = case(POSIX).process(&[("TERM", "dumb"), ("PWD", "/daemon")]).session(&[("TERM", "vt100"), ("PWD", "/elsewhere")]);
    let env = c.env();
    assert_eq!(spellings(&env, "TERM"), ["TERM=xterm-256color"]);
    assert_eq!(spellings(&env, "PWD"), ["PWD=/w/tree"]);
}

#[test]
fn on_windows_term_and_pwd_are_left_as_the_daemon_and_session_env_have_them() {
    assert_eq!(get(&case(WINDOWS).env(), "TERM"), None);
    assert_eq!(get(&case(WINDOWS).env(), "PWD"), None);
    let env = case(WINDOWS).process(&[("TERM", "dumb")]).session(&[("PWD", "/x")]).env();
    assert_eq!(get(&env, "TERM"), Some("dumb"));
    assert_eq!(get(&env, "PWD"), Some("/x"));
}

// O15: connection-bound env

#[test]
fn a_credential_is_delivered_and_a_session_env_entry_of_the_same_name_wins() {
    let mut c = case(POSIX).session(&[("GH_TOKEN", "from-session")]);
    c.credentials.insert("GH_TOKEN".into(), Secret::from("from-credential"));
    c.credentials.insert("NPM_TOKEN".into(), Secret::from("npm-secret"));
    let env = c.env();
    assert_eq!(get(&env, "GH_TOKEN"), Some("from-session"));
    assert_eq!(get(&env, "NPM_TOKEN"), Some("npm-secret"));
}

#[test]
fn a_credential_cannot_stand_in_for_a_pinned_name() {
    let mut c = case(POSIX);
    for name in PINNED {
        c.credentials.insert(name.into(), Secret::from("cred-value"));
    }
    c.project = None;
    let env = c.env();
    assert!(PINNED.iter().filter(|n| **n != SCRATCH_DIR_ENV_VAR && **n != DAEMON_HOME_ENV_VAR).all(|n| get(&env, n).is_none()));
    assert_eq!(get(&env, SCRATCH_DIR_ENV_VAR), Some("/s/sess"));
    assert_eq!(get(&env, DAEMON_HOME_ENV_VAR), Some("/h/.loom"));
}

struct Rows {
    rows: Vec<CredentialSource>,
    audited: RefCell<Vec<String>>,
}

impl CredentialSourceStore for Rows {
    type Error = String;

    fn list_sources(&self, _: &str) -> Result<Vec<CredentialSource>, String> {
        Ok(self.rows.clone())
    }

    fn mark_undeliverable_and_audit(&self, source: &CredentialSource, _: &str) -> Result<bool, String> {
        self.audited.borrow_mut().push(source.credential_env_var.clone());
        Ok(true)
    }

    fn observe_key_health(&self, _: &Path) -> Result<loom_keys::Health, String> {
        Ok(loom_keys::Health { missing_since: None, transition: None })
    }
}

#[test]
fn the_real_credential_resolver_never_yields_a_reserved_name_so_none_reaches_the_env() {
    let row = |name: &str| CredentialSource {
        id: format!("row-{name}"),
        credential_env_var: name.to_owned(),
        secret_blob: Secret::from("not-decryptable"),
        delivered_at: "2026-01-01T00:00:00Z".to_owned(),
    };
    let rows = vec![row("LOOM_PROJECT_WORK_DIR"), row("LOOM_MCP_TOKEN"), row("ANTHROPIC_API_KEY")];
    let store = Rows { rows, audited: RefCell::new(Vec::new()) };
    let resolved = resolve_credential_session_env(&store, "proj", Path::new("no-such-key-file"), &loom_keys::KeyMissingLog::default());
    assert!(resolved.is_empty(), "{:?}", resolved.keys().collect::<Vec<_>>());
    assert_eq!(store.audited.borrow().len(), 3);
    let mut c = case(POSIX);
    c.credentials = resolved;
    assert!(get(&c.env(), "ANTHROPIC_API_KEY").is_none());
}

// the redacting check runs first

#[test]
fn a_dropped_session_env_entry_is_logged_by_its_prefix_only_and_never_counts_as_a_credential_name() {
    let c = case(POSIX).session(&[("ANTHROPIC_API_KEY=sk-LEAK", "v"), ("OK", "1")]);
    let spawn = c.build();
    assert_eq!(spawn.notes.dropped_invalid_session_env, ["ANTHROPIC_API_KEY=<…>"]);
    assert!(spawn.notes.session_anthropic.is_empty());
    assert!(!format!("{:?}", spawn.notes).contains("sk-LEAK"));
    assert_eq!(get(&spawn.env, "OK"), Some("1"));
}

// O17: a session-side drop of the human-only real-home opt-in (Rust-only; the TS reference copy has only the daemon boot scrub)

#[test]
fn a_session_env_real_home_opt_in_is_dropped_with_every_case_variant_on_windows() {
    let c = case(WINDOWS).session(&[("LOOM_ALLOW_REAL_HOME_IN_SESSION", "1"), ("loom_allow_real_home_in_session", "1")]);
    let spawn = c.build();
    assert!(spellings(&spawn.env, "LOOM_ALLOW_REAL_HOME_IN_SESSION").is_empty());
    assert_eq!(spawn.notes.dropped_human_only_opt_in.len(), 2);
}

#[test]
fn a_session_env_real_home_opt_in_is_dropped_by_its_exact_name_on_posix() {
    let spawn = case(POSIX).session(&[("LOOM_ALLOW_REAL_HOME_IN_SESSION", "1")]).build();
    assert!(spellings(&spawn.env, "LOOM_ALLOW_REAL_HOME_IN_SESSION").is_empty());
    assert_eq!(spawn.notes.dropped_human_only_opt_in, ["LOOM_ALLOW_REAL_HOME_IN_SESSION"]);
}

// O12: the hatches

#[test]
fn the_anthropic_hatch_opens_only_for_the_literal_1_in_the_daemon_env() {
    for (value, passes) in [("1", true), (" 1", false), ("true", false), ("0", false), ("", false)] {
        let spawn = case(POSIX).process(&[("LOOM_PASS_ANTHROPIC_ENV", value), ("ANTHROPIC_API_KEY", "k")]).build();
        assert_eq!(get(&spawn.env, "ANTHROPIC_API_KEY").is_some(), passes, "hatch {value:?}");
    }
    assert_eq!(get(&case(POSIX).process(&[("ANTHROPIC_API_KEY", "k")]).env(), "ANTHROPIC_API_KEY"), None);
}

#[test]
fn on_windows_the_hatch_name_is_matched_in_any_case() {
    let env = case(WINDOWS).process(&[("loom_pass_anthropic_env", "1"), ("ANTHROPIC_API_KEY", "k")]).env();
    assert_eq!(get(&env, "ANTHROPIC_API_KEY"), Some("k"));
    let env = case(POSIX).process(&[("loom_pass_anthropic_env", "1"), ("ANTHROPIC_API_KEY", "k")]).env();
    assert_eq!(get(&env, "ANTHROPIC_API_KEY"), None);
}

#[test]
fn a_codex_child_scrubs_openai_names_unless_the_openai_hatch_is_1_and_a_claude_child_never_applies_the_rule() {
    let process = [("OPENAI_API_KEY", "k"), ("CODEX_API_KEY", "c")];
    let mut c = case(POSIX).process(&process);
    assert_eq!(get(&c.env(), "OPENAI_API_KEY"), Some("k"), "claude does not scrub OPENAI_*");
    c.harness = Harness::Codex;
    assert_eq!(get(&c.env(), "OPENAI_API_KEY"), None);
    assert_eq!(get(&c.env(), "CODEX_API_KEY"), None);
    c.process = pairs(&[("OPENAI_API_KEY", "k"), ("LOOM_PASS_OPENAI_ENV", "1")]);
    assert_eq!(get(&c.env(), "OPENAI_API_KEY"), Some("k"));
    c.process = pairs(&[("OPENAI_API_KEY", "k"), ("LOOM_PASS_OPENAI_ENV", "true")]);
    assert_eq!(get(&c.env(), "OPENAI_API_KEY"), None);
}

// the work dir helpers

/// A temp dir removed when the test ends, pass or fail.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("spawn-env-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn the_project_work_dir_is_created_under_the_root_and_a_name_writes_the_marker() {
    let scratch = Scratch::new("named");
    let root = scratch.path();
    let dir = ensure_project_work_dir(root, "p1", Some("Loom"), "2026-12-08T00:00:00.000Z").unwrap();
    assert_eq!(dir, root.join("p1"));
    let marker = std::fs::read_to_string(dir.join(".loom-project.json")).unwrap();
    assert_eq!(marker, "{\n  \"id\": \"p1\",\n  \"name\": \"Loom\",\n  \"updatedAt\": \"2026-12-08T00:00:00.000Z\"\n}\n");
    ensure_project_work_dir(root, "p1", Some("Renamed"), "2026-12-09T00:00:00.000Z").unwrap();
    assert!(std::fs::read_to_string(dir.join(".loom-project.json")).unwrap().contains("Renamed"));
}

#[test]
fn a_nameless_call_creates_the_dir_but_leaves_an_existing_marker_untouched() {
    let scratch = Scratch::new("nameless");
    let root = scratch.path();
    let dir = ensure_project_work_dir(root, "p2", None, "t").unwrap();
    assert!(dir.is_dir());
    assert!(!dir.join(".loom-project.json").exists());
    ensure_project_work_dir(root, "p2", Some("Kept"), "t1").unwrap();
    ensure_project_work_dir(root, "p2", None, "t2").unwrap();
    ensure_project_work_dir(root, "p2", Some(""), "t3").unwrap();
    assert!(std::fs::read_to_string(dir.join(".loom-project.json")).unwrap().contains("\"t1\""));
}

#[test]
fn an_unwritable_root_returns_the_path_without_failing() {
    let scratch = Scratch::new("blocked");
    let file = scratch.path().join("a-file");
    std::fs::write(&file, "x").unwrap();
    let dir = ensure_project_work_dir(&file, "p3", Some("N"), "t").unwrap();
    assert_eq!(dir, file.join("p3"));
    assert!(!dir.exists());
    ensure_scratch_dir(&file.join("s"));
}

#[test]
fn a_project_id_that_is_not_a_plain_token_is_refused_and_nothing_is_created() {
    let scratch = Scratch::new("ids");
    let root = scratch.path();
    let outside = root.join("outside");
    let absolute = outside.to_string_lossy().into_owned();
    for id in ["", ".", "..", "...", " ", "p1.", "p1 ", "p 1", ".p1", "../x", "a/b", r"a\b", "/abs", r"C:\abs", "C:", absolute.as_str()] {
        assert!(project_work_dir(root, id).is_err(), "{id:?}");
        assert!(ensure_project_work_dir(root, id, Some("N"), "t").is_err(), "{id:?}");
    }
    assert!(!outside.exists(), "an absolute id never replaces the root");
    assert_eq!(std::fs::read_dir(root).unwrap().count(), 0);
}
