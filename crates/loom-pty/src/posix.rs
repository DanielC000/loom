//! POSIX backend: `portable-pty` opens the pty and makes the child a session leader, so its process group id is its pid
//! and killing that group takes every descendant that did not leave it.
//!
//! The root is waited on without being reaped (`WNOWAIT`), so it stays a zombie holding the group id; the real reap happens
//! only when the containment drops. While it lives, that pid and group cannot be reused, which is what makes every signal
//! below land on this session and never on a stranger.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, PoisonError};

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};

use crate::child::Containment;
use crate::error::PtyError;
use crate::procfs::{self, Proc};
use crate::pump::{assemble, Io};
use crate::spec::{ExitInfo, SpawnSpec};
use crate::{PtyBackend, PtyChild};

const PROCESS_GROUP: &str = "process-group";
const MAX_DEPTH: usize = 64;

#[derive(Debug, Default)]
pub struct PosixPty;

impl PosixPty {
    pub fn new() -> Self {
        PosixPty
    }
}

impl PtyBackend for PosixPty {
    fn spawn(&self, spec: SpawnSpec) -> Result<PtyChild, PtyError> {
        spec.validate()?;
        let pair = native_pty_system()
            .openpty(PtySize { rows: spec.rows, cols: spec.cols, pixel_width: 0, pixel_height: 0 })
            .map_err(|e| PtyError::Setup(e.to_string()))?;
        let mut cmd = CommandBuilder::new(&spec.program);
        cmd.args(&spec.args);
        cmd.cwd(&spec.cwd);
        cmd.env_clear();
        for (k, v) in &spec.env {
            cmd.env(k, v);
        }
        let child = pair.slave.spawn_command(cmd).map_err(|e| PtyError::Spawn(e.to_string()))?;
        drop(pair.slave);
        let reader = pair.master.try_clone_reader().map_err(|e| PtyError::Setup(e.to_string()))?;
        let writer = pair.master.take_writer().map_err(|e| PtyError::Setup(e.to_string()))?;
        let containment = GroupContainment::new(child, pair.master)?;
        assemble(Io { reader, writer }, Box::new(containment), spec.stop)
    }
}

/// Holds the master so the pty hangs up (SIGHUP to the session) when the session is dropped.
struct GroupContainment {
    pid: u32,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    _master: Mutex<Box<dyn MasterPty + Send>>,
    /// Set when waiting on the root failed: we do not hold its zombie, so its pid and group may be reused and nothing
    /// is signalled or reported.
    wait_failed: AtomicBool,
    /// Descendants seen by a `members()` call while the root was alive, by start time, so a `setsid` child that left the
    /// group can still be taken. A natural exit takes the process group plus whatever an earlier call saw; a `setsid`
    /// escapee that no call saw is not taken (no periodic snapshot is made).
    escapees: Mutex<HashMap<i32, u64>>,
}

impl GroupContainment {
    fn new(child: Box<dyn Child + Send + Sync>, master: Box<dyn MasterPty + Send>) -> Result<Self, PtyError> {
        let pid = child.process_id().ok_or_else(|| PtyError::Spawn("the child has no pid".into()))?;
        Ok(GroupContainment {
            pid,
            child: Mutex::new(child),
            _master: Mutex::new(master),
            wait_failed: AtomicBool::new(false),
            escapees: Mutex::new(HashMap::new()),
        })
    }

    fn root(&self) -> i32 {
        i32::try_from(self.pid).unwrap_or(0)
    }
}

/// Waits for `pid` to exit and leaves it a zombie so its pid stays ours; `None` when the wait failed (not our child).
fn wait_without_reaping(pid: u32) -> Option<ExitInfo> {
    let pid = libc::id_t::from(pid);
    // SAFETY: an all-zero siginfo_t is a valid out-parameter; `waitid` fills it.
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    loop {
        // SAFETY: `info` is a live out-pointer. WNOWAIT leaves the child a zombie, so its pid stays ours.
        let rc = unsafe { libc::waitid(libc::P_PID, pid, &mut info, libc::WEXITED | libc::WNOWAIT) };
        if rc == 0 {
            break;
        }
        if std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
            return None;
        }
    }
    // SAFETY: after a successful waitid for a terminated child, `si_status` is the field the kernel set.
    let status = unsafe { info.si_status() };
    let code = if info.si_code == libc::CLD_EXITED { status } else { 128 + status };
    Some(ExitInfo { code: u32::try_from(code).unwrap_or(1) })
}

