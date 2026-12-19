//! The trust lock on the real filesystem: the behaviours that need real inodes, links and share modes. Runs on Windows and Linux.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use super::*;

const LIVE_NONCE: &str = "real-live-nonce";

fn scratch_names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

type BreakAct = Box<dyn FnOnce(&Path)>;

/// The host, with one act "as another process" between a break verdict and its move-aside, and a clock that can run ahead (so a file
/// just made reads as older than the stale ceiling).
struct Interposing {
    at_break: RefCell<Option<BreakAct>>,
    clock_ahead_ms: u64,
    /// How many times the lock waited (a retry backoff or a poll).
    slept: Cell<u32>,
}

impl LockPlatform for Interposing {
    fn now_ms(&self) -> u64 {
        HostLockPlatform.now_ms() + self.clock_ahead_ms
    }
    fn sleep_ms(&self, ms: u64) {
        self.slept.set(self.slept.get() + 1);
        HostLockPlatform.sleep_ms(ms);
    }
    fn own_pid(&self) -> u32 {
        HostLockPlatform.own_pid()
    }
    fn create_parent(&self, lock: &Path) {
        HostLockPlatform.create_parent(lock);
    }
    fn create(&self, lock: &Path, content: &str) -> io::Result<Created> {
        HostLockPlatform.create(lock, content)
    }
    fn stat(&self, lock: &Path) -> io::Result<LockStat> {
        HostLockPlatform.stat(lock)
    }
    fn read(&self, lock: &Path) -> io::Result<String> {
        HostLockPlatform.read(lock)
    }
    fn pid_is_confirmed_dead(&self, pid: u32) -> bool {
        HostLockPlatform.pid_is_confirmed_dead(pid)
    }
    fn remove(&self, path: &Path) -> io::Result<()> {
        HostLockPlatform.remove(path)
    }
    fn rename_aside(&self, from: &Path, to: &Path) -> io::Result<()> {
        HostLockPlatform.rename_aside(from, to)
    }
    fn link(&self, existing: &Path, new: &Path) -> io::Result<()> {
        HostLockPlatform.link(existing, new)
    }
    fn unique_suffix(&self) -> String {
        HostLockPlatform.unique_suffix()
    }
    fn before_break(&self, lock: &Path) {
        if let Some(act) = self.at_break.borrow_mut().take() {
            act(lock);
        }
    }
    fn warn(&self, message: &str) {
        HostLockPlatform.warn(message);
    }
}

fn reaped_pid() -> u32 {
    let program = if cfg!(windows) { "cmd" } else { "true" };
    let args: &[&str] = if cfg!(windows) { &["/C", "exit", "0"] } else { &[] };
    let mut child = std::process::Command::new(program).args(args).spawn().unwrap();
    let pid = child.id();
    child.wait().unwrap();
    pid
}

#[test]
fn the_inode_a_create_reports_is_the_one_the_path_reports() {
    let tmp = Tmp::new();
    let path = tmp.join("lock");
    let created = HostLockPlatform.create(&path, "x").unwrap();
    assert!(created.content_written);
    let ino = created.ino.expect("the create handle has a file index");
    assert_ne!(ino, 0);
    assert_eq!(ino, loom_pty::file_stat(&path).unwrap().identity.ino);
}

#[test]
fn a_lock_handle_still_open_does_not_block_a_peers_rename_aside_and_delete() {
    let tmp = Tmp::new();
    let path = tmp.join("lock");
    let _open = open_lock_file(&path).unwrap();
    let aside = tmp.join("lock.aside");
    HostLockPlatform.rename_aside(&path, &aside).expect("a rename of a lock another handle has open is not refused");
    HostLockPlatform.remove(&aside).expect("neither is the delete");
    assert!(!path.exists() && !aside.exists());
}

#[test]
fn a_hard_link_put_back_never_overwrites_and_keeps_the_inode() {
    let tmp = Tmp::new();
    let first = tmp.write("a", "first");
    let second = tmp.write("b", "second");
    assert!(HostLockPlatform.link(&first, &second).is_err_and(|e| e.kind() == io::ErrorKind::AlreadyExists));
    assert_eq!(fs::read_to_string(&second).unwrap(), "second");
    let third = tmp.join("c");
    HostLockPlatform.link(&first, &third).unwrap();
    assert_eq!(loom_pty::file_stat(&first).unwrap().identity.ino, loom_pty::file_stat(&third).unwrap().identity.ino);
}

