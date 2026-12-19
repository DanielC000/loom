//! The first boot step: an agent session may not start a daemon on a real Loom home. It runs before the home is claimed, so a refusal creates no
//! directory, lock, database or key. TS: `boot-precheck.ts` over `bin/lib/agent-session-home.mjs` (`agentSessionRealHomeHit`).
//! @decision 18ee9e32 — never run this below `ClaimHome`/`EnsureDirs`, and never widen `AGENT_SESSION_ENV_MARKERS` to a name a human's own terminal can carry.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use loom_engine::{env_names_match, real_path, resolve, EnvPlatform, ALLOW_REAL_HOME_ENV_VAR};
use loom_pty::{account_home, file_stat, handle_stat, FileIdentity};
use loom_store::{HomeLock, OpenedDb, DB_FILE};

use crate::env::Env;

mod identity;
mod physical;
use identity::{is_unc_spelling, path_identity, PathIdentity};

/// Variables every Loom-spawned agent session carries and a human's own shell does not. A non-empty value is the signal.
pub const AGENT_SESSION_ENV_MARKERS: [&str; 3] = ["LOOM_WORKTREE", "LOOM_SCRATCH_DIR", "LOOM_PROJECT_WORK_DIR"];

/// Why the home is refused: it is a real home, or whether it is one cannot be told (`Ambiguous`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefusalKind {
    RealHome,
    Ambiguous(AmbiguousReason),
    /// The lock the claim holds is not a plain file at `<home>/daemon.lock`. Rust-only: it runs on every boot, agent session or not, and the
    /// live primary daemon has no counterpart (its claim locks a pipe or socket endpoint, not a file in the home).
    LockNotAtHome(LockProblem),
    /// Rust-only, as `LockNotAtHome`: the home path no longer names the directory it named when the claim was pinned (`HomePin`), or cannot be read.
    HomeMoved,
    /// Rust-only: `<home>/loom.db` is itself a link (card f7c02809). SQLite would open its target through a path the home claim does not guard, so the
    /// boot refuses it on every OS; the TS twin refuses it on POSIX only.
    DatabaseIsLink,
    /// Rust-only: the pin was released (the store is closed), so a runtime write has no home left to assert. Not a swap: it never marks the home refused
    /// (defensive; see `home_guard`).
    PinReleased,
}

/// What is wrong with the home's lock file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockProblem {
    /// `daemon.lock` is a link (or the claim's open met one).
    Link,
    /// The held lock file has other hard links, so another path may be another home's lock.
    OtherLinks,
    /// The held file is not the file the path names now, or that file cannot be read: the home path was redirected during the claim.
    Elsewhere,
}

impl LockProblem {
    fn why(self) -> &'static str {
        match self {
            Self::Link => "its daemon.lock is a link, which could lock another home",
            Self::OtherLinks => "its daemon.lock has other hard links, so it may be another home's lock",
            Self::Elsewhere => {
                "the lock this process holds is not the file at its daemon.lock (the home path was redirected while the daemon claimed it)"
            }
        }
    }
}

/// The `marker` of a refusal that has no agent session behind it (`LockNotAtHome`).
pub const NO_AGENT_MARKER: &str = "";

/// Why a home is ambiguous. TS: the `ambiguous` values of `agentSessionRealHomeHit`; a new reason adds a variant and its `why` text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AmbiguousReason {
    /// A UNC spelling whose identity cannot be resolved (a nonexistent share, an unreadable component).
    UncUnresolvable,
    /// POSIX: the kernel cannot resolve a component of the home (not a directory, unreadable, a symlink loop).
    PhysicallyUnresolvable,
    /// POSIX: a `..` after a component that does not exist yet, which a symlink created there later could step back through.
    TailDotDot,
    /// POSIX: the home's physical reading differs from its lexical form (a symlink followed by `..`).
    Mismatch,
}

impl AmbiguousReason {
    fn why(self) -> &'static str {
        match self {
            Self::UncUnresolvable | Self::PhysicallyUnresolvable => {
                "LOOM_HOME cannot be resolved physically (a path component is unreadable, not a directory, or a symlink loop)"
            }
            Self::TailDotDot => {
                "LOOM_HOME has a `..` after a path component that does not exist yet (it could step back through a symlink once created)"
            }
            Self::Mismatch => "LOOM_HOME resolves differently through a symlink and `..`",
        }
    }
}

