//! The ported boot steps run in the order `BOOT_ORDER` lists, against a real store, and the readiness key is the last
//! thing written.

#![allow(clippy::disallowed_methods, reason = "a test inspects and removes its own temp home synchronously")]

use std::collections::BTreeMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use loom::boot::{self, FirstRun, Port, Prepared, Step, BOOT_ORDER};
use loom::env::{sibling_of, Env, EnvError};
use loom::fleet_signals::{close_store, end_sessions_then_close_store};
use loom::shutdown_marker::{self, Kind};
use loom::stopping::{BootProgress, Coordinator, MarkerWriter};
use loom::wiring::{self, Facts, Held, Live};
use loom_contract::config::merge_gate_state::MergeGateState;
use loom_contract::project::Project;
use loom_gateway::{FleetHub, HookIngress, NoSessions, Stop, WebDist};
use loom_store::HomeLock;

/// The hook route of a daemon with no session registry: these tests serve the gateway only.
fn quiet_hooks() -> HookIngress {
    HookIngress::new(std::sync::Arc::new(NoSessions), std::sync::Arc::new(NoSessions))
}

fn no_tokens() -> std::sync::Arc<dyn loom_mcp::TokenCheck> {
    std::sync::Arc::new(loom_mcp::StaticTokens::default())
}

/// A daemon with no session registry has no process to be reachable: every session is refused.
fn no_liveness() -> std::sync::Arc<dyn loom_mcp::SessionLiveness> {
    std::sync::Arc::new(|_: &str| false)
}

fn quiet_orchestration() -> loom_gateway::OrchestrationContext {
    loom_gateway::OrchestrationContext { pause: std::sync::Arc::new(loom_gateway::PauseLatch::new()), scheduler_enabled: false }
}

fn quiet_live() -> Live {
    Live {
        hooks: quiet_hooks(),
        fleet: FleetHub::new(),
        control: std::sync::Arc::new(loom_gateway::NoSessionControl),
        usage: std::sync::Arc::new(loom_gateway::NoUsageControl),
        recycler: std::sync::Arc::new(loom_mcp::NoRecycler),
        tokens: no_tokens(),
        liveness: no_liveness(),
        mcp_seen: std::sync::Arc::new(loom_mcp::NoMcpSeen),
        orchestration: quiet_orchestration(),
    }
}

async fn prepare(env: &Env) -> anyhow::Result<Prepared> {
    loom::boot::prepare(env, &BootProgress::default()).await
}

/// How long a re-claim of a released home may be refused before the test fails.
const RECLAIM_DEADLINE: Duration = Duration::from_secs(10);

fn is_home_locked(error: &anyhow::Error) -> bool {
    matches!(error.downcast_ref::<loom_store::StoreError>(), Some(loom_store::StoreError::HomeLocked(_)))
}

/// Runs `attempt` until it is not refused by the home claim, and returns its result with the number of attempts it took. Only
/// `StoreError::HomeLocked` is retried, and only until `deadline` passes; any other error is returned at once.
///
/// This binary's tests fork children (`git`, `mkfifo`, `cmd`) while other tests hold a home claimed. A flock belongs to the open file
/// description, so a child forked by a sibling test thread keeps a copy of it until its exec, and a claim this test released in-process
/// can be refused for that instant (`docs/cutover-notes.md`, "The home lock and the fork window"; card f9e197c0). A refused boot writes
/// nothing (decision 0fc40bfd), so repeating the claim is safe.
///
/// This hides nothing about the product: that `Store::close` frees the claim before it returns is pinned with no retry in
/// `close_releases_home.rs`. A test that needs an immediate re-claim with no concurrent forks belongs in that file, not behind this helper.
async fn reclaim<T, Fut: Future<Output = anyhow::Result<T>>>(
    deadline: Duration,
    mut attempt: impl FnMut() -> Fut,
) -> anyhow::Result<(T, usize)> {
    let end = tokio::time::Instant::now() + deadline;
    let mut attempts = 0;
    loop {
        attempts += 1;
        match attempt().await {
            Ok(done) => return Ok((done, attempts)),
            Err(error) if is_home_locked(&error) => {
                anyhow::ensure!(
                    tokio::time::Instant::now() < end,
                    "the home was still claimed after {attempts} attempts and {deadline:?}: {error:#}"
                );
                tokio::task::yield_now().await;
            }
            Err(error) => return Err(error),
        }
    }
}

/// A boot over a home an earlier boot in this test released.
async fn reboot(env: &Env) -> anyhow::Result<Prepared> {
    reboot_counting(env, &AtomicUsize::new(0)).await
}

/// `reboot`, with `started` counting the boots begun, so a test can tell when the first one has been refused.
async fn reboot_counting(env: &Env, started: &AtomicUsize) -> anyhow::Result<Prepared> {
    let (prepared, attempts) = reclaim(RECLAIM_DEADLINE, || {
        started.fetch_add(1, Ordering::SeqCst);
        prepare(env)
    })
    .await?;
    if attempts > 1 {
        eprintln!("reboot: the home was refused {} time(s) before it was free", attempts - 1);
    }
    Ok(prepared)
}

/// The claim on a home an earlier boot in this test released, held by the caller.
async fn reacquire(home: &TempHome, deadline: Duration) -> anyhow::Result<HomeLock> {
    HomeLock::acquire_once_released(&home.0, deadline).await.map_err(anyhow::Error::msg)
}

/// A home under the target dir plus the two sibling directories the boot creates beside it. Dropping it removes all
/// three, retrying while the store's thread is still letting go of its files, and fails the test if one cannot go. The second field is `true` for a home
/// whose store was left open on purpose (`leaving_the_store_open`): its removal is one best-effort try that never fails the test.
struct TempHome(PathBuf, bool);

impl TempHome {
    fn new(tag: &str) -> Self {
        Self::at(tag, false)
    }

    /// A home the test refuses a write of: the store keeps its handle open at the close by design, and Windows cannot delete a file a handle holds, so
    /// the files stay until the process ends (`cargo clean` removes them). @decision 070dec1a — a refused home's connection is never closed.
    fn leaving_the_store_open(tag: &str) -> Self {
        Self::at(tag, true)
    }

    fn at(tag: &str, leaving_the_store_open: bool) -> Self {
        let home = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("boot-{tag}-{}", std::process::id()));
        let this = Self(home, leaving_the_store_open);
        this.remove();
        this
    }

    fn dirs(&self) -> [PathBuf; 3] {
        [self.0.clone(), sibling_of(&self.0, "-worktrees"), sibling_of(&self.0, "-projects")]
    }

    fn remove(&self) {
        for dir in self.dirs() {
            let mut result = std::fs::remove_dir_all(&dir);
            if self.1 {
                continue;
            }
            for _ in 0..200 {
                if result.is_ok() || !dir.exists() {
                    result = Ok(());
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
                result = std::fs::remove_dir_all(&dir);
            }
            if let Err(e) = result {
                assert!(std::thread::panicking(), "could not remove {}: {e}", dir.display());
            }
        }
    }

    fn env(&self) -> Result<Env, EnvError> {
        self.env_with_dev(false)
    }

    fn env_with_dev(&self, dev: bool) -> Result<Env, EnvError> {
        self.env_with(dev, false, None)
    }

    /// `backup_ms` is `LOOM_BACKUP_INTERVAL_MS`, the ticker's test cadence.
    fn env_with(&self, dev: bool, suppress_first_run: bool, backup_ms: Option<&str>) -> Result<Env, EnvError> {
        let home = self.0.to_string_lossy().into_owned();
        Env::from_lookup(&|name| match name {
            "LOOM_HOME" => Some(home.clone()),
            "LOOM_PORT" => Some("0".to_owned()),
            "LOOM_DEV" if dev => Some("1".to_owned()),
            "LOOM_BACKUP_INTERVAL_MS" => backup_ms.map(str::to_owned),
            "LOOM_SUPPRESS_FIRST_RUN_LAUNCH" if suppress_first_run => Some("1".to_owned()),
            _ => None,
        })
    }

    /// `env` with the bundled skills read from `assets`.
    #[cfg(unix)]
    fn env_with_assets(&self, assets: &Path) -> Result<Env, EnvError> {
        let (home, assets) = (self.0.to_string_lossy().into_owned(), assets.to_string_lossy().into_owned());
        Env::from_lookup(&|name| match name {
            "LOOM_HOME" => Some(home.clone()),
            "LOOM_PORT" => Some("0".to_owned()),
            "LOOM_ASSET_SKILLS" => Some(assets.clone()),
            _ => None,
        })
    }

    /// The snapshot files the boot and the ticker have written under `backups/auto`.
    fn snapshots(&self) -> Vec<PathBuf> {
        let Ok(entries) = std::fs::read_dir(self.0.join("backups").join("auto")) else { return Vec::new() };
        let mut files: Vec<PathBuf> = entries.filter_map(Result::ok).map(|e| e.path()).collect();
        files.retain(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("loom-") && n.ends_with(".db")));
        files.sort();
        files
    }
}

impl Drop for TempHome {
    fn drop(&mut self) {
        self.remove();
    }
}

/// Stores the daemon-global override blob as the PATCH route would leave it.
async fn store_override(store: &loom_store::Store, json: &str) -> Result<(), loom_store::StoreError> {
    let json = json.to_owned();
    store
        .call(move |c| {
            c.execute(
                "INSERT INTO platform_config (id, override_json, updated_at) VALUES (1, ?1, '2026-01-01T00:00:00.000Z')
                 ON CONFLICT(id) DO UPDATE SET override_json = excluded.override_json",
                [json],
            )?;
            Ok(())
        })
        .await
}

fn ported_steps() -> Vec<Step> {
    BOOT_ORDER.iter().filter(|(_, port)| *port == Port::Ported).map(|(step, _)| *step).collect()
}

#[tokio::test]
async fn the_ported_steps_run_in_the_documented_order() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("order");
    let progress = BootProgress::default();
    assert!(!progress.home_locked());
    let prepared = loom::boot::prepare(&home.env()?, &progress).await?;
    assert!(progress.home_locked(), "a finished boot holds the home's lock");
    let mut expected = ported_steps();
    assert_eq!(expected.pop(), Some(Step::Serve), "serving is the last step and is what consumes the prepared boot");
    assert_eq!(prepared.trace, expected);
    assert!(home.0.join("loom.db").is_file());
    assert!(home.0.join("gateway-loopback.key").is_file());
    assert!(home.0.join("logs").is_dir());
    for sibling in &home.dirs()[1..] {
        assert!(sibling.is_dir(), "{} was not created", sibling.display());
    }
    let ignore = std::fs::read_to_string(home.0.join(".gitignore"))?;
    assert!(ignore.lines().any(|l| l == "*.key"), "{ignore:?}");
    Ok(())
}

#[tokio::test]
async fn a_second_boot_on_the_same_home_is_refused_and_writes_no_key() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("lock");
    let first = prepare(&home.env()?).await?;
    std::fs::remove_file(home.0.join("gateway-loopback.key"))?;
    let refused = BootProgress::default();
    assert!(loom::boot::prepare(&home.env()?, &refused).await.is_err());
    assert!(!refused.home_locked(), "a boot the lock refused must not count as holding the home");
    assert!(!home.0.join("gateway-loopback.key").exists(), "a refused boot must not signal readiness");
    drop(first);
    Ok(())
}

/// Every entry under `root` (itself included) with its size and modified time, directories too.
fn listing(root: &Path) -> std::io::Result<BTreeMap<PathBuf, (u64, std::time::SystemTime)>> {
    let mut found = BTreeMap::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(path) = pending.pop() {
        let meta = std::fs::symlink_metadata(&path)?;
        if meta.is_dir() {
            for entry in std::fs::read_dir(&path)? {
                pending.push(entry?.path());
            }
        }
        found.insert(path, (if meta.is_dir() { 0 } else { meta.len() }, meta.modified()?));
    }
    Ok(found)
}

/// The home as the live daemon left it: booted once, closed, with more snapshots than the default keep planted under it so that a boot
/// which got as far as its snapshot would rotate them.
async fn home_with_surplus_snapshots(home: &TempHome) -> Result<(Vec<PathBuf>, PathBuf), Box<dyn std::error::Error>> {
    prepare(&home.env()?).await?.store.close().await;
    let dir = home.0.join("backups").join("auto");
    std::fs::create_dir_all(&dir)?;
    let long_ago = std::time::SystemTime::now() - Duration::from_secs(3600);
    let planted: Vec<PathBuf> = (0..52).map(|i| dir.join(format!("loom-2099-01-01T00-00-{i:02}.000Z.db"))).collect();
    let partial = dir.join(".partial-2099-01-01T00-00-00.000Z.tmp");
    for file in planted.iter().chain([&partial]) {
        std::fs::File::create(file)?.set_modified(long_ago)?;
    }
    Ok((planted, partial))
}

/// @decision 0fc40bfd — a boot the home lock refuses writes nothing under the home: no snapshot, no rotation, no partial sweep, no skill seed,
/// no directory. The control: the same home, lock free, is changed by a boot, so the listing does see these writes.
#[tokio::test]
async fn a_boot_refused_by_the_home_lock_writes_nothing_under_the_home() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("refused-writes-nothing");
    let (planted, partial) = home_with_surplus_snapshots(&home).await?;
    let skills = home.0.join("skills");
    std::fs::remove_dir_all(&skills)?;
    let before = listing(&home.0)?;

    let held = reacquire(&home, RECLAIM_DEADLINE).await?;
    let refused = BootProgress::default();
    let Err(refusal) = loom::boot::prepare(&home.env()?, &refused).await else { panic!("a held home was booted") };
    assert!(matches!(refusal.downcast_ref::<loom_store::StoreError>(), Some(loom_store::StoreError::HomeLocked(_))), "{refusal:#}");
    assert!(!refused.home_locked());
    assert_eq!(listing(&home.0)?, before, "a refused boot changed the home");
    assert!(!skills.exists(), "a refused boot seeded the skills");
    assert!(planted.iter().all(|f| f.exists()), "a refused boot rotated the snapshots");
    assert!(partial.exists(), "a refused boot swept an old partial");
    drop(held);

    let booted = reboot(&home.env()?).await?;
    assert_ne!(listing(&home.0)?, before, "the listing did not see a real boot's writes");
    assert!(skills.is_dir());
    assert_eq!(home.snapshots().len(), 48, "the control boot did not snapshot and rotate to the default keep");
    assert!(!planted.iter().all(|f| f.exists()));
    assert!(!partial.exists(), "the control boot did not sweep the old partial");
    booted.store.close().await;
    Ok(())
}

/// A home that does not exist yet and is claimed by another daemon: the lock file is all there is, and the refused boot adds nothing, not even
/// the directories `EnsureDirs` makes or the ones beside the home.
#[tokio::test]
async fn a_boot_refused_on_a_fresh_home_creates_no_directory() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("refused-fresh");
    let held = HomeLock::acquire(&home.0).await?;
    let before = listing(&home.0)?;
    assert_eq!(before.len(), 2, "the claim made more than the home and its lock file: {before:?}");
    assert!(prepare(&home.env()?).await.is_err());
    assert_eq!(listing(&home.0)?, before);
    for sibling in &home.dirs()[1..] {
        assert!(!sibling.exists(), "{} was created by a refused boot", sibling.display());
    }
    drop(held);
    Ok(())
}

