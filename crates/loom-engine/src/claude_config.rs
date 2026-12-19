//! The engine's own config: where it lives, and the pre-decisions written into it so an unattended `claude` reaches SessionStart without a
//! dialog. TS: `pty/claude-config.ts` (`ensureTrusted`, `ensureTrustedResilient`, `discoverProjectMcpServerNames`).
//!
//! Three things block an unattended boot and are decided here: the workspace-trust dialog, the "N new MCP servers found in this project"
//! prompt (pre-rejected through `disabledMcpjsonServers`, which the CLI reads per project), and the external-`CLAUDE.md`-import dialog
//! (declined at the CLI's own canonical key, never over a human's decision). The file is the engine's, so every key this code does not
//! own survives a rewrite untouched, in order.
//!
//! Synchronous file work: the spawn path runs it on the blocking pool.

#![allow(clippy::disallowed_methods, reason = "synchronous file work that the spawn path runs on the blocking pool")]

use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use loom_contract::atomic_write::{is_transient_fs_error, write_file_atomic};
use loom_contract::js_json::{js_key_order, parse_js_value};
use loom_contract::number::js_json_round_trip;
use serde_json::{Map, Value};

use crate::env::EnvPlatform;
use crate::fspath::{join_normalized, project_key, resolve, slash_key};
use crate::trust_lock::{LockPlatform, TrustLock};

mod raw_json;
use raw_json::{scan_object, scan_root, set_member};

/// The directory name the engine keeps its user-level files under, inside the home when `CLAUDE_CONFIG_DIR` is unset.
pub(crate) const CLAUDE_DOCTRINE_DIR: &str = ".claude";

/// Where the engine keeps its files: `CLAUDE_CONFIG_DIR` when set and non-empty (`||`, so an empty value is unset; a relative value is used
/// as it is), else the user's home. Both come from the daemon's one environment read.
#[derive(Debug, Clone)]
pub struct ClaudeDirs {
    config_dir: Option<PathBuf>,
    home: PathBuf,
}

impl ClaudeDirs {
    pub fn new(config_dir: Option<&str>, home: PathBuf) -> Self {
        ClaudeDirs { config_dir: config_dir.filter(|d| !d.is_empty()).map(PathBuf::from), home }
    }

    pub fn home(&self) -> &Path {
        &self.home
    }

    /// Whether `CLAUDE_CONFIG_DIR` relocated the engine's files off the home.
    pub fn has_config_dir(&self) -> bool {
        self.config_dir.is_some()
    }

    /// `CLAUDE_CONFIG_DIR` as set, as text, or `None` when unset.
    pub(crate) fn config_dir_text(&self) -> Option<String> {
        self.config_dir.as_ref().map(|dir| dir.to_string_lossy().into_owned())
    }

    /// The base `.claude.json` sits in: the config dir itself, or the home.
    pub fn config_home(&self) -> PathBuf {
        self.config_dir.clone().unwrap_or_else(|| self.home.clone())
    }

    /// The user-level engine directory (settings, `projects/`): the config dir ITSELF when set, `<home>/.claude` otherwise.
    pub fn user_settings_dir(&self) -> PathBuf {
        self.config_dir.clone().unwrap_or_else(|| self.home.join(CLAUDE_DOCTRINE_DIR))
    }

    /// The root every session transcript lives under.
    pub fn projects_root(&self) -> PathBuf {
        self.user_settings_dir().join("projects")
    }

    /// [`Self::projects_root`] as the text a deny rule is built from: folded the way Node's `path.join(claudeUserSettingsDir(), "projects")` folds
    /// it (`..`, `.` and repeated separators), so a rule never carries a spelling the engine would resolve to another path.
    pub fn projects_root_text(&self, platform: EnvPlatform) -> String {
        join_normalized(&self.user_settings_dir().to_string_lossy(), "projects", platform)
    }

