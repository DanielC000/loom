//! The `mcpServers` map of a claude spawn. TS: `buildMcpServers` (pty/host.ts:2566-2836) with `blanksMcpToken` (:2848) and
//! `wrapStdioMountWithEnvIsolation` (env-isolation.ts:23). Pure: no I/O, no process environment; every fact the reference reads from a global
//! (the platform, `LOOM_DEV`, the codescape port, the package and venv resolvers) is an input.
//!
//! Two seams are the caller's and are EMPTY in production today (P8-9, the capability registry, has no Rust owner): the resolved capability mounts
//! ([`CapabilityOutcome`]: Playwright, markitdown, every catalog row, image-gen) and the env-isolating launcher ([`EnvIsolation`]: node and the
//! launcher script). A stdio mount without a launcher is refused, never emitted unwrapped.

use std::collections::HashMap;

use loom_contract::capability::{
    pass_env_reserved_reason, AUDIT_SERVER_ID, ORCHESTRATION_SERVER_ID, PLATFORM_SERVER_ID, RESERVED_CAPABILITY_SLUGS, RUN_SERVER_ID,
    SETUP_SERVER_ID, TASKS_SERVER_ID, USER_AUDIT_SERVER_ID,
};
use loom_contract::enums::SessionRole;
use loom_engine::{loggable_dropped_key, MCP_TOKEN_ENV_VAR};
use loom_mcp::MCP_ROUTER;
use serde_json::{json, Map, Value};

const BROWSER_TESTING: (&str, &str) = ("browser-testing", "playwright");
const DOCUMENT_CONVERSION: (&str, &str) = ("document-conversion", "markitdown");

/// Why a granted capability produced no mount, and the line that says so. The reference logs and skips in each case; the catalog-miss and
/// could-not-resolve wordings follow its catalog lines, and the two legacy grants' own, more specific lines (host.ts:2717, 2734) are these generic
/// ones here, since the caller resolved the package or the venv.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnresolvedReason {
    NotInCatalog,
    CouldNotBeResolved,
    PackageUnavailable,
}

impl UnresolvedReason {
    fn text(self) -> &'static str {
        match self {
            Self::NotInCatalog => "is enabled but not found in the catalog",
            Self::CouldNotBeResolved => "could not be resolved (provisioning may be in progress)",
            Self::PackageUnavailable => "needs a package that is not available",
        }
    }
}

/// A resolved capability mount, as the capability registry's resolvers return it.
#[derive(Debug, Clone)]
pub struct CapabilityMount {
    /// The grant that asked for it: `browser-testing`, `document-conversion` or a catalog slug.
    pub grant_slug: String,
    /// The key it mounts under: `playwright` and `markitdown` for the two legacy grants, the slug for a catalog row.
    pub key: String,
    /// A stdio mount `{type, command, args, env?}`.
    pub server: Value,
    /// The extra variable names the launcher may pass through (`passEnv`, the proxy keys of an entitled mount).
    pub pass_env: Vec<String>,
}

/// One granted capability's resolution, in grant order (legacy grants first, then the array, as `resolveProfileCapabilities`).
#[derive(Debug, Clone)]
pub enum CapabilityOutcome {
    Mounted(CapabilityMount),
    Unresolved { slug: String, reason: UnresolvedReason },
}

/// `process.execPath` and `ENV_ISOLATED_LAUNCH_SCRIPT`: what every stdio mount is wrapped in.
#[derive(Debug, Clone)]
pub struct EnvIsolation {
    pub node: String,
    pub script: String,
}

/// The codescape mount's facts. The gate order is the reference's and is load-bearing (decision 3e429d83): the cheap checks first, and the
/// supervisor check (a PATH walk) only once everything before it holds, so it must never run on the spawn hot path otherwise.
pub struct CodescapeGate<'a> {
    pub enabled: bool,
    pub repo_path: Option<&'a str>,
    /// `LOOM_DEV`, read by the caller.
    pub loom_dev: bool,
    pub supervisor_enabled: &'a dyn Fn() -> bool,
    pub port: Option<u16>,
    /// Codescape's own id for a repo path (never Loom's project id).
    pub resolve_project_id: &'a dyn Fn(&str) -> Option<String>,
    pub worktree_id: Option<&'a str>,
}