#[test]
fn two_acquires_on_the_real_host_carry_different_nonces() {
    let tmp = Tmp::new();
    let path = tmp.join("lock");
    let trust = TrustLock::new(HostLockPlatform, 1000, 12);
    let mut seen = Vec::new();
    for _ in 0..2 {
        trust.with_lock(&path, false, || seen.push(fs::read_to_string(&path).unwrap()));
    }
    let nonces: Vec<_> = seen.iter().map(|t| serde_json::from_str::<Value>(t).unwrap()["nonce"].as_str().unwrap().to_owned()).collect();
    assert_ne!(nonces[0], nonces[1]);
}

#[test]
fn a_live_holders_lock_that_takes_over_the_path_after_a_break_verdict_survives_with_its_inode() {
    let tmp = Tmp::new();
    let path = tmp.join(".claude.json.loom-lock");
    tmp.write(".claude.json.loom-lock", &format!("{{\"pid\":{},\"acquiredAt\":1}}", reaped_pid()));
    let newer = Rc::new(Cell::new(0u64));
    let own = std::process::id();
    let platform = Interposing {
        at_break: RefCell::new(Some(Box::new({
            let newer = Rc::clone(&newer);
            move |lock: &Path| {
                fs::remove_file(lock).unwrap();
                fs::write(lock, format!("{{\"pid\":{own},\"acquiredAt\":2,\"nonce\":\"{LIVE_NONCE}\"}}")).unwrap();
                newer.set(loom_pty::file_stat(lock).unwrap().identity.ino);
            }
        }))),
        clock_ahead_ms: 0,
        slept: Cell::new(0),
    };
    let run = TrustLock::new(platform, 0, 12).with_lock(&path, false, || ());
    assert!(!run.held, "the live holder keeps the lock");
    assert!(fs::read_to_string(&path).unwrap().contains(LIVE_NONCE));
    assert_eq!(loom_pty::file_stat(&path).unwrap().identity.ino, newer.get(), "put back by hard link: same file");
    assert_eq!(scratch_names(tmp.path()), [".claude.json.loom-lock"], "no aside copy is left");
}

#[test]
fn a_holder_whose_lock_was_replaced_before_its_release_leaves_the_new_lock_in_place() {
    let tmp = Tmp::new();
    let path = tmp.join(".claude.json.loom-lock");
    let trust = TrustLock::new(HostLockPlatform, 1000, 12);
    let run = trust.with_lock(&path, false, || {
        fs::remove_file(&path).unwrap();
        fs::write(&path, format!("{{\"pid\":1,\"acquiredAt\":2,\"nonce\":\"{LIVE_NONCE}\"}}")).unwrap();
    });
    assert!(run.held);
    assert!(fs::read_to_string(&path).unwrap().contains(LIVE_NONCE));
    assert_eq!(scratch_names(tmp.path()), [".claude.json.loom-lock"]);
}

