//! Test fixtures: a short temp directory per test, a bundled-asset writer, and directory links that work on both platforms.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::paths::SkillStore;

pub struct Tmp(pub PathBuf);

impl Tmp {
    pub fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!("lsk-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        fs::create_dir_all(&dir).unwrap();
        Tmp(dir)
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub fn write(p: &Path, text: &str) {
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, text).unwrap();
}

pub fn read(p: &Path) -> String {
    fs::read_to_string(p).unwrap()
}

/// A store over a fresh temp home with an empty asset dir.
pub fn fixture() -> (Tmp, SkillStore) {
    let tmp = Tmp::new();
    let store = SkillStore::new(tmp.path().join("h"), tmp.path().join("a"));
    fs::create_dir_all(store.skills_dir()).unwrap();
    fs::create_dir_all(store.assets_dir()).unwrap();
    (tmp, store)
}

/// Ship a bundled skill: `files` are relative paths under its asset directory.
pub fn bundle(store: &SkillStore, name: &str, files: &[(&str, &str)]) {
    for (rel, text) in files {
        write(&store.assets_dir().join(name).join(rel), text);
    }
}

pub fn skill_text(name: &str, body: &str) -> String {
    format!("---\nname: {name}\ndescription: {name} skill\n---\n\n{body}\n")
}

pub use loom_contract::test_support::{link_dir, link_file, unlink_dir};

/// The refusal text a `SwitchHome` gives.
pub const MOVED: &str = "the test home moved";

/// A home guard a test switches: it passes while `open`, refuses while not, and reads as released (no claim, every assertion refused) once `released`.
/// Counts the claims still alive, so a test sees when the share dropped.
#[derive(Default)]
pub struct SwitchHome {
    pub closed: std::sync::atomic::AtomicBool,
    pub released: std::sync::atomic::AtomicBool,
    pub live_claims: std::sync::Arc<std::sync::atomic::AtomicUsize>,
}

struct Share(std::sync::Arc<std::sync::atomic::AtomicUsize>);

impl Drop for Share {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl SwitchHome {
    pub fn arc() -> std::sync::Arc<Self> {
        std::sync::Arc::new(Self::default())
    }

    pub fn shut(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }

    pub fn reopen(&self) {
        self.closed.store(false, Ordering::SeqCst);
    }

    pub fn live(&self) -> usize {
        self.live_claims.load(Ordering::SeqCst)
    }
}

impl loom_store::HomeAssert for SwitchHome {
    fn claim(&self) -> Option<loom_store::HomeClaim> {
        if self.released.load(Ordering::SeqCst) {
            return None;
        }
        self.live_claims.fetch_add(1, Ordering::SeqCst);
        Some(Box::new(Share(self.live_claims.clone())))
    }

    fn assert(&self, _stage: &'static str) -> Result<(), loom_store::GuardRefused> {
        if self.closed.load(Ordering::SeqCst) || self.released.load(Ordering::SeqCst) {
            Err(loom_store::GuardRefused(MOVED.into()))
        } else {
            Ok(())
        }
    }

