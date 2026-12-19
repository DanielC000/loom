//! What the claude spawn prepare step is given and what it hands back. Every error here is free of paths, tokens and file content: the files it
//! writes carry the hook and MCP tokens, and these values reach the log and the caller's failure row.

use std::collections::BTreeMap;
use std::io;
use std::path::PathBuf;

use loom_contract::enums::{PermissionMode, SessionRole};
use loom_contract::secret::Secret;
use loom_engine::{
    CanonicalRootResolver, ClaudeDirs, CommandLineRefused, DroppedHook, EnvPlatform, LandedMode, LockPlatform, SpawnEnvWarnings,
    TrustError, TrustLock, UnsafeDenyRoot,
};
use loom_skills::inject::Injector;
use serde_json::Value;

use crate::spawn::session_files::SessionFilePaths;
use crate::spawn::trust_pause::TrustPause;
use crate::spawn::world::SpawnWorld;
use loom_engine::ProjectIdRefused;

/// Everything one daemon holds for its whole life and every spawn reads. One value, shared by `Arc`.
pub struct PrepareCtx<P: LockPlatform> {
    pub platform: EnvPlatform,
    pub dirs: ClaudeDirs,
    /// Lives as long as the daemon: it remembers the lock incarnations it found stuck.
    pub trust_lock: TrustLock<P>,
    pub trust_pause: TrustPause,
    pub resolver: Box<dyn CanonicalRootResolver + Send + Sync>,
    /// Built at boot from a clone of the skill store; called only inside the prepare step, which runs on a blocking thread.
    pub injector: Injector,
    /// Whether ANOTHER session in the shared skills manifest is live or starting (decision 9d73e537).
    pub is_session_live: Box<dyn Fn(&str) -> bool + Send + Sync>,
    pub env_warnings: SpawnEnvWarnings,
    pub process_env: Vec<(String, String)>,
    pub settings_dir: PathBuf,
    pub loom_home: PathBuf,
    pub project_work_root: PathBuf,
    /// The transient-rename budget of the config and settings writes (`LOOM_TRANSIENT_FS_RETRY_LIMIT`).
    pub fs_retry_limit: u32,
    /// `LOOM_ALLOW_UNSAFE_DENY_ROOTS=1` in the daemon's own env: the human-only opt-out of the glob-root refusal (decision 4719181f).
    pub allow_unsafe_deny_roots: bool,
}

/// Resume an engine session, or fork it, owned so the prepare step can move to a blocking thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResumeInput {
    Same(String),
    Fork { from: String, new_session_id: Option<String> },
}

#[derive(Debug, Clone)]
pub struct PermissionInput {
    pub mode: PermissionMode,
    pub allow: Vec<String>,
    pub deny: Vec<String>,
}

/// The mount facts that widen a spawn's disallow list (`SpawnDisallowInputs`, owned).
#[derive(Debug, Clone, Default)]
pub struct DisallowInput {
    pub restricted_tools: bool,
    pub codescape_mounted: bool,
    pub playwright_mounted: bool,
    pub image_gen_mount_keys: Vec<String>,
}

/// The project a session belongs to, for its work directory.
#[derive(Debug, Clone)]
pub struct ProjectRef {
    pub id: String,
    pub name: Option<String>,
}

/// One claude spawn, as the async caller resolved it. It holds the session's tokens, so it has no `Debug`.
pub struct PrepareInput {
    pub session_id: String,
    pub role: Option<SessionRole>,
    pub cwd: PathBuf,
    pub project: Option<ProjectRef>,
    pub vault_path: Option<PathBuf>,
    pub doc_lint: bool,
    pub port: u16,
    pub hook_token: Secret,
    pub mcp_token: Option<Secret>,
    /// The resolved claude executable; `None` when it could not be found.
    pub claude_bin: Option<PathBuf>,
    /// The installed claude's version, from the cache (never probed on this path); gates the `-n` flag.
    pub claude_version: Option<String>,
    /// The shipped hook-assets directory, resolved by the async caller; `None` when it could not be found.
    pub hook_assets: Option<PathBuf>,
    pub skills: Option<Vec<String>>,
    pub granted_capabilities: Vec<String>,
    pub permission: PermissionInput,
    /// The capability and mounted-server allow entries, after the role's own.
    pub extra_allow: Vec<String>,
    pub startup_mode_cycles: Option<f64>,
    pub resume_mode_target: Option<LandedMode>,
    pub resume: Option<ResumeInput>,
    pub model: Option<String>,
    pub session_name: Option<String>,
    pub disallow: DisallowInput,
    /// The assembled servers. Whether they carry a secret (which then never rides the command line) is read from this map.
    pub mcp_servers: Value,
    pub session_env: Vec<(String, String)>,
    pub credential_env: BTreeMap<String, Secret>,
    pub scratch_dir: PathBuf,
    /// The caller's clock, for the project work directory's marker file.
    pub now_iso: String,
    pub cols: u16,
    pub rows: u16,
    /// What the deny union reads from the database, read by the async caller for this spawn with this input's role and project. A caller whose
    /// read failed refuses the spawn and never builds this input.
    pub world: SpawnWorld,
}