/// The lock is a value `prepare` owns: a boot dropped while it is still writing, after the claim, frees the home.
#[tokio::test]
async fn a_boot_dropped_after_the_claim_frees_the_home() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("dropped-after-claim");
    let env = home.env()?;
    let progress = BootProgress::default();
    let mut boot = Box::pin(loom::boot::prepare(&env, &progress));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while !progress.home_locked() {
        assert!(tokio::time::Instant::now() < deadline, "the boot never claimed the home");
        let finished = std::future::poll_fn(|cx| std::task::Poll::Ready(boot.as_mut().poll(cx).is_ready())).await;
        assert!(!finished, "the boot finished before it was dropped");
        tokio::task::yield_now().await;
    }
    assert!(matches!(HomeLock::acquire(&home.0).await, Err(loom_store::StoreError::HomeLocked(_))), "the claimed home was not held");
    drop(boot);
    wait_until_free(&home).await?;
    Ok(())
}

/// Waits for the claim to go: the jobs a dropped boot left running return and drop their shares, then nothing holds the home.
async fn wait_until_free(home: &TempHome) -> anyhow::Result<()> {
    reacquire(home, Duration::from_secs(60)).await.map(drop)
}

/// A boot that fails after the claim and before the store opens frees the home (the `.gitignore` is a directory, so `EnsureDirs` fails).
#[tokio::test]
async fn a_boot_that_fails_after_the_claim_frees_the_home() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("failed-after-claim");
    std::fs::create_dir_all(home.0.join(".gitignore"))?;
    let progress = BootProgress::default();
    assert!(loom::boot::prepare(&home.env()?, &progress).await.is_err());
    assert!(progress.home_locked(), "the boot failed before the claim, so this proves nothing about release");
    // Sibling tests fork children here; a child holds the lock's description until its exec (docs/cutover-notes.md, the home lock and the fork window).
    wait_until_free(&home).await?;
    Ok(())
}

fn refusal() -> anyhow::Error {
    anyhow::Error::from(loom_store::StoreError::HomeLocked(PathBuf::from("daemon.lock"))).context("claiming the home")
}

#[tokio::test]
async fn a_refusal_by_the_home_is_retried_and_counted() -> anyhow::Result<()> {
    let calls = AtomicUsize::new(0);
    let (value, attempts) = reclaim(RECLAIM_DEADLINE, || {
        let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
        async move {
            if n < 3 {
                Err(refusal())
            } else {
                Ok(n)
            }
        }
    })
    .await?;
    assert_eq!((value, attempts), (3, 3));
    Ok(())
}

#[tokio::test]
async fn any_other_error_is_returned_at_once_and_a_refusal_that_never_ends_fails_at_the_deadline() {
    let calls = AtomicUsize::new(0);
    let other = reclaim::<(), _>(RECLAIM_DEADLINE, || {
        calls.fetch_add(1, Ordering::SeqCst);
        async { Err(anyhow::anyhow!("disk gone")) }
    })
    .await;
    assert!(other.is_err_and(|e| format!("{e:#}").contains("disk gone")), "another error was not returned as it was");
    assert_eq!(calls.load(Ordering::SeqCst), 1, "another error was retried");

    let never = reclaim::<(), _>(Duration::from_millis(50), || async { Err(refusal()) }).await;
    let message = never.err().map(|e| format!("{e:#}")).unwrap_or_default();
    assert!(message.contains("was still claimed after") && message.contains("50ms"), "{message:?}");
}

/// A child holding a copy of the claim's open file description keeps the home claimed after its owner dropped it, as a sibling's fork does
/// between its fork and its exec. A bare boot is refused; `reboot` waits for the child to go and then boots. The child is released only once
/// `reboot` has been refused, so the wait is what this proves, not a lucky order. The window itself cannot be built without `pre_exec`,
/// which is `unsafe` (the workspace denies it): a child that inherits the description as its stdout is the same holder.
#[cfg(unix)]
#[tokio::test]
async fn a_reboot_waits_out_a_child_that_holds_the_claim_and_a_bare_boot_is_refused() -> Result<(), Box<dyn std::error::Error>> {
    use std::process::{Command, Stdio};

    let home = TempHome::new("child-holds");
    std::fs::create_dir_all(&home.0)?;
    let lock = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(home.0.join("daemon.lock"))?;
    assert!(lock.try_lock().is_ok());
    let mut child = Command::new("cat").stdin(Stdio::piped()).stdout(lock.try_clone()?).spawn()?;
    drop(lock);
    let env = home.env()?;

    let Err(bare) = prepare(&env).await else { panic!("a home a child holds was booted") };
    assert!(is_home_locked(&bare), "{bare:#}");

    let (started, finished) = (AtomicUsize::new(0), std::sync::atomic::AtomicBool::new(false));
    let boot = async {
        let booted = reboot_counting(&env, &started).await;
        finished.store(true, Ordering::SeqCst);
        booted
    };
    let release = async {
        while started.load(Ordering::SeqCst) < 2 && !finished.load(Ordering::SeqCst) {
            tokio::task::yield_now().await;
        }
        drop(child.stdin.take());
        tokio::task::spawn_blocking(move || child.wait()).await
    };
    let (booted, exit) = tokio::join!(boot, release);
    assert!(exit??.success(), "the child did not exit cleanly");
    let booted = booted?;
    assert!(started.load(Ordering::SeqCst) >= 2, "the first boot was not refused");
    booted.store.close().await;
    Ok(())
}

#[test]
fn the_home_is_claimed_before_any_other_boot_write() {
    let at = |step| BOOT_ORDER.iter().position(|(s, _)| *s == step);
    assert!(at(Step::ClaimHome) < at(Step::EnsureDirs));
    assert!(at(Step::InstallShutdownHandlers) < at(Step::ClaimHome));
}

/// TS `index.ts` 121 (stdio guard) comes before the lock (125); 133 (crash handlers, which rotate `crash.log`) and 138 (the watchdog record) after it.
#[test]
fn the_stdio_guard_precedes_the_claim_and_the_crash_handlers_follow_it() {
    let at = |step| BOOT_ORDER.iter().position(|(s, _)| *s == step);
    assert!(at(Step::InstallStdioGuard) < at(Step::ClaimHome));
    assert!(at(Step::ClaimHome) < at(Step::InstallCrashHandlers));
    assert!(at(Step::InstallCrashHandlers) < at(Step::EnsureDirs));
}

/// TS `index.ts` 494: the stale-session reconcile follows the config (444) and precedes the session service (886), the shutdown marker (898) and
/// the listener (1326). @decision 08c81809 — card 717db802 inserts its early recycle reconciles directly before this step, never after it.
#[test]
fn the_stale_session_reconcile_runs_after_the_config_and_before_the_marker_and_the_bind() {
    let at = |step| BOOT_ORDER.iter().position(|(s, _)| *s == step);
    assert!(at(Step::ResolveConfig) < at(Step::ReconcileSessions));
    assert!(at(Step::ReconcileSessions) < at(Step::CreateSessionService));
    assert!(at(Step::ReconcileSessions) < at(Step::ReadShutdownMarker));
    assert!(at(Step::ReconcileSessions) < at(Step::BindListener));
    assert_eq!(BOOT_ORDER.iter().find(|(s, _)| *s == Step::ReconcileSessions).map(|(_, port)| *port), Some(Port::Ported));
}

