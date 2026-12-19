//! Every `LOOM_*` variable the daemon reads, parsed once at start into one typed value. `Env::read` is the only code
//! that touches the process environment; everything else receives an `&Env`.
//!
//! The parse rules follow the TS reads, not Rust habit: `Number(x) || d` replaces `0` and blank as well as unset,
//! `=== "1"` flags accept only the literal `1`, and a text override with `||` replaces an empty string. A number keeps
//! its TS value, `Infinity` included, except that an infinite `*_MS` value becomes `MAX_TIMER_MS` (see `docs/boot-order.md`).

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use loom_contract::config::EnvLayer;
use loom_contract::number::{js_trim, parse_js_number};

use crate::knobs::Knobs;

pub type Get<'a> = &'a dyn Fn(&str) -> Option<String>;

/// The longest timer Node accepts (2^31 - 1 ms). Node turns a longer or infinite delay into 1 ms; an infinite `*_MS`
/// value is read as this instead.
pub const MAX_TIMER_MS: f64 = 2_147_483_647.0;

#[derive(Debug, thiserror::Error, PartialEq)]
pub enum EnvError {
    #[error("LOOM_PORT {0:?} is not a port number")]
    Port(String),
    #[error("neither LOOM_HOME nor the user home directory is set")]
    NoHome,
    #[error("{0} is set to a value that is not valid Unicode")]
    NotUnicode(String),
    #[error(
        "{var} has the path segment {segment:?}, which ends in a dot or a space: Windows file APIs drop that, so the daemon would write to a \
         different directory than the one named. Rename the directory"
    )]
    TrailingDotOrSpace { var: &'static str, segment: String },
}

/// The inherited environment as pairs. It can hold API keys, so it prints names only.
#[derive(Clone, Default, PartialEq)]
pub struct Inherited(pub Vec<(OsString, OsString)>);

