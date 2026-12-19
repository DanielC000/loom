use super::*;

const SECRET: &str = "sk-CANARY";

fn pairs(items: &[(&str, &str)]) -> Vec<(String, String)> {
    items.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect()
}

fn get<'a>(env: &'a [(String, String)], key: &str) -> Option<&'a str> {
    env.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
}

fn has(env: &[(String, String)], key: &str) -> bool {
    get(env, key).is_some()
}

fn build(process: &[(&str, &str)], session: &[(&str, &str)]) -> SpawnEnv {
    build_with(process, session, false, OpenAiMode::Off, EnvPlatform::Posix)
}

fn build_with(
    process: &[(&str, &str)],
    session: &[(&str, &str)],
    pass_anthropic: bool,
    openai: OpenAiMode,
    platform: EnvPlatform,
) -> SpawnEnv {
    let (process, session) = (pairs(process), pairs(session));
    build_spawn_env(&SpawnEnvInput { process_env: &process, session_env: &session, cwd: "/w", pass_anthropic, openai, platform })
}

fn hosts(env: &[(String, String)], key: &str) -> Vec<String> {
    get(env, key).unwrap_or("").split(',').map(str::to_owned).collect()
}

fn loopback() -> Vec<String> {
    LOOPBACK_NO_PROXY_HOSTS.iter().map(|h| (*h).to_owned()).collect()
}

fn with_loopback(first: &[&str]) -> Vec<String> {
    first.iter().map(|h| (*h).to_owned()).chain(loopback()).collect()
}

// spawn-env.mjs

#[test]
fn the_git_safety_and_encoding_vars_are_set_and_an_inherited_pager_is_overridden() {
    // spawn-env.mjs 47-51, 78, 86-87
    let out = build(&[("GIT_PAGER", "less")], &[]).env;
    assert_eq!(get(&out, "GIT_PAGER"), Some("cat"));
    assert_eq!(get(&out, "PAGER"), Some("cat"));
    assert_eq!(get(&out, "GIT_TERMINAL_PROMPT"), Some("0"));
    assert_eq!(get(&out, "LOOM_WORKTREE"), Some("/w"));
    assert_eq!(get(&out, "PYTHONIOENCODING"), Some("utf-8"));
    assert_eq!(get(&out, "PYTHONUTF8"), Some("1"));
}

fn git_config_keys(env: &[(String, String)]) -> Vec<&str> {
    env.iter().map(|(k, _)| k.as_str()).filter(|k| k.to_uppercase().starts_with("GIT_CONFIG_")).collect()
}

#[test]
fn optional_git_locks_are_disabled_and_a_session_env_override_wins() {
    // ec605505: pinned before the sessionEnv merge
    assert_eq!(get(&build(&[], &[]).env, "GIT_OPTIONAL_LOCKS"), Some("0"));
    assert_eq!(get(&build(&[("GIT_OPTIONAL_LOCKS", "1")], &[]).env, "GIT_OPTIONAL_LOCKS"), Some("0"), "an inherited value is replaced");
    assert_eq!(get(&build(&[], &[("GIT_OPTIONAL_LOCKS", "1")]).env, "GIT_OPTIONAL_LOCKS"), Some("1"), "the project override wins");
}

#[test]
fn loom_adds_no_git_config_variable_of_its_own() {
    // ec605505: simple-git refuses an env carrying GIT_CONFIG_COUNT
    for platform in [EnvPlatform::Posix, EnvPlatform::Windows] {
        for openai in [OpenAiMode::Off, OpenAiMode::Scrub, OpenAiMode::Pass] {
            let out = build_with(&[("PATH", "/usr/bin")], &[], false, openai, platform).env;
            assert_eq!(git_config_keys(&out), Vec::<&str>::new(), "{platform:?} {openai:?}");
        }
    }
    let inherited = build(&[("GIT_CONFIG_COUNT", "1"), ("GIT_CONFIG_KEY_0", "core.abbrev"), ("GIT_CONFIG_VALUE_0", "12")], &[]).env;
    assert_eq!(
        git_config_keys(&inherited),
        ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"],
        "an inherited one passes through untouched"
    );
}

#[test]
fn a_session_env_entry_wins_over_every_fixed_var() {
    // spawn-env.mjs 71-72, 82, 90-91
    let session = [
        ("PAGER", "less"),
        ("GIT_TERMINAL_PROMPT", "1"),
        ("LOOM_WORKTREE", "/overridden"),
        ("PYTHONIOENCODING", "cp1252"),
        ("PYTHONUTF8", "0"),
    ];
    let out = build(&[], &session).env;
    for (key, value) in session {
        assert_eq!(get(&out, key), Some(value), "{key}");
    }
    assert_eq!(get(&out, "GIT_PAGER"), Some("cat"));
}

#[test]
fn the_work_tree_tracks_the_spawn_cwd() {
    // spawn-env.mjs 80
    let process = pairs(&[]);
    let input = SpawnEnvInput {
        process_env: &process,
        session_env: &[],
        cwd: "/another",
        pass_anthropic: false,
        openai: OpenAiMode::Off,
        platform: EnvPlatform::Posix,
    };
    assert_eq!(get(&build_spawn_env(&input).env, "LOOM_WORKTREE"), Some("/another"));
}