#[test]
fn the_real_host_takes_exclusively_writes_its_own_pid_and_releases() {
    let tmp = Tmp::new();
    let path = tmp.join("sub/.claude.json.loom-lock");
    let trust = TrustLock::new(HostLockPlatform, 1000, 12);
    let run = trust.with_lock(&path, false, || {
        let holder = parse_holder(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(holder.pid, std::process::id());
        assert!(HostLockPlatform.create(&path, "x").is_err_and(|e| e.kind() == io::ErrorKind::AlreadyExists), "a second create is refused");
    });
    assert!(run.held);
    assert_eq!(fs::read_dir(tmp.join("sub")).unwrap().count(), 0, "released, and no aside copy is left");
}

#[test]
fn the_real_host_breaks_a_lock_held_by_a_reaped_process_and_leaves_one_held_by_a_live_one() {
    let tmp = Tmp::new();
    let path = tmp.join(".claude.json.loom-lock");
    tmp.write(".claude.json.loom-lock", &format!("{{\"pid\":{},\"acquiredAt\":1}}", reaped_pid()));
    let trust = TrustLock::new(HostLockPlatform, 0, 12);
    let run = trust.with_lock(&path, false, || ());
    assert!(run.held, "a dead holder's lock is broken at once: {:?}", run.reason);
    assert!(scratch_names(tmp.path()).is_empty(), "the broken lock and our own are gone, and no aside copy is left");

    tmp.write(".claude.json.loom-lock", &format!("{{\"pid\":{},\"acquiredAt\":1}}", std::process::id()));
    let run = trust.with_lock(&path, false, || ());
    assert!(!run.held && run.reason.is_some(), "a live holder's lock is not broken");
    assert_eq!(scratch_names(tmp.path()), [".claude.json.loom-lock"]);
}

const STALE_CLOCK_AHEAD_MS: u64 = 10 * 60_000;

/// Something that is not a lock file sits at the lock path (`make` puts it there); the lock must degrade without judging, moving, removing
/// or waiting on it, and leave exactly the lock-path entry in the folder. `clock_ahead_ms` ages it past the stale ceiling when set.
fn leave_alone(make: impl FnOnce(&Tmp, &Path), clock_ahead_ms: u64) -> Tmp {
    let tmp = Tmp::new();
    let path = tmp.join(".claude.json.loom-lock");
    make(&tmp, &path);
    let platform = Interposing {
        at_break: RefCell::new(Some(Box::new(|_: &Path| panic!("a directory was judged for a break")))),
        clock_ahead_ms,
        slept: Cell::new(0),
    };
    let trust = TrustLock::new(platform, 300, 12);
    let run = trust.with_lock(&path, false, || ());
    assert!(!run.held);
    let reason = run.reason.expect("a lock that is not held says why");
    assert!(reason.contains(DIRECTORY_REASON), "{reason}");
    assert_eq!(trust.platform.slept.get(), 0, "no transient retry and no poll was spent on a directory");
    assert!(trust.known_stuck.lock().unwrap().is_empty(), "a directory is never remembered as a stuck lock");
    assert!(fs::metadata(&path).unwrap().is_dir(), "the directory is still at the lock path");
    assert!(scratch_names(tmp.path()).iter().all(|n| !n.contains(".aside-")), "no stray sibling: {:?}", scratch_names(tmp.path()));
    tmp
}

fn make_directory_with_a_child(tmp: &Tmp, path: &Path) {
    fs::create_dir(path).unwrap();
    tmp.write(".claude.json.loom-lock/child.txt", "keep");
}

#[test]
fn a_young_real_directory_at_the_lock_path_degrades_and_is_left_alone() {
    let tmp = leave_alone(make_directory_with_a_child, 0);
    assert_eq!(fs::read_to_string(tmp.join(".claude.json.loom-lock/child.txt")).unwrap(), "keep");
    assert_eq!(scratch_names(tmp.path()), [".claude.json.loom-lock"]);
}

#[test]
fn an_old_real_directory_at_the_lock_path_is_not_moved_aside_and_loses_nothing() {
    let tmp = leave_alone(make_directory_with_a_child, STALE_CLOCK_AHEAD_MS);
    assert_eq!(fs::read_to_string(tmp.join(".claude.json.loom-lock/child.txt")).unwrap(), "keep");
    assert_eq!(scratch_names(tmp.path()), [".claude.json.loom-lock"]);
}

#[cfg(unix)]
#[test]
fn a_symlink_to_a_directory_at_the_lock_path_is_refused_like_the_directory_it_names() {
    for clock_ahead_ms in [0, STALE_CLOCK_AHEAD_MS] {
        let tmp = leave_alone(
            |tmp, path| {
                tmp.write("target/child.txt", "keep");
                std::os::unix::fs::symlink(tmp.join("target"), path).unwrap();
            },
            clock_ahead_ms,
        );
        assert!(fs::symlink_metadata(tmp.join(".claude.json.loom-lock")).unwrap().is_symlink(), "the link itself is untouched");
        assert_eq!(fs::read_to_string(tmp.join("target/child.txt")).unwrap(), "keep");
        assert_eq!(scratch_names(tmp.path()), [".claude.json.loom-lock", "target"]);
    }
}
