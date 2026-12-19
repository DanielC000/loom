//! An in-memory host for the trust lock: a clock only `sleep_ms` moves, a flat file map with real rename (clobbers), link (never does) and
//! inode semantics, and hooks that let a test act "as another process" at an exact operation.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::io;
use std::path::{Path, PathBuf};

use super::super::{Created, FileIdentity, LockPlatform, LockStat};

pub const START: u64 = 1_000_000;
pub const LOCK: &str = "/home/me/.claude.json.loom-lock";
const RUNAWAY_ATTEMPTS: u32 = 10_000;

#[derive(Debug, Clone, PartialEq)]
pub struct File {
    pub ino: u64,
    pub content: String,
    pub mtime: i64,
    pub dir: bool,
}

type Hook = Box<dyn Fn(&Fake, &str)>;

pub struct Fake {
    pub now: Cell<u64>,
    pub sleeps: RefCell<Vec<u64>>,
    pub files: RefCell<BTreeMap<PathBuf, File>>,
    next_ino: Cell<u64>,
    freed: RefCell<Vec<u64>>,
    /// New files take the most recently freed inode (what ext4 does at once).
    pub reuse_inos: Cell<bool>,
    /// Every file reports inode 0 (a filesystem with no usable inode).
    pub zero_inos: Cell<bool>,
    /// A create that reports neither the handle's index nor a written content.
    pub anonymous_create: Cell<bool>,
    pub create_errors: RefCell<VecDeque<io::ErrorKind>>,
    /// The path refuses a create (`AlreadyExists`) but holds no file and cannot be statted: a dangling link.
    pub ghost: Cell<bool>,
    /// A create over a directory fails with this kind instead of `AlreadyExists` (Windows: `PermissionDenied`, ERROR_ACCESS_DENIED).
    pub dir_create_error: Cell<Option<io::ErrorKind>>,
    pub remove_fails: Cell<bool>,
    pub rename_fails: Cell<Option<io::ErrorKind>>,
    pub link_fails: Cell<Option<io::ErrorKind>>,
    pub dead: RefCell<HashSet<u32>>,
    pub ops: RefCell<Vec<String>>,
    pub warns: RefCell<Vec<String>>,
    hook: RefCell<Option<Hook>>,
    suffix: Cell<u64>,
    attempts: Cell<u32>,
}

impl Fake {
    pub fn new() -> Self {
        Fake {
            now: Cell::new(START),
            sleeps: RefCell::default(),
            files: RefCell::default(),
            next_ino: Cell::new(1),
            freed: RefCell::default(),
            reuse_inos: Cell::new(false),
            zero_inos: Cell::new(false),
            anonymous_create: Cell::new(false),
            create_errors: RefCell::default(),
            ghost: Cell::new(false),
            dir_create_error: Cell::new(None),
            remove_fails: Cell::new(false),
            rename_fails: Cell::new(None),
            link_fails: Cell::new(None),
            dead: RefCell::default(),
            ops: RefCell::default(),
            warns: RefCell::default(),
            hook: RefCell::default(),
            suffix: Cell::new(0),
            attempts: Cell::new(0),
        }
    }

    /// Another process holds the lock: a file `age_ms` old with inode `ino` and `content`.
    pub fn held(self, age_ms: i64, ino: u64, content: &str) -> Self {
        self.put_ino(age_ms, ino, content);
        self
    }

    pub fn dead(self, pid: u32) -> Self {
        self.dead.borrow_mut().insert(pid);
        self
    }

    pub fn on(self, hook: impl Fn(&Fake, &str) + 'static) -> Self {
        *self.hook.borrow_mut() = Some(Box::new(hook));
        self
    }

    fn mtime_ago(&self, age_ms: i64) -> i64 {
        i64::try_from(self.now.get()).unwrap() - age_ms
    }

    fn fresh_ino(&self) -> u64 {
        if self.zero_inos.get() {
            return 0;
        }
        if self.reuse_inos.get() {
            if let Some(ino) = self.freed.borrow_mut().pop() {
                return ino;
            }
        }
        let ino = self.next_ino.get();
        self.next_ino.set(ino + 1);
        ino
    }

    fn free(&self, ino: u64) {
        if !self.files.borrow().values().any(|f| f.ino == ino) {
            self.freed.borrow_mut().push(ino);
        }
    }

    /// Places a lock file at `LOCK` with a fresh inode.
    pub fn put(&self, age_ms: i64, content: &str) -> u64 {
        let ino = self.fresh_ino();
        self.put_ino(age_ms, ino, content);
        ino
    }

    pub fn put_ino(&self, age_ms: i64, ino: u64, content: &str) {
        self.next_ino.set(self.next_ino.get().max(ino + 1));
        let file = File { ino, content: content.to_owned(), mtime: self.mtime_ago(age_ms), dir: false };
        self.files.borrow_mut().insert(PathBuf::from(LOCK), file);
    }

    /// A directory sits at `LOCK`, `age_ms` old. It stats, refuses a create, and cannot be read as a file.
    pub fn directory(self, age_ms: i64) -> Self {
        self.put_dir(age_ms);
        self
    }

    pub fn put_dir(&self, age_ms: i64) {
        let file = File { ino: self.fresh_ino(), content: String::new(), mtime: self.mtime_ago(age_ms), dir: true };
        self.files.borrow_mut().insert(PathBuf::from(LOCK), file);
    }