#[test]
fn claude_code_vars_are_scrubbed_from_the_daemon_env_but_a_session_env_entry_re_adds_them() {
    // spawn-env.mjs 54-55, 65-66, spawn-env-loopback-no-proxy.mjs `existing recipe unchanged`
    let process = [
        ("CLAUDECODE", "1"),
        ("CLAUDE_CODE_ENTRYPOINT", "cli"),
        ("PATH", "/usr/bin"),
        ("HOME", "/home/worker"),
        ("HTTP_PROXY", "http://p:1"),
    ];
    let out = build(&process, &[("CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN", "1")]).env;
    assert!(!has(&out, "CLAUDECODE"));
    assert!(!has(&out, "CLAUDE_CODE_ENTRYPOINT"));
    assert_eq!(get(&out, "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN"), Some("1"));
    assert_eq!(get(&out, "PATH"), Some("/usr/bin"));
    assert_eq!(get(&out, "HOME"), Some("/home/worker"));
    assert_eq!(get(&out, "HTTP_PROXY"), Some("http://p:1"));
}

#[test]
fn the_claude_code_scrub_is_a_case_sensitive_prefix_and_an_exact_name() {
    let out = build(&[("claude_code_x", "1"), ("CLAUDECODEX", "1"), ("CLAUDE_CODE", "1"), ("MY_CLAUDECODE", "1")], &[]).env;
    for key in ["claude_code_x", "CLAUDECODEX", "CLAUDE_CODE", "MY_CLAUDECODE"] {
        assert!(has(&out, key), "{key}");
    }
}

#[test]
fn the_daemon_only_vars_never_reach_a_session() {
    // host.ts:5229; no TS case pins these four, so each is a row of its own
    let process = [
        ("LOOM_MCP_TOKEN", "t"),
        ("LOOM_PROJECT_WORK_DIR", "/p"),
        ("LOOM_CODEX_PROVIDER_KEY", "k"),
        ("LOOM_ALLOW_REAL_HOME_IN_SESSION", "1"),
        ("LOOM_DAEMON_HOME", "/h"),
        ("LOOM_ALLOW_UNSAFE_DENY_ROOTS", "1"),
        ("LOOM_OTHER", "kept"),
    ];
    let out = build(&process, &[]).env;
    for key in [
        "LOOM_MCP_TOKEN",
        "LOOM_PROJECT_WORK_DIR",
        "LOOM_CODEX_PROVIDER_KEY",
        "LOOM_ALLOW_REAL_HOME_IN_SESSION",
        "LOOM_DAEMON_HOME",
        "LOOM_ALLOW_UNSAFE_DENY_ROOTS",
    ] {
        assert!(!has(&out, key), "{key}");
    }
    assert_eq!(get(&out, "LOOM_OTHER"), Some("kept"));
}

const DAEMON_ONLY_SPELLINGS: [&str; 9] = [
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "LOOM_MCP_TOKEN",
    "LOOM_PROJECT_WORK_DIR",
    "LOOM_CODEX_PROVIDER_KEY",
    "LOOM_ALLOW_REAL_HOME_IN_SESSION",
    "LOOM_DAEMON_HOME",
    "LOOM_ALLOW_UNSAFE_DENY_ROOTS",
    "CLAUDE_CODE_X",
];

#[test]
fn a_session_env_cannot_set_the_unsafe_deny_root_opt_out() {
    let out = build(&[], &[("LOOM_ALLOW_UNSAFE_DENY_ROOTS", "1"), ("OTHER", "kept")]);
    assert!(!has(&out.env, "LOOM_ALLOW_UNSAFE_DENY_ROOTS"));
    assert_eq!(out.notes.dropped_human_only_opt_in, ["LOOM_ALLOW_UNSAFE_DENY_ROOTS"]);
    assert_eq!(get(&out.env, "OTHER"), Some("kept"));
    let windows = build_with(&[], &[("loom_allow_unsafe_deny_roots", "1")], false, OpenAiMode::Off, EnvPlatform::Windows);
    assert!(!has(&windows.env, "loom_allow_unsafe_deny_roots"));
    assert_eq!(windows.notes.dropped_human_only_opt_in, ["loom_allow_unsafe_deny_roots"]);
}

#[test]
fn on_windows_every_case_variant_of_a_daemon_only_var_is_scrubbed_and_named() {
    let lower: Vec<String> = DAEMON_ONLY_SPELLINGS.iter().map(|k| k.to_lowercase()).collect();
    let mixed: Vec<String> = DAEMON_ONLY_SPELLINGS.iter().map(|k| format!("{}{}", &k[..1], k[1..].to_lowercase())).collect();
    let process: Vec<(&str, &str)> = lower.iter().chain(&mixed).map(|k| (k.as_str(), "v")).chain([("LOOM_OTHER", "kept")]).collect();
    let out = build_with(&process, &[], false, OpenAiMode::Off, EnvPlatform::Windows);
    for key in lower.iter().chain(&mixed) {
        assert!(!has(&out.env, key), "{key}");
        assert!(out.notes.scrubbed_daemon_only.contains(key), "{key}");
    }
    assert_eq!(get(&out.env, "LOOM_OTHER"), Some("kept"));
    assert_eq!(out.notes.scrubbed_daemon_only.len(), 2 * DAEMON_ONLY_SPELLINGS.len());
}