/// Why the boot is refused. For `RealHome` and `Ambiguous` the whole text, `[boot] REFUSING to start:` prefix included, is what the TS daemon prints;
/// `LockNotAtHome` is Rust-only text. `main` prints it bare.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[error("{}", message(.marker, .home, *.kind, *.stage, *.runtime))]
pub struct RealHomeRefused {
    pub marker: &'static str,
    pub home: String,
    pub kind: RefusalKind,
    /// The boot stage a `HomePin` assertion refused before; `None` for a refusal outside the pin.
    pub stage: Option<&'static str>,
    /// The refusal came from a write after the boot (`HomeGuard`), not from the boot itself: it renders `[run]` text that does not say the daemon refused to start.
    pub runtime: bool,
}

impl RealHomeRefused {
    /// The same refusal, worded for a write the running daemon was about to make.
    pub fn at_runtime(self) -> Self {
        Self { runtime: true, ..self }
    }
}

fn message(marker: &str, home: &str, kind: RefusalKind, stage: Option<&str>, runtime: bool) -> String {
    let text = if runtime { runtime_message_of(marker, home, kind) } else { message_of(marker, home, kind, stage.is_none()) };
    match stage {
        Some(stage) => format!("{text} (before: {stage})"),
        None => text,
    }
}

impl RefusalKind {
    /// What is wrong with the home, for the kinds only this port has, as a clause that follows `LOOM_HOME (<home>)`. The boot and the runtime renderers both
    /// build on it, so the two cannot drift. `None` for the two kinds the TS daemon words itself.
    fn clause(self) -> Option<String> {
        match self {
            Self::HomeMoved => Some("is not the directory the home claim was pinned to".to_owned()),
            Self::DatabaseIsLink => Some(
                "has a loom.db that is a link, and SQLite would open its target through a path the home claim does not guard".to_owned(),
            ),
            Self::LockNotAtHome(problem) => Some(format!("is not safe to claim: {}", problem.why())),
            Self::PinReleased => {
                Some("has had its home pin released when the store closed, so nothing may be written under it any more".to_owned())
            }
            Self::RealHome | Self::Ambiguous(_) => None,
        }
    }
}

/// The refusal of a write the running daemon was about to make: `[run]`, the home, and why, with no advice to restart.
fn runtime_message_of(marker: &str, home: &str, kind: RefusalKind) -> String {
    let why = match (kind.clause(), kind) {
        (Some(clause), _) => clause,
        (None, RefusalKind::Ambiguous(reason)) => {
            format!("is ambiguous inside a Loom agent session ({marker} is set): {}", reason.why())
        }
        (None, _) => format!("is a real Loom home and this process runs inside a Loom agent session ({marker} is set)"),
    };
    format!("[run] REFUSING to write under LOOM_HOME ({home}) {why}.")
}

/// `nothing_written`: the refusal came before any boot write, so the text may say so. A refusal at a stage cannot: the stages before it wrote.
fn message_of(marker: &str, home: &str, kind: RefusalKind, nothing_written: bool) -> String {
    let outcome = if nothing_written { "Nothing else was written; start" } else { "Start" };
    let own = kind.clause().unwrap_or_default();
    match kind {
        RefusalKind::HomeMoved => format!(
            "[boot] REFUSING to start: LOOM_HOME ({home}) {own} (the home path was redirected while the daemon booted). {outcome} again with a plain LOOM_HOME."
        ),
        RefusalKind::DatabaseIsLink => format!(
            "[boot] REFUSING to start: LOOM_HOME ({home}) {own}. Link or relocate the whole LOOM_HOME directory instead, with a plain loom.db inside. \
             {outcome} again once it is a plain file."
        ),
        RefusalKind::PinReleased => runtime_message_of(marker, home, kind),
        RefusalKind::LockNotAtHome(_) => format!("[boot] REFUSING to start: LOOM_HOME ({home}) {own}. {outcome} again with a plain LOOM_HOME."),
        RefusalKind::RealHome => format!(
            "[boot] REFUSING to start: this process runs inside a Loom agent session ({marker} is set) and LOOM_HOME resolves to a real Loom home ({home}). \
             Starting a daemon here would touch the live home's records. Set LOOM_HOME to a throwaway directory (and LOOM_PORT to a free port); \
             to deliberately run on the real home set {ALLOW_REAL_HOME_ENV_VAR}=1 (human-only)."
        ),
        RefusalKind::Ambiguous(reason) => format!(
            "[boot] REFUSING to start: this process runs inside a Loom agent session ({marker} is set) and {} ({home}): the daemon derives its paths lexically \
             while the OS resolves them physically, so the home it would touch is ambiguous. Starting a daemon here is refused; use a plain path with no `..` \
             after a symlink (a throwaway LOOM_HOME and a free LOOM_PORT), or set {ALLOW_REAL_HOME_ENV_VAR}=1 (human-only).",
            reason.why()
        ),
    }
}

