#![allow(dead_code, clippy::disallowed_methods, clippy::unwrap_used, clippy::expect_used)]

use std::path::PathBuf;
use std::time::{Duration, Instant};

use loom_pty::{NativePty, PtyBackend, PtyChild, SpawnSpec};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

pub const TREE_SIZE: usize = 10;
pub const WAIT: Duration = Duration::from_secs(30);

pub fn example(name: &str) -> PathBuf {
    let exe = std::env::current_exe().unwrap();
    let dir = exe.parent().unwrap().parent().unwrap().join("examples");
    dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX))
}

static COUNTER: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

pub fn unique_marker(tag: &str) -> String {
    let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    format!("m{}_{tag}_{n}", std::process::id())
}

pub fn forker_spec(marker: &str, extra: &[&str]) -> SpawnSpec {
    let mut spec = SpawnSpec::new(example("forker"), std::env::current_dir().unwrap());
    spec.args = [marker, "3"].iter().chain(extra).map(|s| s.to_string()).collect();
    spec.env = hermetic_env();
    spec
}

/// An explicit environment, so a test never depends on what the launching shell happens to export.
#[allow(clippy::disallowed_methods, reason = "a test support function reads the few variables a child needs from the test process")]
pub fn hermetic_env() -> Vec<(String, String)> {
    const KEEP: &[&str] = &["PATH", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "HOME", "TERM"];
    KEEP.iter().filter_map(|k| std::env::var(k).ok().map(|v| (k.to_string(), v))).collect()
}

pub fn spawn_forker(backend: &impl PtyBackend, marker: &str, extra: &[&str]) -> PtyChild {
    backend.spawn(forker_spec(marker, extra)).unwrap()
}

pub fn native() -> NativePty {
    NativePty::default()
}

pub fn wait_for(timeout: Duration, mut pred: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if pred() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Live processes carrying `marker` as an argv element, read from the OS process table.
pub fn marker_pids(marker: &str) -> Vec<u32> {
    let mut sys = System::new().unwrap();
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing().with_cmd(UpdateKind::Always));
    sys.processes().iter().filter(|(_, p)| p.cmd().iter().any(|a| a.to_string_lossy() == marker)).map(|(pid, _)| pid.as_u32()).collect()
}

/// Waits until the tree has fanned out, so a kill has something to catch. Returns how many were seen.
pub fn wait_for_tree(marker: &str) -> usize {
    let mut seen = 0;
    assert!(
        wait_for(WAIT, || {
            seen = marker_pids(marker).len();
            seen >= TREE_SIZE
        }),
        "the forker tree never reached {TREE_SIZE} processes (saw {seen})"
    );
    seen
}

/// Passes only after several empty snapshots in a row, so one momentarily unreadable process table cannot count as "none left".
pub fn assert_none_left(marker: &str) {
    const QUIET_SNAPSHOTS: usize = 3;
    let mut quiet = 0;
    let settled = wait_for(Duration::from_secs(10), || {
        quiet = if marker_pids(marker).is_empty() { quiet + 1 } else { 0 };
        quiet >= QUIET_SNAPSHOTS
    });
    assert!(settled, "processes survived: {:?}", marker_pids(marker));
}

pub fn raw_output(child: &mut PtyChild) -> String {
    let mut text = Vec::new();
    while let Ok(chunk) = child.output.try_recv() {
        text.extend(chunk);
    }
    String::from_utf8_lossy(&text).into_owned()
}

/// Waits until the forker has installed its handlers and printed its banner.
pub fn wait_for_banner(child: &mut PtyChild) {
    let mut text = String::new();
    assert!(
        wait_for(WAIT, || {
            text.push_str(&raw_output(child));
            text.contains("forker-up")
        }),
        "no banner: {text:?}"
    );
}

/// The root's reported exit code, waited for on the exit notification itself.
pub fn exit_code(child: &mut PtyChild) -> u32 {
    let mut code = None;
    assert!(
        wait_for(WAIT, || {
            code = child.exit.try_recv().ok().map(|e| e.code);
            code.is_some()
        }),
        "no exit notification"
    );
    code.unwrap()
}
