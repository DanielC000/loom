//! The installed claude's version, probed once off the spawn path and read from a cache. TS: `getCachedClaudeVersion` and
//! `prewarmClaudeVersionAsync` (orchestration/usage-status.ts); the only consumer is the `-n` gate (`gated_session_name`).
//! @decision 310e1572 — the cache holds only a version the probe really read: a failed probe leaves it empty, so `-n` stays off rather than
//! trusting a pinned guess, and the next prewarm retries.

use std::io;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use loom_engine::EnvPlatform;
use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};
use tokio::sync::watch;

use crate::env::Env;
use crate::spawn::claude_bin::inherited_text;

const PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const TREE_KILL_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_STDOUT_BYTES: u64 = 64 * 1024;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// The first `x.y.z` (digits only) in `stdout`, as `/(\d+\.\d+\.\d+)/` finds it.
pub fn parse_version(stdout: &str) -> Option<String> {
    let bytes = stdout.as_bytes();
    let digits = |from: usize| bytes[from..].iter().take_while(|byte| byte.is_ascii_digit()).count();
    let mut start = 0;
    while start < bytes.len() {
        if !bytes[start].is_ascii_digit() {
            start += 1;
            continue;
        }
        let first = digits(start);
        let mut end = start + first;
        let mut complete = true;
        for _ in 0..2 {
            match (bytes.get(end), digits((end + 1).min(bytes.len()))) {
                (Some(b'.'), run) if run > 0 => end += 1 + run,
                _ => {
                    complete = false;
                    break;
                }
            }
        }
        if complete {
            return Some(stdout[start..end].to_owned());
        }
        start += first;
    }
    None
}

#[derive(Debug, thiserror::Error)]
enum ProbeError {
    #[error("it could not be started ({0:?})")]
    Spawn(io::ErrorKind),
    #[error("it did not finish in time")]
    Timeout,
    #[error("the daemon was stopping")]
    Cancelled,
    #[error("it did not exit cleanly")]
    Exit,
    #[error("its output holds no version")]
    NoVersion,
    #[error("it wrote more than 64 KiB")]
    TooMuchOutput,
}

/// What the bounded read of the child ended with.
enum Read {
    Done(Vec<u8>, io::Result<ExitStatus>),
    TooMuch,
}

/// `%SystemRoot%\System32\taskkill.exe` from the boot snapshot, on Windows only: the one absolute path a tree kill runs. A `SystemRoot` that is
/// unset, empty or not absolute (`C:`, `C:Windows`, `\Windows`, `Windows`) gives `None` and a warning, never a path resolved against the working
/// directory, so the tree kill is off visibly rather than running whatever sits there.
/// @decision f02250c1 — a relative `SystemRoot` is never joined; the warning never names its value.
pub fn taskkill_path(env: &Env) -> Option<PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    taskkill_under(inherited_text(&env.inherited, "SystemRoot", EnvPlatform::Windows).as_deref())
}

/// `taskkill_path`'s rule on a `SystemRoot` value, whatever the host, written out so the rows run on every platform. It agrees with `Path::is_absolute`
/// on Windows for every row the cfg(windows) equality test runs, and is STRICTER on a UNC prefix missing its server or share (`\\`, `\\server`,
/// `\\server\`, `\\.\`).
fn taskkill_under(root: Option<&str>) -> Option<PathBuf> {
    let absolute = root.filter(|root| is_windows_absolute(root));
    if absolute.is_none() {
        tracing::warn!(
            "[claude-version] SystemRoot is unset or not an absolute path (continuing): a timed-out probe's process tree is not killed"
        );
    }
    absolute.map(|root| PathBuf::from(root).join("System32").join("taskkill.exe"))
}

/// A drive and a separator (`C:\`), or a UNC prefix with a server AND a share (`\\server\share`): not `C:`, `C:x`, `\x`, `\\`, `\\server` or a bare
/// name, which Windows resolves against the working directory or the current drive.
fn is_windows_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    let separator = |at: usize| matches!(bytes.get(at), Some(b'\\' | b'/'));
    let drive = bytes.first().is_some_and(u8::is_ascii_alphabetic) && bytes.get(1) == Some(&b':') && separator(2);
    let unc = separator(0) && separator(1) && {
        let mut parts = path[2..].split(['\\', '/']);
        parts.next().is_some_and(|server| !server.is_empty()) && parts.next().is_some_and(|share| !share.is_empty())
    };
    drive || unc
}