    fn assert_opened(&self, stage: &'static str, _opened: &loom_store::OpenedDb<'_>) -> Result<(), loom_store::GuardRefused> {
        self.assert(stage)
    }
}

/// `fixture`, with its store asserting `home`.
pub fn guarded_fixture(home: &std::sync::Arc<SwitchHome>) -> (Tmp, SkillStore) {
    let (tmp, store) = fixture();
    (tmp, store.guarded(home.clone()))
}

/// An entry the guard reads as a reparse point that is not a symlink or junction (a cloud placeholder, a deduplicated file, a socket). Dropping it
/// leaves the entry; [`Reparse::remove`] deletes it.
pub struct Reparse {
    path: PathBuf,
    _marked: Option<crate::fs_guard::fake_reparse::Marked>,
}

impl Reparse {
    pub fn remove(self) {
        let path = self.path.clone();
        drop(self);
        let _ = fs::remove_file(&path).or_else(|_| fs::remove_dir_all(&path));
    }
}

/// How long the one `pwsh` child that binds a socket may run.
#[cfg(windows)]
const SOCKET_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// A real non-surrogate reparse file on Windows: an AF_UNIX socket bound by one bounded, always reaped `pwsh` child, at a path this test owns.
/// `std` reports it as a regular file while `FILE_ATTRIBUTE_REPARSE_POINT` is set, and nothing ever has to read it.
#[cfg(windows)]
fn bind_socket(path: &Path) -> Result<(), String> {
    use std::io::Read;
    use std::os::windows::fs::MetadataExt;
    const SCRIPT: &str = "$s = New-Object System.Net.Sockets.Socket([System.Net.Sockets.AddressFamily]::Unix, [System.Net.Sockets.SocketType]::Stream, [System.Net.Sockets.ProtocolType]::Unspecified); $s.Bind([System.Net.Sockets.UnixDomainSocketEndPoint]::new($env:LOOM_TEST_SOCKET)); Write-Output (Test-Path -LiteralPath $env:LOOM_TEST_SOCKET); [Environment]::Exit(0)";
    const AF_UNIX_LIMIT: usize = 108;
    let mut child = std::process::Command::new("pwsh")
        .args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT])
        .env("LOOM_TEST_SOCKET", path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("pwsh was not started: {e}"))?;
    let started = std::time::Instant::now();
    let mut exit = None;
    while started.elapsed() < SOCKET_TIMEOUT {
        match child.try_wait() {
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(20)),
            Ok(status) => {
                exit = status;
                break;
            }
            Err(_) => break,
        }
    }
    if exit.is_none() {
        let _ = child.kill();
    }
    let _ = child.wait();
    let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
    if let Some(pipe) = child.stdout.take() {
        let _ = pipe.take(4096).read_to_end(&mut stdout);
    }
    if let Some(pipe) = child.stderr.take() {
        let _ = pipe.take(4096).read_to_end(&mut stderr);
    }
    let tail_of = |bytes: &[u8]| -> String {
        let text = String::from_utf8_lossy(bytes);
        text.chars().rev().take(400).collect::<Vec<_>>().into_iter().rev().collect()
    };
    let (out_tail, tail) = (tail_of(&stdout), tail_of(&stderr));
    let seen = |meta: std::io::Result<fs::Metadata>| match meta {
        Ok(m) => format!("attributes={:#x} is_symlink={}", m.file_attributes(), m.file_type().is_symlink()),
        Err(e) => format!("unreadable ({e})"),
    };
    let from_dir = path
        .parent()
        .and_then(|dir| fs::read_dir(dir).ok())
        .and_then(|entries| entries.flatten().find(|e| e.path() == path))
        .map_or_else(|| "not listed by read_dir".to_owned(), |e| seen(e.metadata()));
    let link = fs::symlink_metadata(path);
    if link.as_ref().is_ok_and(|m| m.file_attributes() & 0x400 != 0 && !m.file_type().is_symlink()) {
        return Ok(());
    }
    Err(format!(
        "pwsh exit={exit:?} (timeout {}s), path is {} bytes of the {AF_UNIX_LIMIT} an AF_UNIX path may have, exists={}, symlink_metadata: {}, DirEntry metadata: {}, stdout tail (Test-Path before exit): {out_tail:?}, stderr tail: {tail:?}",
        SOCKET_TIMEOUT.as_secs(),
        path.as_os_str().len(),
        path.exists(),
        seen(link),
        from_dir
    ))
}

/// A non-surrogate reparse FILE at `path`. On Windows it is real; when the host cannot make one the case is skipped (`None`), and under
/// `LOOM_TEST_NO_SKIP=1` the test fails. Elsewhere a plain file is marked through the guard's test seam.
#[cfg(windows)]
pub fn reparse_file(path: &Path) -> Option<Reparse> {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    match bind_socket(path) {
        Ok(()) => Some(Reparse { path: path.to_path_buf(), _marked: None }),
        Err(reason) => {
            loom_contract::test_support::skip(&format!("no non-name-surrogate reparse file at {}: {reason}", path.display()));
            None
        }
    }
}

#[cfg(not(windows))]
pub fn reparse_file(path: &Path) -> Option<Reparse> {
    write(path, "x");
    Some(Reparse { path: path.to_path_buf(), _marked: Some(crate::fs_guard::fake_reparse::mark(path)) })
}

/// A non-surrogate reparse DIRECTORY holding one file, marked through the guard's test seam on every platform: no real one can be made here.
pub fn reparse_dir(path: &Path) -> Reparse {
    write(&path.join("inner.md"), "x");
    Reparse { path: path.to_path_buf(), _marked: Some(crate::fs_guard::fake_reparse::mark(path)) }
}