/// Never signal pid 0 or 1, this process, or this process's own group (`killpg(0)` would be the daemon itself).
fn signalable(target: i32, own_pid: i32, own_pgid: i32) -> bool {
    target > 1 && target != own_pid && target != own_pgid
}

fn own_ids() -> (i32, i32) {
    // SAFETY: `getpid` and `getpgrp` take no arguments, touch no memory and cannot fail.
    unsafe { (libc::getpid(), libc::getpgrp()) }
}

fn is_descendant(table: &HashMap<i32, Proc>, root: i32, start: &Proc) -> bool {
    let mut cur = start.ppid;
    for _ in 0..MAX_DEPTH {
        if cur == root {
            return true;
        }
        match table.get(&cur) {
            Some(p) if p.ppid > 1 => cur = p.ppid,
            _ => return false,
        }
    }
    false
}

impl Containment for GroupContainment {
    fn root_pid(&self) -> u32 {
        self.pid
    }

    fn wait_root(&self) -> ExitInfo {
        wait_without_reaping(self.pid).unwrap_or_else(|| {
            self.wait_failed.store(true, Ordering::SeqCst);
            tracing::warn!(root = self.pid, "could not wait on the root; its group is not known to be ours, so nothing is signalled");
            ExitInfo { code: 1 }
        })
    }

    fn members(&self) -> Result<Vec<u32>, PtyError> {
        if self.wait_failed.load(Ordering::SeqCst) {
            return Err(PtyError::Containment("the root was never held, so its members cannot be named".into()));
        }
        let root = self.root();
        let table: HashMap<i32, Proc> = procfs::processes()
            .map_err(|e| PtyError::Containment(format!("process table: {e}")))?
            .into_iter()
            .map(|p| (p.pid, p))
            .collect();
        let held: Vec<&Proc> = table.values().filter(|p| p.pid != root && (p.pgrp == root || is_descendant(&table, root, p))).collect();
        self.escapees.lock().unwrap_or_else(PoisonError::into_inner).extend(held.iter().map(|p| (p.pid, p.start_ticks)));
        let mut pids: Vec<u32> = held.iter().filter_map(|p| u32::try_from(p.pid).ok()).collect();
        pids.sort_unstable();
        Ok(pids)
    }

    fn terminate_tree(&self) {
        if self.wait_failed.load(Ordering::SeqCst) {
            return;
        }
        let (own_pid, own_pgid) = own_ids();
        if signalable(self.root(), own_pid, own_pgid) {
            // SAFETY: `killpg` takes plain integers and touches no memory. The group id is the pid of the session leader this
            // struct spawned and still holds as a zombie until drop, so POSIX cannot have reused it for another group.
            unsafe { libc::killpg(self.root(), libc::SIGKILL) };
        }
        let seen: Vec<(i32, u64)> = self.escapees.lock().unwrap_or_else(PoisonError::into_inner).iter().map(|(p, t)| (*p, *t)).collect();
        let still: HashSet<i32> =
            seen.iter().filter(|(pid, ticks)| procfs::read_proc(*pid).is_some_and(|p| p.start_ticks == *ticks)).map(|(p, _)| *p).collect();
        for pid in still.into_iter().filter(|p| signalable(*p, own_pid, own_pgid)) {
            // SAFETY: plain integers only. The pid was seen below this session and its start time (clock ticks) still matches;
            // the window between that check and this call is the one residual a pidfd would close.
            unsafe { libc::kill(pid, libc::SIGKILL) };
        }
    }

    fn describe(&self) -> &'static str {
        PROCESS_GROUP
    }
}

impl Drop for GroupContainment {
    fn drop(&mut self) {
        self.terminate_tree();
        let mut child = self.child.lock().unwrap_or_else(PoisonError::into_inner);
        let _ = child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::{signalable, wait_without_reaping};

    #[test]
    fn waiting_on_a_process_that_is_not_our_child_fails_so_nothing_is_signalled() {
        assert!(wait_without_reaping(1).is_none());
    }

    #[test]
    fn a_signal_is_refused_for_init_ourselves_and_our_own_group() {
        let (me, group) = (500, 400);
        for refused in [0, 1, -1, me, group] {
            assert!(!signalable(refused, me, group), "{refused} must be refused");
        }
        assert!(signalable(501, me, group));
    }
}