/// The config could not be pre-trusted. Only the kind, never the path.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum TrustFailure {
    #[error("it is present but unreadable")]
    Unreadable,
    #[error("it has an unexpected shape")]
    Shape,
    #[error("the working directory is not valid UTF-8")]
    NotUtf8,
    #[error("it could not be read or written ({0:?})")]
    Io(io::ErrorKind),
}

impl From<&TrustError> for TrustFailure {
    fn from(error: &TrustError) -> Self {
        match error {
            TrustError::Unreadable { .. } => TrustFailure::Unreadable,
            TrustError::Shape { .. } => TrustFailure::Shape,
            TrustError::NotUtf8 { .. } => TrustFailure::NotUtf8,
            TrustError::Io(e) => TrustFailure::Io(e.kind()),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum PrepareError {
    #[error("the claude executable could not be found")]
    ClaudeBinMissing,
    /// The world was read for another role than this spawn's, so its deny inputs are not this spawn's.
    #[error("the spawn world was read for a different role")]
    WorldRoleMismatch,
    /// The world was read for another project than this spawn's, so its other-projects list is not this spawn's.
    #[error("the spawn world was read for a different project")]
    WorldProjectMismatch,
    /// ONE refusal, after one pause and one more attempt; nothing was written to the config.
    #[error("the engine config could not be pre-trusted: {0}")]
    TrustConfig(TrustFailure),
    #[error("the shipped hook scripts could not be found")]
    HookAssetsMissing,
    #[error("the generated settings.hooks failed shape validation (see the daemon log)")]
    SettingsInvalid,
    #[error("a value cannot go into the session's settings: {0}")]
    SettingsRejected(&'static str),
    #[error("the session's settings or mcp-config file could not be written ({0:?})")]
    FileWrite(io::ErrorKind),
    #[error("{what} is not valid UTF-8")]
    NotUtf8 { what: &'static str },
    #[error(transparent)]
    UnsafeDenyRoot(#[from] UnsafeDenyRoot),
    #[error(transparent)]
    ProjectId(#[from] ProjectIdRefused),
    #[error(transparent)]
    CommandLine(#[from] CommandLineRefused),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustLockDegraded {
    pub reason: String,
}

/// What a prepare observed that the async caller records. Returned as data: the prepare runs on a blocking thread and the store is async.
#[derive(Debug, Default)]
pub struct PrepareReport {
    /// The trust write ran WITHOUT its lock (the write still happened), the `trust_lock_degraded` event's detail.
    pub trust_lock_degraded: Option<TrustLockDegraded>,
    /// Skills could not be delivered; the spawn went on.
    pub skills_failed: Option<String>,
    /// Advisory hooks the settings file was written without.
    pub dropped_hooks: Vec<DroppedHook>,
    /// Every skill name `injectSkills` placed or another live session sharing the cwd claims, and the fingerprint this process recorded for
    /// each it placed. The cwd skill permission-frontmatter scan (decision 015fdb23, owner `6f09b933`) reads them, so they are kept, not dropped.
    pub claimed_names: Vec<String>,
    pub claimed_fingerprints: Vec<(String, String)>,
    /// The prepare got as far as the skill delivery, after which the reference scans the working directory's skills (host.ts:9674). A prepare
    /// that failed earlier (the trust write, a missing binary) never scans.
    pub scan_point_reached: bool,
}

/// Sent once per prepare that RAN, whether it succeeded or failed: what it observed, and on success the two files the session will own.
/// NO message means the closure never ran (a reserve or claim refusal before `start_with` called it) or it panicked. A failed `start_with` can
/// still carry a message (the prepare ran, then the spawn after it failed), so the files are registered with `SessionRuns` by the `on_files`
/// callback of `prepare_claude_spawn` and bound to a run only from `Ok(Started)`, never from this message.
#[derive(Debug)]
pub struct PrepareOutcome {
    pub files: Option<SessionFilePaths>,
    pub report: PrepareReport,
}
