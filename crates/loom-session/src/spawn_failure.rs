//! A session whose pty exited with no process id ever reported (TS `spawn-failure.ts`, `PtyHostEvents.onExit`'s `spawnFailed`).
//!
//! Unreachable with the shipped backend: `loom-pty` spawns synchronously, so its root pid is real the moment a child exists, and a failed
//! spawn is an `Err` that never becomes a session (the TS synchronous throw, which files no event). The actor still applies the rule, so a
//! backend that can fail late reports the same event and `lastError` the reference does. A child that reports pid 0 is the "no pid" shape.

/// ms window (lower bound inclusive, upper exclusive) around node-pty's untunable 5000 ms ConPTY connect timeout.
pub const CONPTY_TIMEOUT_HINT_MIN_MS: u64 = 4500;
pub const CONPTY_TIMEOUT_HINT_MAX_MS: u64 = 6000;

/// The pid a backend reports for a child whose process never came to exist.
pub const NO_PID: u32 = 0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SpawnFailureInfo {
    /// ms from the start of the session to the exit that carried no pid.
    pub elapsed_ms: u64,
    /// Host free memory at the exit; `None` when the daemon has no probe wired (the reference always has one).
    pub free_mem_bytes: Option<u64>,
    /// The elapsed time falls in the window around the ConPTY connect timeout, on Windows only. A hint, never a diagnosis.
    pub possible_conpty_timeout: bool,
}

impl SpawnFailureInfo {
    pub fn build(elapsed_ms: u64, free_mem_bytes: Option<u64>, windows: bool) -> Self {
        let possible_conpty_timeout = windows && (CONPTY_TIMEOUT_HINT_MIN_MS..CONPTY_TIMEOUT_HINT_MAX_MS).contains(&elapsed_ms);
        Self { elapsed_ms, free_mem_bytes, possible_conpty_timeout }
    }

    /// TS `describeSpawnFailure`. The reference rounds `freeMemBytes / 1 MiB` half up; an unwired probe says so instead of printing 0 MB.
    pub fn describe(&self) -> String {
        let memory = match self.free_mem_bytes {
            Some(bytes) => format!("{} MB free host memory", bytes.saturating_add(512 * 1024) / (1024 * 1024)),
            None => "free host memory unknown".to_owned(),
        };
        let base = format!("{}ms after spawn, {memory}", self.elapsed_ms);
        if self.possible_conpty_timeout {
            format!("{base}; possibly the ConPTY connection timeout (about 5 s) — check host free memory")
        } else {
            base
        }
    }

    /// The daemon-log line of the reference (`pty/host.ts` 7551). It names the session id, the code and the failure's description, never a token.
    pub fn warn_line(&self, session_id: &str, code: Option<u32>) -> String {
        let code = code.map_or_else(|| "undefined".to_owned(), |c| c.to_string());
        format!("[pty] spawn failed {session_id}: exit code={code} with no pid ever reported, {}", self.describe())
    }

    /// The session's `lastError` (TS `onPtyExit`, service.ts:10199).
    pub fn last_error(&self, code: Option<u32>) -> String {
        let code = code.map_or_else(|| "unknown".to_owned(), |c| c.to_string());
        format!(
            "session spawn failed before it could start: the pty exited (code {code}) before reporting a process id ({})",
            self.describe()
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_connect_timeout_hint_has_exact_edges_and_is_windows_only() {
        for (elapsed, windows, hint) in
            [(4499, true, false), (4500, true, true), (5999, true, true), (6000, true, false), (5000, false, false)]
        {
            assert_eq!(SpawnFailureInfo::build(elapsed, Some(0), windows).possible_conpty_timeout, hint, "{elapsed} windows={windows}");
        }
    }

    #[test]
    fn the_description_and_last_error_carry_the_reference_wording() {
        let plain = SpawnFailureInfo::build(120, Some(3 * 1024 * 1024 + 512 * 1024), true);
        assert_eq!(plain.describe(), "120ms after spawn, 4 MB free host memory", "the reference rounds half up");
        let hinted = SpawnFailureInfo::build(5000, Some(1024 * 1024), true);
        assert_eq!(
            hinted.describe(),
            "5000ms after spawn, 1 MB free host memory; possibly the ConPTY connection timeout (about 5 s) — check host free memory"
        );
        assert_eq!(
            plain.last_error(Some(1)),
            "session spawn failed before it could start: the pty exited (code 1) before reporting a process id (120ms after spawn, 4 MB free host memory)"
        );
        assert!(plain.last_error(None).contains("(code unknown)"));
        assert_eq!(
            plain.warn_line("s1", Some(1)),
            "[pty] spawn failed s1: exit code=1 with no pid ever reported, 120ms after spawn, 4 MB free host memory"
        );
        assert_eq!(SpawnFailureInfo::build(7, None, false).describe(), "7ms after spawn, free host memory unknown");
    }
}