pub struct McpServersInput<'a> {
    pub session_id: &'a str,
    pub port: u16,
    pub role: Option<&'a SessionRole>,
    pub mcp_token: Option<&'a str>,
    /// The ONE value of `spawn_env::token_rides_env(harness, platform)` for this spawn, the same one `SpawnEnvInput` carries: the header holds the
    /// placeholder exactly when the child's environment holds the token.
    pub token_rides_env: bool,
    pub capabilities: &'a [CapabilityOutcome],
    pub codescape: Option<CodescapeGate<'a>>,
    pub env_isolation: Option<&'a EnvIsolation>,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum McpBuildError {
    /// The session id goes into a URL path; the reference interpolates it raw, this port refuses one that is not a plain token.
    #[error("the session id is not a plain token, so it cannot name an MCP route")]
    UnsafeSessionId,
    /// A stdio mount needs the launcher (the reference always has one); an unwrapped one would inherit the daemon's environment.
    #[error("the {key} MCP server is a command and no env-isolating launcher was supplied")]
    StdioWithoutEnvIsolation { key: String },
    /// A subprocess mount with no `command` string, or an `args` field that is not a list: never emitted, wrapped or not.
    #[error("the {key} MCP server has no command string, or an args field that is not a list")]
    MalformedStdioMount { key: String },
}

