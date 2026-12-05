//! The DB thread: a bounded queue of closures run in arrival order against the single connection.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use std::time::{Duration, Instant};

use rusqlite::{Connection, OpenFlags};
use tokio::sync::{mpsc, oneshot};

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
    #[cfg(feature = "test-hooks")]
    hook: std::sync::Arc<std::sync::Mutex<Option<JobHook>>>,
}

fn open_connection(path: &Path, flags: OpenFlags) -> Result<Connection, StoreError> {
    let conn = Connection::open_with_flags(path, flags | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    Ok(conn)
}

impl Store {
    /// Opens `<path>` read-only and starts the thread that owns the connection. Takes no home lock: it never writes.
    pub fn open(path: &Path) -> Result<Self, StoreError> {
        Self::start(open_connection(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?, None)
    }

    /// Takes the home lock, then opens (creating if needed) `<home>/loom.db` read-write and converges its schema
    /// through every migration before the handle exists. A home that is already held is refused without touching the
    /// database. The lock is moved into the blocking closure with no `.await` between taking it and spawning that closure,
    /// and returned with the connection into the DB thread, so a cancelled `boot` or a dropped last handle never frees
    /// it while SQLite can still write.
    pub async fn boot(home: &Path) -> Result<Self, StoreError> {
        tokio::fs::create_dir_all(home).await?;
        let lock = HomeLock::acquire(home).await?;
        let path = home.join(DB_FILE);
        let (conn, lock) = tokio::task::spawn_blocking(move || {
            let conn = open_connection(&path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE)?;
            crate::migrate::run(&conn)?;
            Ok::<_, StoreError>((conn, lock))
        })
        .await
        .map_err(|_| StoreError::Panicked)??;
        Self::start(conn, Some(lock))
    }

    fn start(conn: Connection, home: Option<HomeLock>) -> Result<Self, StoreError> {
        let (jobs, mut queue) = mpsc::channel::<Job>(QUEUE_CAPACITY);
        std::thread::Builder::new()
            .name("loom-db".into())
            .spawn(move || {
                while let Some(job) = queue.blocking_recv() {
                    job(&conn);
                }
                drop(conn);
                drop(home);
            })
            .map_err(|_| StoreError::ThreadGone)?;
        Ok(Self {
            jobs,
            #[cfg(feature = "test-hooks")]
            hook: Default::default(),
        })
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

    /// Runs `f` on the DB thread. One closure is one atomic read: never split a check and its follow-up into two calls.
    pub async fn call<T, F>(&self, f: F) -> Result<T, StoreError>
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
        self.jobs.send(job).await.map_err(|_| StoreError::ThreadGone)?;
        answer.await.map_err(|_| StoreError::ThreadGone)?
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
        let deadline = Instant::now() + Duration::from_secs(10);
        while HomeLock::acquire(&home.0).await.is_err() {
            assert!(Instant::now() < deadline, "the lock was never released");
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test]
    async fn the_connection_is_read_only() {
        let r = store().call(|c| Ok(c.execute("INSERT INTO t VALUES (1)", [])?)).await;
        assert!(matches!(r, Err(StoreError::Sqlite(_))));
    }
}
