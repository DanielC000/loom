//! The per-session `--settings` file and `--mcp-config` file the spawn hands the engine. TS: `pty/claude-settings.ts`.
//!
//! The settings file wires the hooks that relay back to the daemon (the SHIPPED `hook-relay.mjs` until the Rust relay exists) and carries
//! the permission policy; it holds the session's hook token in the relay command, so it is created `0600` on POSIX. The mcp-config file
//! holds the MCP servers and, on POSIX, their token. Every value that reaches a command line goes through [`crate::quote`].
//!
//! Synchronous file work: the spawn path runs [`write_session_settings`] and [`write_session_mcp_config`] on the blocking pool.

#![allow(clippy::disallowed_methods, reason = "synchronous file work that the spawn path runs on the blocking pool")]

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use loom_contract::atomic_write::write_file_atomic;
use loom_contract::number::js_json_round_trip;
use serde_json::{json, Map, Value};

use crate::fspath::resolve;
use crate::modes::CliPermissionMode;
use crate::quote::{bare_arg, quote_arg, Unquotable};

/// The absolute path of every hook script a settings file can name. The spawn path resolves them once; the writer never searches.
#[derive(Debug, Clone)]
pub struct HookScripts {
    pub relay: PathBuf,
    pub vault_lint: PathBuf,
    pub decision_records: PathBuf,
    pub decision_records_dedupe_dir: PathBuf,
    pub comment_anchor_lint: PathBuf,
    pub bash_loom_home_guard: PathBuf,
}

/// What `writeSessionSettings` takes, in TS parameter order where it has one.
#[derive(Debug, Clone)]
pub struct SettingsRequest<'a> {
    pub session_id: &'a str,
    pub port: u16,
    pub hook_token: &'a str,
    pub mode: CliPermissionMode,
    pub allow: &'a [String],
    pub deny: &'a [String],
    pub vault_path: Option<&'a Path>,
    /// The session's own working directory. `None` always wires the decision-records `Read` hook; `Some` wires it only when the
    /// repository has adopted a record store (card 5244adc2).
    pub repo_path: Option<&'a Path>,
    pub doc_lint: bool,
    pub disable_skill_shell_execution: bool,
    /// `Some(loom_home)` wires the blocking `Bash` guard that refuses a command naming the real home's database and secrets.
    pub guard_loom_home_from_bash: Option<&'a Path>,
    /// The `PreToolUse` attribution matcher, derived by the caller from the watched-tool table (decision d15c9f36).
    pub pre_tool_use_matcher: &'a str,
    pub scripts: &'a HookScripts,
}