/// The refusal for `env`, or `None` to go on. It reads `Env::home_raw`, never the folded `home`. `canonical` is how a path is compared; a test passes a weaker one to show an alias it would miss.
/// When the compared spellings differ, the file identity of the two directories decides (`identity`), so a loopback UNC alias of a real home is refused.
///
/// The protected homes are `<account home>/.loom` and the home the launching daemon stamped, as in TS (`agentSessionRealHomeHit`). `account` is the
/// OS account's home (`account_home`), which an overridden `HOME` or `USERPROFILE` cannot move. When that lookup failed (`None`) the check fails
/// closed on `Env::user_home` instead, so a failed lookup never leaves the default home unprotected.
pub fn refusal(env: &Env, account: Option<&Path>, canonical: &dyn Fn(&Path) -> PathBuf) -> Option<RealHomeRefused> {
    decide(env, account, canonical, Some(&path_identity))
}

type IdentityOf = dyn Fn(&Path) -> Option<PathIdentity>;

/// `identity` is the test seam: `None` turns the identity fallback off, so a test can show the string compare alone misses an alias. Production passes `path_identity`.
fn decide(
    env: &Env,
    account: Option<&Path>,
    canonical: &dyn Fn(&Path) -> PathBuf,
    identity: Option<&IdentityOf>,
) -> Option<RealHomeRefused> {
    if env.allow_real_home_in_session {
        return None;
    }
    let marker = AGENT_SESSION_ENV_MARKERS.into_iter().find(|name| marker_is_set(env, name))?;
    let protected: Vec<PathBuf> =
        account.or(env.user_home.as_deref()).map(|home| home.join(".loom")).into_iter().chain(env.daemon_home_stamp.clone()).collect();
    let refused = |kind| RealHomeRefused { marker, home: env.home_raw.to_string_lossy().into_owned(), kind, stage: None, runtime: false };
    if let Some(reason) = physical::ambiguity(&env.home_raw) {
        return Some(refused(RefusalKind::Ambiguous(reason)));
    }
    let home = canonical(&env.home_raw);
    if protected.iter().any(|real| canonical(real) == home) {
        return Some(refused(RefusalKind::RealHome));
    }
    let identity_of = identity?;
    let Some(mine) = identity_of(&env.home_raw) else {
        // A UNC spelling that cannot be resolved cannot be vouched for either way; a local one behaves as before.
        return is_unc_spelling(&env.home_raw).then(|| refused(RefusalKind::Ambiguous(AmbiguousReason::UncUnresolvable)));
    };
    protected.iter().filter_map(|real| identity_of(real)).any(|theirs| mine.same_directory(&theirs)).then(|| refused(RefusalKind::RealHome))
}

fn marker_is_set(env: &Env, name: &str) -> bool {
    let platform = EnvPlatform::current();
    env.inherited
        .0
        .iter()
        .any(|(key, value)| key.to_str().is_some_and(|key| env_names_match(key, name, platform)) && value != OsStr::new(""))
}

/// The boot step. Blocking: it resolves paths, so `prepare` runs it on the blocking pool.
pub fn check(env: &Env) -> Result<(), RealHomeRefused> {
    refusal(env, account_home().as_deref(), &canonical_home).map_or(Ok(()), Err)
}

