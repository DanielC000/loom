//! The environment a session child starts with: `loom_engine::build_spawn_env` (scrub, `sessionEnv` merge) plus what the daemon pins AFTER that
//! merge, so nothing inherited or from `sessionEnv` can stand in for it. TS: `createPty` (pty/host.ts) around `buildSpawnEnv`.
//! @decision ad41d0dc — every pinned name loses all its spellings before it is set, and a name with no value to carry stays absent.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use loom_contract::secret::Secret;
use loom_engine::{
    build_spawn_env, env_names_match, is_pass_anthropic_env_enabled, is_pass_openai_env_enabled, mcp_token_rides_env, pin_env,
    project_work_dir, remove_env_name, EnvPlatform, OpenAiMode, ProjectIdRefused, SpawnEnv, SpawnEnvInput, MCP_TOKEN_ENV_VAR,
};
use serde_json::json;

const PASS_ANTHROPIC_ENV_VAR: &str = "LOOM_PASS_ANTHROPIC_ENV";
const PASS_OPENAI_ENV_VAR: &str = "LOOM_PASS_OPENAI_ENV";
const SCRATCH_DIR_ENV_VAR: &str = "LOOM_SCRATCH_DIR";
const DAEMON_HOME_ENV_VAR: &str = "LOOM_DAEMON_HOME";
const PROJECT_WORK_DIR_ENV_VAR: &str = "LOOM_PROJECT_WORK_DIR";
const PROJECT_MARKER_FILE: &str = ".loom-project.json";

/// The terminal name Loom hands the pty on every spawn (`name` in the TS `spawn` call).
pub const TERM_NAME: &str = "xterm-256color";

/// Which engine the child is: a codex child also honours the OpenAI hatch, a claude child never carries `OPENAI_*` rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Harness {
    Claude,
    Codex,
}

pub struct SessionEnvInput<'a> {
    /// The daemon's own environment, read once by the caller. The two `LOOM_PASS_*_ENV` hatches are read from it here.
    pub process_env: &'a [(String, String)],
    /// The project's delivered credentials; a `sessionEnv` entry of the same name wins.
    pub credential_env: &'a BTreeMap<String, Secret>,
    pub session_env: &'a [(String, String)],
    pub cwd: &'a str,
    pub harness: Harness,
    pub platform: EnvPlatform,
    /// The session's MCP token. Whether it rides the child's env is decided here from the harness: see [`token_rides_env`].
    pub mcp_token: Option<&'a Secret>,
    pub scratch_dir: &'a str,
    pub loom_home: &'a str,
    /// `None` for a session never bound to a project.
    pub project_work_dir: Option<&'a str>,
}

pub fn build_session_env(input: &SessionEnvInput) -> SpawnEnv {
    let hatch = |name: &str| process_value(input.process_env, name, input.platform);
    let openai = match input.harness {
        Harness::Claude => OpenAiMode::Off,
        Harness::Codex if is_pass_openai_env_enabled(hatch(PASS_OPENAI_ENV_VAR)) => OpenAiMode::Pass,
        Harness::Codex => OpenAiMode::Scrub,
    };
    let session_env = merge_credentials(input.credential_env, input.session_env);
    let mut spawn = build_spawn_env(&SpawnEnvInput {
        process_env: input.process_env,
        session_env: &session_env,
        cwd: input.cwd,
        pass_anthropic: is_pass_anthropic_env_enabled(hatch(PASS_ANTHROPIC_ENV_VAR)),
        openai,
        platform: input.platform,
    });
    pin_daemon_values(&mut spawn.env, input);
    spawn
}

fn process_value<'a>(env: &'a [(String, String)], name: &str, platform: EnvPlatform) -> Option<&'a str> {
    env.iter().find(|(k, _)| env_names_match(k, name, platform)).map(|(_, v)| v.as_str())
}