    /// The host answers a create over a directory the way Windows does: access denied, not "exists".
    pub fn windows_create_errors(self) -> Self {
        self.dir_create_error.set(Some(io::ErrorKind::PermissionDenied));
        self
    }

    /// Removes the lock file as another process would.
    pub fn take(&self) {
        let gone = self.files.borrow_mut().remove(Path::new(LOCK));
        if let Some(file) = gone {
            self.free(file.ino);
        }
    }

    pub fn lock_file(&self) -> Option<File> {
        self.files.borrow().get(Path::new(LOCK)).cloned()
    }

    pub fn aside_files(&self) -> Vec<(PathBuf, File)> {
        self.files.borrow().iter().filter(|(p, _)| p.to_string_lossy().contains(".aside-")).map(|(p, f)| (p.clone(), f.clone())).collect()
    }

    /// How many times `op` has run so far (the running one included).
    pub fn count(&self, op: &str) -> usize {
        self.ops.borrow().iter().filter(|o| *o == op).count()
    }

    pub fn sleeps(&self) -> Vec<u64> {
        self.sleeps.borrow().clone()
    }

    pub fn warns(&self) -> Vec<String> {
        self.warns.borrow().clone()
    }

    fn op(&self, name: &str) {
        self.ops.borrow_mut().push(name.to_owned());
        if let Some(hook) = &*self.hook.borrow() {
            hook(self, name);
        }
    }
}

impl LockPlatform for &Fake {
    fn now_ms(&self) -> u64 {
        self.now.get()
    }

    fn sleep_ms(&self, ms: u64) {
        self.op("sleep");
        self.sleeps.borrow_mut().push(ms);
        self.now.set(self.now.get() + ms);
    }

    fn own_pid(&self) -> u32 {
        4242
    }

    fn create_parent(&self, _: &Path) {}

    fn create(&self, path: &Path, content: &str) -> io::Result<Created> {
        self.op("create");
        self.attempts.set(self.attempts.get() + 1);
        assert!(self.attempts.get() <= RUNAWAY_ATTEMPTS, "the wait loop spun without sleeping or reaching its deadline");
        if let Some(kind) = self.create_errors.borrow_mut().pop_front() {
            return Err(io::Error::from(kind));
        }
        if let Some(kind) = self.dir_create_error.get() {
            if self.files.borrow().get(path).is_some_and(|f| f.dir) {
                return Err(io::Error::from(kind));
            }
        }
        if self.ghost.get() || self.files.borrow().contains_key(path) {
            return Err(io::Error::from(io::ErrorKind::AlreadyExists));
        }
        let ino = self.fresh_ino();
        let file = File { ino, content: content.to_owned(), mtime: self.mtime_ago(0), dir: false };
        self.files.borrow_mut().insert(path.to_path_buf(), file);
        Ok(if self.anonymous_create.get() {
            Created { ino: None, content_written: false }
        } else {
            Created { ino: Some(ino), content_written: true }
        })
    }

    fn stat(&self, path: &Path) -> io::Result<LockStat> {
        self.op("stat");
        let files = self.files.borrow();
        let file = files.get(path).ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))?;
        Ok(LockStat { identity: FileIdentity { dev: 1, ino: file.ino }, mtime_ms: file.mtime, is_dir: file.dir })
    }

    fn read(&self, path: &Path) -> io::Result<String> {
        self.op("read");
        let files = self.files.borrow();
        let file = files.get(path).ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))?;
        if file.dir {
            return Err(io::Error::from(io::ErrorKind::IsADirectory));
        }
        Ok(file.content.clone())
    }

    fn pid_is_confirmed_dead(&self, pid: u32) -> bool {
        self.dead.borrow().contains(&pid)
    }

    fn remove(&self, path: &Path) -> io::Result<()> {
        self.op("remove");
        if self.remove_fails.get() {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        if self.files.borrow().get(path).is_some_and(|f| f.dir) {
            return Err(io::Error::from(io::ErrorKind::IsADirectory)); // `remove_file` refuses a directory
        }
        let gone = self.files.borrow_mut().remove(path).ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))?;
        self.free(gone.ino);
        Ok(())
    }

    fn rename_aside(&self, from: &Path, to: &Path) -> io::Result<()> {
        self.op("rename");
        if let Some(kind) = self.rename_fails.get() {
            return Err(io::Error::from(kind));
        }
        let file = self.files.borrow_mut().remove(from).ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))?;
        self.files.borrow_mut().insert(to.to_path_buf(), file);
        Ok(())
    }

    fn link(&self, existing: &Path, new: &Path) -> io::Result<()> {
        self.op("link");
        if let Some(kind) = self.link_fails.get() {
            return Err(io::Error::from(kind));
        }
        let mut files = self.files.borrow_mut();
        if files.contains_key(new) {
            return Err(io::Error::from(io::ErrorKind::AlreadyExists));
        }
        let file = files.get(existing).cloned().ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))?;
        files.insert(new.to_path_buf(), file);
        Ok(())
    }

    fn unique_suffix(&self) -> String {
        self.suffix.set(self.suffix.get() + 1);
        format!("n{}", self.suffix.get())
    }

    fn before_break(&self, _: &Path) {
        self.op("before_break");
    }

    fn warn(&self, message: &str) {
        self.warns.borrow_mut().push(message.to_owned());
    }
}