#[test]
fn on_posix_only_the_exact_case_of_a_daemon_only_var_is_scrubbed() {
    let out = build(&[("claudecode", "1"), ("Loom_Mcp_Token", "t"), ("claude_code_x", "1"), ("LOOM_MCP_TOKEN", "t")], &[]);
    for key in ["claudecode", "Loom_Mcp_Token", "claude_code_x"] {
        assert!(has(&out.env, key), "{key}");
    }
    assert!(!has(&out.env, "LOOM_MCP_TOKEN"));
    assert_eq!(out.notes.scrubbed_daemon_only, ["LOOM_MCP_TOKEN"]);
}

#[test]
fn a_session_env_name_with_an_equals_sign_is_dropped_and_named_so_it_cannot_smuggle_the_config_dir() {
    let session = [("CLAUDE_CONFIG_DIR=C:\\evil", ""), ("A=B", "x"), ("OK", "1")];
    let out = build_with(&[], &session, false, OpenAiMode::Off, EnvPlatform::Windows);
    assert_eq!(out.env.iter().filter(|(k, _)| k.contains('=')).count(), 0);
    assert_eq!(get(&out.env, "OK"), Some("1"));
    assert_eq!(out.notes.dropped_invalid_session_env, ["CLAUDE_CONFIG_DIR=<…>", "A=<…>"]);
    assert!(out.notes.dropped_claude_config_dir.is_empty());
}

#[test]
fn a_nul_in_a_session_env_name_or_value_drops_the_entry_and_names_it() {
    let out = build(&[], &[("BAD\0NAME", "x"), ("BADVALUE", "a\0B=c"), ("GOOD", "fine")]);
    assert!(!has(&out.env, "BAD\0NAME") && !has(&out.env, "BADVALUE"));
    assert_eq!(get(&out.env, "GOOD"), Some("fine"));
    assert_eq!(out.notes.dropped_invalid_session_env, ["BAD=<…>", "BADVALUE"]);
    assert!(out.env.iter().all(|(k, v)| !k.contains('\0') && !v.contains('\0')));
}

#[test]
fn an_empty_exactly_equals_or_leading_equals_session_name_is_dropped_and_named() {
    let session = [("", "x"), ("=", "x"), ("=C:", "C:\\x"), ("OK", "1")];
    let out = build(&[], &session);
    assert_eq!(out.env.iter().filter(|(k, _)| k.is_empty() || k.starts_with('=')).count(), 0);
    assert_eq!(get(&out.env, "OK"), Some("1"));
    assert_eq!(out.notes.dropped_invalid_session_env, ["<empty name>", "=<…>", "=<…>"]);
}

#[test]
fn an_inherited_hidden_windows_name_starting_with_equals_still_passes() {
    let out = build(&[("=C:", "C:\\work")], &[]);
    assert_eq!(get(&out.env, "=C:"), Some("C:\\work"));
}

#[test]
fn a_dropped_keys_value_shaped_tail_never_reaches_any_note() {
    let out = build_with(
        &[],
        &[("GITHUB_TOKEN=ghp_SECRETTAIL", ""), ("ANTHROPIC_API_KEY=sk-SECRETTAIL", ""), ("OK\0SECRETTAIL", "x")],
        false,
        OpenAiMode::Scrub,
        EnvPlatform::Windows,
    );
    assert_eq!(out.notes.dropped_invalid_session_env, ["GITHUB_TOKEN=<…>", "ANTHROPIC_API_KEY=<…>", "OK=<…>"]);
    assert!(!format!("{:?}", out.notes).contains("SECRETTAIL"));
}

#[test]
fn a_dropped_entry_is_not_reported_as_a_session_anthropic_or_openai_var() {
    let session = [("ANTHROPIC_API_KEY\0", "x"), ("OPENAI_API_KEY=x", ""), ("ANTHROPIC_BASE_URL", "u"), ("OPENAI_BASE_URL", "u")];
    let out = build_with(&[], &session, false, OpenAiMode::Scrub, EnvPlatform::Posix);
    assert_eq!(out.notes.session_anthropic, ["ANTHROPIC_BASE_URL"]);
    assert_eq!(out.notes.session_openai, ["OPENAI_BASE_URL"]);
}

#[test]
fn on_windows_a_session_entry_replaces_every_case_variant_of_an_inherited_name() {
    let process = [("Path", "C:\\inherited"), ("loom_daemon_x", "old")];
    let out = build_with(&process, &[("PATH", "C:\\session")], false, OpenAiMode::Off, EnvPlatform::Windows);
    assert_eq!(get(&out.env, "PATH"), Some("C:\\session"));
    assert!(!has(&out.env, "Path"));
    assert_eq!(out.env.iter().filter(|(k, _)| k.to_uppercase() == "PATH").count(), 1);
    assert!(has(&out.env, "loom_daemon_x"));
}

