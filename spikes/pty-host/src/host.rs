use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use sysinfo::{Pid, ProcessesToUpdate, System};

pub const COLS: u16 = 80;
pub const ROWS: u16 = 24;
const WRITE_CHUNK_UNITS: usize = 1024;
const WRITE_CHUNK_DELAY: Duration = Duration::from_millis(8);
const SUBMIT_ENTER_DELAY_MS: u64 = 150;
pub const GRACEFUL_GAP: Duration = Duration::from_millis(600);
pub const GRACEFUL_KILL: Duration = Duration::from_millis(6000);
const POLL: Duration = Duration::from_millis(20);

pub struct SpawnOpts {
    pub bin: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcInfo {
    pub pid: u32,
    pub start_time: u64,
    pub name: String,
}

#[derive(Debug)]
pub struct StopReport {
    pub exited: bool,
    pub escalated: bool,
    pub exit_ms: u128,
    pub descendants_before: Vec<ProcInfo>,
    pub reaped: Vec<ProcInfo>,
    pub survivors: Vec<ProcInfo>,
}

type SharedWriter = Arc<Mutex<Box<dyn Write + Send>>>;

const DSR_REQUEST: &[u8] = b"\x1b[6n";
const DSR_REPLY: &[u8] = b"\x1b[1;1R";

pub struct Session {
    child: Box<dyn Child + Send + Sync>,
    master: Option<Box<dyn MasterPty + Send>>,
    writer: Option<SharedWriter>,
    output: Arc<Mutex<Vec<u8>>>,
    reader: Option<JoinHandle<()>>,
    pid: u32,
}

/// Inherited env minus the Claude/Anthropic identity vars, plus the screen-mode and git-safety vars.
pub fn claude_env(base: impl Iterator<Item = (String, String)>) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = base
        .filter(|(k, _)| {
            let u = k.to_uppercase();
            !(u == "CLAUDECODE"
                || u.starts_with("CLAUDE_CODE_")
                || u.starts_with("ANTHROPIC_")
                || u == "AWS_BEARER_TOKEN_BEDROCK")
        })
        .collect();
    for (k, v) in [
        ("CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN", "1"),
        ("CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT", "1"),
        ("GIT_PAGER", "cat"),
        ("PAGER", "cat"),
        ("GIT_TERMINAL_PROMPT", "0"),
    ] {
        env.push((k.into(), v.into()));
    }
    env
}

pub fn find_on_path(names: &[&str]) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .flat_map(|d| names.iter().map(move |n| d.join(n)))
        .find(|p| p.is_file())
}

pub fn read_events(path: &Path) -> Vec<serde_json::Value> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect()
}

pub fn has_event(path: &Path, name: &str) -> bool {
    read_events(path)
        .iter()
        .any(|e| e["hook_event_name"] == name)
}

fn snapshot() -> System {
    let mut sys = System::new();
    sys.refresh_processes(ProcessesToUpdate::All, true);
    sys
}

/// Live processes below `root`, deepest first.
pub fn descendants_of(root: u32) -> Vec<ProcInfo> {
    let sys = snapshot();
    let mut found: Vec<(usize, ProcInfo)> = Vec::new();
    for (pid, p) in sys
        .processes()
        .iter()
        .filter(|(_, p)| p.thread_kind().is_none())
    {
        let mut depth = 0;
        let mut cur = p.parent();
        while let Some(parent) = cur {
            depth += 1;
            if parent.as_u32() == root {
                found.push((
                    depth,
                    ProcInfo {
                        pid: pid.as_u32(),
                        start_time: p.start_time(),
                        name: p.name().to_string_lossy().into_owned(),
                    },
                ));
                break;
            }
            if depth > 64 {
                break;
            }
            cur = sys.process(parent).and_then(|pp| pp.parent());
        }
    }
    found.sort_by_key(|(d, _)| std::cmp::Reverse(*d));
    found.into_iter().map(|(_, p)| p).collect()
}

/// Entries of `procs` still present in the OS process table (pid and start time must match).
pub fn survivors(procs: &[ProcInfo]) -> Vec<ProcInfo> {
    let sys = snapshot();
    procs
        .iter()
        .filter(|p| {
            sys.process(Pid::from_u32(p.pid))
                .is_some_and(|live| live.start_time() == p.start_time)
        })
        .cloned()
        .collect()
}

pub fn kill_procs(procs: &[ProcInfo]) {
    let sys = snapshot();
    for p in procs {
        if let Some(live) = sys.process(Pid::from_u32(p.pid)) {
            if live.start_time() == p.start_time {
                live.kill();
            }
        }
    }
}

pub fn wait_until(timeout: Duration, mut pred: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if pred() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(POLL);
    }
}

fn chunks_of(text: &str) -> Vec<&str> {
    let mut chunks = Vec::new();
    let mut start = 0;
    let mut units = 0;
    for (i, c) in text.char_indices() {
        let u = c.len_utf16();
        if units + u > WRITE_CHUNK_UNITS {
            chunks.push(&text[start..i]);
            start = i;
            units = 0;
        }
        units += u;
    }
    if start < text.len() {
        chunks.push(&text[start..]);
    }
    chunks
}