const PLANT_LIVE: &str =
    "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z');
    INSERT INTO agents (id, project_id, name) VALUES ('a', 'p', 'a');
    INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, busy, created_at, last_activity)
    VALUES ('s-live', 'p', 'a', '/w', 'live', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
           ('s-start', 'p', 'a', '/w', 'starting', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
           ('s-done', 'p', 'a', '/w', 'exited', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');";

/// Card 0a9c4778: a boot over a home whose previous run left sessions live marks them exited and returns them as they were; a second boot finds none.
#[tokio::test]
async fn a_boot_marks_the_sessions_the_last_run_left_live_exited_and_returns_them() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("reconcile");
    let first = prepare(&home.env()?).await?;
    assert!(first.recovered.is_empty(), "a fresh home has nothing to recover");
    first.store.call(|conn| Ok(conn.execute_batch(PLANT_LIVE)?)).await?;
    first.store.close().await;
    drop(first.listener);
    let second = reboot(&home.env()?).await?;
    let mut recovered: Vec<_> = second.recovered.iter().map(|s| (s.id.as_str(), s.process_state.as_str(), s.busy)).collect();
    recovered.sort_unstable();
    assert_eq!(
        recovered,
        [("s-live", "live", true), ("s-start", "starting", false)],
        "the rows as the last run left them, the exited one omitted"
    );
    for id in ["s-live", "s-start", "s-done"] {
        let row = second.store.session_get(id.to_owned()).await?.ok_or("the row")?;
        assert_eq!((row.process_state.as_str(), row.busy), ("exited", false), "{id}");
    }
    second.store.close().await;
    drop(second.listener);
    let third = reboot(&home.env()?).await?;
    assert!(third.recovered.is_empty(), "nothing is left live to recover twice");
    third.store.close().await;
    Ok(())
}

/// Card 717db802: the crash-orphan derivation and the early recycle reconciles, through the real `prepare` over a home the "last run" left behind.
mod recovery {
    use loom::boot::{Prepared, Step, BOOT_ORDER};
    use loom::recover::{CrashOrphanedWorker, Moved, Pair, ReportedState, Stranded};
    use loom_store::Store;

    use super::{prepare, reboot, Port, TempHome};

    type Res<T = ()> = Result<T, Box<dyn std::error::Error>>;
    const TS: &str = "2026-01-01T00:00:00.000Z";
    const BASE: &str =
        "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z');
        INSERT INTO agents (id, project_id, name) VALUES ('a', 'p', 'a');
        INSERT INTO tasks (id, project_id, title, column_key, position, created_at, updated_at) VALUES
          ('t-open', 'p', 'open', 'in_progress', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
          ('t-done', 'p', 'done', 'done', 2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');";
    /// Makes both one-time backfills run again at the next boot.
    const UNSET_BACKFILLS: &str = "DELETE FROM app_meta WHERE key IN ('archived_at_backfill_done', 'task_held_title_backfill_done');";

    /// A live session row; `set` overrides or adds columns. The default cwd does not exist.
    fn session(id: &str, set: &[(&str, &str)]) -> String {
        let mut cols = vec![
            ("id", id),
            ("project_id", "p"),
            ("agent_id", "a"),
            ("cwd", "/gone"),
            ("process_state", "live"),
            ("created_at", TS),
            ("last_activity", TS),
        ];
        cols.retain(|(name, _)| !set.iter().any(|(s, _)| s == name));
        cols.extend_from_slice(set);
        let names: Vec<&str> = cols.iter().map(|(n, _)| *n).collect();
        let values: Vec<String> = cols.iter().map(|(_, v)| format!("'{v}'")).collect();
        format!("INSERT INTO sessions ({}) VALUES ({});", names.join(", "), values.join(", "))
    }

    /// An event with an explicit `seq`; `ts` rises with it.
    fn event(n: u32, kind: &str, manager: &str, worker: &str, detail: &str) -> String {
        format!(
            "INSERT INTO orchestration_events (id, ts, manager_session_id, worker_session_id, kind, detail_json, seq)
             VALUES ('e{n}', '2026-01-01T00:00:{n:02}.000Z', '{manager}', '{worker}', '{kind}', '{detail}', {n});"
        )
    }

    /// The engine's transcript for `engine_id`, where this home's boot looks for one (no `CLAUDE_CONFIG_DIR`, so under the home itself).
    fn transcript(home: &TempHome, engine_id: &str) -> Res {
        let dir = home.0.join(".claude").join("projects").join("proj");
        std::fs::create_dir_all(&dir)?;
        std::fs::write(dir.join(format!("{engine_id}.jsonl")), "{}")?;
        Ok(())
    }

    /// A first boot, `sql` run against its store, then the boot over that home: the second boot's result.
    async fn after_plant(home: &TempHome, sql: &str) -> Res<Prepared> {
        let first = prepare(&home.env()?).await?;
        let sql = format!("PRAGMA foreign_keys = OFF; {BASE} {sql}");
        first.store.call(move |conn| Ok(conn.execute_batch(&sql)?)).await?;
        first.store.close().await;
        drop(first.listener);
        Ok(reboot(&home.env()?).await?)
    }

    fn cwd(home: &TempHome) -> String {
        home.0.to_string_lossy().into_owned()
    }

    async fn column(store: &Store, table: &str, id: &str, column: &str) -> Res<Option<String>> {
        let sql = format!("SELECT CAST({column} AS TEXT) FROM {table} WHERE id = ?");
        let id = id.to_owned();
        Ok(store.call(move |conn| Ok(conn.query_row(&sql, [id], |r| r.get::<_, Option<String>>(0))?)).await?)
    }

    fn moved(predecessor: &str, fresh: &str, workers: usize) -> Moved {
        Moved { predecessor_id: predecessor.to_owned(), fresh_id: fresh.to_owned(), reparented_workers: workers }
    }

    fn pair(predecessor: &str, fresh: &str) -> Pair {
        Pair { predecessor_id: predecessor.to_owned(), fresh_id: fresh.to_owned() }
    }

    fn stranded(predecessor: &str, fresh: &str, ready_but_unlinked: bool) -> Stranded {
        Stranded {
            predecessor_id: predecessor.to_owned(),
            fresh_id: fresh.to_owned(),
            successor_reached_ready_but_unlinked: ready_but_unlinked,
        }
    }

    #[test]
    fn the_backfills_come_first_the_early_reconciles_next_then_the_stale_reconcile_the_derivation_and_the_archive() {
        let at = |step| BOOT_ORDER.iter().position(|(s, _)| *s == step);
        let order = [
            Step::ResolveConfig,
            Step::BackfillSessions,
            Step::ReconcileRecycleEarly,
            Step::ReconcileSessions,
            Step::DeriveCrashOrphans,
            Step::ArchiveRecovered,
            Step::CreatePtyHost,
        ];
        for pair in order.windows(2) {
            assert!(at(pair[0]) < at(pair[1]), "{:?} must precede {:?}", pair[0], pair[1]);
        }
        for step in &order[1..6] {
            assert_eq!(BOOT_ORDER.iter().find(|(s, _)| s == step).map(|(_, port)| *port), Some(Port::Ported), "{step:?}");
        }
    }

    /// Decision 08c81809: the derivation reads the rows `session_recover_stale` returns, so a reparent made after that call is invisible to it. The
    /// worker below is still parented to the dead successor in the rows the stale reconcile returns unless the early reconcile ran first.
    #[tokio::test]
    async fn the_early_settle_reconcile_runs_before_the_stale_reconcile_so_the_derivation_sees_the_corrected_lineage() -> Res {
        let home = TempHome::new("settle-order");
        transcript(&home, "eng-p")?;
        let dir = cwd(&home);
        let sql = [
            session("P", &[("role", "manager"), ("process_state", "exited"), ("engine_session_id", "eng-p"), ("cwd", &dir)]),
            session("F", &[("role", "manager"), ("engine_session_id", "eng-f"), ("recycled_from", "P")]),
            session("W", &[("role", "worker"), ("parent_session_id", "F"), ("task_id", "t-open"), ("engine_session_id", "eng-w")]),
            "UPDATE sessions SET recycle_settle_pending_for = 'F' WHERE id = 'P';".to_owned(),
        ]
        .concat();
        let second = after_plant(&home, &sql).await?;
        assert_eq!(second.recycle_settle_early.recovered, [moved("P", "F", 1)]);
        assert_eq!(
            second.crash_orphaned_workers,
            [CrashOrphanedWorker {
                worker_session_id: "W".into(),
                manager_session_id: "P".into(),
                reported_state: None,
                awaiting_review: false
            }],
            "the worker is attributed to the predecessor, not the dead successor"
        );
        assert_eq!(
            second.crash_orphaned_managers,
            ["F"],
            "the dead successor is a solo candidate; the executor skips it as retired (card 579bb935)"
        );
        assert_eq!(column(&second.store, "sessions", "W", "parent_session_id").await?.as_deref(), Some("P"));
        assert_eq!(column(&second.store, "sessions", "F", "recycled_from").await?, None, "the link is cut");
        assert_eq!(
            column(&second.store, "sessions", "P", "recycle_settle_pending_for").await?.as_deref(),
            Some("F"),
            "the marker stays set until the late phase (card e004f55a) finishes the lineage"
        );
        second.store.close().await;
        Ok(())
    }

    /// Card 579bb935: what the crash recovery re-reads before each worker attempt, over a real store.
    #[tokio::test]
    async fn the_recheck_reads_the_task_the_manager_and_the_stop_fresh() -> Res {
        use loom::recover::RecoveryStore;
        let home = TempHome::new("recheck");
        let dir = cwd(&home);
        let worker = |id: &str, task: &str| {
            session(id, &[("role", "worker"), ("parent_session_id", "M"), ("process_state", "exited"), ("task_id", task), ("cwd", &dir)])
        };
        let sql = [
            session("M", &[("role", "manager"), ("process_state", "exited"), ("cwd", &dir)]),
            worker("W1", "t-open"),
            worker("W2", "t-done"),
            worker("W3", "t-open"),
            worker("W4", "t-merged"),
            worker("W5", "t-open"),
            worker("W6", "t-open"),
            session(
                "S6",
                &[("role", "worker"), ("parent_session_id", "M"), ("process_state", "exited"), ("recycled_from", "W6"), ("cwd", &dir)],
            ),
            event(2, "worker_parked", "M", "W5", "{}"),
            "INSERT INTO tasks (id, project_id, title, column_key, position, created_at, updated_at, merged_sha) VALUES
              ('t-merged', 'p', 'merged', 'in_progress', 3, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'abc');"
                .to_owned(),
            event(1, "worker_retired", "M", "W3", "{}"),
        ]
        .concat();
        let prepared = after_plant(&home, &sql).await?;
        let store = &prepared.store;
        let manager_gone = store.worker_bar("W1", "M").await.unwrap_or_default();
        assert!(manager_gone.contains("manager"), "an exited manager bars its workers: {manager_gone:?}");
        store.call(|conn| Ok(conn.execute_batch("UPDATE sessions SET process_state = 'live' WHERE id = 'M';")?)).await?;
        assert_eq!(store.worker_bar("W1", "M").await, None, "a live manager and an open task bar nothing");
        let reason = |id: &'static str| async move { store.worker_bar(id, "M").await.unwrap_or_default() };
        assert!(reason("W2").await.contains("task"), "a task in the done lane");
        assert_eq!(
            store.worker_bar("W4", "M").await,
            None,
            "merged_sha is sticky: a merged task outside the done lane is resumed (TS decides by the column)"
        );
        assert!(reason("W3").await.contains("stopped"), "a worker retired by a human stop");
        assert!(reason("W5").await.contains("parked"), "a worker parked since the crash");
        assert!(reason("W6").await.contains("recycled"), "a worker with a recycle successor");
        prepared.store.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn each_pending_settle_lands_in_its_own_bucket_and_a_row_that_fails_aborts_nothing() -> Res {
        let home = TempHome::new("settle-buckets");
        for engine in ["eng-pd", "eng-pr", "eng-pb", "eng-pu"] {
            transcript(&home, engine)?;
        }
        let dir = cwd(&home);
        let live = |id: &str, engine: &str| {
            session(id, &[("role", "manager"), ("process_state", "exited"), ("engine_session_id", engine), ("cwd", &dir)])
        };
        let sql = [
            // deferred: the successor reached ready and is still linked
            live("PD", "eng-pd"),
            session("FD", &[("role", "manager"), ("recycled_from", "PD"), ("reached_ready_at", TS)]),
            // recovered: never ready, predecessor resumable
            live("PR", "eng-pr"),
            session("FR", &[("role", "manager"), ("recycled_from", "PR")]),
            // stranded: the predecessor's working directory is gone
            session("PS", &[("role", "manager"), ("process_state", "exited"), ("engine_session_id", "eng-pb")]),
            session("FS", &[("role", "manager"), ("recycled_from", "PS")]),
            // stranded, and the successor reached ready but a prior boot unlinked it
            session("PU", &[("role", "manager"), ("process_state", "exited"), ("engine_session_id", "eng-pu")]),
            session("FU", &[("role", "manager"), ("reached_ready_at", TS)]),
            // stranded: a codex row is never resumable here, and neither is one whose engine transcript is gone
            session(
                "PX",
                &[("role", "manager"), ("process_state", "exited"), ("engine_session_id", "eng-pb"), ("cwd", &dir), ("harness", "codex")],
            ),
            session("FX", &[("role", "manager"), ("recycled_from", "PX")]),
            live("PT", "eng-no-transcript"),
            session("FT", &[("role", "manager"), ("recycled_from", "PT")]),
            // a lineage whose write fails
            live("PB", "eng-pb"),
            session("FB", &[("role", "manager"), ("recycled_from", "PB")]),
            "CREATE TRIGGER boom BEFORE UPDATE OF recycled_from ON sessions WHEN OLD.id = 'FB' BEGIN SELECT RAISE(ABORT, 'forced'); END;
             UPDATE sessions SET recycle_settle_pending_for = 'FD' WHERE id = 'PD';
             UPDATE sessions SET recycle_settle_pending_for = 'FR' WHERE id = 'PR';
             UPDATE sessions SET recycle_settle_pending_for = 'FS' WHERE id = 'PS';
             UPDATE sessions SET recycle_settle_pending_for = 'FU' WHERE id = 'PU';
             UPDATE sessions SET recycle_settle_pending_for = 'FX' WHERE id = 'PX';
             UPDATE sessions SET recycle_settle_pending_for = 'FT' WHERE id = 'PT';
             UPDATE sessions SET recycle_settle_pending_for = 'FB' WHERE id = 'PB';"
                .to_owned(),
        ]
        .concat();
        let second = after_plant(&home, &sql).await?;
        let early = &second.recycle_settle_early;
        assert_eq!(early.deferred, [pair("PD", "FD")]);
        assert_eq!(early.recovered, [moved("PR", "FR", 0)], "the failing lineage is in no bucket");
        let mut strands = early.stranded.clone();
        strands.sort_by(|a, b| a.predecessor_id.cmp(&b.predecessor_id));
        assert_eq!(
            strands,
            [stranded("PS", "FS", false), stranded("PT", "FT", false), stranded("PU", "FU", true), stranded("PX", "FX", false)],
            "a missing working directory, a missing transcript, an unlinked ready successor and a codex row"
        );
        assert_eq!(
            column(&second.store, "sessions", "FD", "recycled_from").await?.as_deref(),
            Some("PD"),
            "a deferred lineage is untouched"
        );
        assert_eq!(
            column(&second.store, "sessions", "FS", "recycled_from").await?.as_deref(),
            Some("PS"),
            "a stranded one too (never resurrect)"
        );
        assert_eq!(column(&second.store, "sessions", "FR", "recycled_from").await?, None);
        assert_eq!(column(&second.store, "sessions", "FB", "recycled_from").await?.as_deref(), Some("PB"));
        for marker in ["PD", "PR", "PS", "PU", "PX", "PT", "PB"] {
            assert!(
                column(&second.store, "sessions", marker, "recycle_settle_pending_for").await?.is_some(),
                "{marker}: the marker stays set"
            );
        }
        second.store.close().await;
        Ok(())
    }

    /// The halted lineages, by the events pass: a resumable predecessor beside a dead successor, both dead, a resumable successor with an open alert,
    /// and a lineage whose halt is not the current one.
    #[tokio::test]
    async fn the_halted_event_pass_sorts_each_lineage_and_leaves_an_ordinary_recycle_alone() -> Res {
        let home = TempHome::new("halted-events");
        for engine in ["eng-a", "eng-c", "eng-cf", "eng-d", "eng-e", "eng-ef", "eng-f", "eng-ff", "eng-g", "eng-gf"] {
            transcript(&home, engine)?;
        }
        let dir = cwd(&home);
        let ok = |id: &str, engine: &str| {
            session(id, &[("role", "manager"), ("process_state", "exited"), ("engine_session_id", engine), ("cwd", &dir)])
        };
        let rfresh = |id: &str, from: &str, engine: &str| {
            session(id, &[("role", "manager"), ("recycled_from", from), ("gen", "2"), ("engine_session_id", engine), ("cwd", &dir)])
        };
        let sql = [
            // A: resumable predecessor, dead successor with a child worker -> recovered
            ok("PA", "eng-a"),
            session("FA", &[("role", "manager"), ("recycled_from", "PA"), ("gen", "2")]),
            session("WA", &[("role", "worker"), ("parent_session_id", "FA"), ("process_state", "exited")]),
            event(1, "recycle_ownership_transfer_failed", "FA", "PA", "{\"gen\":2}"),
            // B: both dead -> consolidated
            session("PB", &[("role", "manager"), ("process_state", "exited")]),
            session("FB", &[("role", "manager"), ("recycled_from", "PB"), ("gen", "2")]),
            event(2, "recycle_ownership_transfer_failed", "FB", "PB", "{\"gen\":2}"),
            // C: resumable successor with an open unresolved alert -> pending resolution, untouched
            ok("PC", "eng-c"),
            session("FC", &[("role", "manager"), ("recycled_from", "PC"), ("gen", "2"), ("engine_session_id", "eng-cf"), ("cwd", &dir)]),
            event(3, "recycle_ownership_transfer_failed", "FC", "PC", "{\"gen\":2}"),
            event(4, "recycle_fleet_unresolved", "PC", "PC", "{\"deadSuccessorId\":\"FC\"}"),
            // D: the halt names another generation: an ordinary recycle, untouched
            ok("PD", "eng-d"),
            session("FD", &[("role", "manager"), ("recycled_from", "PD"), ("gen", "3")]),
            event(5, "recycle_ownership_transfer_failed", "FD", "PD", "{\"gen\":2}"),
            // E, F, G: a resumable successor whose alert is missing, names another successor, or is followed by a newer resolved event
            ok("PE", "eng-e"),
            rfresh("FE", "PE", "eng-ef"),
            event(6, "recycle_ownership_transfer_failed", "FE", "PE", "{\"gen\":2}"),
            ok("PF", "eng-f"),
            rfresh("FF", "PF", "eng-ff"),
            event(7, "recycle_ownership_transfer_failed", "FF", "PF", "{\"gen\":2}"),
            event(8, "recycle_fleet_unresolved", "PF", "PF", "{\"deadSuccessorId\":\"another-successor\"}"),
            ok("PG", "eng-g"),
            rfresh("FG", "PG", "eng-gf"),
            event(9, "recycle_ownership_transfer_failed", "FG", "PG", "{\"gen\":2}"),
            event(10, "recycle_fleet_unresolved", "PG", "PG", "{\"deadSuccessorId\":\"FG\"}"),
            event(11, "recycle_fleet_resolved", "PG", "PG", "{}"),
        ]
        .concat();
        let second = after_plant(&home, &sql).await?;
        let early = &second.halted_recycle_early;
        assert_eq!(early.recovered, [moved("PA", "FA", 1)]);
        assert_eq!(early.consolidated, [moved("PB", "FB", 0)]);
        assert_eq!(early.pending_resolution, [pair("PC", "FC")]);
        assert_eq!(column(&second.store, "sessions", "WA", "parent_session_id").await?.as_deref(), Some("PA"));
        assert_eq!(column(&second.store, "sessions", "FA", "recycled_from").await?, None);
        assert_eq!(
            column(&second.store, "sessions", "PA", "halted_recycle_pending_for").await?.as_deref(),
            Some("FA"),
            "marked for the late phase"
        );
        assert_eq!(
            column(&second.store, "sessions", "FC", "recycled_from").await?.as_deref(),
            Some("PC"),
            "a resumable successor is left linked"
        );
        assert_eq!(column(&second.store, "sessions", "FD", "recycled_from").await?.as_deref(), Some("PD"));
        assert_eq!(column(&second.store, "sessions", "PD", "halted_recycle_pending_for").await?, None);
        second.store.close().await;
        Ok(())
    }

    /// A marker a prior boot left (its link already cut) is handled by the marker pass; a stale one is cleared without acting.
    #[tokio::test]
    async fn a_halted_marker_left_by_a_prior_boot_is_continued_and_a_stale_one_is_cleared() -> Res {
        let home = TempHome::new("halted-markers");
        transcript(&home, "eng-m")?;
        let dir = cwd(&home);
        let sql = [
            // M: continuation: link already cut, nothing left to move
            session("PM", &[("role", "manager"), ("process_state", "exited"), ("engine_session_id", "eng-m"), ("cwd", &dir)]),
            session("FM", &[("role", "manager"), ("process_state", "exited")]),
            // S: stale: the predecessor has a current successor
            session("PS", &[("role", "manager"), ("process_state", "exited")]),
            session("FS", &[("role", "manager"), ("process_state", "exited")]),
            session("NS", &[("role", "manager"), ("process_state", "exited"), ("recycled_from", "PS")]),
            // A: stale by its successor, and that SAME predecessor also has a current halted successor: the event pass must still act on it
            session("PA", &[("role", "manager"), ("process_state", "exited"), ("engine_session_id", "eng-m"), ("cwd", &dir)]),
            session("FOLD", &[("role", "manager"), ("process_state", "exited")]),
            session("FA", &[("role", "manager"), ("process_state", "exited"), ("recycled_from", "PA"), ("gen", "2")]),
            event(1, "recycle_ownership_transfer_failed", "FA", "PA", "{\"gen\":2}"),
            // C: stale by its latest halt, which names another successor, while the predecessor has no current successor
            session("PC", &[("role", "manager"), ("process_state", "exited"), ("engine_session_id", "eng-m"), ("cwd", &dir)]),
            session("FC", &[("role", "manager"), ("process_state", "exited")]),
            event(2, "recycle_ownership_transfer_failed", "FOTHER", "PC", "{\"gen\":2}"),
            "UPDATE sessions SET halted_recycle_pending_for = 'FM' WHERE id = 'PM';
             UPDATE sessions SET halted_recycle_pending_for = 'FS' WHERE id = 'PS';
             UPDATE sessions SET halted_recycle_pending_for = 'FOLD' WHERE id = 'PA';
             UPDATE sessions SET halted_recycle_pending_for = 'FC' WHERE id = 'PC';"
                .to_owned(),
        ]
        .concat();
        let second = after_plant(&home, &sql).await?;
        let early = &second.halted_recycle_early;
        assert_eq!(early.recovered, [moved("PM", "FM", 0), moved("PA", "FA", 0)], "C is cleared, never continued");
        assert!(early.consolidated.is_empty() && early.pending_resolution.is_empty());
        assert_eq!(
            column(&second.store, "sessions", "PA", "halted_recycle_pending_for").await?.as_deref(),
            Some("FA"),
            "the stale marker was cleared and the event pass stamped the real lineage"
        );
        assert_eq!(
            column(&second.store, "sessions", "PC", "halted_recycle_pending_for").await?,
            None,
            "a marker overtaken by a newer halt is cleared"
        );
        assert_eq!(
            column(&second.store, "sessions", "PM", "halted_recycle_pending_for").await?.as_deref(),
            Some("FM"),
            "kept for the late phase"
        );
        assert_eq!(column(&second.store, "sessions", "PS", "halted_recycle_pending_for").await?, None, "a stale marker is cleared");
        second.store.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn the_derivation_keeps_exactly_the_workers_and_managers_a_crash_recovery_may_resume() -> Res {
        let home = TempHome::new("derive");
        transcript(&home, "eng-ok")?;
        transcript(&home, "eng-healed")?;
        let w = |id: &str, set: &[(&str, &str)]| {
            let mut cols = vec![("role", "worker"), ("parent_session_id", "M"), ("task_id", "t-open"), ("engine_session_id", "eng-ok")];
            cols.retain(|(name, _)| !set.iter().any(|(s, _)| s == name));
            cols.extend_from_slice(set);
            session(id, &cols)
        };
        let sql = [
            session("M", &[("role", "manager"), ("engine_session_id", "eng-m")]),
            w("ok", &[]),
            w("blocked", &[]),
            w("parked", &[]),
            session("no-engine", &[("role", "worker"), ("parent_session_id", "M"), ("task_id", "t-open")]),
            w("dead-gone", &[("resumability", "dead"), ("engine_session_id", "eng-missing")]),
            w("dead-healed", &[("resumability", "dead"), ("engine_session_id", "eng-healed")]),
            w("pre-archived", &[("archived_at", TS)]),
            session("taskless", &[("role", "worker"), ("parent_session_id", "M"), ("engine_session_id", "eng-ok")]),
            w("superseded", &[]),
            session(
                "successor",
                &[("role", "worker"), ("parent_session_id", "M"), ("recycled_from", "superseded"), ("process_state", "exited")],
            ),
            session("worker-parent", &[("role", "worker"), ("process_state", "exited")]),
            w("under-worker", &[("parent_session_id", "worker-parent")]),
            w("landed", &[("task_id", "t-done")]),
            session("run-1", &[("role", "run"), ("parent_session_id", "M")]),
            // managers: solo candidates
            session("solo", &[("role", "manager"), ("engine_session_id", "eng-solo")]),
            session("solo-platform", &[("role", "platform"), ("engine_session_id", "eng-plat")]),
            session("no-eng-mgr", &[("role", "manager")]),
            session("old-mgr", &[("role", "manager"), ("engine_session_id", "eng-old"), ("archived_at", TS)]),
            session("recycled-mgr", &[("role", "manager"), ("engine_session_id", "eng-rec")]),
            session("recycled-successor", &[("role", "manager"), ("recycled_from", "recycled-mgr"), ("process_state", "exited")]),
            // reports: ok reported done and is awaiting; blocked reported blocked; the parked worker is parked
            event(1, "worker_report", "M", "ok", "{\"status\":\"done\"}"),
            event(2, "worker_report", "M", "blocked", "{\"status\":\"blocked\"}"),
            event(3, "worker_parked", "M", "parked", "{}"),
            UNSET_BACKFILLS.to_owned(),
        ]
        .concat();
        let second = after_plant(&home, &sql).await?;
        let mut workers: Vec<_> = second
            .crash_orphaned_workers
            .iter()
            .map(|c| (c.worker_session_id.as_str(), c.manager_session_id.as_str(), c.reported_state, c.awaiting_review))
            .collect();
        workers.sort_unstable_by_key(|c| c.0);
        assert_eq!(
            workers,
            [
                ("blocked", "M", Some(ReportedState::Blocked), true),
                ("dead-healed", "M", None, false),
                ("ok", "M", Some(ReportedState::Done), true),
            ],
            "a parked, engine-less, unresumable, pre-archived, taskless, superseded, mis-parented, landed or non-worker row is not a candidate"
        );
        let mut managers = second.crash_orphaned_managers.clone();
        managers.sort();
        assert_eq!(managers, ["solo", "solo-platform"], "not M (its workers cover it), an engine-less, archived or superseded manager");
        assert_eq!(
            column(&second.store, "sessions", "dead-healed", "resumability").await?.as_deref(),
            Some("resumable"),
            "a stale dead stamp is healed"
        );
        assert_eq!(column(&second.store, "sessions", "dead-gone", "resumability").await?.as_deref(), Some("dead"));
        second.store.close().await;
        Ok(())
    }

    fn run_git(dir: &std::path::Path, empty_config: &std::path::Path, args: &[&str]) -> Res {
        let out = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"])
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", empty_config)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_COMMON_DIR")
            .output()?;
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        Ok(())
    }

    /// Card 2fe0d8a9, through the real `prepare` and a real linked worktree: the scan reads the worktree each derived worker's ROW names, finds the
    /// file a crash left NUL-filled, leaves the worker whose worktree is gone out of the map, and a clean-stop marker means no scan at all.
    #[tokio::test]
    async fn the_nul_scan_reads_the_worktree_each_derived_workers_row_names_and_a_clean_stop_scans_nothing() -> Res {
        use loom::recover::{
            nul_scan_candidates, scan_worktrees, should_scan, worktree_of_rows, GitWorktreeScan, NUL_SCAN_PARALLELISM,
            NUL_SCAN_TOTAL_BUDGET,
        };

        if std::process::Command::new("git").arg("--version").output().map_or(true, |o| !o.status.success()) {
            return Ok(());
        }
        let home = TempHome::new("nulscan");
        transcript(&home, "eng-ok")?;
        let empty_config = home.0.join("empty-gitconfig");
        std::fs::write(&empty_config, "")?;
        let main = home.0.join("main-repo");
        std::fs::create_dir_all(&main)?;
        run_git(&main, &empty_config, &["init", "-q", "-b", "main"])?;
        std::fs::write(main.join("a.rs"), "fn a() {}\n")?;
        run_git(&main, &empty_config, &["add", "-A"])?;
        run_git(&main, &empty_config, &["commit", "-q", "-m", "first"])?;
        let tree = home.0.join("worker-tree");
        run_git(&main, &empty_config, &["worktree", "add", "-q", "-b", "w1", &tree.to_string_lossy()])?;
        std::fs::write(tree.join("a.rs"), vec![0u8; 10])?;
        let w = |id: &str, path: &str| {
            session(
                id,
                &[
                    ("role", "worker"),
                    ("parent_session_id", "M"),
                    ("task_id", "t-open"),
                    ("engine_session_id", "eng-ok"),
                    ("worktree_path", path),
                ],
            )
        };
        let sql = [
            session("M", &[("role", "manager"), ("engine_session_id", "eng-m")]),
            w("w1", &tree.to_string_lossy()),
            w("w2", &home.0.join("vanished").to_string_lossy()),
            UNSET_BACKFILLS.to_owned(),
        ]
        .concat();
        let second = after_plant(&home, &sql).await?;
        let env = home.env()?;
        let found = scan_worktrees(
            nul_scan_candidates(&second.crash_orphaned_workers, worktree_of_rows(&second.recovered)),
            std::sync::Arc::new(GitWorktreeScan::new(env.inherited.0.clone(), home.0.join("tmp").join("git-sentinel"))),
            NUL_SCAN_TOTAL_BUDGET,
            NUL_SCAN_PARALLELISM,
        )
        .await;
        assert_eq!(found.keys().map(String::as_str).collect::<Vec<_>>(), ["w1"], "the worker whose worktree is gone is not scanned");
        assert_eq!((found["w1"].count, found["w1"].paths.as_slice()), (1, ["a.rs".to_owned()].as_slice()));
        assert!(
            should_scan(second.shutdown_marker.is_some(), second.crash_orphaned_workers.len()),
            "this boot left no marker and has workers"
        );
        assert!(!should_scan(true, second.crash_orphaned_workers.len()), "a clean-stop marker means no scan");
        second.store.close().await;
        Ok(())
    }

    /// The backstop archives what the stale reconcile returned except an ephemeral run and a worker caught mid-park, and the archived_at backfill ran
    /// BEFORE the stale reconcile: run after it, the backfill would stamp the parked worker, which the backstop leaves unarchived on purpose.
    #[tokio::test]
    async fn the_archive_backstop_spares_a_parked_worker_and_a_run_and_the_backfill_never_touches_a_session_about_to_be_recovered() -> Res {
        let home = TempHome::new("archive");
        let sql = [
            session("M", &[("role", "manager")]),
            session("ordinary", &[("role", "worker"), ("parent_session_id", "M")]),
            session("parked", &[("role", "worker"), ("parent_session_id", "M")]),
            session("run-1", &[("role", "run")]),
            session("legacy", &[("role", "worker"), ("process_state", "exited")]),
            "INSERT INTO tasks (id, project_id, title, column_key, position, created_at, updated_at)
             VALUES ('t-hold', 'p', 'HOLD: wait for the owner', 'todo', 3, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');"
                .to_owned(),
            event(1, "worker_parked", "M", "parked", "{}"),
            UNSET_BACKFILLS.to_owned(),
        ]
        .concat();
        let second = after_plant(&home, &sql).await?;
        let archived = |id: &'static str| {
            let store = &second.store;
            async move { column(store, "sessions", id, "archived_at").await }
        };
        assert!(archived("M").await?.is_some() && archived("ordinary").await?.is_some(), "a recovered session is archived");
        assert_eq!(archived("parked").await?, None, "a worker caught mid-park stays on the rail");
        assert_eq!(archived("run-1").await?, None, "an ephemeral run is never archived here");
        assert_eq!(archived("legacy").await?.as_deref(), Some(TS), "the backfill stamps a pre-feature exited row at its last activity");
        assert_eq!(column(&second.store, "tasks", "t-hold", "held").await?.as_deref(), Some("1"), "the held backfill ran too");
        second.store.close().await;
        Ok(())
    }

    /// A codex row `resume` refuses is never re-verified with the claude probe: its dead stamp stays and it stays derived, for the executor to refuse.
    #[tokio::test]
    async fn a_codex_worker_with_a_dead_stamp_is_derived_and_keeps_its_stamp() -> Res {
        let home = TempHome::new("derive-codex");
        let sql = [
            session("M", &[("role", "manager"), ("engine_session_id", "eng-m")]),
            session(
                "cdx",
                &[
                    ("role", "worker"),
                    ("parent_session_id", "M"),
                    ("task_id", "t-open"),
                    ("engine_session_id", "eng-none"),
                    ("resumability", "dead"),
                    ("harness", "codex"),
                ],
            ),
        ]
        .concat();
        let second = after_plant(&home, &sql).await?;
        let ids: Vec<_> = second.crash_orphaned_workers.iter().map(|c| c.worker_session_id.as_str()).collect();
        assert_eq!(ids, ["cdx"]);
        assert_eq!(column(&second.store, "sessions", "cdx", "resumability").await?.as_deref(), Some("dead"));
        second.store.close().await;
        Ok(())
    }

    /// The backstop copies each recovered session's transcript into `archives/<project>/<session>.jsonl`, a parked worker's included, and a copy that
    /// cannot be written (the project's archive directory is a file) aborts nothing: the session is still archived.
    #[tokio::test]
    async fn the_archive_backstop_snapshots_each_recovered_transcript_a_parked_worker_included_and_a_failed_copy_aborts_nothing() -> Res {
        let home = TempHome::new("snapshot");
        for engine in ["eng-o", "eng-p", "eng-r", "eng-b"] {
            transcript(&home, engine)?;
        }
        let archives = home.0.join("archives");
        std::fs::create_dir_all(&archives)?;
        std::fs::write(archives.join("q"), "not a directory")?;
        let sql = [
            "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('q', 'q', '/rq', '/vq', '2026-01-01T00:00:00.000Z');"
                .to_owned(),
            session("M", &[("role", "manager")]),
            session("ordinary", &[("role", "worker"), ("parent_session_id", "M"), ("engine_session_id", "eng-o")]),
            session("parked", &[("role", "worker"), ("parent_session_id", "M"), ("engine_session_id", "eng-p")]),
            session("run-1", &[("role", "run"), ("engine_session_id", "eng-r")]),
            session("no-engine", &[("role", "worker"), ("parent_session_id", "M")]),
            session("blocked", &[("role", "worker"), ("parent_session_id", "M"), ("engine_session_id", "eng-b"), ("project_id", "q")]),
            event(1, "worker_parked", "M", "parked", "{}"),
        ]
        .concat();
        let second = after_plant(&home, &sql).await?;
        let copy = |id: &str| std::fs::read_to_string(archives.join("p").join(format!("{id}.jsonl"))).ok();
        assert_eq!(copy("ordinary").as_deref(), Some("{}"));
        assert_eq!(copy("parked").as_deref(), Some("{}"), "snapshotted before the park check");
        assert_eq!(copy("run-1"), None, "an ephemeral run is never archived or copied");
        assert_eq!(copy("no-engine"), None);
        assert!(column(&second.store, "sessions", "parked", "archived_at").await?.is_none());
        assert!(
            column(&second.store, "sessions", "blocked", "archived_at").await?.is_some(),
            "a failed copy leaves the archive itself done"
        );
        second.store.close().await;
        Ok(())
    }

    fn stamp(file: &std::path::Path, content: &str, offset: i64) -> Res {
        std::fs::write(file, content)?;
        let now = std::time::SystemTime::now();
        let span = std::time::Duration::from_secs(offset.unsigned_abs());
        let at = if offset < 0 { now - span } else { now + span };
        std::fs::File::options().write(true).open(file)?.set_modified(at)?;
        Ok(())
    }

    /// A snapshot older than the engine's file is refreshed; one at least as new is left alone (TS `d.mtimeMs >= s.mtimeMs`).
    #[tokio::test]
    async fn the_archive_backstop_refreshes_an_older_snapshot_and_leaves_a_newer_one() -> Res {
        let home = TempHome::new("snapshot-mtime");
        for engine in ["eng-old", "eng-new"] {
            transcript(&home, engine)?;
        }
        let dir = home.0.join("archives").join("p");
        std::fs::create_dir_all(&dir)?;
        stamp(&dir.join("older.jsonl"), "stale copy", -3600)?;
        stamp(&dir.join("newer.jsonl"), "kept copy", 3600)?;
        let sql = [
            session("M", &[("role", "manager")]),
            session("older", &[("role", "worker"), ("parent_session_id", "M"), ("engine_session_id", "eng-old")]),
            session("newer", &[("role", "worker"), ("parent_session_id", "M"), ("engine_session_id", "eng-new")]),
        ]
        .concat();
        let second = after_plant(&home, &sql).await?;
        assert_eq!(std::fs::read_to_string(dir.join("older.jsonl"))?, "{}", "an older snapshot is refreshed");
        assert_eq!(std::fs::read_to_string(dir.join("newer.jsonl"))?, "kept copy", "a newer one is left alone");
        second.store.close().await;
        Ok(())
    }

    /// A project archive directory that links outside the archives root is never written through.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_archive_backstop_never_writes_through_a_link_out_of_the_archives() -> Res {
        let home = TempHome::new("snapshot-link");
        transcript(&home, "eng-l")?;
        let outside = home.0.join("outside-archive");
        std::fs::create_dir_all(&outside)?;
        stamp(&outside.join("linked.jsonl"), "outside copy", -3600)?;
        std::fs::create_dir_all(home.0.join("archives"))?;
        std::os::unix::fs::symlink(&outside, home.0.join("archives").join("q"))?;
        let sql = [
            "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('q', 'q', '/rq', '/vq', '2026-01-01T00:00:00.000Z');"
                .to_owned(),
            session("M", &[("role", "manager"), ("project_id", "q")]),
            session("linked", &[("role", "worker"), ("parent_session_id", "M"), ("engine_session_id", "eng-l"), ("project_id", "q")]),
        ]
        .concat();
        let second = after_plant(&home, &sql).await?;
        assert_eq!(std::fs::read_to_string(outside.join("linked.jsonl"))?, "outside copy");
        assert!(column(&second.store, "sessions", "linked", "archived_at").await?.is_some(), "the archive itself is still done");
        second.store.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn a_second_boot_derives_nothing_because_nothing_is_left_live() -> Res {
        let home = TempHome::new("derive-twice");
        let sql = [session("M", &[("role", "manager"), ("engine_session_id", "eng-m")])].concat();
        let second = after_plant(&home, &sql).await?;
        assert_eq!(second.crash_orphaned_managers, ["M"]);
        second.store.close().await;
        drop(second.listener);
        let third = reboot(&home.env()?).await?;
        assert_eq!((third.crash_orphaned_managers.len(), third.crash_orphaned_workers.len(), third.recovered.len()), (0, 0, 0));
        third.store.close().await;
        Ok(())
    }
}

async fn poll_once<F: Future>(fut: &mut std::pin::Pin<Box<F>>) -> std::task::Poll<F::Output> {
    std::future::poll_fn(|cx| std::task::Poll::Ready(fut.as_mut().poll(cx))).await
}

/// The claim and its mark are one step: after every poll that leaves `prepare` pending, a probe is refused exactly when the boot says it holds the
/// home. A lock released and re-taken (a window), a mark set late and a mark never set each make the two disagree on some poll.
#[tokio::test]
async fn at_every_pause_a_probe_is_refused_exactly_when_the_boot_marks_the_home_locked() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("probe-to-ready");
    let env = home.env()?;
    let progress = BootProgress::default();
    let mut boot = Box::pin(loom::boot::prepare(&env, &progress));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    let (mut pauses, mut refused_pauses) = (0, 0);
    let prepared = loop {
        match poll_once(&mut boot).await {
            std::task::Poll::Ready(done) => break done?,
            std::task::Poll::Pending => {
                let refused = matches!(HomeLock::acquire(&home.0).await, Err(loom_store::StoreError::HomeLocked(_)));
                assert_eq!(
                    refused,
                    progress.home_locked(),
                    "after pause {pauses}: the probe and the boot disagree about who holds the home"
                );
                pauses += 1;
                refused_pauses += usize::from(refused);
                assert!(tokio::time::Instant::now() < deadline, "the boot did not finish");
            }
        }
    };
    assert!(refused_pauses >= 3, "only {refused_pauses} of {pauses} pauses saw the home held: the check barely ran");
    assert!(
        matches!(HomeLock::acquire(&home.0).await, Err(loom_store::StoreError::HomeLocked(_))),
        "a finished boot does not hold the home"
    );
    prepared.store.close().await;
    Ok(())
}

/// The snapshot job is held at the database's own lock: `loom.db` is switched to rollback-journal mode with an exclusive transaction open, so
/// the online copy keeps retrying (`BUSY_RETRIES` x `BUSY_PAUSE`, five seconds) and the job is running when the half-written snapshot file appears.
/// The boot is dropped there; the job's share is then the only thing holding the home, and it is released when the job returns.
#[tokio::test]
async fn a_boot_dropped_while_its_snapshot_job_runs_keeps_the_home_claimed_until_the_job_returns() -> Result<(), Box<dyn std::error::Error>>
{
    let home = TempHome::new("dropped-in-snapshot");
    prepare(&home.env()?).await?.store.close().await;
    let blocker = loom_store::ExclusiveHold::take(&home.0.join("loom.db"))?;

    let env = home.env()?;
    let progress = BootProgress::default();
    let mut boot = Box::pin(loom::boot::prepare(&env, &progress));
    let snapshots = home.0.join("backups").join("auto");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    let refused_until = tokio::time::Instant::now() + RECLAIM_DEADLINE;
    loop {
        match poll_once(&mut boot).await {
            std::task::Poll::Pending => {}
            // The re-claim of the home the first boot released (see `reclaim`): a refused boot wrote nothing, so a fresh one starts over.
            std::task::Poll::Ready(Err(error)) if is_home_locked(&error) && tokio::time::Instant::now() < refused_until => {
                boot = Box::pin(loom::boot::prepare(&env, &progress));
                tokio::task::yield_now().await;
                continue;
            }
            std::task::Poll::Ready(_) => panic!("the boot finished past a database it cannot read"),
        }
        let started = std::fs::read_dir(&snapshots)
            .is_ok_and(|entries| entries.filter_map(Result::ok).any(|e| e.file_name().to_string_lossy().starts_with(".partial-")));
        if started {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "the snapshot job never started");
        tokio::task::yield_now().await;
    }
    drop(boot);
    assert!(
        matches!(HomeLock::acquire(&home.0).await, Err(loom_store::StoreError::HomeLocked(_))),
        "the snapshot job is running and the home is free"
    );
    blocker.release()?;
    wait_until_free(&home).await?;
    Ok(())
}

#[cfg(unix)]
fn make_fifo(path: &Path) -> Result<(), Box<dyn std::error::Error>> {
    assert!(std::process::Command::new("mkfifo").arg(path).status()?.success(), "mkfifo {} failed", path.display());
    Ok(())
}

/// Polls `prepare` until a job of it opens `fifo` for reading, which is when its writer end can be opened; that is the signal that the job is
/// stuck there. Drops the boot, asserts the job's share alone keeps the home claimed, then lets the job read `content` and waits for the claim to go.
#[cfg(unix)]
async fn drop_the_boot_while_a_job_reads(
    home: &TempHome,
    env: &Env,
    fifo: &Path,
    content: &[u8],
) -> Result<(), Box<dyn std::error::Error>> {
    use std::os::unix::fs::OpenOptionsExt;

    #[cfg(target_os = "linux")]
    const O_NONBLOCK: i32 = 0o4000;
    #[cfg(not(target_os = "linux"))]
    const O_NONBLOCK: i32 = 0x4;
    const ENXIO: i32 = 6;

    let progress = BootProgress::default();
    let mut boot = Box::pin(loom::boot::prepare(env, &progress));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    let writer = loop {
        assert!(poll_once(&mut boot).await.is_pending(), "the boot finished past a file it cannot read");
        match std::fs::OpenOptions::new().write(true).custom_flags(O_NONBLOCK).open(fifo) {
            Ok(writer) => break writer,
            Err(e) if e.raw_os_error() == Some(ENXIO) => {}
            Err(e) => return Err(e.into()),
        }
        assert!(tokio::time::Instant::now() < deadline, "no job of the boot ever read {}", fifo.display());
        tokio::task::yield_now().await;
    };
    let release = ReleasePipe { fifo: fifo.to_path_buf(), content: content.to_vec(), writer: Some(writer) };
    drop(boot);
    // A job after the store opens runs beside the store's own thread, which holds the claim until it closes: watch the claim well past that close.
    let watch_until = tokio::time::Instant::now() + Duration::from_millis(1500);
    while tokio::time::Instant::now() < watch_until {
        assert!(
            matches!(HomeLock::acquire(&home.0).await, Err(loom_store::StoreError::HomeLocked(_))),
            "a job is running and the home is free"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    drop(release);
    wait_until_free(home).await?;
    Ok(())
}

/// Lets the reader of a named pipe go when dropped, on a failed assertion too: a job left blocked on the pipe would keep the test process from ever
/// exiting. A later read of the same path (the seed reads a bundled file twice) must not block again, so a regular file replaces the pipe first.
#[cfg(unix)]
struct ReleasePipe {
    fifo: PathBuf,
    content: Vec<u8>,
    writer: Option<std::fs::File>,
}

#[cfg(unix)]
impl Drop for ReleasePipe {
    fn drop(&mut self) {
        use std::io::Write;
        std::fs::remove_file(&self.fifo).unwrap_or_default();
        std::fs::write(&self.fifo, &self.content).unwrap_or_default();
        if let Some(mut writer) = self.writer.take() {
            writer.write_all(&self.content).unwrap_or_default();
        }
    }
}

/// The home directories and `.gitignore` job is stuck reading `.gitignore`, a named pipe: unix only, a Windows host has no equivalent gate.
#[cfg(unix)]
#[tokio::test]
async fn a_boot_dropped_while_its_directories_job_runs_keeps_the_home_claimed_until_the_job_returns(
) -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("dropped-in-dirs");
    std::fs::create_dir_all(&home.0)?;
    let fifo = home.0.join(".gitignore");
    make_fifo(&fifo)?;
    drop_the_boot_while_a_job_reads(&home, &home.env()?, &fifo, b"secret.key\n*.key\n*.pem\n").await
}

/// The marker read-and-clear job, which runs after the store is open, is stuck reading `last-shutdown.json`, a named pipe.
#[cfg(unix)]
#[tokio::test]
async fn a_boot_dropped_while_its_marker_job_runs_keeps_the_home_claimed_until_the_job_returns() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("dropped-in-marker");
    std::fs::create_dir_all(&home.0)?;
    let fifo = home.0.join(shutdown_marker::FILE_NAME);
    make_fifo(&fifo)?;
    drop_the_boot_while_a_job_reads(&home, &home.env()?, &fifo, b"{}").await
}

/// The skill seed job is stuck reading the bundled `SKILL.md` of a skill, a named pipe (the tree copy skips it, the base snapshot reads it).
#[cfg(unix)]
#[tokio::test]
async fn a_boot_dropped_while_its_skill_seed_job_runs_keeps_the_home_claimed_until_the_job_returns(
) -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("dropped-in-seed");
    let skill = home.dirs()[2].join("assets").join("demo");
    std::fs::create_dir_all(&skill)?;
    let fifo = skill.join("SKILL.md");
    make_fifo(&fifo)?;
    let env = home.env_with_assets(&home.dirs()[2].join("assets"))?;
    drop_the_boot_while_a_job_reads(&home, &env, &fifo, b"---\nname: demo\n---\n").await
}

#[tokio::test]
async fn the_home_gitignore_is_written_before_the_key_so_a_failure_to_write_it_leaves_no_key() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("ignore");
    std::fs::create_dir_all(home.0.join(".gitignore"))?;
    assert!(prepare(&home.env()?).await.is_err());
    assert!(!home.0.join("gateway-loopback.key").exists());
    Ok(())
}

/// The reference follows a link at `<home>/skills` and boots; the store never writes through one, so the boot fails and the error says which
/// path is the link and why.
#[tokio::test]
async fn a_link_at_the_skills_directory_fails_the_boot_naming_the_path_and_the_reason() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("skills-link");
    let outside = home.dirs()[1].join("outside");
    std::fs::create_dir_all(&outside)?;
    let link = home.0.join("skills");
    std::fs::create_dir_all(&home.0)?;
    #[cfg(windows)]
    let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&link).arg(&outside).output()?.status.success();
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink(&outside, &link).is_ok();
    assert!(made, "this platform could not make a directory link");
    let assets = home.dirs()[1].join("assets");
    std::fs::create_dir_all(assets.join("w"))?;
    std::fs::write(assets.join("w").join("SKILL.md"), "shipped")?;
    let (home_text, assets_text) = (home.0.to_string_lossy().into_owned(), assets.to_string_lossy().into_owned());
    let env = Env::from_lookup(&|name| match name {
        "LOOM_HOME" => Some(home_text.clone()),
        "LOOM_PORT" => Some("0".to_owned()),
        "LOOM_ASSET_SKILLS" => Some(assets_text.clone()),
        _ => None,
    })?;
    let Err(err) = prepare(&env).await else { panic!("the boot went through a link at the skills directory") };
    let message = format!("{err:#}");
    assert!(message.contains(&link.display().to_string()), "{message}");
    assert!(message.contains("never writes through"), "{message}");
    assert_eq!(std::fs::read_dir(&outside)?.count(), 0, "the seed wrote through the link");
    Ok(())
}

