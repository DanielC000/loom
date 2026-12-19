//! The environment a `claude` (or codex) child starts with: the daemon's own env minus what could re-bill, reroute or impersonate the
//! session, the git-safety and encoding vars, and the project's `sessionEnv` on top. Pure: the caller reads the process env once, owns the
//! human-only hatch flags, and logs the key names in [`SpawnEnvNotes`] (once per daemon process for the silent scrubs).

use std::fmt;

pub use loom_contract::dropped_key::loggable_dropped_key;
use loom_contract::number::js_trim;

use crate::permission_rules::ALLOW_UNSAFE_DENY_ROOTS_ENV_VAR;

const CLAUDE_CODE_PREFIX: &str = "CLAUDE_CODE_";
pub const MCP_TOKEN_ENV_VAR: &str = "LOOM_MCP_TOKEN";
const PROJECT_WORK_DIR_ENV_VAR: &str = "LOOM_PROJECT_WORK_DIR";
const CODEX_PROVIDER_KEY_ENV_VAR: &str = "LOOM_CODEX_PROVIDER_KEY";
/// Daemon-launch controls that must never reach an agent session (decision dcc09144).
pub const ALLOW_REAL_HOME_ENV_VAR: &str = "LOOM_ALLOW_REAL_HOME_IN_SESSION";
const BOOT_ONLY_ENV_VARS: &[&str] = &[ALLOW_REAL_HOME_ENV_VAR, "LOOM_DAEMON_HOME", ALLOW_UNSAFE_DENY_ROOTS_ENV_VAR];

/// Loopback hosts a session must never send through an HTTP proxy: its MCP endpoints and hook relay all target the daemon on loopback.
pub const LOOPBACK_NO_PROXY_HOSTS: &[&str] = &["127.0.0.1", "localhost", "::1"];

/// What the daemon's inherited `OPENAI_*`, `CODEX_API_KEY` and `CODEX_ACCESS_TOKEN` do (decision 6a94d4f0). Off for every claude spawn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenAiMode {
    Off,
    Scrub,
    Pass,
}

/// Whose rule decides whether two spellings of `CLAUDE_CONFIG_DIR` are one key: Windows env names are case-insensitive, POSIX ones are not.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvPlatform {
    Windows,
    Posix,
}

impl EnvPlatform {
    pub const fn current() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else {
            Self::Posix
        }
    }
}

pub struct SpawnEnvInput<'a> {
    pub process_env: &'a [(String, String)],
    pub session_env: &'a [(String, String)],
    pub cwd: &'a str,
    /// The human-only `LOOM_PASS_ANTHROPIC_ENV=1` hatch, read by the caller ([`is_pass_anthropic_env_enabled`]).
    pub pass_anthropic: bool,
    pub openai: OpenAiMode,
    pub platform: EnvPlatform,
}

/// Key names only, never a value, for the caller to log.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct SpawnEnvNotes {
    pub scrubbed_anthropic: Vec<String>,
    pub passed_anthropic: Vec<String>,
    pub scrubbed_openai: Vec<String>,
    pub passed_openai: Vec<String>,
    pub session_anthropic: Vec<String>,
    pub session_openai: Vec<String>,
    pub dropped_claude_config_dir: Vec<String>,
    /// `sessionEnv` keys naming a human-only daemon-launch opt-in (the real-home and the unsafe-deny-root hatches), in key order.
    pub dropped_human_only_opt_in: Vec<String>,
    /// Daemon env names removed because no session may inherit them (`CLAUDECODE`, `CLAUDE_CODE_*`, the daemon-only `LOOM_*` names).
    pub scrubbed_daemon_only: Vec<String>,
    /// `sessionEnv` entries dropped as unspawnable or starting with `=`. Each is the key up to its first `=` or NUL plus `=<…>`, never the rest:
    /// that tail is value-shaped and is often a pasted secret.
    pub dropped_invalid_session_env: Vec<String>,
}

/// The child's environment and what to log about building it. `env` carries the session's `LOOM_MCP_TOKEN` and every delivered credential in
/// plaintext, so `Debug` prints the names only and the type has no `PartialEq`: a failed `assert_eq!` on a whole value would print the secrets.
#[derive(Clone)]
pub struct SpawnEnv {
    pub env: Vec<(String, String)>,
    pub notes: SpawnEnvNotes,
}

impl fmt::Debug for SpawnEnv {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let names: Vec<&str> = self.env.iter().map(|(name, _)| name.as_str()).collect();
        f.debug_struct("SpawnEnv").field("env_names", &names).field("notes", &self.notes).finish()
    }
}

/// Any `ANTHROPIC_*` (case-insensitive) plus `AWS_BEARER_TOKEN_BEDROCK`: a name that can redirect or re-bill a claude session (decision
/// c8eeda93). Not `AWS_*`, `GOOGLE_*` or proxy vars, which every child legitimately uses.
pub fn is_anthropic_spawn_env_key(key: &str) -> bool {
    let upper = key.to_uppercase();
    upper.starts_with("ANTHROPIC_") || upper == "AWS_BEARER_TOKEN_BEDROCK"
}

