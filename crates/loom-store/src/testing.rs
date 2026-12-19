//! Test harness every repository module uses (test builds only).
//!
//! - `mem()`: a fully migrated in-memory connection, for the free functions of a repository.
//! - `booted()`: a real `Store` over a temp home, for the async methods and for races.
//! - `race(n, f)`: starts `n` calls of `f` before any of them is answered, so a check and a write split across two
//!   `Store` calls interleave. It is a deterministic interleave, not a barrier: all `n` first halves are queued in one
//!   poll and the DB thread answers in arrival order, which is why `n` must fit the queue (asserted).

use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use rusqlite::Connection;

use crate::{migrate, GuardRefused, HomeAssert, HomeClaim, HomeLock, Store};

pub(crate) fn mem() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    migrate::run(&conn).unwrap();
    conn
}

pub(crate) fn insert_project(conn: &Connection, id: &str) {
    conn.execute(
        "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES (?1, ?1, '/repo', '/vault', '2026-01-01T00:00:00.000Z')",
        [id],
    )
    .unwrap();
}

pub(crate) struct TempDir(pub PathBuf);

impl TempDir {
    pub(crate) fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("loom-store-{tag}-{}-{}", std::process::id(), migrate::new_id()));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap_or_default();
    }
}

pub(crate) async fn booted(tag: &str) -> (Store, TempDir) {
    let home = TempDir::new(tag);
    let store = Store::boot(&home.0).await.unwrap();
    (store, home)
}

pub(crate) async fn race<T, F, Fut>(n: usize, f: F) -> Vec<T>
where
    F: Fn(usize) -> Fut,
    Fut: Future<Output = T>,
{
    assert!(n <= crate::db_thread::QUEUE_CAPACITY, "race of {n} would not queue every first call before the first answer");
    join_all((0..n).map(f).collect()).await
}

/// Runs `n` copies of `f` as separate tasks and returns their results in index order. Each copy gets a barrier of `n`:
/// a copy that waits at it first starts only once every copy is at its first call (a one-closure claim race); a split
/// variant waits at it between its two calls, so every check is answered before any write is sent. The DB thread orders
/// whatever follows, so the outcome does not depend on scheduling.
pub(crate) async fn released_together<T, F, Fut>(n: usize, f: F) -> Vec<T>
where
    T: Send + 'static,
    F: Fn(usize, std::sync::Arc<tokio::sync::Barrier>) -> Fut,
    Fut: Future<Output = T> + Send + 'static,
{
    let gate = std::sync::Arc::new(tokio::sync::Barrier::new(n));
    let tasks: Vec<_> = (0..n).map(|i| tokio::spawn(f(i, gate.clone()))).collect();
    let mut out = Vec::with_capacity(n);
    for task in tasks {
        out.push(task.await.unwrap());
    }
    out
}

async fn join_all<T, Fut: Future<Output = T>>(futs: Vec<Fut>) -> Vec<T> {
    let mut pinned: Vec<std::pin::Pin<Box<Fut>>> = futs.into_iter().map(Box::pin).collect();
    let mut done: Vec<Option<T>> = (0..pinned.len()).map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut pending = false;
        for (slot, fut) in done.iter_mut().zip(pinned.iter_mut()) {
            if slot.is_none() {
                match fut.as_mut().poll(cx) {
                    std::task::Poll::Ready(v) => *slot = Some(v),
                    std::task::Poll::Pending => pending = true,
                }
            }
        }
        if pending {
            std::task::Poll::Pending
        } else {
            std::task::Poll::Ready(())
        }
    })
    .await;
    done.into_iter().flatten().collect()
}