/// What a boot left in the store: the profile names, then each project as `(name, reserved, agent names)`.
async fn seeded(store: &loom_store::Store) -> Result<(Vec<String>, Vec<(String, bool, Vec<String>)>), Box<dyn std::error::Error>> {
    let mut profiles: Vec<String> = store.profiles_list().await?.into_iter().map(|p| p.name).collect();
    profiles.sort();
    let mut projects = Vec::new();
    for project in store.projects_list_all().await? {
        let agents = store.agents_list(project.id.clone()).await?.into_iter().map(|a| a.name).collect();
        projects.push((project.name, project.reserved, agents));
    }
    projects.sort();
    Ok((profiles, projects))
}

/// The real boot, twice on one home, in each `LOOM_DEV` state: the second boot adds nothing.
#[tokio::test]
async fn the_boot_seeds_the_profiles_and_homes_and_a_second_boot_adds_nothing_in_both_dev_states() -> Result<(), Box<dyn std::error::Error>>
{
    for (dev, in_repo) in [(false, false), (true, false), (false, true), (true, true)] {
        let home = TempHome::new(&format!("seed-{}{}", if dev { "dev" } else { "nodev" }, if in_repo { "-repo" } else { "" }));
        if in_repo {
            std::fs::create_dir_all(&home.0)?;
            assert!(std::process::Command::new("git").arg("init").arg("-q").arg(&home.0).status()?.success());
        }
        let first = prepare(&home.env_with_dev(dev)?).await?;
        assert!(first.trace.contains(&Step::SeedAgentsAndProfiles));
        let after_first = seeded(&first.store).await?;
        let home_text = home.0.to_string_lossy().into_owned();
        let pin = first.store.commondir_pin(home_text.clone()).await?;
        let indexed = first
            .store
            .call(move |c| {
                Ok(c.query_row(
                    "SELECT COUNT(*) FROM app_meta WHERE key LIKE 'commondir-trust-pin-index:%:primary' AND value = ?",
                    [&home_text],
                    |r| r.get::<_, i64>(0),
                )?)
            })
            .await?;
        if in_repo {
            let pin = pin.ok_or("the home that is a git toplevel was not pinned")?;
            assert_eq!(pin.repo_key, "primary", "dev={dev}");
            assert_eq!(indexed, if dev { 2 } else { 1 }, "one index row per reserved home on the pinned path (dev={dev})");
        }
        first.store.close().await;
        let second = reboot(&home.env_with_dev(dev)?).await?;
        assert_eq!(seeded(&second.store).await?, after_first, "dev={dev} in_repo={in_repo}");
        second.store.close().await;

        let (profiles, projects) = after_first;
        assert_eq!(profiles.contains(&"Platform-audit".to_owned()), dev, "dev={dev}");
        assert!(profiles.contains(&"Platform-lead".to_owned()) && profiles.contains(&"Setup Assistant".to_owned()));
        let reserved: Vec<&str> = projects.iter().filter(|p| p.1).map(|p| p.0.as_str()).collect();
        assert_eq!(reserved, if dev { vec!["Loom Platform", "Platform"] } else { vec!["Platform"] }, "dev={dev}");
        let platform = projects.iter().find(|p| p.0 == "Platform").map(|p| p.2.clone());
        assert_eq!(platform, Some(vec!["Platform".to_owned(), "Workspace Auditor".to_owned(), "Companion".to_owned()]));
    }
    Ok(())
}

