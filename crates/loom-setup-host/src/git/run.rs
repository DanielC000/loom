//! The one bounded `git` child runner. Every git call in the daemon goes through [`run_bounded`]; the environment and config layers
//! (setup's scrub, the canonical hardening) only build the [`Command`] it runs.
//! @decision 052e6315 — one wall-clock bound covers the whole call: both pipes are drained WHILE the child runs, so output past a pipe buffer cannot
//! stall it, and the reads back are bounded by what is left of the budget, so a descendant that keeps a pipe open cannot hold the caller past it.
//! A stream past the cap FAILS the call: a truncated stream must never read as a success.

use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

const POLL: Duration = Duration::from_millis(10);
const STREAM_CAP: usize = 16 * 1024 * 1024;

/// What a call that FINISHED left. The exit-status contract: any exit is an `Ok` the caller interprets (`code` is `None` for a signal or a terminated
/// process); only a call that could not finish is a [`RunError`]. A caller that reads the code itself (`config` exits 1 for an unset key,
/// `rev-parse` exits 128 outside a repository) uses `code`; a caller that follows simple-git (`raw`) uses [`GitOutput::into_stdout`].
#[derive(Debug, Clone)]
pub struct GitOutput {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

impl GitOutput {
    /// simple-git's rule: stdout on exit 0, and on a non-zero exit stdout too unless stderr said something (`git check-ignore` answers "not ignored"
    /// with exit 1 and nothing else). DECLARED DEVIATION (eae46e99 ruling 6): simple-git treats a null exit code as success; a child with no exit
    /// code (a signal, a terminated process) is never a success here.
    pub fn into_stdout(self) -> Result<String, String> {
        match self.code {
            Some(0) => Ok(self.stdout),
            Some(_) if self.stderr.is_empty() => Ok(self.stdout),
            Some(_) => Err(self.stderr.lines().next().unwrap_or("").chars().take(400).collect()),
            None => Err("git ended without an exit code".to_owned()),
        }
    }
}

/// A call that could not finish: nothing here says anything about what git would have answered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunError {
    Spawn(String),
    Wait(String),
    Timeout,
    /// A stream passed the cap: the child is killed and nothing it printed is trusted.
    OutputTooLarge,
    /// A drain thread died before it delivered its stream.
    DrainFailed,
}

/// A child that is killed and reaped on every exit path.
struct Reaped(Child);

impl Drop for Reaped {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// One thread per pipe, so a drain is detached: a descendant holding the pipe keeps its thread (and nothing else) alive past the call, per call and
/// unbounded across calls. It reads one byte past `cap`, which is how an overflow is told from a stream of exactly `cap`.
fn drain(pipe: Option<impl Read + Send + 'static>, cap: usize) -> Receiver<Vec<u8>> {
    let (send, recv) = mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(pipe) = pipe {
            let _ = pipe.take(cap as u64 + 1).read_to_end(&mut bytes);
        }
        let _ = send.send(bytes);
    });
    recv
}

fn collect(pipe: &Receiver<Vec<u8>>, left: Duration, cap: usize) -> Result<String, RunError> {
    match pipe.recv_timeout(left) {
        Ok(bytes) if bytes.len() > cap => Err(RunError::OutputTooLarge),
        Ok(bytes) => Ok(String::from_utf8_lossy(&bytes).into_owned()),
        Err(RecvTimeoutError::Timeout) => Err(RunError::Timeout),
        Err(RecvTimeoutError::Disconnected) => Err(RunError::DrainFailed),
    }
}

/// `command` (program, arguments, directory and environment already set) run with no stdin and both pipes captured, finished (the child exited and
/// both pipes closed) within `timeout` or an error. The child is killed and reaped on every error.
pub fn run_bounded(command: Command, timeout: Duration) -> Result<GitOutput, RunError> {
    run_capped(command, timeout, STREAM_CAP)
}

fn run_capped(mut command: Command, timeout: Duration, cap: usize) -> Result<GitOutput, RunError> {
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let started = Instant::now();
    let mut child = Reaped(command.spawn().map_err(|e| RunError::Spawn(e.to_string()))?);
    let out = drain(child.0.stdout.take(), cap);
    let err = drain(child.0.stderr.take(), cap);
    let status = loop {
        match child.0.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() >= timeout => return Err(RunError::Timeout),
            Ok(None) => std::thread::sleep(POLL),
            Err(e) => return Err(RunError::Wait(e.to_string())),
        }
    };
    let stdout = collect(&out, timeout.saturating_sub(started.elapsed()), cap)?;
    let stderr = collect(&err, timeout.saturating_sub(started.elapsed()), cap)?;
    Ok(GitOutput { code: status.code(), stdout, stderr })
}

#[cfg(test)]
mod tests;
