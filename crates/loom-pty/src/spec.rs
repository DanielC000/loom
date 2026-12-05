use std::path::PathBuf;
use std::time::Duration;

use crate::error::PtyError;

/// What to run. `env` is the complete environment: nothing is inherited.
#[derive(Debug, Clone)]
pub struct SpawnSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
    pub cols: u16,
    pub rows: u16,
    pub stop: StopTimings,
}

impl SpawnSpec {
    pub fn new(program: impl Into<PathBuf>, cwd: impl Into<PathBuf>) -> Self {
        SpawnSpec {
            program: program.into(),
            args: Vec::new(),
            cwd: cwd.into(),
            env: Vec::new(),
            cols: 80,
            rows: 24,
            stop: StopTimings::default(),
        }
    }
}

impl SpawnSpec {
    /// Refuses what no OS can pass to a child faithfully: a NUL anywhere, or an environment name that is empty or holds `=` after its first character (hidden Windows names such as `=C:` start with one).
    pub(crate) fn validate(&self) -> Result<(), PtyError> {
        let bad = |what: &str| Err(PtyError::Spawn(format!("{what} contains a NUL or an invalid environment name")));
        let has_nul = |s: &str| s.contains('\0');
        if self.program.to_string_lossy().contains('\0') || self.cwd.to_string_lossy().contains('\0') {
            return bad("the program or working directory");
        }
        if self.args.iter().any(|a| has_nul(a)) {
            return bad("an argument");
        }
        if self.env.iter().any(|(k, v)| has_nul(k) || has_nul(v) || k.is_empty() || k.chars().skip(1).any(|c| c == '=')) {
            return bad("an environment entry");
        }
        Ok(())
    }
}

/// Timings of a graceful stop, all counted from the first Ctrl-C: it is sent at 0 and `ctrl_c_gap`, sent again as a retry
/// pair at `retry_after` and `retry_after + ctrl_c_gap` (a busy turn has unwound to the prompt by then), and the tree is
/// killed at `kill_after`.
#[derive(Debug, Clone, Copy)]
pub struct StopTimings {
    pub ctrl_c_gap: Duration,
    pub retry_after: Duration,
    pub kill_after: Duration,
}

impl Default for StopTimings {
    fn default() -> Self {
        StopTimings {
            ctrl_c_gap: Duration::from_millis(600),
            retry_after: Duration::from_millis(2000),
            kill_after: Duration::from_millis(6000),
        }
    }
}

impl StopTimings {
    /// When each Ctrl-C goes out, as offsets from the start of the stop; none at or after the kill.
    pub(crate) fn ctrl_c_schedule(&self) -> Vec<Duration> {
        [Duration::ZERO, self.ctrl_c_gap, self.retry_after, self.retry_after + self.ctrl_c_gap]
            .into_iter()
            .filter(|at| *at < self.kill_after)
            .collect()
    }
}

/// The exit code a session's root reports when the containment killed it (`TerminateJobObject` code, or 128 + SIGKILL).
#[cfg(windows)]
pub const KILLED_EXIT_CODE: u32 = 0x4C50;
#[cfg(unix)]
pub const KILLED_EXIT_CODE: u32 = 137;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KillMode {
    Graceful,
    Hard,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExitInfo {
    pub code: u32,
}

/// What a stop observed, counted from the containment's own member list, not from the host's bookkeeping.
#[derive(Debug, Clone)]
pub struct StopReport {
    pub exited: bool,
    pub escalated: bool,
    pub exit_ms: u128,
    /// Members before the stop began; `0` when the list could not be read.
    pub descendants_before: usize,
    /// Members still alive when the root had exited on its own and that the teardown then had to take.
    pub reaped: usize,
    /// Members left after the teardown settled; `None` when the OS could not say, which is never a pass.
    pub survivors: Option<usize>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(n: u64) -> Duration {
        Duration::from_millis(n)
    }

    #[test]
    fn the_default_schedule_is_ts_stage_one_then_the_retry_pair_then_the_kill_at_six_seconds() {
        let t = StopTimings::default();
        assert_eq!(t.ctrl_c_schedule(), [ms(0), ms(600), ms(2000), ms(2600)]);
        assert_eq!(t.kill_after, ms(6000));
    }

    #[test]
    fn no_ctrl_c_goes_out_at_or_after_the_kill() {
        let t = StopTimings { ctrl_c_gap: ms(200), retry_after: ms(500), kill_after: ms(700) };
        assert_eq!(t.ctrl_c_schedule(), [ms(0), ms(200), ms(500)]);
    }

    fn spec() -> SpawnSpec {
        SpawnSpec::new("prog", "cwd")
    }

    #[test]
    fn a_nul_or_a_bad_environment_name_is_refused() {
        let mut s = spec();
        assert!(s.validate().is_ok());
        s.env = vec![("OK".into(), "v".into())];
        assert!(s.validate().is_ok());
        s.env = vec![("=C:".into(), "C:\\x".into())];
        assert!(s.validate().is_ok());
        for bad in [("A=B", "v"), ("", "v"), ("A\0", "v"), ("A", "v\0")] {
            s.env = vec![(bad.0.into(), bad.1.into())];
            assert!(s.validate().is_err(), "{bad:?}");
        }
        s.env.clear();
        s.args = vec!["a\0".into()];
        assert!(s.validate().is_err());
    }
}