async fn first_run_marker(store: &loom_store::Store) -> Result<Option<String>, Box<dyn std::error::Error>> {
    Ok(store.meta_get(loom_store::FIRST_RUN_KEY.to_owned()).await?)
}

#[tokio::test]
async fn a_suppressed_first_boot_spends_the_attempt_and_a_flag_off_boot_keeps_it() -> Result<(), Box<dyn std::error::Error>> {
    for dev in [false, true] {
        let home = TempHome::new(&format!("first-run-suppressed-{dev}"));
        let first = prepare(&home.env_with(dev, true, None)?).await?;
        assert!(first.trace.contains(&Step::FirstRun));
        let stamped = first_run_marker(&first.store).await?.ok_or("the suppressed first boot left no marker")?;
        assert!(!stamped.is_empty() && stamped.ends_with('Z'), "{stamped}");
        first.store.close().await;

        let env = home.env_with(dev, false, None)?;
        let second = reboot(&env).await?;
        assert_eq!(first_run_marker(&second.store).await?, Some(stamped), "dev={dev}: the spent attempt is kept");
        assert_eq!(boot::first_run(&second.store, &env).await?, FirstRun::NotNeeded, "dev={dev}");
        second.store.close().await;
    }
    Ok(())
}

/// Until the session service exists the flag-off path cannot start the Lead, and stamping would spend the install's one attempt for nothing.
#[tokio::test]
async fn a_flag_off_first_boot_stamps_nothing_and_asks_for_the_launch() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("first-run-flag-off");
    let env = home.env()?;
    let prepared = prepare(&env).await?;
    assert_eq!(first_run_marker(&prepared.store).await?, None);
    let FirstRun::Launch(agent) = boot::first_run(&prepared.store, &env).await? else {
        panic!("the flag-off boot did not ask for a launch")
    };
    assert_eq!(agent.name, "Platform");
    assert_eq!(first_run_marker(&prepared.store).await?, None);
    Ok(())
}