fn is_plain_token(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn first_party(port: u16, route: &str, session_id: &str, auth: Option<&Value>) -> Map<String, Value> {
    let mut mount = Map::new();
    mount.insert("type".into(), json!("http"));
    mount.insert("url".into(), json!(format!("http://127.0.0.1:{port}/{route}/{session_id}")));
    if let Some(headers) = auth {
        mount.insert("headers".into(), headers.clone());
    }
    mount
}

/// `{Authorization}` for a real token: a placeholder where the token rides the child's environment, the literal value where it does not
/// (decision a50b8afd). An empty token is no token, as the reference's `o.mcpToken ?` reads it.
fn auth_headers(token: Option<&str>, rides_env: bool) -> Option<Value> {
    let token = token.filter(|token| !token.is_empty())?;
    let value = if rides_env { format!("Bearer ${{{MCP_TOKEN_ENV_VAR}}}") } else { format!("Bearer {token}") };
    Some(json!({ "Authorization": value }))
}

/// The server ids `build_mcp_servers` inserts for Loom's own routes; no other mount (the codescape mount, a capability) carries the token.
const FIRST_PARTY_SERVER_IDS: [&str; 7] =
    [RUN_SERVER_ID, TASKS_SERVER_ID, ORCHESTRATION_SERVER_ID, PLATFORM_SERVER_ID, AUDIT_SERVER_ID, USER_AUDIT_SERVER_ID, SETUP_SERVER_ID];

/// Whether the map has at least one first-party Loom mount (by its reserved server id) and every one of them carries exactly the authorization
/// `build_mcp_servers` writes for `token`, so a start can refuse a map that was built for another token or none.
pub fn first_party_auth_matches(servers: &Value, token: &str, rides_env: bool) -> bool {
    let expected = auth_headers(Some(token), rides_env);
    let first_party: Vec<&Value> = servers
        .as_object()
        .into_iter()
        .flat_map(|map| map.iter())
        .filter(|(id, _)| FIRST_PARTY_SERVER_IDS.contains(&id.as_str()))
        .map(|(_, mount)| mount)
        .collect();
    !first_party.is_empty() && first_party.iter().all(|mount| mount.get("headers") == expected.as_ref())
}

/// Every mount that is not an http server is a subprocess (a type-less `{command,args}` too, as claude reads it), so the key is `!= "http"`, never
/// `== "stdio"` (decision 8d26596b).
pub fn blanks_mcp_token(mount: &Value) -> bool {
    mount.get("type").and_then(Value::as_str) != Some("http")
}

fn capability_key_allowed(mount: &CapabilityMount) -> bool {
    match mount.grant_slug.as_str() {
        slug if slug == BROWSER_TESTING.0 => mount.key == BROWSER_TESTING.1,
        slug if slug == DOCUMENT_CONVERSION.0 => mount.key == DOCUMENT_CONVERSION.1,
        slug => mount.key == slug && !RESERVED_CAPABILITY_SLUGS.contains(&slug),
    }
}

/// The reference's `if (v)` on a string: an empty one is absent.
fn non_empty(text: Option<&str>) -> Option<&str> {
    text.filter(|text| !text.is_empty())
}

/// The codescape mount. The three strings the reference reads as truthy (the repository path, the id, the worktree id, host.ts:2797, 2495, 2496)
/// are absent when empty. The id and the worktree id go into a URL path, so they must be plain tokens too, or the mount is skipped.
fn codescape_mount(session_id: &str, gate: &CodescapeGate<'_>) -> Option<Value> {
    let repo = non_empty(gate.repo_path).filter(|_| gate.enabled)?;
    if !gate.loom_dev || !(gate.supervisor_enabled)() {
        return None;
    }
    let Some(port) = gate.port else {
        tracing::warn!("[pty] {session_id} codescape is enabled but its server is not up, so the session starts without the Codescape MCP");
        return None;
    };
    let Some(id) = (gate.resolve_project_id)(repo).filter(|id| !id.is_empty()) else {
        tracing::warn!("[pty] {session_id} codescape has no id for the repository yet, so the session starts without the Codescape MCP");
        return None;
    };
    let worktree = non_empty(gate.worktree_id);
    if !is_plain_token(&id) || worktree.is_some_and(|worktree| !is_plain_token(worktree)) {
        tracing::warn!(
            "[pty] {session_id} codescape names an id that is not a plain token, so the session starts without the Codescape MCP"
        );
        return None;
    }
    let scope = worktree.map_or(id.clone(), |worktree| format!("{id}/{worktree}"));
    Some(json!({ "type": "http", "url": format!("http://127.0.0.1:{port}/mcp/{scope}") }))
}

fn malformed(key: &str) -> McpBuildError {
    McpBuildError::MalformedStdioMount { key: key.to_owned() }
}

/// The wrapper: `command` becomes node and the real command and arguments follow the launcher's own, so the subprocess sees only the allowed
/// variable names. A subprocess mount whose `command` is missing or not a string is refused (the reference leaves it unwrapped; a deviation).
fn wrap_stdio_with_env_isolation(
    key: &str,
    mount: &mut Map<String, Value>,
    allow: &[String],
    iso: Option<&EnvIsolation>,
) -> Result<(), McpBuildError> {
    let real_command = mount.get("command").and_then(Value::as_str).map(str::to_owned).ok_or_else(|| malformed(key))?;
    let iso = iso.ok_or_else(|| McpBuildError::StdioWithoutEnvIsolation { key: key.to_owned() })?;
    let real_args = match mount.get("args") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(args)) => args.clone(),
        Some(_) => return Err(malformed(key)),
    };
    let mut args = vec![json!(iso.script), json!("--allow"), json!(allow.join(",")), json!("--"), json!(real_command)];
    args.extend(real_args);
    mount.insert("args".into(), Value::Array(args));
    mount.insert("command".into(), json!(iso.node));
    Ok(())
}

/// A pass-through name that is reserved (Loom's credential, `LOOM_*`, `CLAUDE_CODE_*`) is dropped and its name part is logged: an entry may be a
/// pasted `NAME=secret`, so only what `loggable_dropped_key` keeps is printed, never the raw entry or the reason text that embeds it. The catalog
/// validator refuses such a row at save time, and a row that predates it must not widen the launcher's allowlist.
fn pass_env_is_allowed(session_id: &str, name: &str) -> bool {
    if pass_env_reserved_reason(name).is_none() {
        return true;
    }
    tracing::warn!(
        "[pty] {session_id} passEnv entry {:?} is a reserved Loom name, so it is not passed to the server",
        loggable_dropped_key(name)
    );
    false
}