/// Any `OPENAI_*` (case-insensitive) plus the exact names `CODEX_API_KEY` and `CODEX_ACCESS_TOKEN`. Not the `CODEX_` prefix: `CODEX_HOME`
/// holds the ChatGPT login.
pub fn is_openai_spawn_env_key(key: &str) -> bool {
    let upper = key.to_uppercase();
    upper.starts_with("OPENAI_") || upper == "CODEX_API_KEY" || upper == "CODEX_ACCESS_TOKEN"
}

/// Windows env names are case-insensitive, so every case variant is the key; POSIX matches the exact case only (decision fbb6e8ec).
pub fn is_claude_config_dir_env_key(key: &str, platform: EnvPlatform) -> bool {
    env_names_match(key, "CLAUDE_CONFIG_DIR", platform)
}

/// The human-only real-home opt-in is never forwarded into an agent session, so a `sessionEnv` entry of this name is dropped the way
/// `CLAUDE_CONFIG_DIR` is: every case variant on Windows, the exact name on POSIX.
pub fn is_allow_real_home_env_key(key: &str, platform: EnvPlatform) -> bool {
    env_names_match(key, ALLOW_REAL_HOME_ENV_VAR, platform)
}

/// The glob-root opt-out (decision 4719181f) is dropped from a `sessionEnv` the same way.
pub fn is_allow_unsafe_deny_roots_env_key(key: &str, platform: EnvPlatform) -> bool {
    env_names_match(key, ALLOW_UNSAFE_DENY_ROOTS_ENV_VAR, platform)
}

/// The hatches open only for the literal `1`, so `true`, `0`, ` 1` and an unset var all keep the scrub.
pub fn is_pass_anthropic_env_enabled(value: Option<&str>) -> bool {
    is_literal_one(value)
}

pub fn is_pass_openai_env_enabled(value: Option<&str>) -> bool {
    is_literal_one(value)
}

fn is_literal_one(value: Option<&str>) -> bool {
    value == Some("1")
}

/// Names the daemon never lets through, matched case-insensitively on Windows (where `claudecode` and `CLAUDECODE` are one variable) and by
/// exact case on POSIX.
fn is_always_scrubbed(key: &str, platform: EnvPlatform) -> bool {
    let has_claude_code_prefix =
        key.get(..CLAUDE_CODE_PREFIX.len()).is_some_and(|head| env_names_match(head, CLAUDE_CODE_PREFIX, platform));
    has_claude_code_prefix
        || ["CLAUDECODE", MCP_TOKEN_ENV_VAR, PROJECT_WORK_DIR_ENV_VAR, CODEX_PROVIDER_KEY_ENV_VAR]
            .iter()
            .chain(BOOT_ONLY_ENV_VARS)
            .any(|name| env_names_match(key, name, platform))
}

/// A `sessionEnv` entry the spawn would carry: one `loom_pty` can spawn (the same predicate `SpawnSpec::validate` refuses the whole spawn on),
/// and not a name starting with `=`. `validate` accepts a leading `=` because the inherited env holds hidden Windows names such as `=C:`; a
/// project's `sessionEnv` never legitimately names one, so it is dropped here.
fn is_carriable_session_entry(key: &str, value: &str) -> bool {
    loom_pty::is_representable_env_entry(key, value) && !key.starts_with('=')
}

/// `env[key] = value` for a `sessionEnv` entry. On Windows the entry first removes every case variant of its name, so it wins over an
/// inherited `Path` (which `loom_pty::windows_env_block`'s stable sort would otherwise keep ahead of it); POSIX names are exact. `no_proxy`
/// is exempt: [`with_loopback_no_proxy`] unions every case variant, so removing the inherited one here would lose its hosts.
fn set_session(env: &mut Vec<(String, String)>, key: &str, value: &str, platform: EnvPlatform) {
    if platform == EnvPlatform::Windows && key.to_lowercase() != "no_proxy" {
        remove_env_name(env, key, platform);
    }
    set(env, key, value);
}

/// Whether two names are one variable on `platform`: any case on Windows, folded as JavaScript's `toUpperCase` does, the exact name on POSIX.
/// The one same-variable equality check; the `no_proxy` folds and the c8eeda93 prefix scrubs fold on purpose.
pub fn env_names_match(a: &str, b: &str, platform: EnvPlatform) -> bool {
    match platform {
        EnvPlatform::Windows => a.to_uppercase() == b.to_uppercase(),
        EnvPlatform::Posix => a == b,
    }
}

/// Removes every spelling of `key` that names the same variable on `platform`: all case variants on Windows (a second spelling is a real
/// duplicate in the child's env block), the exact name on POSIX.
pub fn remove_env_name(env: &mut Vec<(String, String)>, key: &str, platform: EnvPlatform) {
    env.retain(|(k, _)| !env_names_match(k, key, platform));
}

