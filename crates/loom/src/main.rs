//! The composition root: reads the environment once, runs the boot sequence, serves the gateway.

use std::process::ExitCode;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use loom::background::{stop_in_order, Background};
use loom::cap_queue::CapQueue;
use loom::crash_watch::{self, CrashWatcher, StoreWorld, TellOnStake};
use loom::current_plan::PlanEnv;
use loom::deploy_staleness::{CanonicalReader, GitStalenessSource, StalenessSource};
use loom::env::Env;
use loom::fleet_signals::{end_sessions_then_close_store, FleetSignals};
use loom::nudge::{DurableNudges, Nudges};
use loom::orchestration::{Orchestration, Plan};
use loom::rate_limit::{NoCapQueue, RateLimitWatcher, RegistryHost, UsageClear};
use loom::real_home::RealHomeRefused;
use loom::recover::{
    nul_scan_candidates, scan_worktrees, should_scan, worktree_of_rows, Boot, GitWorktreeScan, LateReconcile, ReconcileEarly,
    RecoveryInputs, RecoveryTask, NUL_SCAN_PARALLELISM, NUL_SCAN_TOTAL_BUDGET,
};
use loom::recycle::Recycler;
use loom::resume::ResumeService;
use loom::scheduler::{OsCron, ResumeHost, Settings};
use loom::spawn::claim::NoMerges;
use loom::spawn::claude_version;
use loom::start::StartParts;
use loom::stopping::{BootProgress, Coordinator, MarkerWriter};
use loom::wiring::{Facts, Held, Live};
use loom::{boot, discover, runtime, signals, start, wiring};
use loom_gateway::project_validate::probe::RealProbe;
use loom_gateway::{FleetHub, SessionFeed, Stop, WebDist};
use tokio::runtime::Handle;
use tracing_subscriber::fmt::writer::MakeWriterExt;

const STORE_CLOSE_BOUND: Duration = Duration::from_secs(5);
/// `watchers.crashRecoveryWatchMs` unreadable (zero, negative, not a number) reads as the default, as `setInterval` would not run at zero.
const DEFAULT_WATCH_EVERY: Duration = Duration::from_secs(60);

fn main() -> ExitCode {
    let outcome = runtime::run(daemon(), runtime::EXIT_BOUND).context("starting the async runtime").and_then(|ran| ran);
    match outcome {
        Ok(()) => ExitCode::SUCCESS,
        // The TS daemon prints the refusal as its bare line and exits 1; any other failure keeps the `Termination` shape.
        Err(error) => {
            match error.downcast_ref::<RealHomeRefused>() {
                Some(refused) => eprintln!("{refused}"),
                None => eprintln!("Error: {error:?}"),
            }
            ExitCode::FAILURE
        }
    }
}