    pub fn json_path(&self) -> PathBuf {
        self.config_home().join(".claude.json")
    }
}

/// The canonical git root the CLI keys a project's per-project state by: for a linked worktree, the MAIN checkout. Supplied by the caller
/// (git is not this crate's business); `None` means "no repository", and the plain key is used.
pub trait CanonicalRootResolver {
    fn canonical_root(&self, dir: &Path) -> Option<PathBuf>;
}

/// The `.claude.json` key the CLI reads `dir`'s decisions from (decision 7673d096): the canonical root with forward slashes, else `dir`'s
/// own plain key. `None` when the path is not valid UTF-8 (see [`project_key`]).
pub fn claude_cli_project_key(dir: &Path, resolver: &dyn CanonicalRootResolver) -> Option<String> {
    match resolver.canonical_root(dir) {
        Some(root) => match slash_key(&root) {
            Some(key) if key.is_empty() => project_key(dir),
            other => other,
        },
        None => project_key(dir),
    }
}

fn read_mcp_server_names(mcp_json: &Path, into: &mut Vec<String>) {
    let Ok(text) = fs::read_to_string(mcp_json) else { return };
    let Some(parsed) = parse_js_value(&text) else { return };
    let names: Vec<String> = match parsed.get("mcpServers") {
        Some(Value::Object(servers)) => js_key_order(servers.keys()).into_iter().cloned().collect(),
        Some(Value::Array(servers)) => (0..servers.len()).map(|i| i.to_string()).collect(),
        _ => return,
    };
    for name in names {
        if !into.contains(&name) {
            into.push(name);
        }
    }
}

/// The `.mcp.json` server names the about-to-spawn `claude` would prompt to enable. The CLI walks UP from its cwd reading every
/// `.mcp.json`, and every Loom worktree lives under the home, so the walk reaches the user-global `~/.mcp.json`. The walk here goes from
/// `dir` to the home (inclusive) and stops there, then reads the home's file once more for a `dir` outside it. Over-listing is harmless.
/// Plugin-provided servers are not covered (decision: the boot-time Esc fallback catches those).
pub fn discover_project_mcp_server_names(dir: &Path, home: &Path) -> Vec<String> {
    let mut names = Vec::new();
    let home = resolve(home);
    let mut current = resolve(dir);
    loop {
        read_mcp_server_names(&current.join(".mcp.json"), &mut names);
        if current == home || !current.pop() {
            break;
        }
    }
    read_mcp_server_names(&home.join(".mcp.json"), &mut names);
    names
}

#[derive(Debug, thiserror::Error)]
pub enum TrustError {
    /// The config exists but is not a JSON object: possibly the CLI is writing it right now. Nothing was written.
    #[error("{} is present but unreadable ({reason}); it was left untouched", .path.display())]
    Unreadable { path: PathBuf, reason: String },
    /// The config parsed but not in the shape the CLI writes (`projects` is not an object). Nothing was written.
    #[error("{} has an unexpected shape ({reason}); it was left untouched", .path.display())]
    Shape { path: PathBuf, reason: String },
    /// The working directory's path is not valid UTF-8, so no config key can name it. Nothing was written.
    #[error("{} is not valid UTF-8, so the engine config cannot key it", .path.display())]
    NotUtf8 { path: PathBuf },
    #[error("the engine config could not be read or written: {0}")]
    Io(#[from] io::Error),
}

impl TrustError {
    /// Whether one whole-call retry could plausibly fix it: a config caught mid-write, or a transient Windows handle error.
    pub fn is_retryable(&self) -> bool {
        match self {
            TrustError::Unreadable { .. } => true,
            TrustError::Shape { .. } | TrustError::NotUtf8 { .. } => false,
            TrustError::Io(e) => is_transient_fs_error(e),
        }
    }
}

/// The engine config's text, read whole. A missing file is a fresh (empty) config; a present file that is not valid UTF-8 or not a JSON
/// object is an error, never "empty", so it is never overwritten while the CLI may be mid-write or the user's data is unreadable. Only the
/// `projects` entries this code owns are ever parsed (see [`raw_json`]); everything else stays the exact text it was.
struct ConfigText<'a> {
    path: &'a Path,
    text: String,
}

