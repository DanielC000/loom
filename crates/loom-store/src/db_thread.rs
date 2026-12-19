//! The DB thread: a bounded queue of closures run in arrival order against the single connection.

use std::mem::ManuallyDrop;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use loom_sqlite_handle::OpenedDb;
use rusqlite::{Connection, OpenFlags};
use tokio::sync::{mpsc, oneshot, watch};

use crate::error::{no_opened_check, BootGuard, ClosePermit, OpenedCheck};
use crate::home_lock::HomeLock;
use crate::StoreError;

pub const DB_FILE: &str = "loom.db";
pub(crate) const QUEUE_CAPACITY: usize = 256;
const SLOW_CALL: Duration = Duration::from_millis(50);

type Job = Box<dyn FnOnce(&Connection) + Send>;

/// Runs on the DB thread after each job and before its caller is answered (see `Store::set_job_hook`).
#[cfg(feature = "test-hooks")]
type JobHook = std::sync::Arc<dyn Fn() + Send + Sync>;

#[derive(Clone)]
pub struct Store {
    jobs: mpsc::Sender<Job>,
    closed: watch::Receiver<bool>,
    #[cfg(feature = "test-hooks")]
    hook: std::sync::Arc<std::sync::Mutex<Option<JobHook>>>,
}

/// An exclusive transaction on a database in rollback-journal mode, so a reader's online copy keeps finding it busy until `release`. Only with
/// the `test-hooks` feature, which no production build enables.
#[cfg(feature = "test-hooks")]
pub struct ExclusiveHold(Connection);

#[cfg(feature = "test-hooks")]
impl ExclusiveHold {
    /// Takes the hold on `db`, which no other connection may have open (the journal mode is switched).
    pub fn take(db: &Path) -> Result<Self, StoreError> {
        let conn = Connection::open(db)?;
        conn.pragma_update(None, "journal_mode", "DELETE")?;
        conn.execute_batch("BEGIN EXCLUSIVE")?;
        Ok(Self(conn))
    }

    pub fn release(self) -> Result<(), StoreError> {
        self.0.execute_batch("COMMIT")?;
        Ok(())
    }
}

/// What the DB thread holds until it ends, by whatever road (the queue closing, or a job's panic unwinding the thread): its `Drop` asks the close
/// permit exactly once, closes the connection only if it is allowed, and only then releases the home claim and says the store is closed.
struct Ending {
    conn: Option<ManuallyDrop<Connection>>,
    home: Option<(HomeLock, Arc<ClosePermit>)>,
    closed: watch::Sender<bool>,
}

impl Ending {
    fn connection(&self) -> &Connection {
        self.conn.as_deref().unwrap_or_else(|| unreachable!("the connection lives until the thread ends"))
    }
}

impl Drop for Ending {
    fn drop(&mut self) {
        let (conn, home) = (self.conn.take(), self.home.take());
        let may_close = match &home {
            None => true,
            Some((_, permit)) => match catch_unwind(AssertUnwindSafe(|| (**permit)())) {
                Ok(true) => true,
                Ok(false) => {
                    tracing::warn!("[shutdown] the store was NOT closed: the home is no longer the one it was opened in");
                    false
                }
                Err(_) => {
                    tracing::warn!("[shutdown] the store was NOT closed: the check of the home panicked");
                    false
                }
            },
        };
        if may_close {
            drop(conn.map(ManuallyDrop::into_inner));
        }
        drop(home);
        self.closed.send_replace(true);
    }
}