#[tokio::test]
async fn an_ordinary_project_stops_the_first_run_and_stamps_nothing_even_when_suppressed() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("first-run-has-project");
    let first = prepare(&home.env()?).await?;
    let project = Project {
        id: "p1".into(),
        name: "p1".into(),
        repo_path: "/r".into(),
        vault_path: "/v".into(),
        config: serde_json::json!({}),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        archived_at: None,
        reserved: false,
        reference_repos: vec![],
        no_gate_by_design: false,
        deny_globs: vec![],
        repos: vec![],
        vault_only: false,
    };
    first.store.project_insert(project, loom_store::Walks::new()).await?;
    first.store.close().await;

    let second = reboot(&home.env_with(false, true, None)?).await?;
    assert_eq!(first_run_marker(&second.store).await?, None);
    second.store.close().await;
    Ok(())
}

#[test]
fn the_pre_migration_snapshot_runs_before_the_store_opens_and_the_ticker_after_the_key_is_written() {
    let at = |step| BOOT_ORDER.iter().position(|(s, _)| *s == step);
    assert!(at(Step::SeedGlobalSkills) < at(Step::PreMigrationBackup) && at(Step::PreMigrationBackup) < at(Step::OpenStore));
    assert!(at(Step::WriteLoopbackSecret) < at(Step::StartDbBackupWatcher) && at(Step::StartDbBackupWatcher) < at(Step::StartWatchers));
    assert_eq!(BOOT_ORDER.iter().find(|(s, _)| *s == Step::StartWatchers).map(|(_, port)| *port), Some(Port::Later("P8-5")));
}

/// B1 `db-backup` (a): a first boot has nothing to snapshot, and writes no backup directory.
#[tokio::test]
async fn a_first_boot_writes_no_snapshot_and_starts_the_ticker() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("backup-fresh");
    let prepared = prepare(&home.env()?).await?;
    assert!(!home.0.join("backups").exists());
    assert!(prepared.backup_ticker.is_some(), "the default config runs the ticker");
    Ok(())
}

/// B1 `db-backup` (b): the snapshot before the migrating open reads the environment and the defaults only, never the stored override
/// (it lives in the database being protected). So a home whose override disables backups, or sets a zero interval, still gets this
/// one snapshot at every boot, and only the ticker follows the override.
#[tokio::test]
async fn the_boot_snapshot_ignores_the_stored_override_and_only_the_ticker_follows_it() -> Result<(), Box<dyn std::error::Error>> {
    for (label, stored) in
        [("disabled", r#"{"backup":{"enabled":false,"keep":3}}"#), ("interval 0", r#"{"backup":{"intervalMinutes":0,"keep":3}}"#)]
    {
        let home = TempHome::new(&format!("backup-override-{}", label.replace(' ', "-")));
        let first = prepare(&home.env()?).await?;
        let projects = first.store.projects_list_all().await?.len();
        assert!(projects > 0, "the boot seeds the reserved homes");
        store_override(&first.store, stored).await?;
        first.store.close().await;
        assert!(home.snapshots().is_empty(), "{label}: the first boot found no database");

        let second = reboot(&home.env()?).await?;
        let taken = home.snapshots();
        assert_eq!(taken.len(), 1, "{label}: the boot wrote its snapshot although the override says otherwise");
        assert!(second.backup_ticker.is_none(), "{label}: the ticker followed the override");
        let snapshot = loom_store::Store::open(&taken[0])?;
        assert_eq!(snapshot.projects_list_all().await?.len(), projects, "{label}: the snapshot is not the database the boot found");
        second.store.close().await;
    }
    Ok(())
}

/// The ticker is wired to the real database and the real backup directory: with a short test cadence a snapshot appears with no
/// other action, and it opens as the database.
#[tokio::test]
async fn the_ticker_writes_a_snapshot_of_the_live_database() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("backup-ticker");
    let prepared = prepare(&home.env_with(false, false, Some("50"))?).await?;
    let projects = prepared.store.projects_list_all().await?.len();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while home.snapshots().is_empty() {
        assert!(tokio::time::Instant::now() < deadline, "no periodic snapshot appeared");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let snapshot = loom_store::Store::open(&home.snapshots()[0])?;
    assert_eq!(snapshot.projects_list_all().await?.len(), projects);
    drop(prepared.backup_ticker);
    prepared.store.close().await;
    Ok(())
}

/// B1 `db-backup` (b): the ticker takes `keep` from the stored override and prunes by modified time, whatever the old files are named.
#[tokio::test]
async fn the_ticker_prunes_the_snapshots_to_the_stored_keep_by_modified_time() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("backup-keep");
    let first = prepare(&home.env()?).await?;
    store_override(&first.store, r#"{"backup":{"keep":2}}"#).await?;
    first.store.close().await;
    let dir = home.0.join("backups").join("auto");
    std::fs::create_dir_all(&dir)?;
    let planted: Vec<PathBuf> = (0..5).map(|i| dir.join(format!("loom-2099-01-01T00-00-0{i}.000Z.db"))).collect();
    let long_ago = std::time::SystemTime::now() - Duration::from_secs(3600);
    for file in &planted {
        std::fs::File::create(file)?.set_modified(long_ago)?;
    }
    let second = reboot(&home.env_with(false, false, Some("50"))?).await?;
    // A snapshot is listed beside the one it replaces for an instant before rotation removes that one, so the count that matters
    // is the lowest one seen once the planted files are gone, across several ticks.
    let (mut taken, mut fewest) = (std::collections::BTreeSet::new(), usize::MAX);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while taken.len() < 6 {
        let left = home.snapshots();
        if !left.iter().any(|f| planted.contains(f)) {
            fewest = fewest.min(left.len());
            taken.extend(left);
        }
        assert!(tokio::time::Instant::now() < deadline, "the ticker did not prune the planted files and keep going: {taken:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(fewest, 2, "the ticker kept a different number than the stored keep");
    drop(second.backup_ticker);
    second.store.close().await;
    Ok(())
}

/// The prewarm is built by `main` from `start::build`'s sources, after the bind and before the serve (TS starts it before the bind: a named deviation
/// in docs/boot-order.md). It runs in `main`, so `prepare`'s trace does not carry it.
#[test]
fn the_claude_version_prewarm_follows_the_bind_and_the_first_run_and_precedes_the_serve() {
    let at = |step| BOOT_ORDER.iter().position(|(s, _)| *s == step);
    assert!(at(Step::BindListener) < at(Step::PrewarmClaudeVersion));
    assert!(at(Step::FirstRun) < at(Step::PrewarmClaudeVersion) && at(Step::PrewarmClaudeVersion) < at(Step::Serve));
    assert_eq!(BOOT_ORDER.iter().find(|(s, _)| *s == Step::PrewarmClaudeVersion).map(|(_, port)| *port), Some(Port::InServe));
    assert!(!ported_steps().contains(&Step::PrewarmClaudeVersion), "`prepare` does not run it");
}

/// The crash recovery is a task of `main` that starts once `Serve` is accepting, so it is the last step and `prepare` never runs it. It resumes
/// sessions but delivers no nudge until card 8d661ee4 lands (docs/boot-order.md row 23).
#[test]
fn the_crash_recovery_runs_after_the_serve_is_accepting_and_not_in_prepare() {
    let at = |step| BOOT_ORDER.iter().position(|(s, _)| *s == step);
    assert!(at(Step::Serve) < at(Step::RecoverCrashOrphans));
    assert_eq!(at(Step::RecoverCrashOrphans), Some(BOOT_ORDER.len() - 1), "nothing follows it");
    assert_eq!(BOOT_ORDER.iter().find(|(s, _)| *s == Step::RecoverCrashOrphans).map(|(_, port)| *port), Some(Port::InServe));
    assert!(!ported_steps().contains(&Step::RecoverCrashOrphans), "`prepare` does not run it");
}

/// Card e004f55a: the early recycle reconciles are finished by stage 1 of the same task, immediately before the crash recovery reads the sets they fill
/// (decision 08c81809), so it sits between the serve and the recovery and `prepare` never runs it.
#[test]
fn the_late_recycle_reconciles_run_after_the_serve_and_immediately_before_the_crash_recovery() {
    let at = |step| BOOT_ORDER.iter().position(|(s, _)| *s == step);
    assert!(at(Step::Serve) < at(Step::FinishRecycleReconciles));
    assert_eq!(at(Step::FinishRecycleReconciles).map(|i| i + 1), at(Step::RecoverCrashOrphans));
    assert!(at(Step::ReconcileRecycleEarly) < at(Step::FinishRecycleReconciles));
    assert_eq!(BOOT_ORDER.iter().find(|(s, _)| *s == Step::FinishRecycleReconciles).map(|(_, port)| *port), Some(Port::InServe));
    assert!(!ported_steps().contains(&Step::FinishRecycleReconciles), "`prepare` does not run it");
}

/// Card 2fe0d8a9: the NUL scan has two points in time. It STARTS in `main` right after `prepare` (TS index.ts:904, after the shutdown marker is read and
/// the orphans are derived, before the listener accepts), and the recovery pass AWAITS it once the gateway is accepting. `Port::InServe` is the
/// existing phase for a step `main` runs after `prepare`; no new phase was added. `prepare` never runs it.
#[test]
fn the_nul_scan_starts_after_the_marker_and_the_derivation_and_before_the_serve_and_is_awaited_by_the_recovery() {
    let at = |step| BOOT_ORDER.iter().position(|(s, _)| *s == step);
    assert!(at(Step::DeriveCrashOrphans) < at(Step::ScanNulFilled), "the scan's candidates are what the derivation returned");
    assert_eq!(
        at(Step::ReadShutdownMarker).map(|i| i + 1),
        at(Step::ScanNulFilled),
        "TS starts it right after the marker read (index.ts:898 to 904)"
    );
    assert!(at(Step::ScanNulFilled) < at(Step::BindListener));
    assert!(at(Step::ScanNulFilled) < at(Step::Serve), "it starts before the accept loop");
    assert!(at(Step::ScanNulFilled) < at(Step::RecoverCrashOrphans), "and the recovery that awaits it comes later still");
    assert_eq!(BOOT_ORDER.iter().find(|(s, _)| *s == Step::ScanNulFilled).map(|(_, port)| *port), Some(Port::InServe));
    assert!(!ported_steps().contains(&Step::ScanNulFilled), "`prepare` does not run it");
    assert_eq!(BOOT_ORDER.len(), 36);
}

/// A claude that prints a version for `--version`, named by `LOOM_CLAUDE_BIN`: a `.cmd` on Windows, a shell script elsewhere.
fn version_claude(dir: &Path) -> Result<PathBuf, Box<dyn std::error::Error>> {
    std::fs::create_dir_all(dir)?;
    #[cfg(windows)]
    {
        let file = dir.join("claude.cmd");
        std::fs::write(&file, "@echo claude 3.4.5 (Claude Code)\r\n")?;
        Ok(file)
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let file = dir.join("claude");
        std::fs::write(&file, "#!/bin/sh\necho 'claude 3.4.5 (Claude Code)'\n")?;
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755))?;
        Ok(file)
    }
}

/// The version cache of the sources `start::build` makes (the builder `main` uses), over a booted home: empty after the build and after a resolve,
/// filled by the boot-time prewarm, which is the only thing that fills it, and its stop returns with the store still closable.
#[tokio::test]
async fn the_sources_the_real_builder_makes_get_their_version_only_from_the_boot_prewarm() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("prewarm");
    let claude = version_claude(&home.dirs()[2].join("bin"))?;
    let (home_text, claude_text) = (home.0.to_string_lossy().into_owned(), claude.to_string_lossy().into_owned());
    let env = Env::from_lookup(&|name| match name {
        "LOOM_HOME" => Some(home_text.clone()),
        "LOOM_PORT" => Some("0".to_owned()),
        "LOOM_CLAUDE_BIN" => Some(claude_text.clone()),
        _ => None,
    })?;
    let prepared = prepare(&env).await?;
    let store = prepared.store.clone();
    let hub = FleetHub::new();
    let feed =
        loom_gateway::SessionFeed::with_interval(hub.clone(), store.clone(), tokio::runtime::Handle::current(), Duration::from_millis(5));
    let fleet = std::sync::Arc::new(loom::fleet_signals::FleetSignals::new(hub, feed));
    let loom::start::StartParts { ctx, hooks, sources, tokens, liveness, mcp_seen, caps_in_flight: _ } = loom::start::build(
        &env,
        &store,
        &prepared.skills,
        fleet.clone(),
        loom::start::real_backend(),
        tokio_util::sync::CancellationToken::new(),
        std::sync::Arc::clone(&prepared.usage),
    );
    assert_eq!(sources.version().get(), None);
    assert_eq!(sources.resolve(None, &Default::default()).await.claude_version, None, "a resolve never probes");

    let prewarm = sources.start_prewarm();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while sources.version().get().is_none() {
        assert!(tokio::time::Instant::now() < deadline, "the boot prewarm never filled the cache");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(sources.resolve(None, &Default::default()).await.claude_version, Some("3.4.5".to_owned()));
    prewarm.stop(loom::spawn::claude_version::STOP_BOUND).await;

    drop((hooks, sources, tokens, liveness, mcp_seen, prepared));
    assert!(end_sessions_then_close_store(ctx, fleet, store, Duration::from_secs(10)).await, "the store closed with the prewarm stopped");
    Ok(())
}

#[test]
fn every_step_is_listed_once() {
    let mut seen = Vec::new();
    for (step, _) in BOOT_ORDER {
        assert!(!seen.contains(&step), "{step:?} listed twice");
        seen.push(step);
    }
}

/// The served wiring, not a hand-built sink: a cadence PATCH over a real socket clears an owed gate.
#[tokio::test]
async fn the_daemons_wiring_clears_gate_owed_on_a_cadence_patch() -> Result<(), Box<dyn std::error::Error>> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let home = TempHome::new("wiring");
    let env = home.env()?;
    let prepared = prepare(&env).await?;
    let project = Project {
        id: "p1".into(),
        name: "p1".into(),
        repo_path: "/r".into(),
        vault_path: "/v".into(),
        config: serde_json::json!({}),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        archived_at: None,
        reserved: false,
        reference_repos: vec![],
        no_gate_by_design: false,
        deny_globs: vec![],
        repos: vec![],
        vault_only: false,
    };
    prepared.store.project_insert(project, loom_store::Walks::new()).await?;
    let owed = MergeGateState { ungated_since_last_pass: 3, gate_owed: true, ..MergeGateState::default() };
    prepared.store.merge_gate_state_put("p1".into(), "primary".into(), owed).await?;

    let addr = prepared.listener.local_addr()?;
    let secret = std::fs::read_to_string(home.0.join("gateway-loopback.key"))?.trim().to_owned();
    let store = prepared.store.clone();
    let stop = Stop::default();
    let held = Held { store: prepared.store, skills: prepared.skills, secret: prepared.secret, home: prepared.home_guard };
    let state = wiring::app_state(&env, held, stop.clone(), facts(&home), quiet_live());
    let served = tokio::spawn(loom_gateway::serve(prepared.listener, state));

    let body = r#"{"orchestration":{"mergeGate":"off","mergeGateInterval":4}}"#;
    let request = format!(
        "PATCH /api/projects/p1/config HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAuthorization: Bearer {secret}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    let mut stream = tokio::net::TcpStream::connect(addr).await?;
    stream.write_all(request.as_bytes()).await?;
    let mut reply = String::new();
    stream.read_to_string(&mut reply).await?;
    assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");

    let after = store.merge_gate_state_get("p1".into(), "primary".into()).await?;
    assert!(!after.gate_owed, "the production sink cleared it");
    assert_eq!(after.ungated_since_last_pass, 3);
    assert_eq!(after.recent.len(), 1);
    stop.drain();
    served.await??;
    store.close().await;
    Ok(())
}

/// One `DELETE /api/projects/<id>/permanent` over a real socket; the whole HTTP reply.
async fn delete_permanent(addr: std::net::SocketAddr, secret: &str, id: &str) -> Result<String, Box<dyn std::error::Error>> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let request = format!(
        "DELETE /api/projects/{id}/permanent HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAuthorization: Bearer {secret}\r\nContent-Length: 0\r\n\r\n"
    );
    let mut stream = tokio::net::TcpStream::connect(addr).await?;
    stream.write_all(request.as_bytes()).await?;
    let mut reply = String::new();
    stream.read_to_string(&mut reply).await?;
    Ok(reply)
}

fn backup_files(home: &Path, kind: &str) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(home.join("backups").join(kind)) else { return Vec::new() };
    entries.filter_map(Result::ok).map(|entry| entry.file_name().to_string_lossy().into_owned()).collect()
}