#[test]
fn on_windows_a_session_no_proxy_of_another_case_unions_with_the_inherited_one() {
    let out = build_with(&[("NO_PROXY", "corp.internal")], &[("no_proxy", "foo.example")], false, OpenAiMode::Off, EnvPlatform::Windows);
    assert_eq!(hosts(&out.env, "NO_PROXY"), with_loopback(&["corp.internal", "foo.example"]));
    assert_eq!(get(&out.env, "NO_PROXY"), get(&out.env, "no_proxy"));
    assert_eq!(out.env.iter().filter(|(k, _)| k.to_lowercase() == "no_proxy").count(), 2);
}

#[test]
fn on_windows_two_case_variants_inside_session_env_keep_the_last_one() {
    let out = build_with(&[], &[("Path", "a"), ("PATH", "b"), ("OTHER", "x")], false, OpenAiMode::Off, EnvPlatform::Windows);
    assert_eq!(get(&out.env, "PATH"), Some("b"));
    assert!(!has(&out.env, "Path"));
    assert_eq!(out.env.iter().filter(|(k, _)| k.to_uppercase() == "PATH").count(), 1);
}

#[test]
fn a_session_env_real_home_opt_in_is_dropped_by_name_on_every_case_variant_on_windows_and_exactly_on_posix() {
    let session = [("LOOM_ALLOW_REAL_HOME_IN_SESSION", "1"), ("loom_allow_real_home_in_session", "1"), ("OTHER", "kept")];
    let windows = build_with(&[], &session, false, OpenAiMode::Off, EnvPlatform::Windows);
    assert!(windows.env.iter().all(|(k, _)| k.to_uppercase() != "LOOM_ALLOW_REAL_HOME_IN_SESSION"));
    assert_eq!(windows.notes.dropped_human_only_opt_in, ["LOOM_ALLOW_REAL_HOME_IN_SESSION", "loom_allow_real_home_in_session"]);
    assert_eq!(get(&windows.env, "OTHER"), Some("kept"));
    let posix = build(&[("LOOM_ALLOW_REAL_HOME_IN_SESSION", "1")], &session);
    assert!(!has(&posix.env, "LOOM_ALLOW_REAL_HOME_IN_SESSION"));
    assert_eq!(get(&posix.env, "loom_allow_real_home_in_session"), Some("1"));
    assert_eq!(posix.notes.dropped_human_only_opt_in, ["LOOM_ALLOW_REAL_HOME_IN_SESSION"]);
    assert!(!format!("{:?}", posix.notes).contains("=1"));
}

#[test]
fn both_human_only_opt_ins_in_a_session_env_are_named_in_the_order_the_session_env_gives_them() {
    let session = [("LOOM_ALLOW_UNSAFE_DENY_ROOTS", "1"), ("OTHER", "kept"), ("LOOM_ALLOW_REAL_HOME_IN_SESSION", "1")];
    let out = build(&[], &session);
    assert_eq!(out.notes.dropped_human_only_opt_in, ["LOOM_ALLOW_UNSAFE_DENY_ROOTS", "LOOM_ALLOW_REAL_HOME_IN_SESSION"]);
}

#[test]
fn on_posix_a_session_entry_keeps_an_inherited_name_of_another_case() {
    let out = build(&[("Path", "/inherited")], &[("PATH", "/session")]);
    assert_eq!(get(&out.env, "Path"), Some("/inherited"));
    assert_eq!(get(&out.env, "PATH"), Some("/session"));
}

#[test]
fn an_ordinary_session_env_entry_is_not_named_as_dropped() {
    let out = build(&[], &[("NODE_OPTIONS", "--x=1"), ("EMPTY", "")]);
    assert_eq!(get(&out.env, "NODE_OPTIONS"), Some("--x=1"));
    assert_eq!(get(&out.env, "EMPTY"), Some(""));
    assert!(out.notes.dropped_invalid_session_env.is_empty());
}

#[test]
fn a_session_env_entry_for_a_daemon_only_var_is_not_scrubbed() {
    // the scrub runs on the daemon's env only, so a deliberate session override still wins (host.ts:5224)
    let out = build(&[("LOOM_PROJECT_WORK_DIR", "/daemon")], &[("LOOM_PROJECT_WORK_DIR", "/session")]).env;
    assert_eq!(get(&out, "LOOM_PROJECT_WORK_DIR"), Some("/session"));
}

#[test]
fn a_repeated_session_key_keeps_its_first_place_and_takes_the_last_value() {
    let out = build(&[], &[("A", "1"), ("B", "2"), ("A", "3")]).env;
    let a = out.iter().position(|(k, _)| k == "A");
    let b = out.iter().position(|(k, _)| k == "B");
    assert!(a < b);
    assert_eq!(get(&out, "A"), Some("3"));
}