fn open_connection(path: &Path, flags: OpenFlags) -> Result<Connection, StoreError> {
    let conn = Connection::open_with_flags(path, flags | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    Ok(conn)
}

impl Store {
    /// Opens `<path>` read-only and starts the thread that owns the connection. Takes no home lock: it never writes.
    pub fn open(path: &Path) -> Result<Self, StoreError> {
        Self::start(ManuallyDrop::new(open_connection(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?), None)
    }

    /// Takes the home lock, then boots the store under it (`boot_locked`). A home that is already held is refused without touching the database.
    pub async fn boot(home: &Path) -> Result<Self, StoreError> {
        Self::boot_locked(HomeLock::acquire(home).await?).await
    }

    /// Opens (creating if needed) `<lock's home>/loom.db` read-write and converges its schema through every migration before the handle
    /// exists, under a claim the caller already holds. The claim moves into the blocking closure with no `.await` before that closure is
    /// spawned, and is returned with the connection into the DB thread, so a cancelled `boot_locked` or a dropped last handle never frees it
    /// while SQLite can still write. An error drops this share; other shares (a job still running) keep the home claimed until they drop.
    #[allow(
        clippy::disallowed_methods,
        reason = "the unguarded boot entry: its callers hold the home and have no pin to compare the opened file with"
    )]
    pub async fn boot_locked(lock: HomeLock) -> Result<Self, StoreError> {
        Self::boot_locked_guarded(lock, Arc::new(|_: &'static str| Ok(())), Arc::new(|| true), no_opened_check()).await
    }

    /// `boot_locked` with `guard` called at the two points the home may have been swapped under it: "the DB open" right before the file is opened,
    /// and "loom.db migrations" right after, before any pragma, schema or migration statement (rusqlite's open runs none: it only opens the file
    /// and sets the busy timeout). A refusal is `StoreError::Refused`. @decision 86dda757 — the handle a refusal leaves behind is never closed
    /// (`ManuallyDrop`): closing the last connection of a WAL database after a query checkpoints it, which would write the real database
    /// while its live owner is down. The process exits on the refusal. @decision 070dec1a — the same holds for the handle of an OPEN store: `permit` is
    /// asked on the DB thread right before the final close, and a refusal leaks the connection instead of closing it, whichever way the store ends
    /// (an explicit `close`, the last handle dropped by a cancelled boot, the teardown). With the `test-hooks` feature `guard` is also called, its
    /// answer ignored, once the migrations are done, so a test can act with the finished connection still inside the job. @decision f7c02809 — `opened`
    /// is asked with "the DB opened" right after the open and before the "loom.db migrations" assertion, and sees the file the connection really holds:
    /// the path assertions alone pass when the home was retargeted away and back during the open.
    pub async fn boot_locked_guarded(
        lock: HomeLock,
        guard: Arc<BootGuard>,
        permit: Arc<ClosePermit>,
        opened: Arc<OpenedCheck>,
    ) -> Result<Self, StoreError> {
        let path = lock.home().join(DB_FILE);
        let (conn, lock) = tokio::task::spawn_blocking(move || {
            guard("the DB open")?;
            let conn = ManuallyDrop::new(open_connection(&path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE)?);
            opened("the DB opened", &OpenedDb::of(&conn))?;
            guard("loom.db migrations")?;
            crate::migrate::run(&conn)?;
            #[cfg(feature = "test-hooks")]
            let _ = guard("loom.db migrated");
            Ok::<_, StoreError>((conn, lock))
        })
        .await
        .map_err(|_| StoreError::Panicked)??;
        Self::start(conn, Some((lock, permit)))
    }

    /// @decision 070dec1a — the connection stays in `ManuallyDrop` from its open until the DB thread's own close: a migration error or panic, a boot
    /// cancelled while the blocking job runs all leak it instead of closing it with no permit asked. A failed thread spawn drops `Ending`, which asks it.
    fn start(conn: ManuallyDrop<Connection>, home: Option<(HomeLock, Arc<ClosePermit>)>) -> Result<Self, StoreError> {
        let (jobs, mut queue) = mpsc::channel::<Job>(QUEUE_CAPACITY);
        let (closed_tx, closed) = watch::channel(false);
        let ending = Ending { conn: Some(conn), home, closed: closed_tx };
        std::thread::Builder::new()
            .name("loom-db".into())
            .spawn(move || {
                let ending = ending;
                while let Some(job) = queue.blocking_recv() {
                    job(ending.connection());
                }
            })
            .map_err(|_| StoreError::ThreadGone)?;
        Ok(Self {
            jobs,
            closed,
            #[cfg(feature = "test-hooks")]
            hook: Default::default(),
        })
    }

    /// Drops this handle and returns once the DB thread has closed the connection and released its share of the home claim (the claim itself frees when the last share, one a still-running boot job may hold, drops). Dropping the last handle
    /// alone releases them later, on the thread; a caller that boots the same home again waits here instead. It waits for every other
    /// clone to be dropped too.
    pub async fn close(self) {
        let mut closed = self.closed.clone();
        drop(self);
        let _ = closed.wait_for(|done| *done).await;
    }

    /// Jobs waiting for the DB thread, not counting the one it is running. Only with the `test-hooks` feature, which no production
    /// build enables.
    #[cfg(feature = "test-hooks")]
    pub fn pending_jobs(&self) -> usize {
        self.jobs.max_capacity() - self.jobs.capacity()
    }

    /// Runs `hook` on the DB thread after every job and before that job's caller is answered, so a test can hold the thread at the end
    /// of a chosen job while later jobs queue behind it. Only with the `test-hooks` feature, which no production build enables.
    #[cfg(feature = "test-hooks")]
    pub fn set_job_hook(&self, hook: impl Fn() + Send + Sync + 'static) {
        if let Ok(mut slot) = self.hook.lock() {
            *slot = Some(std::sync::Arc::new(hook));
        }
    }

    fn job<T, F>(&self, f: F) -> (Job, oneshot::Receiver<Result<T, StoreError>>)
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> Result<T, StoreError> + Send + 'static,
    {
        let (reply, answer) = oneshot::channel();
        #[cfg(feature = "test-hooks")]
        let hook = self.hook.clone();
        let job: Job = Box::new(move |conn| {
            let started = Instant::now();
            let out = catch_unwind(AssertUnwindSafe(|| f(conn))).unwrap_or(Err(StoreError::Panicked));
            #[cfg(feature = "test-hooks")]
            if let Some(hook) = hook.lock().ok().and_then(|slot| slot.clone()) {
                hook();
            }
            if started.elapsed() > SLOW_CALL {
                tracing::warn!(elapsed_ms = started.elapsed().as_millis() as u64, "slow database call");
            }
            let _ = reply.send(out);
        });
        (job, answer)
    }

    /// Runs `f` on the DB thread. One closure is one atomic read: never split a check and its follow-up into two calls.
    pub async fn call<T, F>(&self, f: F) -> Result<T, StoreError>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> Result<T, StoreError> + Send + 'static,
    {
        let (job, answer) = self.job(f);
        self.jobs.send(job).await.map_err(|_| StoreError::ThreadGone)?;
        answer.await.map_err(|_| StoreError::ThreadGone)?
    }

    /// Queues `f` on the DB thread NOW, without waiting for room, and returns the wait for its answer. Jobs run in the order they were queued, so a
    /// caller that submits one after another from one task has them run in that order, which `call` (queued only once its future is polled) cannot
    /// promise a caller that spawns it. A full or closed queue refuses at once with `ThreadGone`: for a write that may be lost.
    pub fn submit<T, F>(&self, f: F) -> Result<impl std::future::Future<Output = Result<T, StoreError>>, StoreError>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> Result<T, StoreError> + Send + 'static,
    {
        let (job, answer) = self.job(f);
        self.jobs.try_send(job).map_err(|_| StoreError::ThreadGone)?;
        Ok(async move { answer.await.map_err(|_| StoreError::ThreadGone)? })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Store {
        let dir = std::env::temp_dir().join(format!("loom-store-{}-{:?}", std::process::id(), std::thread::current().id()));
        std::fs::create_dir_all(&dir).unwrap_or_default();
        let path = dir.join("t.db");
        let rw = Connection::open(&path).unwrap_or_else(|e| unreachable!("{e}"));
        rw.execute_batch("CREATE TABLE t (v INTEGER); INSERT INTO t VALUES (7);").unwrap_or_default();
        drop(rw);
        Store::open(&path).unwrap_or_else(|e| unreachable!("{e}"))
    }

    #[tokio::test]
    async fn a_closure_reads_through_the_thread() {
        let v: i64 = store().call(|c| Ok(c.query_row("SELECT v FROM t", [], |r| r.get(0))?)).await.unwrap_or(-1);
        assert_eq!(v, 7);
    }

    #[tokio::test]
    async fn a_panicking_closure_fails_only_its_own_call() {
        let s = store();
        let bad = s.call::<i64, _>(|_| unreachable!("boom")).await;
        assert!(matches!(bad, Err(StoreError::Panicked)));
        let ok: i64 = s.call(|c| Ok(c.query_row("SELECT v FROM t", [], |r| r.get(0))?)).await.unwrap_or(-1);
        assert_eq!(ok, 7);
    }

    struct TempHome(std::path::PathBuf);

    impl TempHome {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("loom-boot-{tag}-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap_or_default();
            Self(dir)
        }
    }

    impl Drop for TempHome {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).unwrap_or_default();
        }
    }

    #[tokio::test]
    async fn a_held_home_is_refused_before_the_database_is_created() {
        let home = TempHome::new("refuse");
        let held = HomeLock::acquire(&home.0).await;
        assert!(held.is_ok());
        let booted = Store::boot(&home.0).await;
        assert!(matches!(booted, Err(StoreError::HomeLocked(_))));
        assert!(!home.0.join(DB_FILE).exists());
    }

    #[tokio::test]
    async fn the_lock_outlives_the_last_handle_until_the_thread_closes_the_connection() {
        let home = TempHome::new("outlive");
        let store = Store::boot(&home.0).await.unwrap_or_else(|e| unreachable!("{e}"));
        let (started_tx, started) = oneshot::channel();
        let (release, gate) = std::sync::mpsc::channel::<()>();
        let job: Job = Box::new(move |_| {
            let _ = started_tx.send(());
            let _ = gate.recv();
        });
        assert!(store.jobs.send(job).await.is_ok());
        assert!(started.await.is_ok());
        drop(store);
        assert!(matches!(HomeLock::acquire(&home.0).await, Err(StoreError::HomeLocked(_))));
        assert!(release.send(()).is_ok());
        let freed = HomeLock::acquire_once_released(&home.0, HomeLock::RELEASE_BOUND).await;
        assert!(freed.is_ok(), "the lock was never released: {:?}", freed.err());
    }

    #[tokio::test]
    async fn the_connection_is_read_only() {
        let r = store().call(|c| Ok(c.execute("INSERT INTO t VALUES (1)", [])?)).await;
        assert!(matches!(r, Err(StoreError::Sqlite(_))));
    }
}