/// Whether the session's MCP token rides the child's environment. Claude: only where `mcp_token_rides_env` says (decision a50b8afd). Codex: on
/// every OS, because its argv names the variable (`bearer_token_env_var`) and the config file has no token to carry instead (host.ts:7839).
pub fn token_rides_env(harness: Harness, platform: EnvPlatform) -> bool {
    match harness {
        Harness::Claude => mcp_token_rides_env(platform),
        Harness::Codex => true,
    }
}

/// `{...credentialEnv, ...sessionEnv}`: the deliberate project entry wins a name collision.
fn merge_credentials(credentials: &BTreeMap<String, Secret>, session_env: &[(String, String)]) -> Vec<(String, String)> {
    let mut merged: Vec<(String, String)> = credentials.iter().map(|(k, v)| (k.clone(), v.as_str().to_owned())).collect();
    for (key, value) in session_env {
        match merged.iter_mut().find(|(k, _)| k == key) {
            Some(entry) => entry.1.clone_from(value),
            None => merged.push((key.clone(), value.clone())),
        }
    }
    merged
}

/// The names the daemon alone may set, then what node-pty's own POSIX constructor adds on top of whatever env it is handed: `PWD` is the spawn
/// cwd and `TERM` the name Loom passes (unixTerminal.js 62-64). Neither is set on Windows.
fn pin_daemon_values(env: &mut Vec<(String, String)>, input: &SessionEnvInput) {
    let platform = input.platform;
    for name in [MCP_TOKEN_ENV_VAR, SCRATCH_DIR_ENV_VAR, DAEMON_HOME_ENV_VAR, PROJECT_WORK_DIR_ENV_VAR] {
        remove_env_name(env, name, platform);
    }
    apply_mcp_token_env(env, input.mcp_token, token_rides_env(input.harness, platform));
    pin_env(env, SCRATCH_DIR_ENV_VAR, input.scratch_dir, platform);
    pin_env(env, DAEMON_HOME_ENV_VAR, input.loom_home, platform);
    if let Some(dir) = input.project_work_dir {
        pin_env(env, PROJECT_WORK_DIR_ENV_VAR, dir, platform);
    }
    if platform == EnvPlatform::Posix {
        pin_env(env, "PWD", input.cwd, platform);
        pin_env(env, "TERM", TERM_NAME, platform);
    }
}

/// Puts the MCP token in the env only when it rides there, and only when there is one. Called by name, never inlined (decision a50b8afd).
fn apply_mcp_token_env(env: &mut Vec<(String, String)>, token: Option<&Secret>, rides_env: bool) {
    if let Some(token) = token.filter(|t| rides_env && !t.as_str().is_empty()) {
        env.push((MCP_TOKEN_ENV_VAR.to_owned(), token.as_str().to_owned()));
    }
}

/// Creates the project's work dir and, when the project has a name, refreshes its marker file. Best-effort like the TS: a failure never blocks
/// a spawn. Blocking: run it on the blocking pool. `updated_at` is the ISO time the caller read from its clock.
#[expect(clippy::disallowed_methods, reason = "blocking filesystem calls the caller runs on the blocking pool")]
pub fn ensure_project_work_dir(
    root: &Path,
    project_id: &str,
    project_name: Option<&str>,
    updated_at: &str,
) -> Result<PathBuf, ProjectIdRefused> {
    let dir = project_work_dir(root, project_id)?;
    if std::fs::create_dir_all(&dir).is_ok() {
        if let Some(name) = project_name.filter(|n| !n.is_empty()) {
            let marker = json!({ "id": project_id, "name": name, "updatedAt": updated_at });
            if let Ok(text) = serde_json::to_string_pretty(&marker) {
                let _ = std::fs::write(dir.join(PROJECT_MARKER_FILE), format!("{text}\n"));
            }
        }
    }
    Ok(dir)
}

/// Creates a session's scratch dir. Best-effort: a failure never blocks a spawn.
#[expect(clippy::disallowed_methods, reason = "a blocking filesystem call the caller runs on the blocking pool")]
pub fn ensure_scratch_dir(dir: &Path) {
    let _ = std::fs::create_dir_all(dir);
}

#[cfg(test)]
mod tests;