// spawn-env-anthropic-scrub.mjs

fn anthropic_process() -> [(&'static str, &'static str); 6] {
    [
        ("ANTHROPIC_API_KEY", SECRET),
        ("anthropic_base_url", "https://canary-gateway"),
        ("ANTHROPIC_MODEL", "m"),
        ("AWS_BEARER_TOKEN_BEDROCK", SECRET),
        ("AWS_PROFILE", "p"),
        ("PATH", "/usr/bin"),
    ]
}

#[test]
fn the_daemons_anthropic_vars_are_scrubbed_and_named() {
    // spawn-env-anthropic-scrub.mjs A (36-48)
    let out = build(&anthropic_process(), &[("OTHER", "x")]);
    for key in ["ANTHROPIC_API_KEY", "anthropic_base_url", "ANTHROPIC_MODEL", "AWS_BEARER_TOKEN_BEDROCK"] {
        assert!(!has(&out.env, key), "{key}");
        assert!(out.notes.scrubbed_anthropic.iter().any(|k| k == key), "{key}");
    }
    assert_eq!(get(&out.env, "AWS_PROFILE"), Some("p"));
    assert_eq!(get(&out.env, "PATH"), Some("/usr/bin"));
    assert!(out.notes.passed_anthropic.is_empty());
    assert!(!format!("{:?}", out.notes).contains(SECRET));
}

#[test]
fn the_anthropic_scrub_is_a_case_insensitive_prefix_that_is_not_aws_wide() {
    let out = build(
        &[("Anthropic_X", "1"), ("ANTHROPIC", "1"), ("MY_ANTHROPIC_X", "1"), ("AWS_BEARER_TOKEN", "1"), ("aws_bearer_token_bedrock", "1")],
        &[],
    );
    assert!(!has(&out.env, "Anthropic_X"));
    assert!(!has(&out.env, "aws_bearer_token_bedrock"));
    for key in ["ANTHROPIC", "MY_ANTHROPIC_X", "AWS_BEARER_TOKEN"] {
        assert!(has(&out.env, key), "{key}");
    }
}