fn indent_of(depth: usize) -> usize {
    depth * 2
}

impl<'a> ConfigText<'a> {
    fn read(path: &'a Path) -> Result<Self, TrustError> {
        let text = match fs::read(path) {
            Ok(bytes) => String::from_utf8(bytes)
                .map_err(|_| TrustError::Unreadable { path: path.to_path_buf(), reason: "it is not valid UTF-8".to_owned() })?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => "{}".to_owned(),
            Err(e) => return Err(e.into()),
        };
        let config = ConfigText { path, text };
        config.root()?;
        Ok(config)
    }

    fn unreadable(&self, reason: String) -> TrustError {
        TrustError::Unreadable { path: self.path.to_path_buf(), reason }
    }

    fn shape(&self, reason: &str) -> TrustError {
        TrustError::Shape { path: self.path.to_path_buf(), reason: reason.to_owned() }
    }

    fn root(&self) -> Result<raw_json::Object, TrustError> {
        scan_root(&self.text).map_err(|reason| self.unreadable(reason))
    }

    /// The `projects` object, `None` when it is absent, `null` or not an object.
    fn projects(&self) -> Result<Option<raw_json::Object>, TrustError> {
        let root = self.root()?;
        let Some(member) = root.last("projects") else { return Ok(None) };
        if !self.text[member.value.clone()].starts_with('{') {
            return Ok(None);
        }
        scan_object(&self.text, member.value.start).map(Some).map_err(|reason| self.unreadable(reason))
    }

    /// The parsed entry for `key`, `None` when absent. A non-object entry reads as present, so a flag read on it finds nothing.
    fn entry(&self, key: &str) -> Result<Option<Value>, TrustError> {
        let Some(projects) = self.projects()? else { return Ok(None) };
        let Some(member) = projects.last(key) else { return Ok(None) };
        parse_js_value(&self.text[member.value.clone()])
            .map(Some)
            .ok_or_else(|| self.unreadable(format!("the entry for {key} cannot be parsed")))
    }

    /// `{...entry}`: the entry as a map, or an empty one when it is absent or not an object.
    fn entry_map(&self, key: &str) -> Result<Map<String, Value>, TrustError> {
        Ok(self.entry(key)?.and_then(|entry| entry.as_object().cloned()).unwrap_or_default())
    }

    /// The text with `key`'s entry set to `entry`, every other byte as it was.
    fn with_entry(&self, key: &str, entry: Map<String, Value>) -> Result<ConfigText<'a>, TrustError> {
        let projects = self.projects()?.ok_or_else(|| self.shape("`projects` is not an object"))?;
        let value = serde_json::to_string_pretty(&js_json_round_trip(&Value::Object(entry))).map_err(io::Error::other)?;
        let text = set_member(&self.text, &projects, indent_of(2), key, &value);
        Ok(ConfigText { path: self.path, text })
    }

    /// The text with `projects` an object: an absent or `null` one is created, any other value is a shape error.
    fn with_projects_object(&self) -> Result<ConfigText<'a>, TrustError> {
        let root = self.root()?;
        match root.last("projects").map(|member| &self.text[member.value.clone()]) {
            Some(text) if text.starts_with('{') => Ok(ConfigText { path: self.path, text: self.text.clone() }),
            None | Some("null") => Ok(ConfigText { path: self.path, text: set_member(&self.text, &root, indent_of(1), "projects", "{}") }),
            Some(_) => Err(self.shape("`projects` is not an object")),
        }
    }
}

fn flag(entry: Option<&Value>, name: &str) -> bool {
    entry.and_then(|e| e.get(name)).is_some_and(|v| v == &Value::Bool(true))
}