/// A permanent delete after the home path was retargeted: the route's backup asserts the boot's REAL pin through the state the daemon serves, so it
/// answers 500 with the refusal, keeps the project and writes no pre-purge file. With the path restored the same request deletes (the control).
#[tokio::test]
async fn a_permanent_delete_over_a_swapped_home_is_refused_by_the_boots_pin_and_deletes_nothing() -> Result<(), Box<dyn std::error::Error>>
{
    use loom_contract::test_support::{link_dir, unlink_dir};

    const ID: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
    let scratch = TempHome::leaving_the_store_open("purge-swap");
    let (t1, t2, x) = (scratch.0.join("t1"), scratch.0.join("t2"), scratch.0.join("x"));
    std::fs::create_dir_all(t1.join(".loom"))?;
    std::fs::create_dir_all(t2.join(".loom"))?;
    std::fs::write(t2.join(".loom").join("loom.db"), b"")?;
    if !link_dir(&t1, &x) {
        loom_contract::test_support::skip("no directory link");
        return Ok(());
    }
    let home = x.join(".loom").to_string_lossy().into_owned();
    let env = Env::from_lookup(&|name| match name {
        "LOOM_HOME" => Some(home.clone()),
        "LOOM_PORT" => Some("0".to_owned()),
        _ => None,
    })?;
    let progress = BootProgress::default();
    let prepared = loom::boot::prepare(&env, &progress).await?;
    let project = Project {
        id: ID.into(),
        name: "p".into(),
        repo_path: "/r".into(),
        vault_path: "/v".into(),
        config: serde_json::json!({}),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        archived_at: None,
        reserved: false,
        reference_repos: vec![],
        no_gate_by_design: false,
        deny_globs: vec![],
        repos: vec![],
        vault_only: false,
    };
    prepared.store.project_insert(project, loom_store::Walks::new()).await?;
    let addr = prepared.listener.local_addr()?;
    let secret = std::fs::read_to_string(x.join(".loom").join("gateway-loopback.key"))?.trim().to_owned();
    let store = prepared.store.clone();
    let stop = Stop::default();
    let held = Held { store: prepared.store, skills: prepared.skills, secret: prepared.secret, home: prepared.home_guard };
    let state = wiring::app_state(&env, held, stop.clone(), facts(&scratch), quiet_live());
    let served = tokio::spawn(loom_gateway::serve(prepared.listener, state));

    unlink_dir(&x);
    assert!(
        link_dir(&t2, &x) && std::fs::metadata(x.join(".loom").join("loom.db")).is_ok(),
        "the link does not reach the other home: this test proved nothing"
    );
    let refused = delete_permanent(addr, &secret, ID).await?;
    assert!(refused.starts_with("HTTP/1.1 500"), "{refused}");
    assert!(
        refused.contains("the pre-delete database backup was refused: [run] REFUSING to write under LOOM_HOME"),
        "the refusal is not the runtime guard's: {refused}"
    );
    assert!(progress.home_refused(), "the refusal did not mark the home refused, so the store would be closed at the end");
    assert!(store.project_get(ID.into()).await?.is_some(), "a refused backup still deleted the project");
    assert!(backup_files(&t1.join(".loom"), "pre-purge").is_empty() && backup_files(&t2.join(".loom"), "pre-purge").is_empty());

    unlink_dir(&x);
    assert!(link_dir(&t1, &x), "the link could not be put back");
    let deleted = delete_permanent(addr, &secret, ID).await?;
    assert!(deleted.starts_with("HTTP/1.1 200"), "the control delete over the claimed home was refused: {deleted}");
    assert!(store.project_get(ID.into()).await?.is_none());
    assert_eq!(backup_files(&t1.join(".loom"), "pre-purge").len(), 1, "the control delete took no pre-purge snapshot");

    stop.drain();
    served.await??;
    store.close().await;
    unlink_dir(&x);
    Ok(())
}

/// The gateway state serves the latch it is handed, and a change to it reaches the fleet sockets as a `status` frame (card 582f6763). This builds its own
/// latch: that `main` hands the one latch to the recycler, the crash watcher and the gateway is pinned by no test yet (named in the card's record).
#[tokio::test]
async fn the_served_state_broadcasts_a_status_frame_when_the_shared_pause_latch_changes() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("pause-wiring");
    let env = home.env()?;
    let prepared = prepare(&env).await?;
    let hub = FleetHub::new();
    let pause = std::sync::Arc::new(loom_gateway::PauseLatch::new());
    let orchestration = loom_gateway::OrchestrationContext { pause: pause.clone(), scheduler_enabled: true };
    let live = Live { fleet: hub.clone(), orchestration, ..quiet_live() };
    let held = Held { store: prepared.store, skills: prepared.skills, secret: prepared.secret, home: prepared.home_guard };
    let state = wiring::app_state(&env, held, Stop::default(), facts(&home), live);
    let mut socket = hub.connect().ok_or("under the connection cap")?;
    let mut next = async || -> Result<serde_json::Value, Box<dyn std::error::Error>> {
        let frame = tokio::time::timeout(Duration::from_secs(30), socket.frames.recv())
            .await
            .map_err(|_| "no status frame within 30 s")?
            .ok_or("the hub is alive")?;
        Ok(serde_json::from_str(&frame)?)
    };
    assert_eq!(next().await?, serde_json::json!({ "t": "hello", "v": 1 }));
    pause.pause("m1");
    assert_eq!(next().await?, serde_json::json!({ "t": "status", "pausedScopes": ["m1"], "schedulerEnabled": true }));
    state.orchestration.pause.resume("m1");
    assert_eq!(
        next().await?,
        serde_json::json!({ "t": "status", "pausedScopes": [], "schedulerEnabled": true }),
        "the state serves the same latch"
    );
    state.store.close().await;
    Ok(())
}

/// The daemon's fleet wiring over a booted home, assembled the way `main` does: one hub shared by the signals and the gateway state, a recorder whose
/// committed writes mark sessions dirty, and the teardown that must let the store close. A frame is awaited, never slept for.
#[tokio::test]
async fn the_recorder_signals_reach_a_socket_on_the_gateway_states_own_hub_and_the_teardown_closes_the_store(
) -> Result<(), Box<dyn std::error::Error>> {
    use loom::fleet_signals::FleetSignals;
    use loom::session_recorder::StoreRecorder;
    use loom_gateway::SessionFeed;
    use loom_session::{ExitReason, ExitRecord, SessionRecorder};
    use serde_json::{json, Value};

    let home = TempHome::new("fleet-wiring");
    let env = home.env()?;
    let prepared = prepare(&env).await?;
    let store = prepared.store.clone();
    store
        .call(|conn| {
            Ok(conn.execute_batch(
                "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('fp', 'fp', '/r', '/v', '2026-01-01T00:00:00.000Z');
                 INSERT INTO agents (id, project_id, name) VALUES ('fa', 'fp', 'fa');
                 INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, busy, role, created_at, last_activity)
                 VALUES ('live', 'fp', 'fa', '/w', 'live', 1, 'run', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
                 INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, busy, role, created_at, last_activity)
                 VALUES ('exiting', 'fp', 'fa', '/w', 'live', 1, 'worker', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
                 INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, busy, role, created_at, last_activity)
                 VALUES ('kept', 'fp', 'fa', '/w', 'live', 1, 'manager', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
                 INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, busy, role, parent_session_id, created_at, last_activity)
                 VALUES ('kept-child', 'fp', 'fa', '/w', 'live', 1, 'worker', 'kept', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
                 INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, busy, created_at, last_activity, archived_at)
                 VALUES ('archived', 'fp', 'fa', '/w', 'live', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z');
                 INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, busy, role, created_at, last_activity)
                 VALUES ('stuck', 'fp', 'fa', '/w', 'live', 1, 'worker', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
                 CREATE TRIGGER no_stamp BEFORE UPDATE OF archived_at ON sessions WHEN NEW.id = 'stuck'
                 BEGIN SELECT RAISE(ABORT, 'no'); END;",
            )?)
        })
        .await?;
    let hub = FleetHub::new();
    let feed = SessionFeed::with_interval(hub.clone(), store.clone(), tokio::runtime::Handle::current(), Duration::from_millis(5));
    let fleet = std::sync::Arc::new(FleetSignals::new(hub.clone(), feed));
    let recorder = StoreRecorder::with_signals(store.clone(), fleet.clone());
    let stop = Stop::default();
    let held = Held { store: prepared.store, skills: prepared.skills, secret: prepared.secret, home: prepared.home_guard };
    let state = wiring::app_state(
        &env,
        held,
        stop,
        facts(&home),
        Live {
            hooks: quiet_hooks(),
            fleet: hub.clone(),
            control: std::sync::Arc::new(loom_gateway::NoSessionControl),
            usage: std::sync::Arc::new(loom_gateway::NoUsageControl),
            recycler: std::sync::Arc::new(loom_mcp::NoRecycler),
            tokens: no_tokens(),
            liveness: no_liveness(),
            mcp_seen: std::sync::Arc::new(loom_mcp::NoMcpSeen),
            orchestration: quiet_orchestration(),
        },
    );

    let mut socket = hub.connect().ok_or("under the connection cap")?;
    async fn next(socket: &mut loom_gateway::Connection) -> Result<Value, Box<dyn std::error::Error>> {
        let frame = tokio::time::timeout(Duration::from_secs(30), socket.frames.recv()).await?.ok_or("the hub is alive")?;
        Ok(serde_json::from_str(&frame)?)
    }
    assert_eq!(next(&mut socket).await?, json!({ "t": "hello", "v": 1 }));
    state.fleet.broadcast(&json!({ "t": "witness" }));
    assert_eq!(next(&mut socket).await?, json!({ "t": "witness" }), "the state's hub is the signals' hub");
    let exit = ExitRecord { reason: ExitReason::Exited, code: Some(0), intended: true };
    assert!(recorder.record_exit("live", exit).await.is_ok());
    let upsert = next(&mut socket).await?;
    assert_eq!(upsert["t"], "session:upsert");
    assert_eq!(
        (&upsert["session"]["id"], &upsert["session"]["processState"], &upsert["session"]["busy"]),
        (&json!("live"), &json!("exited"), &json!(false)),
        "the frame carries the committed write"
    );
    // A manager that exits with a live worker is kept on the rail: the hub carries its upsert with the banner.
    assert!(recorder.record_exit("kept", exit).await.is_ok());
    let kept = next(&mut socket).await?;
    assert_eq!(
        (&kept["t"], &kept["session"]["id"], &kept["session"]["processState"]),
        (&json!("session:upsert"), &json!("kept"), &json!("exited"))
    );
    assert!(kept["session"]["lastError"]
        .as_str()
        .is_some_and(|e| e.starts_with("[loom:orphaned-fleet] This manager exited while 1 worker(s)")));
    // An archive that fails leaves the exited row unarchived (the exit commits alone), and the hub publishes it as an upsert of that row, not a remove.
    assert!(recorder.record_exit("stuck", exit).await.is_ok());
    let stuck = next(&mut socket).await?;
    assert_eq!(
        (&stuck["t"], &stuck["session"]["id"], &stuck["session"]["processState"], &stuck["session"]["archivedAt"]),
        (&json!("session:upsert"), &json!("stuck"), &json!("exited"), &Value::Null)
    );
    // A run session is never archived by its exit, so it upserts above; a worker is archived by it and leaves the live feed like an archived row.
    for id in ["exiting", "archived", "missing"] {
        assert!(recorder.record_exit(id, exit).await.is_ok(), "{id}");
        assert_eq!(next(&mut socket).await?, json!({ "t": "session:remove", "id": id }), "{id}");
    }

    drop((recorder, state));
    assert!(close_store(fleet, store, Duration::from_secs(30)).await, "the store closed once the feed ended and every holder was dropped");
    Ok(())
}

/// What `main` holds between the boot and the serve, built the way `main` builds it: `start::build` over the booted store with the fleet signals.
struct Wired {
    store: loom_store::Store,
    fleet: std::sync::Arc<loom::fleet_signals::FleetSignals>,
    /// The start context, which `main` holds until the serve ends.
    start: std::sync::Arc<loom::start::StartCtx>,
    state: loom_gateway::AppState,
    listener: tokio::net::TcpListener,
}