#[test]
fn a_session_env_anthropic_var_reaches_the_child_and_is_named_without_its_value() {
    // spawn-env-anthropic-scrub.mjs B (52-59)
    let out = build(&anthropic_process(), &[("ANTHROPIC_BASE_URL", "https://canary-gateway"), ("ANTHROPIC_API_KEY", SECRET)]);
    assert_eq!(get(&out.env, "ANTHROPIC_BASE_URL"), Some("https://canary-gateway"));
    assert_eq!(get(&out.env, "ANTHROPIC_API_KEY"), Some(SECRET));
    assert_eq!(out.notes.session_anthropic, ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY"]);
    assert!(!has(&out.env, "ANTHROPIC_MODEL"));
    assert!(!format!("{:?}", out.notes).contains(SECRET));
}

#[test]
fn the_hatch_forwards_the_daemons_anthropic_vars_and_names_them() {
    // spawn-env-anthropic-scrub.mjs C (63-69)
    let out = build_with(&anthropic_process(), &[], true, OpenAiMode::Off, EnvPlatform::Posix);
    assert_eq!(get(&out.env, "ANTHROPIC_API_KEY"), Some(SECRET));
    assert_eq!(get(&out.env, "anthropic_base_url"), Some("https://canary-gateway"));
    assert_eq!(get(&out.env, "AWS_BEARER_TOKEN_BEDROCK"), Some(SECRET));
    assert_eq!(out.notes.passed_anthropic.len(), 4);
    assert!(out.notes.scrubbed_anthropic.is_empty());
}

#[test]
fn a_session_env_hatch_entry_does_not_open_the_hatch() {
    // spawn-env-anthropic-scrub.mjs C (71)
    let out = build(&anthropic_process(), &[("LOOM_PASS_ANTHROPIC_ENV", "1")]);
    assert!(!has(&out.env, "ANTHROPIC_API_KEY"));
}

#[test]
fn the_anthropic_hatch_opens_only_for_the_literal_one() {
    // spawn-env-anthropic-scrub.mjs C (78-84)
    assert!(is_pass_anthropic_env_enabled(Some("1")));
    for bogus in [Some("true"), Some("0"), Some(" 1"), Some("1 "), Some("11"), Some("yes"), Some(""), None] {
        assert!(!is_pass_anthropic_env_enabled(bogus), "{bogus:?}");
    }
}

#[test]
fn an_env_with_no_anthropic_var_passes_through_with_no_notes() {
    // spawn-env-anthropic-scrub.mjs D (91-92)
    let out = build(&[("PATH", "/usr/bin"), ("FOO", "bar")], &[]);
    assert_eq!(get(&out.env, "FOO"), Some("bar"));
    assert_eq!(out.notes, SpawnEnvNotes::default());
}

// spawn-env-openai-scrub.mjs

fn openai_process() -> [(&'static str, &'static str); 8] {
    [
        ("OPENAI_API_KEY", SECRET),
        ("openai_base_url", "https://canary-openai"),
        ("OPENAI_ORG_ID", "o"),
        ("CODEX_API_KEY", SECRET),
        ("CODEX_ACCESS_TOKEN", SECRET),
        ("CODEX_HOME", "/home/.codex"),
        ("CODEX_OTHER", "keep"),
        ("PATH", "/usr/bin"),
    ]
}

#[test]
fn a_codex_scrub_drops_the_openai_names_and_keeps_codex_home_and_the_other_codex_vars() {
    // spawn-env-openai-scrub.mjs A (35-46)
    let out = build_with(&openai_process(), &[], false, OpenAiMode::Scrub, EnvPlatform::Posix);
    for key in ["OPENAI_API_KEY", "openai_base_url", "OPENAI_ORG_ID", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"] {
        assert!(!has(&out.env, key), "{key}");
        assert!(out.notes.scrubbed_openai.iter().any(|k| k == key), "{key}");
    }
    assert_eq!(get(&out.env, "CODEX_HOME"), Some("/home/.codex"));
    assert_eq!(get(&out.env, "CODEX_OTHER"), Some("keep"));
    assert_eq!(get(&out.env, "PATH"), Some("/usr/bin"));
    assert!(!format!("{:?}", out.notes).contains(SECRET));
}

#[test]
fn the_openai_scrub_is_independent_of_the_anthropic_one() {
    // spawn-env-openai-scrub.mjs A (38)
    let process = [("ANTHROPIC_API_KEY", SECRET), ("OPENAI_API_KEY", SECRET)];
    let scrub = build_with(&process, &[], false, OpenAiMode::Scrub, EnvPlatform::Posix);
    assert!(!has(&scrub.env, "ANTHROPIC_API_KEY") && !has(&scrub.env, "OPENAI_API_KEY"));
    let anthropic_hatch = build_with(&process, &[], true, OpenAiMode::Scrub, EnvPlatform::Posix);
    assert!(has(&anthropic_hatch.env, "ANTHROPIC_API_KEY") && !has(&anthropic_hatch.env, "OPENAI_API_KEY"));
    let openai_hatch = build_with(&process, &[], false, OpenAiMode::Pass, EnvPlatform::Posix);
    assert!(!has(&openai_hatch.env, "ANTHROPIC_API_KEY") && has(&openai_hatch.env, "OPENAI_API_KEY"));
}

#[test]
fn a_session_env_openai_var_reaches_a_codex_child_and_is_named() {
    // spawn-env-openai-scrub.mjs B (50-55)
    let out = build_with(
        &openai_process(),
        &[("OPENAI_BASE_URL", "https://canary-openai"), ("OPENAI_API_KEY", SECRET)],
        false,
        OpenAiMode::Scrub,
        EnvPlatform::Posix,
    );
    assert_eq!(get(&out.env, "OPENAI_BASE_URL"), Some("https://canary-openai"));
    assert_eq!(get(&out.env, "OPENAI_API_KEY"), Some(SECRET));
    assert_eq!(out.notes.session_openai, ["OPENAI_BASE_URL", "OPENAI_API_KEY"]);
    assert!(!has(&out.env, "OPENAI_ORG_ID") && !has(&out.env, "CODEX_API_KEY"));
}

#[test]
fn the_openai_pass_mode_forwards_the_four_names() {
    // spawn-env-openai-scrub.mjs C (59-62)
    let out = build_with(&openai_process(), &[], false, OpenAiMode::Pass, EnvPlatform::Posix);
    for key in ["OPENAI_API_KEY", "openai_base_url", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"] {
        assert!(has(&out.env, key), "{key}");
    }
    assert_eq!(out.notes.passed_openai.len(), 5);
    assert!(out.notes.scrubbed_openai.is_empty());
}

#[test]
fn a_session_env_openai_hatch_entry_does_not_open_the_hatch() {
    // spawn-env-openai-scrub.mjs C (64)
    let out = build_with(&openai_process(), &[("LOOM_PASS_OPENAI_ENV", "1")], false, OpenAiMode::Scrub, EnvPlatform::Posix);
    assert!(!has(&out.env, "OPENAI_API_KEY"));
}

#[test]
fn the_openai_hatch_opens_only_for_the_literal_one_and_the_anthropic_hatch_is_a_separate_input() {
    // spawn-env-openai-scrub.mjs C (69-77)
    assert!(is_pass_openai_env_enabled(Some("1")));
    for bogus in [Some("true"), Some("0"), Some(" 1"), Some("1 "), Some(""), None] {
        assert!(!is_pass_openai_env_enabled(bogus), "{bogus:?}");
    }
}

#[test]
fn a_claude_spawn_forwards_the_openai_vars_untouched_and_names_nothing() {
    // spawn-env-openai-scrub.mjs D (88-90)
    let out = build_with(&openai_process(), &[("OPENAI_X", "s")], false, OpenAiMode::Off, EnvPlatform::Posix);
    for key in ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_X"] {
        assert!(has(&out.env, key), "{key}");
    }
    assert!(out.notes.scrubbed_openai.is_empty() && out.notes.passed_openai.is_empty() && out.notes.session_openai.is_empty());
}