impl Session {
    pub fn spawn(o: &SpawnOpts) -> Result<Session, String> {
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: ROWS,
                cols: COLS,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("openpty: {e}"))?;
        let mut cmd = CommandBuilder::new(&o.bin);
        cmd.args(&o.args);
        cmd.cwd(&o.cwd);
        cmd.env_clear();
        for (k, v) in &o.env {
            cmd.env(k, v);
        }
        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("spawn: {e}"))?;
        drop(pair.slave);
        let pid = child.process_id().ok_or("no pid")?;
        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("reader: {e}"))?;
        let writer: SharedWriter = Arc::new(Mutex::new(
            pair.master
                .take_writer()
                .map_err(|e| format!("writer: {e}"))?,
        ));
        let reply = Arc::clone(&writer);
        let output = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&output);
        let reader = std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            let mut carry: Vec<u8> = Vec::new();
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                if let Ok(mut o) = sink.lock() {
                    o.extend_from_slice(&buf[..n]);
                }
                carry.extend_from_slice(&buf[..n]);
                let asks = carry
                    .windows(DSR_REQUEST.len())
                    .filter(|w| *w == DSR_REQUEST)
                    .count();
                carry.drain(..carry.len().saturating_sub(DSR_REQUEST.len() - 1));
                for _ in 0..asks {
                    if let Ok(mut w) = reply.lock() {
                        let _ = w.write_all(DSR_REPLY).and_then(|_| w.flush());
                    }
                }
            }
        });
        Ok(Session {
            child,
            master: Some(pair.master),
            writer: Some(writer),
            output,
            reader: Some(reader),
            pid,
        })
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    pub fn output(&self) -> Vec<u8> {
        self.output.lock().map(|o| o.clone()).unwrap_or_default()
    }

    pub fn output_tail(&self, max: usize) -> String {
        let o = self.output();
        String::from_utf8_lossy(&o[o.len().saturating_sub(max)..]).into_owned()
    }

    pub fn write(&mut self, bytes: &[u8]) -> std::io::Result<()> {
        let writer = self
            .writer
            .as_ref()
            .ok_or_else(|| std::io::Error::other("writer closed"))?;
        let mut w = writer
            .lock()
            .map_err(|_| std::io::Error::other("writer poisoned"))?;
        w.write_all(bytes)?;
        w.flush()
    }

    /// Bracketed paste in chunks, then Enter after a size-scaled settle delay.
    pub fn submit(&mut self, text: &str) -> std::io::Result<()> {
        self.write(b"\x1b[200~")?;
        for c in chunks_of(text) {
            self.write(c.as_bytes())?;
            std::thread::sleep(WRITE_CHUNK_DELAY);
        }
        self.write(b"\x1b[201~")?;
        let extra = (text.encode_utf16().count() as u64).div_ceil(50).min(1500);
        std::thread::sleep(Duration::from_millis(SUBMIT_ENTER_DELAY_MS + extra));
        self.write(b"\r")
    }

    /// Waits for exit, gives descendants a moment to leave on their own, then reaps stragglers when `reap`.
    fn report(
        &mut self,
        started: Instant,
        escalated: bool,
        before: Vec<ProcInfo>,
        reap: bool,
    ) -> StopReport {
        let exited = wait_until(Duration::from_secs(5), || !self.is_alive());
        let exit_ms = started.elapsed().as_millis();
        wait_until(Duration::from_secs(1), || survivors(&before).is_empty());
        let reaped = if reap { survivors(&before) } else { Vec::new() };
        kill_procs(&reaped);
        wait_until(Duration::from_secs(2), || {
            reaped.is_empty() || survivors(&reaped).is_empty()
        });
        StopReport {
            exited,
            escalated,
            exit_ms,
            reaped,
            survivors: survivors(&before),
            descendants_before: before,
        }
    }

    /// Descendants leaf-first, then the root.
    pub fn kill_hard(&mut self) -> StopReport {
        let started = Instant::now();
        let before = descendants_of(self.pid);
        kill_procs(&before);
        let _ = self.child.kill();
        self.report(started, false, before, true)
    }

    /// Root-only kill, kept as the negative control for the descendant check.
    pub fn kill_root_only(&mut self) -> StopReport {
        let started = Instant::now();
        let before = descendants_of(self.pid);
        let _ = self.child.kill();
        self.report(started, false, before, false)
    }

    /// Ctrl-C, Ctrl-C after a gap, hard kill if still alive after `kill_after`.
    pub fn stop_graceful(&mut self, kill_after: Duration) -> StopReport {
        let started = Instant::now();
        let before = descendants_of(self.pid);
        let _ = self.write(b"\x03");
        std::thread::sleep(GRACEFUL_GAP);
        if self.is_alive() {
            let _ = self.write(b"\x03");
        }
        if wait_until(kill_after, || !self.is_alive()) {
            return self.report(started, false, before, true);
        }
        let _ = self.child.kill();
        kill_procs(&before);
        self.report(started, true, before, true)
    }

    /// Closes the pty and returns everything the child wrote.
    pub fn finish(mut self) -> Vec<u8> {
        self.writer = None;
        self.master = None;
        if let Some(r) = self.reader.take() {
            let _ = r.join();
        }
        self.output()
    }
}