impl std::fmt::Debug for Inherited {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_list().entries(self.0.iter().map(|(name, _)| name)).finish()
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Env {
    /// The home exactly as the environment spelled it, for refusals and prechecks only: the fold erases a `..` through a symlink.
    /// @decision 2bac6209 — never derive a path from this, and never hand `home` to a refusal.
    pub home_raw: PathBuf,
    /// `home_raw` folded once (`loom_engine::resolve`: absolute, `.` and `..` gone, no realpath). Every derived path reads this.
    pub home: PathBuf,
    pub port: u16,
    /// Node's `os.homedir()`, the base a config path's leading `~` expands against.
    pub user_home: Option<PathBuf>,
    pub project_work_root: PathBuf,

    pub dev: bool,
    pub test: bool,
    pub log_message_content: bool,
    pub supervised: bool,
    pub scheduler_enabled: bool,
    pub suppress_first_run_launch: bool,
    pub suppress_usage_poller: bool,
    pub pass_anthropic_env: bool,
    pub pass_openai_env: bool,
    /// The human-only opt-in for a daemon an agent session launches on a real home (`real_home`). Never forwarded to a child.
    pub allow_real_home_in_session: bool,
    /// The human-only opt-out of the glob-metacharacter deny-root refusal (`=== "1"`, decision 4719181f). Never forwarded to a child.
    pub allow_unsafe_deny_roots: bool,
    /// The home the launching daemon stamped into this process (`LOOM_DAEMON_HOME`); set only inside an agent session.
    pub daemon_home_stamp: Option<PathBuf>,
    pub pty_use_conpty_dll: bool,
    pub python_no_provision: bool,
    pub github_mcp_no_provision: bool,
    pub npm_pinned_no_provision: bool,
    pub prior_crashlog: bool,
    pub gate_timeout_extend_enabled: bool,
    pub obsidian_autostart: bool,

    pub packaged: Option<bool>,
    pub version: Option<String>,
    pub supervisor_iteration: Option<u64>,

    /// The TS applies `path.resolve` where it reads these two; a consumer resolves them against its own cwd.
    pub web_dist: Option<PathBuf>,
    pub repo_root: Option<PathBuf>,
    pub asset_skills: Option<PathBuf>,
    pub claude_bin: Option<String>,
    /// TS `integrations/detect.ts` uses this raw; `paths.ts` trims it. The consumer picks and says which.
    pub codescape_bin: Option<String>,
    pub github_mcp_bin: Option<String>,
    pub markitdown_bin: Option<String>,
    pub obsidian_preflight: Option<String>,
    pub npm_registry: String,

    pub backup_interval_ms: Option<f64>,
    pub memory_dedup_watch_interval_ms: Option<f64>,
    pub vault_push_check_interval_ms: Option<f64>,

    pub gate_timing_read_cap_bytes: f64,
    pub trust_lock_ms: f64,
    pub transient_fs_retry_limit: f64,
    pub prompt_mismatch_resolve_window_ms: f64,
    /// Clamped to 1..=10. TS logs once when it had to adjust the value; the consumer that logs needs the raw text too.
    pub root_creation_capture_retry_attempts: f64,
    pub root_reap_enumeration_concurrency: f64,
    pub codex_boot_ready_timeout_ms: f64,
    pub recycle_successor_settle_timeout_ms: f64,

    pub layer: EnvLayer,
    pub knobs: Knobs,

    /// Every variable the daemon inherited, so a spawn builds a child environment from this snapshot and never reads the
    /// process environment itself (Node forwards `process.env` the same way).
    pub inherited: Inherited,
}

const DEFAULT_PORT: f64 = 4317.0;
const NPM_REGISTRY: &str = "https://registry.npmjs.org";
const GATE_TIMING_READ_CAP_BYTES: f64 = 16.0 * 1024.0 * 1024.0;
const TRANSIENT_FS_RETRY_LIMIT: (f64, f64) = (12.0, 1000.0);
const UPGRADE_BUSY_WAIT_MAX_MS: f64 = 60_000.0;
const CODEX_BOOT_READY_TIMEOUT_MS: f64 = 45_000.0;
const SETTLE_TIMEOUT_MARGIN_MS: f64 = 10_000.0;
const PROMPT_MISMATCH_WINDOW: (f64, f64) = (600_000.0, MAX_TIMER_MS);

/// JavaScript `Number(raw)` of a possibly-missing variable: unset is NaN, blank is 0.
fn number_of(raw: Option<String>) -> f64 {
    raw.map_or(f64::NAN, |t| parse_js_number(&t))
}

/// The `*_MS` variables TS uses as a tolerance, slack, age, window or rate, never as a timer delay. `Infinity` stays
/// `Infinity` for these, so the consumer computes what TS computes (an unbounded window, a zero-length rate step).
const KEEPS_INFINITY: [&str; 10] = [
    "LOOM_ROOT_CREATION_MATCH_TOLERANCE_MS",
    "LOOM_POSIX_CREATION_TIME_MATCH_TOLERANCE_MS",
    "LOOM_ROOT_CREATION_CAPTURE_SLACK_MS",
    "LOOM_POSIX_ROOT_CREATION_CAPTURE_SLACK_MS",
    "LOOM_ROOT_REAP_CREATION_TIME_SLACK_MS",
    "LOOM_RAW_OWNER_SUBMIT_TTL_MS",
    "LOOM_FIRST_TURN_STALE_MS",
    "LOOM_GIVE_UP_RECOVERY_ALARM_WINDOW_MS",
    "LOOM_GIVE_UP_HOLD_SCALE_BYTES_PER_MS",
    "LOOM_KICKOFF_CONFIRM_WINDOW_SCALE_BYTES_PER_MS",
];

fn is_timer_delay(name: &str) -> bool {
    name.ends_with("_MS") && !KEEPS_INFINITY.contains(&name)
}

/// `Number(x) || default`, with an infinite value of a timer-delay `*_MS` variable read as `MAX_TIMER_MS`.
pub(crate) fn falsy_or(get: Get<'_>, name: &str, default: f64) -> f64 {
    let n = number_of(get(name));
    if n.is_nan() || n == 0.0 {
        default
    } else if n == f64::INFINITY && is_timer_delay(name) {
        MAX_TIMER_MS
    } else {
        n
    }
}

/// `Number(x)` kept only when it is finite and positive.
fn positive_or(get: Get<'_>, name: &str, default: f64) -> f64 {
    let n = number_of(get(name));
    if n.is_finite() && n > 0.0 {
        n
    } else {
        default
    }
}

/// `Number(x) || undefined`.
fn optional_number(get: Get<'_>, name: &str) -> Option<f64> {
    Some(falsy_or(get, name, 0.0)).filter(|n| *n != 0.0)
}

/// `process.env.X === "1"`.
fn flag(get: Get<'_>, name: &str) -> bool {
    get(name).as_deref() == Some("1")
}

/// A text override read as `process.env.X || default`: unset and empty both mean "no override".
fn text(get: Get<'_>, name: &str) -> Option<String> {
    get(name).filter(|t| !t.is_empty())
}

fn path(get: Get<'_>, name: &str) -> Option<PathBuf> {
    text(get, name).map(PathBuf::from)
}

fn port(get: Get<'_>) -> Result<u16, EnvError> {
    let Some(raw) = text(get, "LOOM_PORT") else { return Ok(DEFAULT_PORT as u16) };
    let n = number_of(Some(raw.clone()));
    if n.fract() == 0.0 && (0.0..=65535.0).contains(&n) {
        Ok(n as u16)
    } else {
        Err(EnvError::Port(raw))
    }
}

/// `LOOM_HOME || join(os.homedir(), ".loom")`. Node reads USERPROFILE (Windows) or HOME and then asks the OS; an empty
/// value is treated as unset here, where Node would return it and yield a relative `.loom`.
fn home(get: Get<'_>, user_home: Option<&Path>) -> Result<PathBuf, EnvError> {
    if let Some(home) = path(get, "LOOM_HOME") {
        return Ok(home);
    }
    user_home.map(|h| h.join(".loom")).ok_or(EnvError::NoHome)
}

/// The first segment of `path` that ends in a dot or a space (`.` and `..` are not segments, they fold away). Node creates such a directory
/// literally; Rust's `std::fs` goes through Win32, which drops the dot or space, so the directory it makes is not the one every `join` names.
/// @decision 2bac6209 — a Windows home or work root with such a segment is refused at boot, never created; do not "fix" it by dropping the dot.
fn unaddressable_segment(path: &Path) -> Option<String> {
    path.components().find_map(|part| match part {
        std::path::Component::Normal(name) => name.to_str().filter(|n| n.ends_with(['.', ' '])).map(str::to_owned),
        _ => None,
    })
}

/// The refusal for a `folded` path with a bad segment. `var` names where it came from unless `raw`, the spelling `folded` was made from, does not
/// hold the segment: then a relative `raw` took it from the working directory it was resolved against.
fn unaddressable(var: &'static str, raw: &Path, folded: &Path) -> Option<EnvError> {
    let segment = unaddressable_segment(folded)?;
    let var = if raw.components().any(|part| part.as_os_str() == segment.as_str()) { var } else { "the working directory" };
    Some(EnvError::TrailingDotOrSpace { var, segment })
}

/// The Windows-only refusal of a path `std::fs` cannot address as written (see `unaddressable_segment`). The check reads the folded path: a bad
/// segment that `..` removes is never created.
fn require_addressable(var: &'static str, raw: &Path, folded: &Path) -> Result<(), EnvError> {
    match cfg!(windows).then(|| unaddressable(var, raw, folded)).flatten() {
        Some(refused) => Err(refused),
        None => Ok(()),
    }
}

const USER_HOME_VAR: &str = if cfg!(windows) { "USERPROFILE" } else { "HOME" };

/// Node's `os.homedir()`: USERPROFILE (Windows) or HOME, then the OS's own answer.
fn user_home(get: Get<'_>, os_home: Option<PathBuf>) -> Option<PathBuf> {
    text(get, USER_HOME_VAR).map(PathBuf::from).or(os_home)
}

/// What a refusal of the home names: `LOOM_HOME` when it is set, else the source of the user home the default home is built on.
fn home_source(get: Get<'_>) -> &'static str {
    if text(get, "LOOM_HOME").is_some() {
        "LOOM_HOME"
    } else if text(get, USER_HOME_VAR).is_some() {
        USER_HOME_VAR
    } else {
        "the user home directory"
    }
}

pub use loom_contract::config::host::sibling_of;

fn supervisor_iteration(get: Get<'_>) -> Option<u64> {
    let n = number_of(get("LOOM_SUPERVISOR_ITERATION").filter(|r| !r.is_empty()));
    (n.fract() == 0.0 && n > 0.0 && n <= 9_007_199_254_740_991.0).then_some(n as u64)
}

fn tri_state(get: Get<'_>, name: &str) -> Option<bool> {
    match get(name).as_deref() {
        Some("1") => Some(true),
        Some("0") => Some(false),
        _ => None,
    }
}

fn transient_fs_retry_limit(get: Get<'_>) -> f64 {
    let floored = number_of(get("LOOM_TRANSIENT_FS_RETRY_LIMIT")).floor();
    if !floored.is_finite() || floored < 1.0 {
        TRANSIENT_FS_RETRY_LIMIT.0
    } else {
        floored.min(TRANSIENT_FS_RETRY_LIMIT.1)
    }
}

fn root_creation_capture_retry_attempts(get: Get<'_>) -> f64 {
    let n = number_of(get("LOOM_ROOT_CREATION_CAPTURE_RETRY_ATTEMPTS").filter(|r| !r.is_empty()));
    if n.is_finite() {
        n.trunc().clamp(1.0, 10.0)
    } else {
        5.0
    }
}

fn prompt_mismatch_resolve_window_ms(get: Get<'_>) -> f64 {
    let n = number_of(get("LOOM_PROMPT_MISMATCH_RESOLVE_WINDOW_MS"));
    if n > 0.0 && n <= PROMPT_MISMATCH_WINDOW.1 {
        n
    } else {
        PROMPT_MISMATCH_WINDOW.0
    }
}

fn root_reap_enumeration_concurrency(get: Get<'_>) -> f64 {
    let n = number_of(get("LOOM_ROOT_REAP_ENUMERATION_CONCURRENCY"));
    if n.is_finite() {
        n.floor().max(1.0)
    } else {
        4.0
    }
}

/// Windows variable names are case-insensitive, as Node's `process.env` is there; elsewhere they are exact.
fn normalized(name: &str) -> String {
    if cfg!(windows) {
        name.to_ascii_uppercase()
    } else {
        name.to_owned()
    }
}

impl Env {
    /// The one read of the process environment. Call it once, at the top of `main`.
    #[expect(clippy::disallowed_methods, reason = "the single place the process environment is read")]
    pub fn read() -> Result<Self, EnvError> {
        Self::from_vars(std::env::vars_os(), std::env::home_dir())
    }

    /// Builds an `Env` from a snapshot of the environment. `os_home` is the OS's own answer for the user home, used when
    /// neither USERPROFILE nor HOME is set. A `LOOM_*` value that is not valid Unicode is an error, never a silent fallback.
    pub fn from_vars(vars: impl IntoIterator<Item = (OsString, OsString)>, os_home: Option<PathBuf>) -> Result<Self, EnvError> {
        let inherited = Inherited(vars.into_iter().collect());
        let mut map = HashMap::new();
        for (key, value) in &inherited.0 {
            let Some(key) = key.to_str() else { continue };
            let name = normalized(key);
            match value.to_str() {
                Some(value) => {
                    map.insert(name, value.to_owned());
                }
                None if name.starts_with("LOOM_") => return Err(EnvError::NotUnicode(name)),
                None => {}
            }
        }
        let mut env = Self::build(&|name| map.get(&normalized(name)).cloned(), os_home)?;
        env.inherited = inherited;
        Ok(env)
    }

    /// An `Env` from a name lookup, with no inherited snapshot and no OS home fallback.
    pub fn from_lookup(get: Get<'_>) -> Result<Self, EnvError> {
        Self::build(get, None)
    }

    fn build(get: Get<'_>, os_home: Option<PathBuf>) -> Result<Self, EnvError> {
        let user_home = user_home(get, os_home);
        let home_raw = home(get, user_home.as_deref())?;
        let home = loom_engine::resolve(&home_raw);
        require_addressable(home_source(get), &home_raw, &home)?;
        let project_work_root = path(get, "LOOM_PROJECT_WORK_ROOT");
        if let Some(root) = &project_work_root {
            require_addressable("LOOM_PROJECT_WORK_ROOT", root, &loom_engine::resolve(root))?;
        }
        let mut knobs = Knobs::read(get);
        knobs.upgrade_busy_wait_ms = knobs.upgrade_busy_wait_ms.min(UPGRADE_BUSY_WAIT_MAX_MS);
        let codex_boot_ready_timeout_ms = falsy_or(get, "LOOM_CODEX_BOOT_READY_TIMEOUT_MS", CODEX_BOOT_READY_TIMEOUT_MS);
        let settle_default =
            (knobs.ready_fallback_absolute_ceiling_ms.max(codex_boot_ready_timeout_ms) + SETTLE_TIMEOUT_MARGIN_MS).min(MAX_TIMER_MS);
        Ok(Self {
            port: port(get)?,
            home_raw,
            user_home,
            project_work_root: project_work_root.unwrap_or_else(|| sibling_of(&home, "-projects")),
            home,
            dev: flag(get, "LOOM_DEV"),
            test: flag(get, "LOOM_TEST") || get("NODE_ENV").as_deref() == Some("test"),
            log_message_content: flag(get, "LOOM_LOG_MESSAGE_CONTENT"),
            supervised: flag(get, "LOOM_SUPERVISED"),
            scheduler_enabled: flag(get, "LOOM_SCHEDULER_ENABLED"),
            suppress_first_run_launch: flag(get, "LOOM_SUPPRESS_FIRST_RUN_LAUNCH"),
            suppress_usage_poller: flag(get, "LOOM_SUPPRESS_USAGE_POLLER"),
            pass_anthropic_env: flag(get, "LOOM_PASS_ANTHROPIC_ENV"),
            pass_openai_env: flag(get, "LOOM_PASS_OPENAI_ENV"),
            allow_real_home_in_session: flag(get, "LOOM_ALLOW_REAL_HOME_IN_SESSION"),
            allow_unsafe_deny_roots: flag(get, "LOOM_ALLOW_UNSAFE_DENY_ROOTS"),
            daemon_home_stamp: path(get, "LOOM_DAEMON_HOME"),
            pty_use_conpty_dll: flag(get, "LOOM_PTY_USE_CONPTY_DLL"),
            python_no_provision: flag(get, "LOOM_PYTHON_NO_PROVISION"),
            github_mcp_no_provision: flag(get, "LOOM_GITHUB_MCP_NO_PROVISION"),
            npm_pinned_no_provision: flag(get, "LOOM_NPM_PINNED_NO_PROVISION"),
            prior_crashlog: flag(get, "LOOM_PRIOR_CRASHLOG"),
            gate_timeout_extend_enabled: get("LOOM_GATE_TIMEOUT_EXTEND_ENABLED").as_deref() != Some("0"),
            obsidian_autostart: flag(get, "LOOM_OBSIDIAN_AUTOSTART"),
            packaged: tri_state(get, "LOOM_PACKAGED"),
            version: get("LOOM_VERSION").map(|v| js_trim(&v).to_owned()).filter(|v| !v.is_empty()),
            supervisor_iteration: supervisor_iteration(get),
            web_dist: path(get, "LOOM_WEB_DIST"),
            repo_root: path(get, "LOOM_REPO_ROOT"),
            asset_skills: path(get, "LOOM_ASSET_SKILLS"),
            claude_bin: text(get, "LOOM_CLAUDE_BIN"),
            codescape_bin: text(get, "LOOM_CODESCAPE_BIN"),
            github_mcp_bin: text(get, "LOOM_GITHUB_MCP_BIN"),
            markitdown_bin: text(get, "LOOM_MARKITDOWN_BIN"),
            obsidian_preflight: text(get, "LOOM_OBSIDIAN_PREFLIGHT"),
            npm_registry: text(get, "LOOM_NPM_REGISTRY").unwrap_or_else(|| NPM_REGISTRY.to_owned()).trim_end_matches('/').to_owned(),
            backup_interval_ms: optional_number(get, "LOOM_BACKUP_INTERVAL_MS"),
            memory_dedup_watch_interval_ms: optional_number(get, "LOOM_MEMORY_DEDUP_WATCH_INTERVAL_MS"),
            vault_push_check_interval_ms: optional_number(get, "LOOM_VAULT_PUSH_CHECK_INTERVAL_MS"),
            gate_timing_read_cap_bytes: positive_or(get, "LOOM_GATE_TIMING_READ_CAP_BYTES", GATE_TIMING_READ_CAP_BYTES),
            trust_lock_ms: positive_or(get, "LOOM_TRUST_LOCK_MS", 5000.0),
            transient_fs_retry_limit: transient_fs_retry_limit(get),
            prompt_mismatch_resolve_window_ms: prompt_mismatch_resolve_window_ms(get),
            root_creation_capture_retry_attempts: root_creation_capture_retry_attempts(get),
            root_reap_enumeration_concurrency: root_reap_enumeration_concurrency(get),
            codex_boot_ready_timeout_ms,
            recycle_successor_settle_timeout_ms: falsy_or(get, "LOOM_RECYCLE_SUCCESSOR_SETTLE_TIMEOUT_MS", settle_default),
            layer: EnvLayer::from_lookup(get),
            knobs,
            inherited: Inherited::default(),
        })
    }
}

#[cfg(test)]
mod tests {
    use std::fmt::Debug;

    use super::*;

    fn os(s: &str) -> OsString {
        OsString::from(s)
    }

    fn env(vars: &[(&str, &str)]) -> Env {
        let map: HashMap<String, String> = vars.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
        let has_home = map.contains_key("LOOM_HOME");
        let mut all = map;
        if !has_home {
            all.insert("LOOM_HOME".to_owned(), "/h".to_owned());
        }
        Env::from_lookup(&|name| all.get(name).cloned()).expect("env")
    }

    /// Each case sets `var` to the text (or leaves it unset) and expects `pick` to give the value.
    fn table<T: Debug + PartialEq>(var: &str, pick: impl Fn(&Env) -> T, cases: Vec<(Option<&str>, T)>) {
        for (raw, want) in cases {
            let vars: Vec<(&str, &str)> = raw.map(|r| (var, r)).into_iter().collect();
            assert_eq!(pick(&env(&vars)), want, "{var}={raw:?}");
        }
    }

    #[test]
    fn a_numeric_knob_replaces_zero_blank_and_nan_and_keeps_a_real_value() {
        table(
            "LOOM_SUBMIT_MAX_ATTEMPTS",
            |e| e.knobs.submit_max_attempts,
            vec![
                (None, 4.0),
                (Some("0"), 4.0),
                (Some(""), 4.0),
                (Some("  "), 4.0),
                (Some("abc"), 4.0),
                (Some("7"), 7.0),
                (Some("-3"), -3.0),
            ],
        );
    }

    #[test]
    fn an_infinite_ms_value_is_the_longest_timer_and_an_infinite_count_stays_infinite() {
        table(
            "LOOM_MCP_READY_TIMEOUT_MS",
            |e| e.knobs.mcp_ready_timeout_ms,
            vec![(Some("Infinity"), MAX_TIMER_MS), (Some("-Infinity"), f64::NEG_INFINITY)],
        );
        table("LOOM_SUBMIT_MAX_ATTEMPTS", |e| e.knobs.submit_max_attempts, vec![(Some("Infinity"), f64::INFINITY)]);
        table("LOOM_BACKUP_INTERVAL_MS", |e| e.backup_interval_ms, vec![(Some("Infinity"), Some(MAX_TIMER_MS))]);
    }

    #[test]
    fn port_zero_is_a_port_and_blank_is_the_default() {
        table("LOOM_PORT", |e| e.port, vec![(Some("0"), 0), (Some(""), 4317), (None, 4317), (Some("65535"), 65535), (Some(" 80 "), 80)]);
        for bad in ["70000", "x", "1.5", "-1", "Infinity"] {
            let map = HashMap::from([("LOOM_HOME", "/h"), ("LOOM_PORT", bad)]);
            assert_eq!(Env::from_lookup(&|n| map.get(n).map(|v| (*v).to_owned())), Err(EnvError::Port(bad.into())), "{bad}");
        }
    }

    #[test]
    fn flags_accept_only_the_literal_one() {
        type Pick = fn(&Env) -> bool;
        let flags: [(&str, Pick); 18] = [
            ("LOOM_DEV", |e| e.dev),
            ("LOOM_TEST", |e| e.test),
            ("LOOM_LOG_MESSAGE_CONTENT", |e| e.log_message_content),
            ("LOOM_SUPERVISED", |e| e.supervised),
            ("LOOM_SCHEDULER_ENABLED", |e| e.scheduler_enabled),
            ("LOOM_SUPPRESS_FIRST_RUN_LAUNCH", |e| e.suppress_first_run_launch),
            ("LOOM_SUPPRESS_USAGE_POLLER", |e| e.suppress_usage_poller),
            ("LOOM_PASS_ANTHROPIC_ENV", |e| e.pass_anthropic_env),
            ("LOOM_PASS_OPENAI_ENV", |e| e.pass_openai_env),
            ("LOOM_ALLOW_UNSAFE_DENY_ROOTS", |e| e.allow_unsafe_deny_roots),
            ("LOOM_PTY_USE_CONPTY_DLL", |e| e.pty_use_conpty_dll),
            ("LOOM_PYTHON_NO_PROVISION", |e| e.python_no_provision),
            ("LOOM_GITHUB_MCP_NO_PROVISION", |e| e.github_mcp_no_provision),
            ("LOOM_NPM_PINNED_NO_PROVISION", |e| e.npm_pinned_no_provision),
            ("LOOM_PRIOR_CRASHLOG", |e| e.prior_crashlog),
            ("LOOM_OBSIDIAN_AUTOSTART", |e| e.obsidian_autostart),
            ("LOOM_GATE_TIMEOUT_EXTEND_ENABLED", |e| !e.gate_timeout_extend_enabled),
            ("NODE_ENV", |e| e.test),
        ];
        for (var, pick) in flags {
            let on = if var == "LOOM_GATE_TIMEOUT_EXTEND_ENABLED" {
                "0"
            } else if var == "NODE_ENV" {
                "test"
            } else {
                "1"
            };
            assert!(pick(&env(&[(var, on)])), "{var}={on}");
            let off: &[&str] = if var == "LOOM_GATE_TIMEOUT_EXTEND_ENABLED" { &["1", "", "true"] } else { &["true", "0", "", "2", "prod"] };
            for raw in off {
                assert!(!pick(&env(&[(var, raw)])), "{var}={raw:?}");
            }
            assert!(!pick(&env(&[])), "{var} unset");
        }
    }

    #[test]
    fn packaged_is_a_three_state() {
        table(
            "LOOM_PACKAGED",
            |e| e.packaged,
            vec![(Some("1"), Some(true)), (Some("0"), Some(false)), (Some("x"), None), (Some(""), None), (None, None)],
        );
    }

    #[test]
    fn version_and_supervisor_iteration_follow_their_ts_reads() {
        table(
            "LOOM_VERSION",
            |e| e.version.clone(),
            vec![(Some(" 1.2 "), Some("1.2".into())), (Some("  "), None), (Some(""), None), (None, None)],
        );
        table(
            "LOOM_SUPERVISOR_ITERATION",
            |e| e.supervisor_iteration,
            vec![
                (Some("3"), Some(3)),
                (Some("0"), None),
                (Some("-1"), None),
                (Some("2.5"), None),
                (Some("x"), None),
                (Some(""), None),
                (Some("Infinity"), None),
                (None, None),
            ],
        );
    }

    #[test]
    fn a_text_override_is_none_when_empty_or_unset() {
        type Pick = fn(&Env) -> Option<String>;
        let overrides: [(&str, Pick); 8] = [
            ("LOOM_WEB_DIST", |e| e.web_dist.as_ref().map(|p| p.to_string_lossy().into_owned())),
            ("LOOM_REPO_ROOT", |e| e.repo_root.as_ref().map(|p| p.to_string_lossy().into_owned())),
            ("LOOM_ASSET_SKILLS", |e| e.asset_skills.as_ref().map(|p| p.to_string_lossy().into_owned())),
            ("LOOM_CLAUDE_BIN", |e| e.claude_bin.clone()),
            ("LOOM_CODESCAPE_BIN", |e| e.codescape_bin.clone()),
            ("LOOM_GITHUB_MCP_BIN", |e| e.github_mcp_bin.clone()),
            ("LOOM_MARKITDOWN_BIN", |e| e.markitdown_bin.clone()),
            ("LOOM_OBSIDIAN_PREFLIGHT", |e| e.obsidian_preflight.clone()),
        ];
        for (var, pick) in overrides {
            table(var, pick, vec![(Some("x y"), Some("x y".into())), (Some(" x "), Some(" x ".into())), (Some(""), None), (None, None)]);
        }
    }

    #[test]
    fn the_npm_registry_defaults_and_loses_trailing_slashes() {
        table(
            "LOOM_NPM_REGISTRY",
            |e| e.npm_registry.clone(),
            vec![(None, NPM_REGISTRY.into()), (Some(""), NPM_REGISTRY.into()), (Some("http://r///"), "http://r".into())],
        );
    }

    #[test]
    fn an_optional_interval_is_none_unless_it_is_a_nonzero_number() {
        type Pick = fn(&Env) -> Option<f64>;
        let intervals: [(&str, Pick); 3] = [
            ("LOOM_BACKUP_INTERVAL_MS", |e| e.backup_interval_ms),
            ("LOOM_MEMORY_DEDUP_WATCH_INTERVAL_MS", |e| e.memory_dedup_watch_interval_ms),
            ("LOOM_VAULT_PUSH_CHECK_INTERVAL_MS", |e| e.vault_push_check_interval_ms),
        ];
        for (var, pick) in intervals {
            table(
                var,
                pick,
                vec![
                    (Some("0"), None),
                    (Some(""), None),
                    (Some("x"), None),
                    (None, None),
                    (Some("5"), Some(5.0)),
                    (Some("-5"), Some(-5.0)),
                ],
            );
        }
    }

    #[test]
    fn finite_positive_reads_fall_back_on_zero_negative_and_infinity() {
        table(
            "LOOM_TRUST_LOCK_MS",
            |e| e.trust_lock_ms,
            vec![
                (None, 5000.0),
                (Some("0"), 5000.0),
                (Some("-1"), 5000.0),
                (Some("Infinity"), 5000.0),
                (Some("x"), 5000.0),
                (Some("1"), 1.0),
                (Some("250"), 250.0),
            ],
        );
        table(
            "LOOM_GATE_TIMING_READ_CAP_BYTES",
            |e| e.gate_timing_read_cap_bytes,
            vec![
                (None, 16_777_216.0),
                (Some("0"), 16_777_216.0),
                (Some("-1"), 16_777_216.0),
                (Some("Infinity"), 16_777_216.0),
                (Some("5"), 5.0),
            ],
        );
    }

    #[test]
    fn the_prompt_mismatch_window_is_a_positive_timer_length() {
        table(
            "LOOM_PROMPT_MISMATCH_RESOLVE_WINDOW_MS",
            |e| e.prompt_mismatch_resolve_window_ms,
            vec![
                (None, 600_000.0),
                (Some("0"), 600_000.0),
                (Some("-5"), 600_000.0),
                (Some("x"), 600_000.0),
                (Some("Infinity"), 600_000.0),
                (Some("1"), 1.0),
                (Some("2147483647"), MAX_TIMER_MS),
                (Some("2147483648"), 600_000.0),
            ],
        );
    }

    #[test]
    fn the_integer_clamps_follow_their_ts_helpers() {
        table(
            "LOOM_TRANSIENT_FS_RETRY_LIMIT",
            |e| e.transient_fs_retry_limit,
            vec![
                (None, 12.0),
                (Some("0"), 12.0),
                (Some("0.5"), 12.0),
                (Some("x"), 12.0),
                (Some("Infinity"), 12.0),
                (Some("5.9"), 5.0),
                (Some("5000"), 1000.0),
            ],
        );
        table(
            "LOOM_ROOT_CREATION_CAPTURE_RETRY_ATTEMPTS",
            |e| e.root_creation_capture_retry_attempts,
            vec![
                (None, 5.0),
                (Some(""), 5.0),
                (Some("x"), 5.0),
                (Some("Infinity"), 5.0),
                (Some("0"), 1.0),
                (Some("3.7"), 3.0),
                (Some("99"), 10.0),
            ],
        );
        table(
            "LOOM_ROOT_REAP_ENUMERATION_CONCURRENCY",
            |e| e.root_reap_enumeration_concurrency,
            vec![(None, 4.0), (Some("x"), 4.0), (Some("Infinity"), 4.0), (Some(""), 1.0), (Some("0"), 1.0), (Some("2.9"), 2.0)],
        );
        table(
            "LOOM_UPGRADE_BUSY_WAIT_MS",
            |e| e.knobs.upgrade_busy_wait_ms,
            vec![(None, 3000.0), (Some("100"), 100.0), (Some("999999"), 60_000.0), (Some("Infinity"), 60_000.0)],
        );
    }

    #[test]
    fn the_settle_timeout_defaults_to_the_longer_boot_wait_plus_ten_seconds() {
        let pick = |e: &Env| e.recycle_successor_settle_timeout_ms;
        table("LOOM_RECYCLE_SUCCESSOR_SETTLE_TIMEOUT_MS", pick, vec![(None, 55_000.0), (Some("0"), 55_000.0), (Some("5"), 5.0)]);
        assert_eq!(pick(&env(&[("LOOM_READY_FALLBACK_ABSOLUTE_CEILING_MS", "100000")])), 110_000.0);
        assert_eq!(pick(&env(&[("LOOM_CODEX_BOOT_READY_TIMEOUT_MS", "200000")])), 210_000.0);
        table(
            "LOOM_CODEX_BOOT_READY_TIMEOUT_MS",
            |e| e.codex_boot_ready_timeout_ms,
            vec![(None, 45_000.0), (Some("0"), 45_000.0), (Some("9"), 9.0), (Some("Infinity"), MAX_TIMER_MS)],
        );
    }

    #[test]
    fn the_home_falls_back_to_the_user_home_then_the_os_and_errors_without_either() {
        let user_home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let none: Option<PathBuf> = None;
        assert_eq!(Env::from_lookup(&|n| (n == user_home).then(|| "/u".to_owned())).map(|e| e.home_raw), Ok(Path::new("/u").join(".loom")));
        assert_eq!(
            Env::build(&|n| (n == user_home).then(String::new), Some("/os".into())).map(|e| e.home_raw),
            Ok(Path::new("/os").join(".loom"))
        );
        assert_eq!(Env::build(&|_| None, Some("/os".into())).map(|e| e.home_raw), Ok(Path::new("/os").join(".loom")));
        assert_eq!(Env::build(&|_| None, none).map(|e| e.home_raw), Err(EnvError::NoHome));
        assert_eq!(env(&[("LOOM_HOME", "/data/.loom")]).project_work_root, loom_engine::resolve(Path::new("/data")).join(".loom-projects"));
        assert_eq!(env(&[("LOOM_HOME", "/data/.loom"), ("LOOM_PROJECT_WORK_ROOT", "/w")]).project_work_root, Path::new("/w"));
    }

    #[test]
    fn the_debug_output_names_inherited_variables_but_never_their_values() {
        let e = Env::from_vars([(os("LOOM_HOME"), os("/h")), (os("ANTHROPIC_API_KEY"), os("sk-secret-value"))], None).expect("env");
        let shown = format!("{e:?}");
        assert!(shown.contains("ANTHROPIC_API_KEY"), "{shown}");
        assert!(!shown.contains("sk-secret-value"), "{shown}");
    }

    #[test]
    fn infinity_stays_for_a_tolerance_or_rate_and_clamps_for_a_timer_delay() {
        for var in KEEPS_INFINITY {
            assert!(!is_timer_delay(var), "{var}");
            assert_eq!(falsy_or(&|n| (n == var).then(|| "Infinity".to_owned()), var, 1.0), f64::INFINITY, "{var}");
        }
        assert_eq!(falsy_or(&|_| Some("Infinity".to_owned()), "LOOM_MODE_LOG_POLL_MS", 1.0), MAX_TIMER_MS);
        assert_eq!(env(&[("LOOM_READY_FALLBACK_ABSOLUTE_CEILING_MS", "Infinity")]).recycle_successor_settle_timeout_ms, MAX_TIMER_MS);
    }

    #[test]
    fn the_inherited_snapshot_keeps_every_variable_including_non_loom_ones() -> Result<(), EnvError> {
        let e = Env::from_vars([(os("LOOM_HOME"), os("/h")), (os("PATH"), os("/bin"))], None)?;
        assert_eq!(e.inherited.0, vec![(os("LOOM_HOME"), os("/h")), (os("PATH"), os("/bin"))]);
        Ok(())
    }

    #[test]
    fn an_empty_env_has_the_ts_defaults_for_the_paths() {
        let e = Env::from_vars([(os("LOOM_HOME"), os("/h"))], None).expect("env");
        assert_eq!((e.port, e.home_raw.as_path()), (4317, Path::new("/h")));
    }

    #[cfg(windows)]
    #[test]
    fn windows_names_are_case_insensitive() -> Result<(), EnvError> {
        let e = Env::from_vars([(os("loom_home"), os("C:\\x\\.loom")), (os("Loom_Port"), os("0"))], None)?;
        assert_eq!((e.home, e.port), (PathBuf::from("C:\\x\\.loom"), 0));
        let e = Env::from_vars([(os("userprofile"), os("C:\\u"))], None)?;
        assert_eq!(e.home, Path::new("C:\\u").join(".loom"));
        Ok(())
    }

    /// TS `path.resolve` on each spelling: the drive and its case stay, `..` folds lexically, a verbatim prefix is kept and a drive-relative path
    /// is made absolute against the drive's own working directory. Compared as strings: `PathBuf` equality ignores drive case, trailing
    /// separators and interior `.`, so a path comparison could not fail on the spelling this test is about.
    #[cfg(windows)]
    #[test]
    fn windows_spellings_of_the_home_fold_lexically() {
        let folded = |raw: &str| env(&[("LOOM_HOME", raw)]).home.to_string_lossy().into_owned();
        assert_eq!(folded(r"C:\x\..\.loom"), r"C:\.loom");
        assert_eq!(folded(r"c:\x\y\..\.loom\"), r"c:\x\.loom");
        assert_eq!(folded("C:/x/../.loom"), r"C:\.loom");
        assert_eq!(folded(r"\\?\C:\x\..\.loom"), r"\\?\C:\.loom");
        assert_eq!(folded(r"\\server\share\a\..\..\b"), r"\\server\share\b");
        let relative = folded(r"C:rel\..\z");
        assert!(relative.ends_with(r"\z") && !relative.contains(".."), "{relative}");
        assert!(relative.to_ascii_lowercase().starts_with(r"c:\"), "{relative}");
    }

    #[test]
    fn a_segment_ending_in_a_dot_or_space_is_found_and_dots_that_fold_away_are_not() {
        let found = |p: &str| unaddressable_segment(Path::new(p));
        assert_eq!(found("/data/loom./x").as_deref(), Some("loom."));
        assert_eq!(found("/data/loom /x").as_deref(), Some("loom "));
        assert_eq!(found("/data/loom..").as_deref(), Some("loom.."));
        assert_eq!(found("/data/...").as_deref(), Some("..."));
        for fine in ["/data/.loom", "/data/a.b", "/data/./x/../y", "/data/loom", "/"] {
            assert_eq!(found(fine), None, "{fine}");
        }
    }

    #[test]
    fn a_bad_segment_is_named_after_the_spelling_that_holds_it_else_the_working_directory() {
        let refusal = |raw: &str, folded: &str| unaddressable("LOOM_HOME", Path::new(raw), Path::new(folded));
        let bad = |var: &'static str, segment: &str| Some(EnvError::TrailingDotOrSpace { var, segment: segment.to_owned() });
        assert_eq!(refusal("/data/loom.", "/data/loom."), bad("LOOM_HOME", "loom."));
        assert_eq!(refusal("loom.", "/cwd/loom."), bad("LOOM_HOME", "loom."));
        assert_eq!(refusal("loom", "/cwd /loom"), bad("the working directory", "cwd "));
        assert_eq!(refusal("x/../loom", "/a./loom"), bad("the working directory", "a."));
        assert_eq!(refusal("/a./../ok", "/ok"), None);
    }

    /// Node creates `loom.` literally but `std::fs` creates `loom`, so on Windows the data, the guard and the stamp would name different
    /// directories (and a trailing space or `..` cannot boot at all): the home is refused where it is read, before anything can create it.
    #[cfg(windows)]
    #[test]
    fn a_windows_home_or_work_root_with_a_segment_ending_in_a_dot_or_space_is_refused() {
        let refused = |vars: &[(&str, &str)]| {
            let map: HashMap<String, String> = vars.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
            Env::from_lookup(&|name| map.get(name).cloned()).map(|e| e.home).unwrap_err()
        };
        let bad = |var: &'static str, segment: &str| EnvError::TrailingDotOrSpace { var, segment: segment.to_owned() };
        assert_eq!(refused(&[("LOOM_HOME", r"C:\data\loom.")]), bad("LOOM_HOME", "loom."));
        assert_eq!(refused(&[("LOOM_HOME", r"C:\data\loom ")]), bad("LOOM_HOME", "loom "));
        assert_eq!(refused(&[("LOOM_HOME", r"C:\data\loom..")]), bad("LOOM_HOME", "loom.."));
        assert_eq!(refused(&[("LOOM_HOME", r"C:\data\a.\loom")]), bad("LOOM_HOME", "a."));
        assert_eq!(refused(&[("LOOM_HOME", r"C:\ok\loom"), ("LOOM_PROJECT_WORK_ROOT", r"C:\w.")]), bad("LOOM_PROJECT_WORK_ROOT", "w."));
        let folded_away = env(&[("LOOM_HOME", r"C:\data\a. \..\.loom")]);
        assert_eq!(folded_away.home.to_string_lossy(), r"C:\data\.loom", "a bad segment that folds away is never created");
    }

    /// TS reads the work root raw and Node folds `..` before a syscall, so `C:\w\x.\..\y` makes `C:\w\y` and boots; the check folds it as the home's does.
    #[cfg(windows)]
    #[test]
    fn an_explicit_work_root_whose_bad_segment_folds_away_boots_and_is_kept_as_given() {
        let given = r"C:\w\x.\..\y";
        let work_root = |root: &str| {
            let map = HashMap::from([("LOOM_HOME", r"C:\ok\loom"), ("LOOM_PROJECT_WORK_ROOT", root)]);
            Env::from_lookup(&|name| map.get(name).map(|v| (*v).to_owned())).map(|e| e.project_work_root)
        };
        assert_eq!(work_root(given), Ok(PathBuf::from(given)));
        assert_eq!(work_root(r"C:\w\x.\y"), Err(EnvError::TrailingDotOrSpace { var: "LOOM_PROJECT_WORK_ROOT", segment: "x.".to_owned() }));
    }

    /// With `LOOM_HOME` unset the home comes from the user home directory, so that is the source the refusal names (USERPROFILE when the variable
    /// supplied it, the OS's answer otherwise), and a set `LOOM_HOME` stops the user home from being looked at at all.
    #[cfg(windows)]
    #[test]
    fn the_refusal_names_where_the_bad_home_came_from() {
        let from = |vars: &[(&str, &str)], os_home: Option<&str>| {
            Env::from_vars(vars.iter().map(|(k, v)| (os(k), os(v))), os_home.map(PathBuf::from)).map(|e| e.home)
        };
        let bad = |var: &'static str, segment: &str| Err(EnvError::TrailingDotOrSpace { var, segment: segment.to_owned() });
        assert_eq!(from(&[("USERPROFILE", r"C:\u.")], None), bad("USERPROFILE", "u."));
        assert_eq!(from(&[], Some(r"C:\os ")), bad("the user home directory", "os "));
        assert_eq!(from(&[("LOOM_HOME", r"C:\data\loom.")], Some(r"C:\os ")), bad("LOOM_HOME", "loom."));
        assert_eq!(from(&[("LOOM_HOME", r"C:\ok\loom"), ("USERPROFILE", r"C:\u.")], None), Ok(PathBuf::from(r"C:\ok\loom")));
    }

    #[cfg(not(windows))]
    #[test]
    fn unix_names_are_case_sensitive() {
        assert_eq!(Env::from_vars([(os("loom_home"), os("/x"))], None), Err(EnvError::NoHome));
    }

    #[test]
    fn a_loom_value_that_is_not_unicode_is_an_error_and_other_names_are_skipped() {
        let bad = bad_unicode();
        let err = Env::from_vars([(os("LOOM_HOME"), os("/h")), (os("LOOM_PORT"), bad.clone())], None);
        assert_eq!(err, Err(EnvError::NotUnicode("LOOM_PORT".into())));
        assert!(Env::from_vars([(os("LOOM_HOME"), os("/h")), (os("OTHER"), bad)], None).is_ok());
    }

    #[cfg(unix)]
    fn bad_unicode() -> OsString {
        use std::os::unix::ffi::OsStringExt;
        OsString::from_vec(vec![0x66, 0xff, 0x6f])
    }

    #[cfg(windows)]
    fn bad_unicode() -> OsString {
        use std::os::windows::ffi::OsStringExt;
        OsString::from_wide(&[0x66, 0xd800, 0x6f])
    }
}