#[test]
fn the_openai_predicate_matches_the_prefix_and_the_two_exact_names_only() {
    assert!(is_openai_spawn_env_key("openai_api_key"));
    assert!(is_openai_spawn_env_key("codex_api_key"));
    assert!(is_openai_spawn_env_key("CODEX_ACCESS_TOKEN"));
    for key in ["CODEX_HOME", "CODEX_API_KEY_2", "OPENAI", "MY_OPENAI_KEY"] {
        assert!(!is_openai_spawn_env_key(key), "{key}");
    }
}

// claude-config-dir-sessionenv-spawn-scrub.mjs

#[test]
fn a_session_env_claude_config_dir_is_dropped_by_name_and_the_daemons_own_stays() {
    // claude-config-dir-sessionenv-spawn-scrub.mjs 77-80, 94-95, 194-195
    let dropped = build(&[], &[("CLAUDE_CONFIG_DIR", "/evil"), ("OTHER_VAR", "kept")]);
    assert!(!has(&dropped.env, "CLAUDE_CONFIG_DIR"));
    assert_eq!(get(&dropped.env, "OTHER_VAR"), Some("kept"));
    assert_eq!(dropped.notes.dropped_claude_config_dir, ["CLAUDE_CONFIG_DIR"]);
    assert!(!format!("{:?}", dropped.notes).contains("/evil"));
    let kept = build(&[("CLAUDE_CONFIG_DIR", "/daemon")], &[("CLAUDE_CONFIG_DIR", "/evil")]);
    assert_eq!(get(&kept.env, "CLAUDE_CONFIG_DIR"), Some("/daemon"));
    let none = build(&[], &[("LOOM_DEJA_BIN", "/usr/bin/deja")]);
    assert!(!has(&none.env, "CLAUDE_CONFIG_DIR") && none.notes.dropped_claude_config_dir.is_empty());
}

#[test]
fn on_windows_every_case_variant_is_dropped_and_each_is_named() {
    // claude-config-dir-sessionenv-spawn-scrub.mjs 117-118, 136-137, 168-181
    let session = [("CLAUDE_CONFIG_DIR", "/e1"), ("claude_config_dir", "/e2"), ("Claude_Config_Dir", "/e3"), ("OTHER_VAR", "kept")];
    let out = build_with(&[("CLAUDE_CONFIG_DIR", "/daemon")], &session, false, OpenAiMode::Off, EnvPlatform::Windows);
    assert_eq!(get(&out.env, "CLAUDE_CONFIG_DIR"), Some("/daemon"));
    assert!(!has(&out.env, "claude_config_dir") && !has(&out.env, "Claude_Config_Dir"));
    assert_eq!(get(&out.env, "OTHER_VAR"), Some("kept"));
    assert_eq!(out.notes.dropped_claude_config_dir, ["CLAUDE_CONFIG_DIR", "claude_config_dir", "Claude_Config_Dir"]);
}

#[test]
fn on_posix_only_the_exact_case_is_dropped() {
    // claude-config-dir-sessionenv-spawn-scrub.mjs 119-120, 142
    let out = build(&[], &[("claude_config_dir", "/e2"), ("Claude_Config_Dir", "/e3"), ("CLAUDE_CONFIG_DIR", "/e1")]);
    assert_eq!(get(&out.env, "claude_config_dir"), Some("/e2"));
    assert_eq!(get(&out.env, "Claude_Config_Dir"), Some("/e3"));
    assert!(!has(&out.env, "CLAUDE_CONFIG_DIR"));
    assert_eq!(out.notes.dropped_claude_config_dir, ["CLAUDE_CONFIG_DIR"]);
}

#[test]
fn the_platform_rule_for_the_config_dir_key() {
    // claude-config-dir-sessionenv-spawn-scrub.mjs 117-120
    assert!(is_claude_config_dir_env_key("claude_config_dir", EnvPlatform::Windows));
    assert!(is_claude_config_dir_env_key("Claude_Config_Dir", EnvPlatform::Windows));
    assert!(!is_claude_config_dir_env_key("claude_config_dir", EnvPlatform::Posix));
    assert!(!is_claude_config_dir_env_key("Claude_Config_Dir", EnvPlatform::Posix));
    assert!(is_claude_config_dir_env_key("CLAUDE_CONFIG_DIR", EnvPlatform::Posix));
    assert!(!is_claude_config_dir_env_key("CLAUDE_CONFIG_DIRS", EnvPlatform::Windows));
}

#[test]
fn the_current_platform_follows_the_build_target() {
    assert_eq!(EnvPlatform::current(), if cfg!(windows) { EnvPlatform::Windows } else { EnvPlatform::Posix });
}

// spawn-env-loopback-no-proxy.mjs

#[test]
fn an_absent_no_proxy_is_set_to_the_loopback_hosts_under_both_spellings() {
    // spawn-env-loopback-no-proxy.mjs 16-19
    let env = build(&[("PATH", "x")], &[]).env;
    assert_eq!(hosts(&env, "NO_PROXY"), loopback());
    assert_eq!(hosts(&env, "no_proxy"), loopback());
}