/// Inserts one row into `table` with the given `(column, value)` pairs. Every other NOT NULL column without a default
/// gets a placeholder by its declared type, so a fixture names only the columns the test is about. An integer primary key
/// is left to SQLite.
pub(crate) fn insert_row(conn: &Connection, table: &str, set: &[(&str, &str)]) {
    struct Col {
        name: String,
        numeric: bool,
        required: bool,
        rowid_alias: bool,
    }
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})")).unwrap();
    let cols: Vec<Col> = stmt
        .query_map([], |r| {
            let (name, ty, not_null, default, pk): (String, String, i64, Option<String>, i64) =
                (r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?);
            let numeric = matches!(ty.to_uppercase().as_str(), "INTEGER" | "REAL" | "NUMERIC");
            Ok(Col {
                name,
                numeric,
                required: not_null == 1 && default.is_none(),
                rowid_alias: pk == 1 && ty.eq_ignore_ascii_case("INTEGER"),
            })
        })
        .unwrap()
        .map(Result::unwrap)
        .collect();
    let (mut names, mut values) = (Vec::new(), Vec::new());
    for col in cols.iter().filter(|c| !c.rowid_alias) {
        if let Some((_, v)) = set.iter().find(|(c, _)| *c == col.name) {
            names.push(col.name.clone());
            values.push((*v).to_owned());
        } else if col.required {
            names.push(col.name.clone());
            values.push(if col.numeric { "0" } else { "x" }.to_owned());
        }
    }
    let marks = vec!["?"; names.len()].join(",");
    conn.execute(&format!("INSERT INTO {table} ({}) VALUES ({marks})", names.join(",")), rusqlite::params_from_iter(values))
        .unwrap_or_else(|e| panic!("insert into {table}: {e}"));
}

pub(crate) fn count(conn: &Connection, sql: &str) -> i64 {
    conn.query_row(sql, [], |r| r.get(0)).unwrap()
}

/// A project, an agent in it and a session of that agent, all with the given ids.
pub(crate) fn insert_agent_row(conn: &Connection, project: &str, agent: &str) {
    insert_row(conn, "agents", &[("id", agent), ("project_id", project), ("name", agent)]);
}

pub(crate) fn insert_session_row(conn: &Connection, project: &str, agent: &str, session: &str) {
    insert_row(conn, "sessions", &[("id", session), ("project_id", project), ("agent_id", agent)]);
}

/// A session with the given columns set, and the project `p` and agent `a` it hangs off (made on first use).
pub(crate) fn seed_session(conn: &Connection, id: &str, set: &[(&str, &str)]) {
    if count(conn, "SELECT count(*) FROM projects WHERE id = 'p'") == 0 {
        insert_project(conn, "p");
        insert_agent_row(conn, "p", "a");
    }
    let mut columns = vec![("id", id), ("project_id", "p"), ("agent_id", "a")];
    columns.extend_from_slice(set);
    insert_row(conn, "sessions", &columns);
}

/// `seed_session` on a booted store: the session, and project `p` with agent `a` on first use.
pub(crate) async fn seed_store_session(store: &Store, id: &str) {
    let id = id.to_owned();
    store
        .call(move |conn| {
            seed_session(conn, &id, &[]);
            Ok(())
        })
        .await
        .unwrap();
}

/// A card on project `project` (made on first use) with the given columns set; column `a` and a fixed past timestamp unless named.
pub(crate) fn seed_card(conn: &Connection, project: &str, id: &str, set: &[(&str, &str)]) {
    if count(conn, &format!("SELECT count(*) FROM projects WHERE id = '{project}'")) == 0 {
        insert_project(conn, project);
    }
    let mut columns = vec![
        ("id", id),
        ("project_id", project),
        ("title", id),
        ("column_key", "a"),
        ("position", "1"),
        ("created_at", "2026-01-01T00:00:00.000Z"),
        ("updated_at", "2026-01-01T00:00:00.000Z"),
    ];
    columns.retain(|(name, _)| !set.iter().any(|(s, _)| s == name));
    columns.extend_from_slice(set);
    insert_row(conn, "tasks", &columns);
}

/// One column of a card as text, `None` for NULL.
pub(crate) fn card_column(conn: &Connection, id: &str, column: &str) -> Option<String> {
    conn.query_row(&format!("SELECT CAST({column} AS TEXT) FROM tasks WHERE id = ?"), [id], |r| r.get(0)).unwrap()
}