/// Proves the lock `lock` holds is a plain file in the home `env` names, on every boot: `<home>/daemon.lock` is not a link, the held file has no
/// other hard links, and its identity (by handle) equals that of the file the path reaches. Anything else, a path that cannot be read included,
/// is a redirected home. Blocking, like `check`.
/// @decision 9b812231 — compare the HELD handle with the path, never the path with itself, and run this only right after the re-check in `boot::run`.
#[allow(clippy::disallowed_methods, reason = "blocking by contract: `boot` runs this on the blocking pool")]
pub fn lock_is_at_home(lock: &HomeLock, env: &Env) -> Result<(), RealHomeRefused> {
    let refused = |problem| RealHomeRefused {
        marker: NO_AGENT_MARKER,
        home: env.home_raw.to_string_lossy().into_owned(),
        kind: RefusalKind::LockNotAtHome(problem),
        stage: None,
        runtime: false,
    };
    let path = HomeLock::lock_path(&env.home);
    if std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return Err(refused(LockProblem::Link));
    }
    let Ok(held) = lock.held_stat(handle_stat) else { return Err(refused(LockProblem::Elsewhere)) };
    if held.nlink > 1 {
        return Err(refused(LockProblem::OtherLinks));
    }
    match file_stat(&path) {
        Ok(at_home) if at_home.identity == held.identity => Ok(()),
        _ => Err(refused(LockProblem::Elsewhere)),
    }
}

/// The home as the claim found it, asserted before each boot write until the store is open, before each stop marker write and right before the store's
/// final close (`070dec1a`). One assertion, never a copy of its three parts: the
/// refusal predicate (`check`), the claim compare (`lock_is_at_home`) and the `{dev, ino}` of the home directory taken when the pin was made, which
/// also catches a swap that was reverted to a NEW directory of the same name. A guard against a confused boot, not a sandbox.
/// @decision 86dda757 — take the pin in the same blocking job as the claim checks (no await between); assert before a write, never after it.
#[derive(Clone)]
pub struct HomePin {
    env: Arc<Env>,
    lock: HomeLock,
    pinned: FileIdentity,
    on_refusal: Arc<dyn Fn() + Send + Sync>,
}

impl HomePin {
    /// `on_refusal` runs on every refusal, before it is returned (the boot uses it to stop a stop signal from writing a marker into the home).
    fn take(env: &Env, lock: &HomeLock, on_refusal: Arc<dyn Fn() + Send + Sync>) -> Result<Self, RealHomeRefused> {
        let pin = |pinned| Self { env: Arc::new(env.clone()), lock: lock.clone(), pinned, on_refusal: on_refusal.clone() };
        match file_stat(&env.home) {
            Ok(stat) if stat.is_dir => Ok(pin(stat.identity)),
            _ => {
                on_refusal();
                Err(Self::moved(env, "the home pin"))
            }
        }
    }

    fn moved(env: &Env, stage: &'static str) -> RealHomeRefused {
        Self::refused(env, RefusalKind::HomeMoved, stage)
    }

    fn refused(env: &Env, kind: RefusalKind, stage: &'static str) -> RealHomeRefused {
        RealHomeRefused {
            marker: NO_AGENT_MARKER,
            home: env.home_raw.to_string_lossy().into_owned(),
            kind,
            stage: Some(stage),
            runtime: false,
        }
    }

    /// Blocking, like `check`: the boot runs it first thing inside the blocking job of the write it guards.
    pub fn assert(&self, stage: &'static str) -> Result<(), RealHomeRefused> {
        let verdict = self.verdict(stage);
        if verdict.is_err() {
            (self.on_refusal)();
        }
        verdict
    }

