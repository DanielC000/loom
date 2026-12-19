//! A temp directory for the tests of this module, removed when the test ends, pass or fail.

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use tracing_subscriber::fmt::MakeWriter;

pub struct Scratch(PathBuf);

impl Scratch {
    pub fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("spawn-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    pub fn path(&self) -> &Path {
        &self.0
    }

    /// Writes `name` (a bare file name) with some content and returns its path.
    pub fn file(&self, name: &str) -> PathBuf {
        let path = self.0.join(name);
        std::fs::write(&path, "secret").unwrap();
        path
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A stand-in for `claude --version` named `claude-<kind>` in a directory of its own (the `ok`, `fail`, `silent`, `hang` and `flood` kinds of
/// `examples/claude_fixture.rs`; `hang` and `flood` record their pid in `pid` beside themselves). POSIX writes a shell script, so the mutant runs,
/// which build only the lib's tests and no example, can run it; Windows copies the example, a real `.exe`.
#[cfg(unix)]
pub fn fixture(scratch: &Scratch, kind: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let body = match kind {
        "ok" => "echo 'claude-fixture 2.1.7 (Claude Code) 9.9.9'",
        "fail" => "exit 3",
        "silent" => "echo 'no version here'",
        "hang" => "echo $$ > \"$(dirname \"$0\")/pid\"\nexec sleep 60",
        "flood" => "echo $$ > \"$(dirname \"$0\")/pid\"\nhead -c 200000 /dev/zero | tr '\\0' x\nexec sleep 60",
        other => panic!("no fixture kind {other}"),
    };
    let dir = scratch.path().join(kind);
    std::fs::create_dir_all(&dir).unwrap();
    let script = dir.join(format!("claude-{kind}"));
    std::fs::write(&script, format!("#!/bin/sh\n[ -z \"$LOOM_FIXTURE_DRY_RUN\" ] || exit 0\n{body}\n")).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    wait_until_executable(&script);
    script
}

/// Returns once `script` can be exec'd. Right after a write, an exec fails with "text file busy" (ETXTBSY) while a parallel test's fork still holds
/// a copy of the write descriptor between its fork and its exec. Once an exec succeeds no holder is left and none can appear, so the probe that
/// follows cannot meet it. The dry run exits before the fixture's body.
#[cfg(unix)]
fn wait_until_executable(script: &Path) {
    use std::process::Stdio;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let started = std::process::Command::new(script)
            .env("LOOM_FIXTURE_DRY_RUN", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        match started {
            Ok(_) => return,
            Err(error) if error.kind() == std::io::ErrorKind::ExecutableFileBusy && std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(error) => panic!("the fixture {} cannot be run: {error}", script.display()),
        }
    }
}

#[cfg(windows)]
pub fn fixture(scratch: &Scratch, kind: &str) -> PathBuf {
    let exe = std::env::current_exe().unwrap();
    let built = exe.parent().unwrap().parent().unwrap().join("examples").join(format!("claude_fixture{}", std::env::consts::EXE_SUFFIX));
    assert!(built.is_file(), "build the example first (cargo test builds it): {}", built.display());
    let dir = scratch.path().join(kind);
    std::fs::create_dir_all(&dir).unwrap();
    let copy = dir.join(format!("claude-{kind}{}", std::env::consts::EXE_SUFFIX));
    std::fs::copy(&built, &copy).unwrap();
    copy
}

/// The pid a `hang` or `flood` fixture wrote beside itself before it blocked.
pub fn fixture_pid(bin: &Path) -> u32 {
    std::fs::read_to_string(bin.parent().unwrap().join("pid")).expect("the fixture never started").trim().parse().unwrap()
}

/// Waits until the `hang` or `flood` fixture has written its pid, which is when the child is running and blocked.
pub async fn started_pid(bin: &Path) -> u32 {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let text = std::fs::read_to_string(bin.parent().unwrap().join("pid")).unwrap_or_default();
        if let Ok(pid) = text.trim().parse() {
            return pid;
        }
        assert!(std::time::Instant::now() < deadline, "the fixture never wrote its pid");
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

pub fn is_alive(pid: u32) -> bool {
    let pid = sysinfo::Pid::from_u32(pid);
    let mut system = sysinfo::System::new().unwrap();
    system.refresh_processes_specifics(sysinfo::ProcessesToUpdate::Some(&[pid]), true, sysinfo::ProcessRefreshKind::nothing());
    system.process(pid).is_some()
}

/// What this thread logged, as text.
#[derive(Clone, Default)]
pub struct Captured(Arc<Mutex<Vec<u8>>>);

impl Captured {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap_or_else(PoisonError::into_inner)).into_owned()
    }
}

impl std::io::Write for Captured {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

thread_local! {
    static CURRENT: RefCell<Option<Captured>> = const { RefCell::new(None) };
}

/// Writes to the calling thread's current capture, and nowhere when it has none.
struct ThreadWriter;

impl std::io::Write for ThreadWriter {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        CURRENT.with(|current| match current.borrow_mut().as_mut() {
            Some(log) => log.write(bytes),
            None => Ok(bytes.len()),
        })
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl MakeWriter<'_> for ThreadWriter {
    type Writer = ThreadWriter;

    fn make_writer(&self) -> ThreadWriter {
        ThreadWriter
    }
}

/// Puts the previous capture of the calling thread back when it drops.
pub struct CaptureGuard(Option<Captured>);

impl Drop for CaptureGuard {
    fn drop(&mut self) {
        CURRENT.with(|current| *current.borrow_mut() = self.0.take());
    }
}

/// Captures what the calling thread logs until the guard drops.
///
/// ONE process-wide subscriber is installed, once, and only the writer is per thread. A scoped subscriber per test (`set_default`) is not enough:
/// tracing caches each call site's interest from the dispatchers it can see when the site is FIRST reached, and while a single dispatcher is
/// registered that is only the reaching thread's own. A sibling test that reaches the same `warn!` first, on a thread with no subscriber, caches
/// it as disabled for every thread, and the capturing test then sees nothing (tracing-core `callsite.rs`, `Rebuilder::JustOne`).
pub fn capture() -> (Captured, CaptureGuard) {
    static INSTALLED: OnceLock<()> = OnceLock::new();
    INSTALLED.get_or_init(|| {
        let subscriber = tracing_subscriber::fmt().with_writer(ThreadWriter).with_ansi(false).finish();
        tracing::subscriber::set_global_default(subscriber).expect("no test of this crate installs another global subscriber");
    });
    let log = Captured::default();
    let previous = CURRENT.with(|current| current.borrow_mut().replace(log.clone()));
    (log, CaptureGuard(previous))
}