/// One column of a session as text, `None` for NULL.
pub(crate) fn session_column(conn: &Connection, id: &str, column: &str) -> Option<String> {
    conn.query_row(&format!("SELECT CAST({column} AS TEXT) FROM sessions WHERE id = ?"), [id], |r| r.get(0)).unwrap()
}

/// A session value for `insert_session`, of agent `a` in project `p`, with every optional field absent.
pub(crate) fn sample_session(id: &str) -> loom_contract::session::Session {
    loom_contract::session::Session {
        id: id.into(),
        project_id: "p".into(),
        agent_id: "a".into(),
        engine_session_id: None,
        title: None,
        reached_ready_at: None,
        cwd: "/w".into(),
        process_state: "exited".into(),
        resumability: "unknown".into(),
        busy: false,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        last_activity: "2026-01-01T00:00:00.000Z".into(),
        last_error: None,
        role: None,
        browser_testing: false,
        document_conversion: false,
        restricted_tools: false,
        no_commit: false,
        skills: None,
        connections: vec![],
        vault_write: false,
        companion_lead_mode: false,
        scheduled_spawn: false,
        capabilities: vec![],
        harness: None,
        codex_provider: None,
        parent_session_id: None,
        task_id: None,
        worktree_path: None,
        branch: None,
        review_base_sha: None,
        cut_base_sha: None,
        review_of_task_id: None,
        repo_key: None,
        gen: 0,
        recycled_from: None,
        ctx_input_tokens: None,
        ctx_turns: None,
        turn_seq: 0,
        ctx_updated_at: None,
        model: None,
        rate_limited_until: None,
        rate_limit_deadline: None,
        rate_limit_bailed_at: None,
        context_exhausted_at: None,
        archived_at: None,
        forced_plain: None,
    }
}

/// A usage sample of session `session` in project `p` and agent `a`, tokens 1/2/3/4 (input/output/cache creation/cache read), cost 0.5.
pub(crate) fn sample_usage(id: &str, session: &str, ts: &str) -> loom_contract::usage::UsageSample {
    loom_contract::usage::UsageSample {
        id: id.into(),
        session_id: session.into(),
        project_id: "p".into(),
        agent_id: Some("a".into()),
        model: Some("m".into()),
        ts: ts.into(),
        input_tokens: 1,
        output_tokens: 2,
        cache_creation_tokens: 3,
        cache_read_tokens: 4,
        cost_usd: 0.5,
        task_id: None,
    }
}

/// A test-only home guard (never a production one): it hands out shares of the lock it holds, runs `at_assert` at every assertion and refuses the one
/// named by `refuse_at`. The boot's real guard is tested in the `loom` crate, against a real pin.
pub(crate) struct TestHome {
    pub lock: Mutex<Option<HomeLock>>,
    pub refuse_at: Option<&'static str>,
    pub at_assert: Box<dyn Fn() + Send + Sync>,
}

impl TestHome {
    pub(crate) fn new(lock: Option<HomeLock>, refuse_at: Option<&'static str>) -> Arc<Self> {
        Arc::new(Self { lock: Mutex::new(lock), refuse_at, at_assert: Box::new(|| {}) })
    }
}

impl HomeAssert for TestHome {
    fn claim(&self) -> Option<HomeClaim> {
        self.lock.lock().unwrap().clone().map(|lock| Box::new(lock) as HomeClaim)
    }

    fn assert(&self, stage: &'static str) -> Result<(), GuardRefused> {
        (self.at_assert)();
        match self.refuse_at == Some(stage) {
            true => Err(GuardRefused(format!("refused at {stage}").into())),
            false => Ok(()),
        }
    }

    fn assert_opened(&self, stage: &'static str, _opened: &loom_sqlite_handle::OpenedDb<'_>) -> Result<(), GuardRefused> {
        self.assert(stage)
    }
}
