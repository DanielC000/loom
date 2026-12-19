//! Everything a claude start reads from outside its own row, resolved for THIS spawn: the executable, the cached version, the hook assets, the
//! project's `sessionEnv` and its delivered credentials. The async caller awaits `resolve` and moves the fields into the `PrepareInput` its
//! `assemble` closure builds (`start::ResolvedStart`). TS: the reads in `createPty` (pty/host.ts:9648, :9923) and `prewarmClaudeVersionAsync`.

use std::collections::BTreeMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use loom_contract::config::SessionEnv;
use loom_contract::secret::Secret;
use loom_keys::KeyMissingLog;
use loom_store::Store;
use tokio::sync::OnceCell;
use tokio::task::JoinHandle;

use crate::discover;
use crate::env::Env;
use crate::spawn::claude_bin::resolve_claude_bin;
use crate::spawn::claude_version::{taskkill_path, ClaudeVersion};
use crate::spawn::start_env::{resolve_credential_env, session_env_pairs};

/// The five inputs of a start. It holds credential values, so it has no `Debug`.
pub struct ResolvedSources {
    pub claude_bin: Option<PathBuf>,
    pub claude_version: Option<String>,
    pub hook_assets: Option<PathBuf>,
    pub session_env: Vec<(String, String)>,
    pub credential_env: BTreeMap<String, Secret>,
}

pub struct SpawnSources {
    version: ClaudeVersion,
    hook_assets: OnceCell<PathBuf>,
    store: Store,
    env: Env,
    key_missing: Arc<KeyMissingLog>,
}

/// `find`'s answer, remembered once it is `Some`: a missing directory is looked for again on the next call.
async fn found_once<F, Fut>(cell: &OnceCell<PathBuf>, find: F) -> Option<PathBuf>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Option<PathBuf>>,
{
    cell.get_or_try_init(|| async { find().await.ok_or(()) }).await.ok().cloned()
}

async fn prewarm(version: &ClaudeVersion, env: &Env) {
    let source = if env.claude_bin.is_some() { "LOOM_CLAUDE_BIN" } else { "PATH" };
    version.prewarm(resolve_claude_bin(env).await, source).await;
}

/// The boot-time prewarm in flight.
pub struct PrewarmTask {
    version: ClaudeVersion,
    task: JoinHandle<()>,
}

impl PrewarmTask {
    /// Cancels the probe (its whole process tree goes, see `claude_version::probe`) and waits for the task up to `bound`; one still running then is
    /// aborted, which kills only the probe's direct child. The cancel is sent before the wait, so a caller that drops this future early still
    /// leaves the task ending its probe.
    pub async fn stop(mut self, bound: Duration) {
        self.version.cancel();
        if tokio::time::timeout(bound, &mut self.task).await.is_err() {
            tracing::warn!("[claude-version] the prewarm did not end within its stop bound; aborting it");
            self.task.abort();
        }
    }
}

impl SpawnSources {
    pub fn new(env: &Env, store: &Store) -> Self {
        Self {
            version: ClaudeVersion::new(taskkill_path(env)),
            hook_assets: OnceCell::new(),
            store: store.clone(),
            env: env.clone(),
            key_missing: Arc::default(),
        }
    }

    /// A test's hook-assets directory: the real lookup walks from the test binary and finds none.
    #[cfg(test)]
    pub(crate) fn with_hook_assets(self, dir: PathBuf) -> Self {
        let _ = self.hook_assets.set(dir);
        self
    }

    /// The version cache.
    pub fn version(&self) -> &ClaudeVersion {
        &self.version
    }

    /// Resolves the executable and fills the version cache from it (a no-op once cached).
    pub async fn prewarm_version(&self) {
        prewarm(&self.version, &self.env).await;
    }

    /// The boot-time prewarm: [`Self::prewarm_version`] on a task of its own, so boot never waits for the probe. The task holds the version cache
    /// and the environment only, never the store. The stop ends it through the returned handle.
    pub fn start_prewarm(&self) -> PrewarmTask {
        let (version, env) = (self.version.clone(), self.env.clone());
        PrewarmTask { version: version.clone(), task: tokio::spawn(async move { prewarm(&version, &env).await }) }
    }

    /// Reads everything fresh except the version (cached, never probed here) and the hook assets (cached once found).
    pub async fn resolve(&self, project_id: Option<&str>, session_env: &SessionEnv) -> ResolvedSources {
        ResolvedSources {
            claude_bin: resolve_claude_bin(&self.env).await,
            claude_version: self.version.get(),
            hook_assets: found_once(&self.hook_assets, discover::hook_assets).await,
            session_env: session_env_pairs(session_env),
            credential_env: resolve_credential_env(&self.store, &self.env.home, project_id, self.key_missing.clone()).await,
        }
    }
}

#[cfg(test)]
mod tests;