/// The one chokepoint over every subprocess mount (decisions 8d26596b, fafae623): wrap it in the launcher with its declared variable names (read
/// BEFORE the blank, so the token's own name is never allowed through) and its pass-through names, then force `LOOM_MCP_TOKEN` to `""`.
fn isolate_subprocess_mounts(
    session_id: &str,
    servers: &mut Map<String, Value>,
    pass_env: &HashMap<String, Vec<String>>,
    iso: Option<&EnvIsolation>,
) -> Result<(), McpBuildError> {
    for (key, mount) in servers.iter_mut() {
        if !blanks_mcp_token(mount) {
            continue;
        }
        let Value::Object(fields) = mount else { continue };
        let mut allow: Vec<String> = match fields.get("env") {
            Some(Value::Object(env)) => env.keys().filter(|name| name.as_str() != MCP_TOKEN_ENV_VAR).cloned().collect(),
            _ => Vec::new(),
        };
        allow.extend(pass_env.get(key).into_iter().flatten().filter(|name| pass_env_is_allowed(session_id, name)).cloned());
        wrap_stdio_with_env_isolation(key, fields, &allow, iso)?;
        let mut env = match fields.remove("env") {
            Some(Value::Object(env)) => env,
            _ => Map::new(),
        };
        env.insert(MCP_TOKEN_ENV_VAR.into(), json!(""));
        fields.insert("env".into(), Value::Object(env));
    }
    Ok(())
}

pub fn build_mcp_servers(input: &McpServersInput<'_>) -> Result<Value, McpBuildError> {
    if !is_plain_token(input.session_id) {
        return Err(McpBuildError::UnsafeSessionId);
    }
    let (sid, port) = (input.session_id, input.port);
    let auth = auth_headers(input.mcp_token, input.token_rides_env);
    let mount = |route: &str| Value::Object(first_party(port, route, sid, auth.as_ref()));
    let mut servers = Map::new();
    if !SessionRole::mounts_task_mcp(input.role) {
        servers.insert(RUN_SERVER_ID.into(), mount("mcp-run"));
        return Ok(Value::Object(servers));
    }
    servers.insert(TASKS_SERVER_ID.into(), mount("mcp"));
    match input.role {
        Some(SessionRole::Manager | SessionRole::Worker) => {
            servers.insert(ORCHESTRATION_SERVER_ID.into(), mount(MCP_ROUTER));
        }
        Some(SessionRole::Assistant) => {
            let mut orchestration = first_party(port, MCP_ROUTER, sid, auth.as_ref());
            orchestration.insert("alwaysLoad".into(), json!(true));
            servers.insert(ORCHESTRATION_SERVER_ID.into(), Value::Object(orchestration));
        }
        Some(SessionRole::Platform) => {
            servers.insert(PLATFORM_SERVER_ID.into(), mount("mcp-platform"));
        }
        Some(SessionRole::Auditor) => {
            servers.insert(AUDIT_SERVER_ID.into(), mount("mcp-audit"));
        }
        Some(SessionRole::WorkspaceAuditor) => {
            servers.insert(USER_AUDIT_SERVER_ID.into(), mount("mcp-user-audit"));
        }
        Some(SessionRole::Setup) => {
            servers.insert(SETUP_SERVER_ID.into(), mount("mcp-setup"));
        }
        _ => {}
    }
    let mut pass_env: HashMap<String, Vec<String>> = HashMap::new();
    for outcome in input.capabilities {
        match outcome {
            CapabilityOutcome::Unresolved { slug, reason } => {
                tracing::warn!("[pty] {sid} capability '{slug}' {}, so the session starts without it", reason.text());
            }
            CapabilityOutcome::Mounted(mounted) if !capability_key_allowed(mounted) => {
                tracing::warn!(
                    "[pty] {sid} capability '{}' cannot mount under that name, so the session starts without it",
                    mounted.grant_slug
                );
            }
            CapabilityOutcome::Mounted(mounted) if !mounted.server.is_object() => {
                tracing::warn!(
                    "[pty] {sid} capability '{}' resolved to a server definition that is not an object, so the session starts without it",
                    mounted.grant_slug
                );
            }
            CapabilityOutcome::Mounted(mounted) => {
                servers.insert(mounted.key.clone(), mounted.server.clone());
                pass_env.insert(mounted.key.clone(), mounted.pass_env.clone());
            }
        }
    }
    if let Some(codescape) = input.codescape.as_ref().and_then(|gate| codescape_mount(sid, gate)) {
        servers.insert("codescape".into(), codescape);
    }
    isolate_subprocess_mounts(sid, &mut servers, &pass_env, input.env_isolation)?;
    Ok(Value::Object(servers))
}

#[cfg(test)]
mod tests;