    /// `assert`, then a `loom.db` that is a link (refused with its own reason), then the file a database connection really holds right after SQLite
    /// opened it, which the path assertions cannot see when the home was retargeted away and back during the open. @decision f7c02809 — both OSes bind
    /// the HELD file to where `<home>/loom.db` leads at ONE instant (POSIX: SQLite's `HasMoved` on the held inode; Windows: the handle's identity), and
    /// POSIX also ties the canonical parent of the opened path to the PIN. Neither is a guarantee against every race: a retarget landing after this
    /// instant is caught only by the next stage's assertion. A handle that cannot be read refuses.
    pub fn assert_opened(&self, stage: &'static str, opened: &OpenedDb<'_>) -> Result<(), RealHomeRefused> {
        self.assert(stage)?;
        let refusal = if database_is_link(&self.env.home) {
            Some(RefusalKind::DatabaseIsLink)
        } else if !opened_in_home(&self.env.home, self.pinned, opened) {
            Some(RefusalKind::HomeMoved)
        } else {
            None
        };
        let Some(kind) = refusal else { return Ok(()) };
        (self.on_refusal)();
        Err(Self::refused(&self.env, kind, stage))
    }

    fn verdict(&self, stage: &'static str) -> Result<(), RealHomeRefused> {
        let at = |mut refused: RealHomeRefused| {
            refused.stage = Some(stage);
            refused
        };
        check(&self.env).map_err(at)?;
        match file_stat(&self.env.home) {
            Ok(now) if now.is_dir && now.identity == self.pinned => {}
            _ => return Err(Self::moved(&self.env, stage)),
        }
        lock_is_at_home(&self.lock, &self.env).map_err(at)
    }
}

#[allow(clippy::disallowed_methods, reason = "blocking by contract: the boot runs this on the blocking pool")]
fn database_is_link(home: &Path) -> bool {
    std::fs::symlink_metadata(home.join(DB_FILE)).is_ok_and(|meta| meta.file_type().is_symlink())
}

/// POSIX: SQLite computes the canonical path BEFORE it opens, so a stat of that path's parent alone cannot tell a home whose directories were renamed
/// away and back during the open (no link involved). `HasMoved` compares the HELD inode with a stat of the canonical path now, and the parent is then
/// tied to the pin. Any error from either asks refuses.
#[cfg(unix)]
#[allow(clippy::disallowed_methods, reason = "blocking by contract: the boot runs this on the blocking pool")]
fn opened_in_home(_home: &Path, pinned: FileIdentity, opened: &OpenedDb<'_>) -> bool {
    let unmoved = opened.has_moved().is_ok_and(|moved| !moved);
    let dir = opened.path().ok().and_then(Path::parent).and_then(|dir| file_stat(dir).ok());
    unmoved && dir.is_some_and(|dir| dir.is_dir && dir.identity == pinned)
}

#[cfg(windows)]
#[allow(clippy::disallowed_methods, reason = "blocking by contract: the boot runs this on the blocking pool")]
fn opened_in_home(home: &Path, _pinned: FileIdentity, opened: &OpenedDb<'_>) -> bool {
    let held = opened.file().and_then(handle_stat);
    let now = file_stat(&home.join(DB_FILE));
    matches!((held, now), (Ok(held), Ok(now)) if held.identity == now.identity)
}

/// The checks the claim must pass before the boot writes anything, and the pin, as ONE blocking job: the real-home re-check, the lock identity, then
/// the pin. A swap between them would be pinned as the home.
pub(crate) fn claim_and_pin(env: &Env, lock: &HomeLock, on_refusal: Arc<dyn Fn() + Send + Sync>) -> Result<HomePin, RealHomeRefused> {
    check(env)?;
    lock_is_at_home(lock, env)?;
    HomePin::take(env, lock, on_refusal)
}

/// One spelling for one directory: links, junctions and 8.3 names followed through the nearest existing ancestor with the missing tail kept, and
/// lower-cased on Windows. TS: `canonicalLoomHome` (`bin/lib/canonical-home.mjs`), the comparison `ClaimHome` and the start guard also use.
pub fn canonical_home(path: &Path) -> PathBuf {
    let resolved = resolve(path);
    let mut existing = resolved.clone();
    let mut tail = Vec::new();
    loop {
        match real_path(&existing) {
            Ok(mut real) => {
                real.extend(tail.iter().rev());
                return fold_case(real);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let Some(name) = existing.file_name().map(ToOwned::to_owned) else { break };
                tail.push(name);
                if !existing.pop() {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    fold_case(resolved)
}

fn fold_case(path: PathBuf) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(path.to_string_lossy().to_lowercase())
    } else {
        path
    }
}

#[cfg(test)]
mod tests;