/// Only `hasTrustDialogAccepted` counts: the CLI strips `hasCompletedProjectOnboarding` on every save (decision 17237fba).
fn is_trusted(entry: Option<&Value>) -> bool {
    flag(entry, "hasTrustDialogAccepted")
}

/// Any decision for the external-import dialog, ours or a human's (approved, or declined/acknowledged).
fn is_external_import_decided(entry: Option<&Value>) -> bool {
    flag(entry, "hasClaudeMdExternalIncludesApproved") || flag(entry, "hasClaudeMdExternalIncludesWarningShown")
}

/// Nothing is left pending for an unattended boot: `key` trusted, `canonical_key` decided, every discovered server already disabled.
fn is_fully_decided(cfg: &ConfigText<'_>, key: &str, canonical_key: &str, mcp_to_disable: &[String]) -> Result<bool, TrustError> {
    let entry = cfg.entry(key)?;
    if !is_trusted(entry.as_ref()) || !is_external_import_decided(cfg.entry(canonical_key)?.as_ref()) {
        return Ok(false);
    }
    let disabled = entry.as_ref().and_then(|e| e.get("disabledMcpjsonServers")).and_then(Value::as_array);
    Ok(mcp_to_disable.iter().all(|name| disabled.is_some_and(|d| d.iter().any(|v| v.as_str() == Some(name)))))
}

fn union_strings(existing: &[Value], added: &[String]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for value in existing.iter().cloned().chain(added.iter().cloned().map(Value::String)) {
        if !out.contains(&value) {
            out.push(value);
        }
    }
    out
}

/// The text with the decisions written in, as `ensureTrusted` does inside the lock: the two entries it owns are re-serialised, every other
/// byte of the file is the text it was.
fn apply_decisions(cfg: &ConfigText<'_>, key: &str, canonical_key: &str, mcp_to_disable: &[String]) -> Result<String, TrustError> {
    let cfg = cfg.with_projects_object()?;
    let mut merged = cfg.entry_map(key)?;
    merged.insert("hasTrustDialogAccepted".to_owned(), Value::Bool(true));
    merged.insert("hasCompletedProjectOnboarding".to_owned(), Value::Bool(true));
    if !mcp_to_disable.is_empty() {
        let existing = merged.get("disabledMcpjsonServers").and_then(Value::as_array).cloned().unwrap_or_default();
        merged.insert("disabledMcpjsonServers".to_owned(), Value::Array(union_strings(&existing, mcp_to_disable)));
        let enabled = merged.get("enabledMcpjsonServers").filter(|v| v.is_array()).cloned().unwrap_or_else(|| Value::Array(Vec::new()));
        merged.insert("enabledMcpjsonServers".to_owned(), enabled);
        merged.insert("enableAllProjectMcpServers".to_owned(), Value::Bool(false));
    }
    let cfg = cfg.with_entry(key, merged)?;
    if is_external_import_decided(cfg.entry(canonical_key)?.as_ref()) {
        return Ok(cfg.text);
    }
    let mut entry = cfg.entry_map(canonical_key)?;
    entry.insert("hasClaudeMdExternalIncludesApproved".to_owned(), Value::Bool(false));
    entry.insert("hasClaudeMdExternalIncludesWarningShown".to_owned(), Value::Bool(true));
    Ok(cfg.with_entry(canonical_key, entry)?.text)
}

/// The mode the config is rewritten with: the file's own on POSIX, else `0600` (a new file, and Windows ignores it).
#[cfg(unix)]
fn rewrite_mode(path: &Path) -> Option<u32> {
    use std::os::unix::fs::PermissionsExt;
    Some(fs::metadata(path).map_or(0o600, |m| m.permissions().mode() & 0o777))
}

#[cfg(not(unix))]
fn rewrite_mode(_: &Path) -> Option<u32> {
    None
}