/// Ends the child and reaps it. With `taskkill` (Windows) the whole tree goes first, by pid: a `claude.cmd` runs its real process under `cmd.exe`,
/// and killing only the wrapper would orphan it. The tree kill is bounded and its own failure is ignored; the child itself is always killed after.
async fn stop(child: &mut Child, taskkill: Option<&Path>) {
    if let (Some(taskkill), Some(pid)) = (taskkill, child.id()) {
        let mut command = Command::new(taskkill);
        command
            .args(["/T", "/F", "/PID"])
            .arg(pid.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(CREATE_NO_WINDOW);
        if let Ok(mut tree_kill) = command.spawn() {
            if tokio::time::timeout(TREE_KILL_TIMEOUT, tree_kill.wait()).await.is_err() {
                let _ = tree_kill.kill().await;
            }
        }
    }
    let _ = child.kill().await;
}

/// Runs `bin --version` and reads its version. The child inherits the daemon's environment, has no stdin and no console window, and on a timeout
/// or an output past the cap is stopped (see `stop`) before this returns; dropping the future kills it too.
/// `cancel` going `true` ends the probe the same way a timeout does, tree kill included; it is what lets the daemon's stop bound an in-flight probe
/// without the drop path, which kills only the direct child.
/// @decision f02250c1 — the stop cancels the probe; it never relies on aborting the task, and a cancel is not a logged failure.
async fn probe(bin: &Path, limit: Duration, taskkill: Option<&Path>, mut cancel: watch::Receiver<bool>) -> Result<String, ProbeError> {
    if *cancel.borrow() {
        return Err(ProbeError::Cancelled);
    }
    let mut command = Command::new(bin);
    command.arg("--version").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    let mut child = command.spawn().map_err(|error| ProbeError::Spawn(error.kind()))?;
    let Some(stdout) = child.stdout.take() else {
        stop(&mut child, taskkill).await;
        return Err(ProbeError::Exit);
    };
    let read = async {
        let mut out = Vec::new();
        let _ = stdout.take(MAX_STDOUT_BYTES + 1).read_to_end(&mut out).await;
        if out.len() as u64 > MAX_STDOUT_BYTES {
            return Read::TooMuch;
        }
        Read::Done(out, child.wait().await)
    };
    // A sender that is gone never cancels: the branch then waits forever and the timeout decides.
    let cancelled = async {
        if cancel.wait_for(|cancelled| *cancelled).await.is_err() {
            std::future::pending::<()>().await;
        }
    };
    let ended = tokio::select! {
        biased;
        () = cancelled => None,
        outcome = tokio::time::timeout(limit, read) => Some(outcome),
    };
    match ended {
        None => {
            stop(&mut child, taskkill).await;
            Err(ProbeError::Cancelled)
        }
        Some(Err(_)) => {
            stop(&mut child, taskkill).await;
            Err(ProbeError::Timeout)
        }
        Some(Ok(Read::TooMuch)) => {
            stop(&mut child, taskkill).await;
            Err(ProbeError::TooMuchOutput)
        }
        Some(Ok(Read::Done(out, Ok(status)))) if status.success() => {
            parse_version(&String::from_utf8_lossy(&out)).ok_or(ProbeError::NoVersion)
        }
        Some(Ok(Read::Done(..))) => Err(ProbeError::Exit),
    }
}

/// How long a stop waits for a cancelled probe: its tree kill is bounded by `TREE_KILL_TIMEOUT` (5 s), and the child's own kill and reap follow, so
/// this leaves three seconds of room over the tree kill.
pub const STOP_BOUND: Duration = Duration::from_secs(8);

/// The cached version. A clone shares the cache and the cancel signal.
#[derive(Clone)]
pub struct ClaudeVersion {
    cache: Arc<Mutex<Option<String>>>,
    taskkill: Option<PathBuf>,
    cancel: Arc<watch::Sender<bool>>,
}

impl Default for ClaudeVersion {
    fn default() -> Self {
        Self::new(None)
    }
}

impl ClaudeVersion {
    /// `taskkill` is [`taskkill_path`]'s answer; without it a timed-out probe kills only its own child.
    pub fn new(taskkill: Option<PathBuf>) -> Self {
        Self { cache: Arc::default(), taskkill, cancel: Arc::new(watch::channel(false).0) }
    }

    /// Ends a probe in flight (tree kill, kill, reap) and makes every later prewarm a no-op. Meant for the stop, once.
    pub fn cancel(&self) {
        self.cancel.send_replace(true);
    }

    /// What the last successful probe read; never probes.
    pub fn get(&self) -> Option<String> {
        self.cache.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    pub(crate) fn set(&self, version: String) {
        *self.cache.lock().unwrap_or_else(PoisonError::into_inner) = Some(version);
    }

    /// Reads the version once, unless it is already cached. A failure only warns and caches nothing, so a later call retries. `source` names where
    /// `bin` came from (`LOOM_CLAUDE_BIN` or `PATH`) for the warning, which never prints the path.
    pub async fn prewarm(&self, bin: Option<PathBuf>, source: &str) {
        self.prewarm_within(bin, source, PROBE_TIMEOUT).await;
    }

    async fn prewarm_within(&self, bin: Option<PathBuf>, source: &str, limit: Duration) {
        if self.get().is_some() {
            return;
        }
        let Some(bin) = bin else {
            tracing::warn!("[claude-version] prewarm skipped (continuing): no claude executable was found ({source})");
            return;
        };
        match probe(&bin, limit, self.taskkill.as_deref(), self.cancel.subscribe()).await {
            Ok(version) => self.set(version),
            Err(ProbeError::Cancelled) => {}
            Err(error) => tracing::warn!("[claude-version] prewarm failed (continuing, claude from {source}): {error}"),
        }
    }
}

#[cfg(test)]
mod tests;