async fn daemon() -> Result<()> {
    let started = Instant::now();
    let booted_at = loom_store::iso_now();
    // Node's console: warnings and errors on stderr, everything else on stdout (the judge reads the listener lines from stdout).
    tracing_subscriber::fmt().with_writer(std::io::stderr.with_max_level(tracing::Level::WARN).or_else(std::io::stdout)).init();
    let env = Env::read()?;
    let (stop, mut requests) = Stop::channel();
    signals::watch(&stop);
    let progress = BootProgress::default();
    let coordinator = Coordinator::new(MarkerWriter::guarded(env.home.clone(), &progress));
    let Some(prepared) = coordinator.boot(boot::prepare(&env, &progress), &mut requests).await? else { return Ok(()) };
    let _backup_ticker = prepared.backup_ticker;
    // The restart-intent boot (P8-11) takes the other branch of TS index.ts:1939; with no intent read yet, every boot is the crash path.
    // The NUL scan starts here (TS index.ts:904), before the gateway serves, and runs on its own task inside its budget; the recovery pass awaits it.
    let scanning = should_scan(prepared.shutdown_marker.is_some(), prepared.crash_orphaned_workers.len()).then(|| {
        let found = nul_scan_candidates(&prepared.crash_orphaned_workers, worktree_of_rows(&prepared.recovered));
        let scanner = Arc::new(GitWorktreeScan::new(env.inherited.0.clone(), env.home.join("tmp").join("git-sentinel")));
        tokio::spawn(scan_worktrees(found, scanner, NUL_SCAN_TOTAL_BUDGET, NUL_SCAN_PARALLELISM))
    });
    let recovery_inputs = RecoveryInputs {
        workers: prepared.crash_orphaned_workers.clone(),
        solo_managers: prepared.crash_orphaned_managers.clone(),
        early: ReconcileEarly { settle: prepared.recycle_settle_early, halted: prepared.halted_recycle_early },
        nul: Default::default(),
        scanning,
        busy_at_crash: prepared.recovered.iter().map(|session| (session.id.clone(), session.busy)).collect(),
        boot: Boot {
            clean_stop: prepared.shutdown_marker.is_some(),
            had_crash_log: env.prior_crashlog,
            booted_at: booted_at.clone(),
            supervisor_iteration: env.supervisor_iteration,
        },
    };
    let watch_every = loom::runtime::every(prepared.config.platform.watchers.crash_recovery_watch_ms.0, DEFAULT_WATCH_EVERY);
    let scheduler_settings = Settings::from_config(&env, &prepared.config);
    let addr = prepared.listener.local_addr().context("reading the bound address")?;
    tracing::info!(%addr, gate_cap = prepared.config.orchestration.max_concurrent_gates.0, "listening");
    let web_root = discover::web_dist(&env).await;
    let facts = Facts {
        web: WebDist { serve: discover::web_serves(&web_root).await, root: web_root },
        version: discover::version(&env).await,
        started,
    };
    let store = prepared.store.clone();
    let hub = FleetHub::new();
    // The one pause latch and usage read: every consumer below takes the latch from here (`PauseLatch::new` is disallowed anywhere else).
    let orchestration = Orchestration::new(&env, store.clone(), Handle::current(), &prepared.home_guard);
    let fleet = Arc::new(FleetSignals::new(hub.clone(), SessionFeed::new(hub.clone(), store.clone(), Handle::current())));
    // The one account usage record, guarded by the boot's home pin (`Prepared::usage`): the caps arm it, the watcher and the human clear drop it.
    let usage = Arc::clone(&prepared.usage);
    let StartParts { ctx, hooks, sources, tokens, liveness, mcp_seen, caps_in_flight } =
        start::build(&env, &store, &prepared.skills, fleet.clone(), start::real_backend(), stop.draining(), Arc::clone(&usage));
    let prewarm = sources.start_prewarm();
    let claims = orchestration.claims(store.clone(), Handle::current(), Arc::new(NoMerges));
    let reader = CanonicalReader::new(env.inherited.0.clone(), env.home.join("tmp").join("git-sentinel"));
    let staleness = Arc::new(GitStalenessSource::for_this_process(Arc::new(reader), env.repo_root.as_deref()));
    let control = Arc::new(ResumeService::new(
        store.clone(),
        Arc::clone(&ctx),
        sources,
        claims,
        Arc::new(RealProbe),
        env.clone(),
        Arc::clone(&staleness) as Arc<dyn StalenessSource>,
    ));
    let cap_queue = Arc::new(std::sync::Mutex::new(CapQueue::new(Arc::new(loom_session::SystemClock), None)));
    let boot_seq = store.events_max_seq().await.context("reading the event log's high-water mark")?;
    let nudges = Arc::new(DurableNudges::new(store.clone(), ctx.registry().clone()));
    let recycler = Arc::new(Recycler::new(
        (*control).clone(),
        store.clone(),
        Arc::clone(&ctx),
        cap_queue,
        &env,
        orchestration.lifecycle(stop.draining(), boot_seq),
        Arc::clone(&nudges) as Arc<dyn Nudges>,
    ));
    let (accepting, ready) = tokio::sync::oneshot::channel();
    // The pass is started here but waits for `ready`, which the gateway fires with no await before its first accept (listener/mod.rs), so no
    // resume runs, or waits on a hook, before Serve is answering. It finishes the early recycle reconciles first, then recovers the crashed fleet.
    let recovery = (!recovery_inputs.is_empty()).then(|| {
        let late = Arc::new(LateReconcile::new(store.clone(), Arc::clone(&control), Arc::clone(&nudges)));
        RecoveryTask::start(
            Arc::clone(&control),
            Arc::new(store.clone()),
            Arc::clone(&nudges),
            late,
            recovery_inputs,
            ready,
            &stop.draining(),
        )
    });
    // The first tick is one interval away, so the recovery pass above has had its start; both resume through the same gate.
    let watching = crash_watch::start(
        CrashWatcher::new(
            Arc::new(StoreWorld::new(store.clone(), env.clone())),
            Arc::new(orchestration.recoverer(&control)),
            Arc::clone(&nudges) as Arc<dyn Nudges>,
            Arc::new(TellOnStake),
        ),
        watch_every,
        &stop.draining(),
    );
    // Started after the recovery pass and the watcher (boot-order row 20(c)); the schedule runner's first tick is one interval away, and the wake ticker
    // waits for the recovery pass to end (row 15a).
    let plans =
        PlanEnv { base_env: env.inherited.0.clone(), sentinel_dir: env.home.join("tmp").join("git-sentinel"), store: store.clone() };
    let tickers = orchestration.start(Plan {
        scheduler: scheduler_settings,
        wake_ms: prepared.config.platform.watchers.wake_ms.0,
        store: store.clone(),
        schedule_host: ResumeHost::new((*control).clone(), staleness),
        next_fire: Arc::new(OsCron),
        wake_host: orchestration.wake_host(store.clone(), &control, Arc::clone(&nudges) as Arc<dyn Nudges>, Arc::new(plans)),
        recovered: recovery.as_ref().map(RecoveryTask::ended),
        draining: stop.draining(),
    });
    // The usage-limit watcher always runs (a manually started session can hit the cap too); its first pass is one interval away, so a session in an
    // episode at boot waits one interval for its first look, as `setInterval` does.
    let rate_limit = RateLimitWatcher::start(
        store.clone(),
        RegistryHost::new(ctx.registry(), Arc::new(NoCapQueue)),
        Arc::clone(&usage),
        env.layer.clone(),
        runtime::every(prepared.config.platform.watchers.rate_limit_watch_ms.0, DEFAULT_WATCH_EVERY),
        &stop.draining(),
        caps_in_flight,
    );
    // The hand-backs a reclaim retired and nothing finished are finished once the recovery pass has resumed the fleet: their predecessor's liveness is read then.
    recycler.spawn_boot_finish(recovery.as_ref().map(RecoveryTask::ended));
    let live = Live {
        hooks,
        fleet: hub,
        control,
        usage: Arc::new(UsageClear::new(store.clone(), RegistryHost::new(ctx.registry(), Arc::new(NoCapQueue)), usage)),
        recycler: recycler.clone(),
        tokens,
        liveness,
        mcp_seen,
        orchestration: orchestration.context(&tickers),
    };
    let held = Held { store: prepared.store, skills: prepared.skills, secret: prepared.secret, home: prepared.home_guard };
    let state = wiring::app_state(&env, held, stop.clone(), facts, live);
    let serving = loom_gateway::serve_listening(prepared.listener, state, prepared.config.remote_access, Some(accepting));
    let served = coordinator.serve(serving, &stop, &mut requests).await.context("serving");
    // A claimed schedule start is waited for without a time bound (`EXIT_BOUND` cuts only blocking jobs after this function returns); a further stop
    // signal abandons it, a repeated route request does not.
    let mut background = Background {
        tickers: Some((tickers, coordinator.signal(&mut requests))),
        recovery,
        watching: Some(watching),
        rate_limit: Some(rate_limit),
        nudges: Some(nudges),
        recycler,
    };
    stop_in_order(&mut background).await;
    drop(background);
    // Serving consumed the gateway state, which held the hook route, the resume service (and with it the sources) and the session registry. The
    // live session runs end first, then the start context goes, then the feed ends and the store closes. A second stop request ends the wait.
    drop(_backup_ticker);
    tokio::select! {
        closed = async {
            // The prewarm task holds no store, so its stop runs beside the session ends and the close, not before them.
            let (_, closed) =
                tokio::join!(prewarm.stop(claude_version::STOP_BOUND), end_sessions_then_close_store(ctx, fleet, store, STORE_CLOSE_BOUND));
            closed
        } => {
            if !closed {
                tracing::warn!("the store did not close within its bound; something still holds it");
            }
        }
        Some(reason) = requests.recv() => tracing::warn!(%reason, "a stop request ended the wait for the store to close"),
    }
    served
}