/// What the trust write needs from the host.
pub struct TrustContext<'a, P: LockPlatform> {
    pub dirs: &'a ClaudeDirs,
    pub lock: &'a TrustLock<P>,
    pub resolver: &'a dyn CanonicalRootResolver,
    /// The transient-rename budget (`LOOM_TRANSIENT_FS_RETRY_LIMIT`, parsed once in the daemon's environment read).
    pub retry_limit: u32,
}

/// The result of [`ensure_trusted`]. `locked` is false when the write ran WITHOUT the lock (it still happened: the trust write must land
/// before the pty spawns, so it never refuses), and `reason` then says why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnsureTrusted {
    pub locked: bool,
    pub reason: Option<String>,
    /// Set by [`ensure_trusted_resilient`] when the first attempt failed retryably and the second succeeded: the first failure's text.
    pub retried_after: Option<String>,
}

fn lock_path_of(claude_json: &Path) -> PathBuf {
    let mut name: OsString = claude_json.as_os_str().to_owned();
    name.push(".loom-lock");
    PathBuf::from(name)
}

/// Pre-clears what blocks an unattended `claude` before SessionStart (see the module doc) for a session whose working directory is `dir`.
/// Idempotent: a no-op once everything is decided, and then lock-free. A config that is present but unreadable fails the call with nothing
/// written (`TrustError::Unreadable`), where TS treated it as empty and overwrote it.
pub fn ensure_trusted<P: LockPlatform>(ctx: &TrustContext<'_, P>, dir: &Path) -> Result<EnsureTrusted, TrustError> {
    let claude_json = ctx.dirs.json_path();
    let not_utf8 = || TrustError::NotUtf8 { path: dir.to_path_buf() };
    let key = project_key(dir).ok_or_else(not_utf8)?;
    let canonical_key = claude_cli_project_key(dir, ctx.resolver).ok_or_else(not_utf8)?;
    let mcp_to_disable = discover_project_mcp_server_names(dir, ctx.dirs.home());

    let done = EnsureTrusted { locked: true, reason: None, retried_after: None };
    if is_fully_decided(&ConfigText::read(&claude_json)?, &key, &canonical_key, &mcp_to_disable)? {
        return Ok(done);
    }
    let run = ctx.lock.with_lock(&lock_path_of(&claude_json), false, || -> Result<(), TrustError> {
        let cfg = ConfigText::read(&claude_json)?;
        if is_fully_decided(&cfg, &key, &canonical_key, &mcp_to_disable)? {
            return Ok(());
        }
        let text = apply_decisions(&cfg, &key, &canonical_key, &mcp_to_disable)?;
        write_file_atomic(&claude_json, text.as_bytes(), rewrite_mode(&claude_json), ctx.retry_limit)?;
        Ok(())
    });
    if let Some(result) = run.value {
        result?;
    }
    Ok(EnsureTrusted { locked: run.held, reason: run.reason, ..done })
}

/// [`ensure_trusted`] with one whole-call retry after `pause` when the first attempt failed in a way a moment can fix (a config caught
/// mid-write, a transient Windows handle error that outlasted the inner budget). The spawn path's `pause` sleeps 150 to 400 ms, jittered,
/// so retries do not line up across processes. A second failure, and any failure that is not retryable, propagates: a spawn that cannot be
/// pre-trusted must fail cleanly rather than boot into a dialog (decision f024f21b).
pub fn ensure_trusted_resilient<P: LockPlatform>(
    ctx: &TrustContext<'_, P>,
    dir: &Path,
    pause: &mut dyn FnMut(),
) -> Result<EnsureTrusted, TrustError> {
    match ensure_trusted(ctx, dir) {
        Err(first) if first.is_retryable() => {
            pause();
            let mut second = ensure_trusted(ctx, dir)?;
            second.retried_after = Some(first.to_string());
            Ok(second)
        }
        other => other,
    }
}

#[cfg(test)]
mod tests;
