//! The two snapshots the daemon takes on its own at boot: one before the migrating open, and the periodic ticker once the config is
//! resolved. TS: `index.ts` 163-166 and 1769-1783.

use std::path::PathBuf;
use std::sync::Arc;

use loom_contract::config::{resolve_config, BackupConfig};
use loom_store::{
    auto_backup_dir, take_backup_for_home, take_backup_guarded, BackupWatcher, BootGuard, GuardRefused, HomeAssert, HomeJobError, HomeLock,
    InFlight, OpenedCheck, Ticker, WatcherConfig, DB_FILE,
};

use crate::env::Env;

/// `keep` as the retention count; the validated config holds a whole number.
fn keep(config: &BackupConfig) -> i64 {
    config.keep.0 as i64
}

/// The snapshot before the migrating open, so a bad migration is recoverable to the state the boot found.
///
/// The config is the platform default and the environment only. The stored platform override lives in the database this snapshot
/// protects, which is not open yet, so `backup.enabled` and `backup.keep` set there take effect only for the ticker: a daemon
/// configured as disabled still writes this one snapshot at every boot. Its `keep` is the default 48 too, so a stored larger `keep` is pruned
/// to 48 here: a known TS retention quirk, kept as the reference has it (card e52a0c82).
///
/// `held` is a share of the home claim that moves into the snapshot job, so an abandoned job keeps the home claimed until it returns.
///
/// `guard` runs inside the snapshot job before its first write and again right after the source is opened, where `opened` first checks the file the
/// source really holds (see `take_backup_guarded`); only a refusal is an `Err`.
#[allow(
    clippy::disallowed_methods,
    reason = "the boot snapshot holds the boot's own lock and stages: the one caller of take_backup_guarded"
)]
pub async fn before_migration(env: &Env, held: HomeLock, guard: Arc<BootGuard>, opened: Arc<OpenedCheck>) -> Result<(), GuardRefused> {
    let config = resolve_config(None, None, &env.layer).backup;
    if config.enabled {
        take_backup_guarded(env.home.join(DB_FILE), auto_backup_dir(&env.home), keep(&config), "boot", held, guard, opened).await?;
    }
    Ok(())
}

/// The periodic ticker, from the fully resolved config (the stored override included). `None` when backups are disabled or the
/// interval is not positive. The ticker stops when the returned handle is dropped. Every tick asserts `home` inside its own snapshot job, so a tick
/// after the home was swapped copies and rotates nothing (card a2a7ad2a).
pub fn start_ticker(env: &Env, config: &BackupConfig, home: Arc<dyn HomeAssert>) -> Option<Ticker> {
    let watcher = BackupWatcher::new(WatcherConfig {
        enabled: config.enabled,
        interval_minutes: config.interval_minutes.0,
        interval_ms: env.backup_interval_ms,
    });
    let tick = Periodic { home, src: env.home.join(DB_FILE), dir: auto_backup_dir(&env.home), retain: keep(config) };
    let ticker = watcher.start(move |held| tick.clone().take(held));
    if ticker.is_some() {
        tracing::info!("[boot] db-backup ticker on (every {}m, keep {})", config.interval_minutes.0, config.keep.0);
    } else {
        tracing::info!("[boot] db-backup ticker off ({})", if config.enabled { "interval 0" } else { "disabled" });
    }
    ticker
}

/// One periodic snapshot of the home the ticker was started for.
#[derive(Clone)]
pub(crate) struct Periodic {
    pub home: Arc<dyn HomeAssert>,
    pub src: PathBuf,
    pub dir: PathBuf,
    pub retain: i64,
}

impl Periodic {
    /// The snapshot, or why there is none. A refusal is logged once, by `take_backup_for_home`, and a panic by `run_in_home`.
    pub async fn attempt(self, held: InFlight) -> Result<Option<PathBuf>, HomeJobError> {
        take_backup_for_home(self.home, self.src, self.dir, self.retain, "periodic", held).await
    }

    async fn take(self, held: InFlight) -> Option<PathBuf> {
        self.attempt(held).await.unwrap_or_default()
    }
}