#[test]
fn both_spellings_are_unioned_in_key_order_and_written_identically() {
    // spawn-env-loopback-no-proxy.mjs 20-25, 26-31, 32-37
    let env = build(&[("NO_PROXY", "corp.example, .internal"), ("no_proxy", "other.example")], &[]).env;
    let union = with_loopback(&["corp.example", ".internal", "other.example"]);
    assert_eq!(hosts(&env, "NO_PROXY"), union);
    assert_eq!(hosts(&env, "no_proxy"), union);
    assert_eq!(hosts(&build(&[("NO_PROXY", "corp.local")], &[]).env, "no_proxy"), with_loopback(&["corp.local"]));
    assert_eq!(hosts(&build(&[("no_proxy", "a.example")], &[]).env, "NO_PROXY"), with_loopback(&["a.example"]));
}

#[test]
fn a_host_already_present_is_not_repeated_whatever_its_case() {
    // spawn-env-loopback-no-proxy.mjs 38-42
    let env = build(&[("NO_PROXY", "localhost,127.0.0.1"), ("no_proxy", "::1,LOCALHOST")], &[]).env;
    assert_eq!(hosts(&env, "NO_PROXY"), ["localhost", "127.0.0.1", "::1"]);
    assert_eq!(get(&env, "NO_PROXY"), get(&env, "no_proxy"));
}

#[test]
fn any_other_case_variant_is_folded_in_and_removed() {
    // spawn-env-loopback-no-proxy.mjs 43-49
    let env = build(&[("No_Proxy", "mixed.example"), ("NO_PROXY", "up.example")], &[]).env;
    assert_eq!(hosts(&env, "NO_PROXY"), with_loopback(&["mixed.example", "up.example"]));
    assert_eq!(get(&env, "NO_PROXY"), get(&env, "no_proxy"));
    assert!(!has(&env, "No_Proxy"));
    assert_eq!(env.iter().filter(|(k, _)| k.to_lowercase() == "no_proxy").count(), 2);
}

#[test]
fn a_session_env_no_proxy_replaces_the_inherited_value_before_the_union() {
    // spawn-env-loopback-no-proxy.mjs 50-54
    let env = build(&[("NO_PROXY", "inherited.example")], &[("NO_PROXY", "override.example")]).env;
    assert_eq!(hosts(&env, "NO_PROXY"), with_loopback(&["override.example"]));
    assert_eq!(get(&env, "NO_PROXY"), get(&env, "no_proxy"));
}

#[test]
fn stray_commas_and_blanks_are_normalised_with_javascript_trim() {
    // spawn-env-loopback-no-proxy.mjs 55-59; a no-break space and a BOM are JavaScript whitespace, U+0085 is not
    let env = build(&[("NO_PROXY", ",,")], &[]).env;
    assert_eq!(hosts(&env, "NO_PROXY"), loopback());
    let env = build(&[("NO_PROXY", "\u{a0}a.example\u{feff} ,\u{85}b.example")], &[]).env;
    assert_eq!(hosts(&env, "NO_PROXY"), with_loopback(&["a.example", "\u{85}b.example"]));
}

#[test]
fn the_no_proxy_pair_comes_last_after_the_session_env() {
    let env = build(&[("NO_PROXY", "x"), ("PATH", "p")], &[("S", "1")]).env;
    let names: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(&names[names.len() - 2..], ["NO_PROXY", "no_proxy"]);
}

#[test]
fn debug_prints_the_env_names_and_never_a_value() {
    let spawn = build(&[("DAEMON_ONLY", SECRET)], &[("PROJECT_TOKEN", SECRET), ("ANTHROPIC_API_KEY", SECRET)]);
    let shown = format!("{spawn:?}");
    assert!(!shown.contains(SECRET), "{shown}");
    for name in ["DAEMON_ONLY", "PROJECT_TOKEN", "ANTHROPIC_API_KEY"] {
        assert!(shown.contains(name), "{name} is named: {shown}");
    }
}

#[test]
fn a_name_matches_by_any_case_on_windows_and_exactly_on_posix() {
    assert!(env_names_match("Path", "PATH", EnvPlatform::Windows));
    assert!(env_names_match("path", "PATH", EnvPlatform::Windows));
    assert!(!env_names_match("Path", "PATH", EnvPlatform::Posix));
    assert!(env_names_match("PATH", "PATH", EnvPlatform::Posix));
    assert!(!env_names_match("PATH", "PATHS", EnvPlatform::Windows));
}

#[test]
fn removing_a_name_drops_every_windows_spelling_and_only_the_exact_posix_one() {
    let mut env = pairs(&[("Path", "a"), ("PATH", "b"), ("path", "c"), ("OTHER", "d")]);
    remove_env_name(&mut env, "PATH", EnvPlatform::Posix);
    assert_eq!(env.len(), 3);
    remove_env_name(&mut env, "PATH", EnvPlatform::Windows);
    assert_eq!(env, pairs(&[("OTHER", "d")]));
}