fn wired(env: &Env, prepared: Prepared, stop: Stop, home: &TempHome) -> Wired {
    use loom::fleet_signals::FleetSignals;
    use loom::start::{self, StartParts};
    use loom_gateway::SessionFeed;

    let store = prepared.store.clone();
    let hub = FleetHub::new();
    let feed = SessionFeed::with_interval(hub.clone(), store.clone(), tokio::runtime::Handle::current(), Duration::from_millis(5));
    let fleet = std::sync::Arc::new(FleetSignals::new(hub.clone(), feed));
    let StartParts { ctx, hooks, sources, tokens, liveness, mcp_seen, caps_in_flight: _ } = start::build(
        env,
        &store,
        &prepared.skills,
        fleet.clone(),
        start::real_backend(),
        tokio_util::sync::CancellationToken::new(),
        std::sync::Arc::clone(&prepared.usage),
    );
    let merges = std::sync::Arc::new(loom::spawn::claim::NoMerges);
    let claims = loom::spawn::claim::ClaimBuilder::new(
        store.clone(),
        tokio::runtime::Handle::current(),
        merges,
        std::sync::Arc::new(loom_gateway::PauseLatch::new()),
    );
    let probe = std::sync::Arc::new(loom_gateway::project_validate::probe::RealProbe);
    let control = loom::resume::ResumeService::new(
        store.clone(),
        ctx.clone(),
        sources,
        claims,
        probe,
        env.clone(),
        std::sync::Arc::new(loom::deploy_staleness::Packaged),
    );
    let control = std::sync::Arc::new(control);
    let live = Live {
        hooks,
        fleet: hub,
        control,
        usage: std::sync::Arc::new(loom_gateway::NoUsageControl),
        recycler: std::sync::Arc::new(loom_mcp::NoRecycler),
        tokens,
        liveness,
        mcp_seen,
        orchestration: quiet_orchestration(),
    };
    let held = Held { store: prepared.store, skills: prepared.skills, secret: prepared.secret, home: prepared.home_guard };
    let state = wiring::app_state(env, held, stop, facts(home), live);
    Wired { store, fleet, start: ctx, state, listener: prepared.listener }
}

/// The registry owns its recorder, which finds the registry again through a late handle; a strong handle there is a cycle that keeps the store (and
/// the fleet feed's clone of it) open for good. The parts are dropped as `main` drops them, and the store must close.
#[tokio::test]
async fn the_parts_start_build_makes_do_not_keep_the_store_open_once_they_are_dropped() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("build-teardown");
    let env = home.env()?;
    let prepared = prepare(&env).await?;
    let Wired { store, fleet, start, state, listener } = wired(&env, prepared, Stop::default(), &home);
    drop((state, listener));
    assert!(
        end_sessions_then_close_store(start, fleet, store, Duration::from_secs(10)).await,
        "the store closed: nothing built by `start::build` still holds it"
    );
    Ok(())
}

/// The gateway state carries the boot's own pin (card 300fcdd7): it passes while the store is open and, with the store closed, refuses as a released pin,
/// not as a swapped home, and leaves `home_refused` alone (defensive: the stop marker is written before the close and `marker_verdict` refuses on the
/// empty slot, so nothing reads the flag then; but it keeps meaning "a real swap was seen").
#[allow(clippy::disallowed_methods, reason = "the assertion is a blocking fs check; the test calls it straight on its own thread")]
#[tokio::test]
async fn the_state_the_daemon_serves_asserts_the_boots_pin_until_the_store_closes() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("home-guard-state");
    let env = home.env()?;
    let progress = BootProgress::default();
    let prepared = boot::prepare(&env, &progress).await?;
    let Wired { store, fleet, start, state, listener } = wired(&env, prepared, Stop::default(), &home);
    let asserting = state.home.clone();
    assert!(asserting.assert("a runtime write").is_ok(), "the control: an unswapped home passes");
    drop((state, listener));
    assert!(end_sessions_then_close_store(start, fleet, store, Duration::from_secs(10)).await, "the store closed");
    let Err(refused) = asserting.assert("a late write") else { return Err("the guard passed after the store closed".into()) };
    let Some(refusal) = refused.0.downcast_ref::<loom::real_home::RealHomeRefused>() else { return Err(format!("{refused}").into()) };
    assert_eq!((refusal.kind, refusal.stage), (loom::real_home::RefusalKind::PinReleased, Some("a late write")));
    assert!(!progress.home_refused(), "a write after the close marked the home refused");
    Ok(())
}

/// The production hop `start::build` -> `wiring::app_state` (test mode off): the state's liveness is the registry's, so a session whose row exists but which has no
/// process is refused. A state wired with `AlwaysReachable` answers yes here, and no other cargo test reaches this hop.
#[tokio::test]
async fn the_state_the_daemon_serves_refuses_a_session_with_a_row_and_no_process() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("liveness-hop");
    let env = home.env()?;
    assert!(!env.test, "the control: this is the production mode, with no seeded token file");
    let prepared = prepare(&env).await?;
    let Wired { store, fleet, start, state, listener } = wired(&env, prepared, Stop::default(), &home);
    let project = store.projects_list_all().await?.into_iter().next().ok_or("a seeded project")?;
    let agent = store.agents_list(project.id.clone()).await?.into_iter().next().ok_or("a seeded agent")?;
    let row = loom_contract::session::Session {
        id: "ghost-with-a-row".to_owned(),
        project_id: project.id,
        agent_id: agent.id,
        engine_session_id: Some("engine".to_owned()),
        title: None,
        reached_ready_at: None,
        cwd: home.0.to_string_lossy().into_owned(),
        process_state: "exited".to_owned(),
        resumability: "resumable".to_owned(),
        busy: false,
        created_at: "2026-01-01T00:00:00.000Z".to_owned(),
        last_activity: "2026-01-01T00:00:00.000Z".to_owned(),
        last_error: None,
        role: None,
        browser_testing: false,
        document_conversion: false,
        restricted_tools: false,
        no_commit: false,
        skills: None,
        connections: Vec::new(),
        vault_write: false,
        companion_lead_mode: false,
        scheduled_spawn: false,
        capabilities: Vec::new(),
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
    };
    store.session_insert(row).await?;
    let with_row = state.liveness.is_reachable("ghost-with-a-row");
    let without_row = state.liveness.is_reachable("ghost-without-a-row");
    drop((state, listener));
    assert!(end_sessions_then_close_store(start, fleet, store, Duration::from_secs(10)).await, "the store closed");
    assert!(!with_row, "a row with no process behind it is refused");
    assert!(!without_row, "an id nothing holds is refused");
    Ok(())
}

/// A client of the real served `/ws/fleet` that is still connected when the daemon stops: it is told the server is going away, the serve ends, and
/// the store closes. The client is a raw socket, so no websocket client crate is needed.
#[tokio::test]
async fn a_fleet_socket_connected_across_the_stop_is_closed_by_it_and_the_store_still_closes() -> Result<(), Box<dyn std::error::Error>> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn read_until(
        stream: &mut tokio::net::TcpStream,
        seen: &mut Vec<u8>,
        done: fn(&[u8]) -> bool,
    ) -> Result<(), Box<dyn std::error::Error>> {
        tokio::time::timeout(Duration::from_secs(20), async {
            while !done(seen) {
                let mut chunk = [0u8; 1024];
                let n = stream.read(&mut chunk).await?;
                if n == 0 {
                    return Err("the server closed the connection first".into());
                }
                seen.extend_from_slice(&chunk[..n]);
            }
            Ok(())
        })
        .await?
    }
    let has = |seen: &[u8], needle: &[u8]| seen.windows(needle.len()).any(|w| w == needle);

    let home = TempHome::new("fleet-stop");
    let env = home.env()?;
    let progress = BootProgress::default();
    let prepared = loom::boot::prepare(&env, &progress).await?;
    let (stop, mut requests) = Stop::channel();
    let Wired { store, fleet, start, state, listener } = wired(&env, prepared, stop.clone(), &home);
    let addr = listener.local_addr()?;
    let coordinator = Coordinator::bounded(MarkerWriter::guarded(env.home.clone(), &progress), Duration::from_secs(30));
    let serving = tokio::spawn({
        let stop = stop.clone();
        async move { coordinator.serve(loom_gateway::serve(listener, state), &stop, &mut requests).await }
    });

    let mut client = tokio::net::TcpStream::connect(addr).await?;
    let upgrade = format!(
        "GET /ws/fleet HTTP/1.1\r\nHost: {addr}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
    );
    client.write_all(upgrade.as_bytes()).await?;
    let mut seen = Vec::new();
    read_until(&mut client, &mut seen, |seen| seen.windows(7).any(|w| w == b"\"hello\"")).await?;
    assert!(seen.starts_with(b"HTTP/1.1 101"), "the upgrade was accepted");

    stop.request("test stop");
    // A close frame (0x88) carrying code 1001, "going away": the pump ended when the serve returned, with the client still connected.
    read_until(&mut client, &mut seen, |seen| seen.windows(4).any(|w| w[0] == 0x88 && w[2] == 0x03 && w[3] == 0xE9)).await?;
    assert!(has(&seen, b"server shutting down"));
    tokio::time::timeout(Duration::from_secs(30), serving).await??.map_err(|e| e.to_string())?;
    assert!(
        end_sessions_then_close_store(start, fleet, store, Duration::from_secs(10)).await,
        "the store closed with a socket that was connected across the stop"
    );
    Ok(())
}

fn facts(home: &TempHome) -> Facts {
    Facts { web: WebDist { serve: false, root: home.0.join("web") }, version: "0.0.0".into(), started: std::time::Instant::now() }
}

/// The boot over a home that holds `last-shutdown.json`: the file is gone afterwards whatever it held, and the boot keeps what it could read.
#[tokio::test]
async fn the_boot_consumes_whatever_marker_the_last_run_left_and_keeps_a_usable_one() -> Result<(), Box<dyn std::error::Error>> {
    let cases = [
        ("corrupt", "{not json".to_owned(), None),
        ("unknown kind", r#"{"reason":"bogus","detail":"x","signal":null,"at":"","pid":1}"#.to_owned(), None),
        (
            "signal",
            r#"{"reason":"signal","detail":"SIGTERM","signal":"SIGTERM","at":"2026-12-06T10:00:00.000Z","pid":1}"#.to_owned(),
            Some(Kind::Signal),
        ),
        (
            "intentional",
            r#"{"reason":"intentional","detail":"POST /internal/shutdown","signal":null,"at":"","pid":1}"#.to_owned(),
            Some(Kind::Intentional),
        ),
    ];
    for (index, (what, content, kept)) in cases.into_iter().enumerate() {
        let home = TempHome::new(&format!("marker-{index}"));
        std::fs::create_dir_all(&home.0)?;
        let file = home.0.join(shutdown_marker::FILE_NAME);
        std::fs::write(&file, content)?;
        let prepared = prepare(&home.env()?).await?;
        assert!(!file.exists(), "{what}: the boot left the marker in place");
        assert_eq!(prepared.shutdown_marker.map(|m| m.kind), kept, "{what}");
        assert!(prepared.trace.contains(&Step::ReadShutdownMarker));
        prepared.store.close().await;
    }
    Ok(())
}

/// A home booted and served the way `main` does it: the stop requests go to a coordinator that writes the marker and then lets the gateway drain.
struct Serving {
    addr: std::net::SocketAddr,
    secret: String,
    stop: Stop,
    store: loom_store::Store,
    task: tokio::task::JoinHandle<std::io::Result<()>>,
}

async fn serving(home: &TempHome) -> Result<Serving, Box<dyn std::error::Error>> {
    let env = home.env()?;
    let progress = BootProgress::default();
    let prepared = loom::boot::prepare(&env, &progress).await?;
    let addr = prepared.listener.local_addr()?;
    let secret = std::fs::read_to_string(home.0.join("gateway-loopback.key"))?.trim().to_owned();
    let store = prepared.store.clone();
    let (stop, mut requests) = Stop::channel();
    let held = Held { store: prepared.store, skills: prepared.skills, secret: prepared.secret, home: prepared.home_guard };
    let state = wiring::app_state(&env, held, stop.clone(), facts(home), quiet_live());
    let coordinator = Coordinator::bounded(MarkerWriter::guarded(env.home.clone(), &progress), Duration::from_secs(30));
    let task = tokio::spawn({
        let stop = stop.clone();
        async move { coordinator.serve(loom_gateway::serve(prepared.listener, state), &stop, &mut requests).await }
    });
    Ok(Serving { addr, secret, stop, store, task })
}

/// Waits for the serving task to end, then lets the store let go of the home, so the temp home can be removed on every platform.
async fn stopped(serving: Serving) -> Result<(), Box<dyn std::error::Error>> {
    tokio::time::timeout(Duration::from_secs(30), serving.task).await.map_err(|_| "serving never stopped")???;
    serving.store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_stop_through_the_shutdown_route_leaves_an_intentional_marker_with_this_process_and_a_time_from_the_stop(
) -> Result<(), Box<dyn std::error::Error>> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let home = TempHome::new("route-stop");
    let running = serving(&home).await?;
    assert!(!home.0.join(shutdown_marker::FILE_NAME).exists(), "a running daemon has no marker");
    let before = loom_store::iso_now();
    let request = format!(
        "POST /internal/shutdown HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{{}}",
        running.addr, running.secret
    );
    let mut stream = tokio::net::TcpStream::connect(running.addr).await?;
    stream.write_all(request.as_bytes()).await?;
    let mut reply = String::new();
    stream.read_to_string(&mut reply).await?;
    assert!(reply.starts_with("HTTP/1.1 202"), "{reply}");
    stopped(running).await?;
    let after = loom_store::iso_now();
    let marker = shutdown_marker::read_and_clear(&home.0).await.ok_or("no marker after the stop")?;
    assert_eq!(
        (marker.kind, marker.detail.as_str(), marker.signal, marker.pid),
        (Kind::Intentional, "POST /internal/shutdown", None, std::process::id())
    );
    assert!(before <= marker.at && marker.at <= after, "{} is not between {before} and {after}", marker.at);
    Ok(())
}

#[tokio::test]
async fn a_stop_by_signal_leaves_a_signal_marker_naming_it() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("signal-stop");
    let running = serving(&home).await?;
    running.stop.request("SIGHUP");
    stopped(running).await?;
    let marker = shutdown_marker::read_and_clear(&home.0).await.ok_or("no marker after the stop")?;
    assert_eq!(
        (marker.kind, marker.detail.as_str(), marker.signal.as_deref(), marker.pid),
        (Kind::Signal, "SIGHUP", Some("SIGHUP"), std::process::id())
    );
    Ok(())
}

/// Two stop requests in a row through the whole stack: the file holds the later one's record.
#[tokio::test]
async fn two_signals_in_a_row_through_the_daemons_stack_leave_the_later_ones_marker() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("two-signals");
    let running = serving(&home).await?;
    running.stop.request("SIGINT");
    running.stop.request("SIGTERM");
    stopped(running).await?;
    let marker = shutdown_marker::read_and_clear(&home.0).await.ok_or("no marker after the stop")?;
    assert_eq!((marker.kind, marker.signal.as_deref()), (Kind::Signal, Some("SIGTERM")));
    Ok(())
}

/// A daemon whose serving task is cancelled without any stop request leaves no marker. This is not a hard kill: nothing here ends the process.
#[tokio::test]
async fn a_cancelled_serving_task_with_no_stop_request_leaves_no_marker() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("cancelled");
    let running = serving(&home).await?;
    running.task.abort();
    let _ = running.task.await;
    running.store.close().await;
    assert!(!home.0.join(shutdown_marker::FILE_NAME).exists(), "a stop nobody asked for left a marker");
    Ok(())
}