#[derive(Debug, thiserror::Error)]
pub enum SettingsError {
    #[error(transparent)]
    Unquotable(#[from] Unquotable),
    #[error("{context}: generated settings.hooks is invalid — refusing to hand a spawn a file the CLI would silently reject: {}", .violations.join("; "))]
    InvalidHooks { context: String, violations: Vec<String> },
    #[error("{what} is not an absolute path: a relative hook script would resolve against the agent's own working directory")]
    NotAbsolute { what: &'static str },
    #[error("{what} is not valid UTF-8, so it cannot be written into the settings without changing which path it names")]
    NotUtf8 { what: &'static str },
    #[error("the session id is empty")]
    EmptySessionId,
    #[error("the settings file could not be written: {0}")]
    Io(#[from] io::Error),
    #[error("the settings JSON could not be encoded or read back: {0}")]
    Json(#[from] serde_json::Error),
}

/// A session id as a file name and a bare command argument: a non-empty plain token, so it can never name another directory.
fn session_token(session_id: &str) -> Result<String, SettingsError> {
    if session_id.is_empty() {
        return Err(SettingsError::EmptySessionId);
    }
    Ok(bare_arg("the session id", session_id)?)
}

/// Overrides both resume-gate thresholds so the CLI's "resume from summary" gate never renders (decision 751b81b9): about a hundred years,
/// and a token count above any real window.
const RESUME_GATE_THRESHOLD_MINUTES: &str = "52560000";
const RESUME_GATE_TOKEN_THRESHOLD: &str = "999999999";

/// The decision-record store kinds under `docs/` (kept in step with the `decision-records.mjs` asset).
pub const DECISION_RECORD_STORE_KINDS: [&str; 3] = ["adr", "decisions", "investigations"];

fn command_hook(command: String) -> Value {
    json!({ "type": "command", "command": command })
}

/// A hook that only reports or lints. When one of its values cannot go into a command line it is left out of the file and the spawn
/// proceeds; the relay hook and the `Bash` guard are never dropped, because a session without them is not a session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DroppedHook {
    pub hook: &'static str,
    pub reason: String,
}

/// The settings object and the advisory hooks it was built without.
#[derive(Debug, Clone)]
pub struct BuiltSettings {
    pub value: Value,
    pub dropped_hooks: Vec<DroppedHook>,
}

/// The settings file's path and the advisory hooks it was written without.
#[derive(Debug, Clone)]
pub struct WrittenSettings {
    pub path: PathBuf,
    pub dropped_hooks: Vec<DroppedHook>,
}

/// A path as the UTF-8 text a JSON file carries; a path that is not UTF-8 would be written as a different path, so it is refused.
fn utf8_path<'a>(what: &'static str, path: &'a Path) -> Result<&'a str, SettingsError> {
    path.to_str().ok_or(SettingsError::NotUtf8 { what })
}

fn node_command(script: &Path, rest: &str) -> Result<String, SettingsError> {
    const WHAT: &str = "a hook script path";
    let text = utf8_path(WHAT, script)?;
    if !script.is_absolute() {
        return Err(SettingsError::NotAbsolute { what: WHAT });
    }
    Ok(format!("node {}{rest}", quote_arg(WHAT, text)?))
}

fn quoted_path(what: &'static str, path: &Path) -> Result<String, SettingsError> {
    Ok(quote_arg(what, utf8_path(what, path)?)?)
}

/// `hook` when it was built, otherwise `None` and the reason it was dropped.
fn advisory(dropped: &mut Vec<DroppedHook>, hook: &'static str, built: Result<Value, SettingsError>) -> Option<Value> {
    built.map_err(|e| dropped.push(DroppedHook { hook, reason: e.to_string() })).ok()
}

/// Walks up from `start` to the nearest `.git` entry (a directory, or the file a worktree has), mirroring `decision-records.mjs`.
fn git_root_upward(start: &Path) -> Option<PathBuf> {
    start.ancestors().find(|dir| dir.join(".git").exists()).map(Path::to_path_buf)
}

/// Whether the repository above `cwd` (or `cwd` itself when no `.git` is found) holds a decision-record store.
pub fn any_decision_record_store_exists(cwd: &Path) -> bool {
    let root = git_root_upward(cwd).unwrap_or_else(|| cwd.to_path_buf());
    DECISION_RECORD_STORE_KINDS.iter().any(|kind| root.join("docs").join(kind).exists())
}

/// The settings object, key order and content as `writeSessionSettings` builds it. Reads the filesystem only to decide whether the
/// decision-records hook is wired.
pub fn build_session_settings(req: &SettingsRequest<'_>) -> Result<BuiltSettings, SettingsError> {
    let mut dropped = Vec::new();
    let relay_args = format!(" {} {} {}", session_token(req.session_id)?, req.port, bare_arg("the hook token", req.hook_token)?);
    let relay = command_hook(node_command(&req.scripts.relay, &relay_args)?);
    let group = |matcher: Option<&str>| match matcher {
        Some(m) => json!({ "matcher": m, "hooks": [relay.clone()] }),
        None => json!({ "hooks": [relay.clone()] }),
    };

    let mut pre_tool_use = vec![group(Some(req.pre_tool_use_matcher))];
    if let Some(home) = req.guard_loom_home_from_bash {
        let resolved = resolve(home);
        let home = URL_SAFE_NO_PAD.encode(utf8_path("the loom home", &resolved)?.as_bytes());
        let command = node_command(&req.scripts.bash_loom_home_guard, &format!(" b64:{home}"))?;
        pre_tool_use.push(json!({ "matcher": "Bash", "hooks": [command_hook(command)] }));
    }

    let post_tool_hook = |matcher: &str, command: Result<String, SettingsError>| {
        command.map(|command| json!({ "matcher": matcher, "hooks": [command_hook(command)] }))
    };
    let mut post_tool_use = Vec::new();
    if req.repo_path.is_none_or(any_decision_record_store_exists) {
        let built = quoted_path("the decision-records dedupe dir", &req.scripts.decision_records_dedupe_dir)
            .and_then(|dedupe| node_command(&req.scripts.decision_records, &format!(" {dedupe}")));
        post_tool_use.extend(advisory(&mut dropped, "decision-records", post_tool_hook("Read", built)));
    }
    // An empty vault path is "no vault" (TS tests the string for truthiness).
    if let Some(vault) = req.vault_path.filter(|p| !p.as_os_str().is_empty()) {
        let built = quoted_path("the vault path", vault).and_then(|vault| node_command(&req.scripts.vault_lint, &format!(" {vault}")));
        post_tool_use.extend(advisory(&mut dropped, "vault-lint", post_tool_hook("Write|Edit", built)));
    }
    if let (true, Some(repo)) = (req.doc_lint, req.repo_path) {
        let built = quoted_path("the repository path", repo)
            .and_then(|repo| node_command(&req.scripts.comment_anchor_lint, &format!(" --hook {repo}")));
        post_tool_use.extend(advisory(&mut dropped, "comment-anchor-lint", post_tool_hook("Write|Edit", built)));
    }

    let mut hooks = Map::new();
    hooks.insert("SessionStart".into(), json!([group(None)]));
    hooks.insert("UserPromptSubmit".into(), json!([group(None)]));
    hooks.insert("Stop".into(), json!([group(None)]));
    hooks.insert("StopFailure".into(), json!([group(None)]));
    hooks.insert("PreToolUse".into(), Value::Array(pre_tool_use));
    hooks.insert("SubagentStart".into(), json!([group(None)]));
    hooks.insert("SubagentStop".into(), json!([group(None)]));
    hooks.insert("InstructionsLoaded".into(), json!([group(None)]));
    hooks.insert("PostToolUse".into(), Value::Array(post_tool_use));

    let mut settings = Map::new();
    settings.insert("hooks".into(), Value::Object(hooks));
    settings.insert("permissions".into(), json!({ "defaultMode": req.mode.as_str(), "allow": req.allow, "deny": req.deny }));
    settings.insert("includeCoAuthoredBy".into(), json!(false));
    settings.insert(
        "env".into(),
        json!({
            "CLAUDE_CODE_RESUME_THRESHOLD_MINUTES": RESUME_GATE_THRESHOLD_MINUTES,
            "CLAUDE_CODE_RESUME_TOKEN_THRESHOLD": RESUME_GATE_TOKEN_THRESHOLD,
        }),
    );
    // Best-effort suppression of the auto-mode entry warning (decision 9c03f5a6) and of the `/auto-mode-setup` consent offer (462c4ae8).
    settings.insert("skipAutoPermissionPrompt".into(), json!(true));
    settings.insert("skillOverrides".into(), json!({ "auto-mode-setup": "off" }));
    if req.disable_skill_shell_execution {
        settings.insert("disableSkillShellExecution".into(), json!(true));
    }
    Ok(BuiltSettings { value: Value::Object(settings), dropped_hooks: dropped })
}

/// Every way `hooks` departs from `{ <event>: [ { matcher?: string, hooks: [ { type: "command", command: string } ] } ] }`.
/// It models only the nesting-depth invariant the 2026-08-25 incident broke (decision ea2fbcca). A violation names the event and the index
/// and the JS type found, never the value: a hook object holds the session's token in its command, and these texts reach the log.
pub fn hooks_shape_violations(hooks: &Value) -> Vec<String> {
    let Some(events) = hooks.as_object() else { return vec!["settings.hooks is not an object".to_owned()] };
    let mut errors = Vec::new();
    for (event, groups) in events {
        let Some(groups) = groups.as_array() else {
            errors.push(format!("{event}: not an array of groups (got {})", js_typeof(groups)));
            continue;
        };
        for (gi, group) in groups.iter().enumerate() {
            let Some(group) = group.as_object() else {
                errors.push(format!("{event}[{gi}]: group is not an object"));
                continue;
            };
            if group.get("matcher").is_some_and(|m| !m.is_string()) {
                errors.push(format!("{event}[{gi}]: matcher present but not a string"));
            }
            let Some(inner) = group.get("hooks").and_then(Value::as_array) else {
                errors.push(format!(
                    "{event}[{gi}]: group.hooks is not an array (got {})",
                    group.get("hooks").map_or("undefined", js_typeof)
                ));
                continue;
            };
            for (hi, hook) in inner.iter().enumerate() {
                let well_formed =
                    hook.get("type").and_then(Value::as_str) == Some("command") && hook.get("command").is_some_and(Value::is_string);
                if !well_formed {
                    errors.push(format!(
                        "{event}[{gi}].hooks[{hi}]: not {{ type: \"command\", command: <string> }} (got {})",
                        js_typeof(hook)
                    ));
                }
            }
        }
    }
    errors
}

fn js_typeof(value: &Value) -> &'static str {
    match value {
        Value::String(_) => "string",
        Value::Number(_) => "number",
        Value::Bool(_) => "boolean",
        Value::Null | Value::Array(_) | Value::Object(_) => "object",
    }
}

/// Refuses (never writes, never hands back) a settings file whose hooks the CLI would reject: its own detector is a blocking dialog in an
/// unattended session, indistinguishable from a hung spawn (decision ea2fbcca).
pub fn assert_valid_hooks_shape(hooks: &Value, context: &str) -> Result<(), SettingsError> {
    let violations = hooks_shape_violations(hooks);
    if violations.is_empty() {
        Ok(())
    } else {
        Err(SettingsError::InvalidHooks { context: context.to_owned(), violations })
    }
}

pub fn session_settings_path(settings_dir: &Path, session_id: &str) -> Result<PathBuf, SettingsError> {
    Ok(settings_dir.join(format!("{}.json", session_token(session_id)?)))
}

pub fn session_mcp_config_path(settings_dir: &Path, session_id: &str) -> Result<PathBuf, SettingsError> {
    Ok(settings_dir.join(format!("{}.mcp-config.json", session_token(session_id)?)))
}

/// Builds, validates, writes (`0600` on POSIX, atomically) and reads back the settings file, and returns its path. The hooks are validated
/// twice: the object before it is written, and the file as the CLI will read it.
pub fn write_session_settings(settings_dir: &Path, req: &SettingsRequest<'_>, retry_limit: u32) -> Result<WrittenSettings, SettingsError> {
    let file = session_settings_path(settings_dir, req.session_id)?;
    let BuiltSettings { value: settings, dropped_hooks } = build_session_settings(req)?;
    assert_valid_hooks_shape(&settings["hooks"], &format!("writeSessionSettings({}) pre-write", req.session_id))?;
    write_file_atomic(&file, serde_json::to_string_pretty(&settings)?.as_bytes(), Some(0o600), retry_limit)?;
    let on_disk: Value = serde_json::from_slice(&fs::read(&file)?)?;
    assert_valid_hooks_shape(
        on_disk.get("hooks").unwrap_or(&Value::Null),
        &format!("writeSessionSettings({}) read-back from {}", req.session_id, file.display()),
    )?;
    Ok(WrittenSettings { path: file, dropped_hooks })
}

/// Whether the map carries anything to keep off the command line: exactly when [`collect_mcp_env_secrets`] finds a value (`mcpConfigHasSecret`,
/// host.ts:4944-4961). One collector serves this and the log's redaction, so a value that is redacted from the log is never on argv.
pub fn mcp_config_has_secret(mcp_servers: &Value) -> bool {
    !collect_mcp_env_secrets(mcp_servers).is_empty()
}

/// The text of every truthy value (`if (v)`) under a server's `env` or `headers` block, each server's `env` first (`collectMcpEnvSecrets`,
/// host.ts:4944-4961): a string as it is, any other value as its JSON text (JavaScript's `String` differs for an object, an array and an exponent). Read structurally, not by name: a scratch-directory path counts too, which only sends that config to the safer file form.
///
/// Fails closed where the reference's reading is undefined (it iterates the characters of a string block and the items of an array): a truthy block,
/// server or map that is not an object counts as a secret itself, so the config goes to a file and the text is redacted from the log.
pub fn collect_mcp_env_secrets(mcp_servers: &Value) -> Vec<String> {
    let mut found = Vec::new();
    match mcp_servers {
        Value::Object(servers) => servers.values().for_each(|server| collect_server(server, &mut found)),
        Value::Array(servers) => servers.iter().for_each(|server| collect_server(server, &mut found)),
        other => push_if_truthy(other, &mut found),
    }
    found
}

fn collect_server(server: &Value, found: &mut Vec<String>) {
    let Value::Object(blocks) = server else { return push_if_truthy(server, found) };
    for name in ["env", "headers"] {
        match blocks.get(name) {
            Some(Value::Object(values)) => values.values().for_each(|value| push_if_truthy(value, found)),
            Some(Value::Array(values)) => values.iter().for_each(|value| push_if_truthy(value, found)),
            Some(other) => push_if_truthy(other, found),
            None => {}
        }
    }
}

fn push_if_truthy(value: &Value, found: &mut Vec<String>) {
    if loom_contract::js_json::is_js_truthy(value) {
        found.push(value.as_str().map_or_else(|| value.to_string(), str::to_owned));
    }
}

/// Writes `{ "mcpServers": <servers> }` (compact, `0600` on POSIX, atomically) and returns the path.
pub fn write_session_mcp_config(
    settings_dir: &Path,
    session_id: &str,
    mcp_servers: &Value,
    retry_limit: u32,
) -> Result<PathBuf, SettingsError> {
    let file = session_mcp_config_path(settings_dir, session_id)?;
    let config = json!({ "mcpServers": js_json_round_trip(mcp_servers) });
    write_file_atomic(&file, serde_json::to_string(&config)?.as_bytes(), Some(0o600), retry_limit)?;
    Ok(file)
}

/// Best-effort removal of a session's settings file (it holds the hook token).
pub fn unlink_session_settings(settings_dir: &Path, session_id: &str) {
    if let Ok(file) = session_settings_path(settings_dir, session_id) {
        let _ = fs::remove_file(file);
    }
}

/// Best-effort removal of a session's mcp-config file (it can hold a capability secret).
pub fn unlink_session_mcp_config(settings_dir: &Path, session_id: &str) {
    if let Ok(file) = session_mcp_config_path(settings_dir, session_id) {
        let _ = fs::remove_file(file);
    }
}

/// On Windows the MCP token rides the child's environment (the file holds a `${LOOM_MCP_TOKEN}` placeholder); on POSIX it stays in the
/// `0600` file, because a same-user shell can read another process's environment there (decision a50b8afd).
pub fn mcp_token_rides_env(platform: crate::env::EnvPlatform) -> bool {
    platform == crate::env::EnvPlatform::Windows
}

#[cfg(test)]
mod tests;