/// A value the daemon pins: every spelling of `key` is removed first, so nothing inherited or from `sessionEnv` survives beside it.
pub fn pin_env(env: &mut Vec<(String, String)>, key: &str, value: &str, platform: EnvPlatform) {
    remove_env_name(env, key, platform);
    env.push((key.to_owned(), value.to_owned()));
}

/// `env[key] = value` on an insertion-ordered list: an existing key keeps its place and takes the new value.
fn set(env: &mut Vec<(String, String)>, key: &str, value: &str) {
    match env.iter_mut().find(|(k, _)| k == key) {
        Some(entry) => entry.1 = value.to_owned(),
        None => env.push((key.to_owned(), value.to_owned())),
    }
}

pub fn build_spawn_env(input: &SpawnEnvInput) -> SpawnEnv {
    let mut env: Vec<(String, String)> = Vec::new();
    let mut notes = SpawnEnvNotes::default();
    for (key, value) in input.process_env {
        if is_anthropic_spawn_env_key(key) {
            if !input.pass_anthropic {
                notes.scrubbed_anthropic.push(key.clone());
                continue;
            }
            notes.passed_anthropic.push(key.clone());
        }
        if input.openai != OpenAiMode::Off && is_openai_spawn_env_key(key) {
            if input.openai == OpenAiMode::Scrub {
                notes.scrubbed_openai.push(key.clone());
                continue;
            }
            notes.passed_openai.push(key.clone());
        }
        if is_always_scrubbed(key, input.platform) {
            notes.scrubbed_daemon_only.push(key.clone());
            continue;
        }
        set(&mut env, key, value);
    }
    set(&mut env, "GIT_PAGER", "cat");
    set(&mut env, "PAGER", "cat");
    set(&mut env, "GIT_TERMINAL_PROMPT", "0");
    // @decision ec605505 — a killed read-only `git status` must not leave an optional index.lock. Never inject GIT_CONFIG_COUNT/KEY_n/VALUE_n:
    // simple-git refuses it. Set before the sessionEnv merge so a project override wins.
    set(&mut env, "GIT_OPTIONAL_LOCKS", "0");
    set(&mut env, "LOOM_WORKTREE", input.cwd);
    set(&mut env, "PYTHONIOENCODING", "utf-8");
    set(&mut env, "PYTHONUTF8", "1");
    let mut session: Vec<&(String, String)> = Vec::new();
    for entry in input.session_env {
        if is_carriable_session_entry(&entry.0, &entry.1) {
            session.push(entry);
        } else {
            notes.dropped_invalid_session_env.push(loggable_dropped_key(&entry.0));
        }
    }
    notes.session_anthropic = session.iter().filter(|(k, _)| is_anthropic_spawn_env_key(k)).map(|(k, _)| k.clone()).collect();
    if input.openai != OpenAiMode::Off {
        notes.session_openai = session.iter().filter(|(k, _)| is_openai_spawn_env_key(k)).map(|(k, _)| k.clone()).collect();
    }
    for (key, value) in session {
        if is_claude_config_dir_env_key(key, input.platform) {
            notes.dropped_claude_config_dir.push(key.clone());
        } else if is_allow_real_home_env_key(key, input.platform) || is_allow_unsafe_deny_roots_env_key(key, input.platform) {
            notes.dropped_human_only_opt_in.push(key.clone());
        } else {
            set_session(&mut env, key, value, input.platform);
        }
    }
    with_loopback_no_proxy(&mut env);
    SpawnEnv { env, notes }
}

/// Folds the loopback hosts into `no_proxy`: one union of every case variant present (in key order), deduped case-insensitively with the
/// loopback hosts appended, written to both `NO_PROXY` and `no_proxy` as the identical value with the other variants removed. Identical on
/// every OS because two differing values under one case-insensitive Windows name would let a lookup return the one that lost the user's hosts.
pub fn with_loopback_no_proxy(env: &mut Vec<(String, String)>) {
    let mut entries: Vec<String> = Vec::new();
    let mut add = |raw: &str| {
        let host = js_trim(raw);
        if !host.is_empty() && !entries.iter().any(|e| e.to_lowercase() == host.to_lowercase()) {
            entries.push(host.to_owned());
        }
    };
    for (_, value) in env.iter().filter(|(k, _)| k.to_lowercase() == "no_proxy") {
        for part in value.split(',') {
            add(part);
        }
    }
    for host in LOOPBACK_NO_PROXY_HOSTS {
        add(host);
    }
    let value = entries.join(",");
    env.retain(|(k, _)| k.to_lowercase() != "no_proxy");
    env.push(("NO_PROXY".to_owned(), value.clone()));
    env.push(("no_proxy".to_owned(), value));
}

#[cfg(test)]
mod tests;
