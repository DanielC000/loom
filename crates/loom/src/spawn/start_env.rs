//! The two environment sources a start resolves before the prepare step: the project's merged `sessionEnv` as string pairs, and the credentials a
//! human delivered into it. TS: `config.sessionEnv` handed to `createPty` and `resolveCredentialSessionEnv` (keys/credentialSessionEnv.ts), read
//! live per spawn (index.ts:832, host.ts:9923).
//! @decision fc7cc11d — the env never reaches a log, a `Debug` or an error text: only a name does, and a `sessionEnv` name is cut at its first `=`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use loom_contract::config::SessionEnv;
use loom_contract::secret::Secret;
use loom_engine::loggable_dropped_key;
use loom_gateway::observe_secret_key_health;
use loom_keys::{resolve_credential_session_env, CredentialSource, CredentialSourceStore, Health, KeyMissingLog};
use loom_store::{Store, StoreError};
use serde_json::Value;
use tokio::runtime::Handle;

/// The envelope master key's file name under the Loom home (paths.ts:52).
const SECRET_KEY_FILE: &str = "secret.key";

pub fn secret_key_path(loom_home: &Path) -> PathBuf {
    loom_home.join(SECRET_KEY_FILE)
}

/// The merged `sessionEnv` as the pairs the prepare step takes. Validated writes keep every value a string; a legacy row holding anything else
/// has that entry dropped and its NAME logged, where the reference would hand the value to the child as it stands.
pub fn session_env_pairs(env: &SessionEnv) -> Vec<(String, String)> {
    let mut pairs = Vec::new();
    for (key, value) in env {
        match value {
            Value::String(text) => pairs.push((key.clone(), text.clone())),
            _ => tracing::warn!("[session-env] dropping sessionEnv entry {:?}: its value is not a string", loggable_dropped_key(key)),
        }
    }
    pairs
}

/// The credential rows over the store, for the sync resolver. Every call blocks on the DB thread, so it runs on a blocking thread only.
pub struct StoreCredentialSources {
    store: Store,
    runtime: Handle,
}

impl StoreCredentialSources {
    pub fn new(store: Store, runtime: Handle) -> Self {
        Self { store, runtime }
    }
}

impl CredentialSourceStore for StoreCredentialSources {
    type Error = StoreError;

    fn list_sources(&self, project_id: &str) -> Result<Vec<CredentialSource>, StoreError> {
        let rows = self.runtime.block_on(self.store.credential_sources(project_id.to_owned()))?;
        Ok(rows
            .into_iter()
            .map(|row| CredentialSource {
                id: row.id,
                credential_env_var: row.credential_env_var,
                secret_blob: Secret::from(row.secret_blob),
                delivered_at: row.delivered_at,
            })
            .collect())
    }

    fn mark_undeliverable_and_audit(&self, source: &CredentialSource, project_id: &str) -> Result<bool, StoreError> {
        self.runtime.block_on(self.store.credential_mark_undeliverable(
            source.id.clone(),
            project_id.to_owned(),
            source.credential_env_var.clone(),
        ))
    }

    fn observe_key_health(&self, key_path: &Path) -> Result<Health, String> {
        self.runtime.block_on(observe_secret_key_health(&self.store, key_path))
    }
}

/// A session with no project gets no credentials, and nothing is read for it (`opts.projectId ? ... : {}`, host.ts:9923).
pub(crate) fn credential_env_blocking<S: CredentialSourceStore>(
    sources: &S,
    project_id: Option<&str>,
    key_path: &Path,
    key_missing: &KeyMissingLog,
) -> BTreeMap<String, Secret> {
    match project_id.filter(|id| !id.is_empty()) {
        Some(project) => resolve_credential_session_env(sources, project, key_path, key_missing),
        None => BTreeMap::new(),
    }
}

/// The project's delivered credentials, decrypted, read fresh for THIS spawn. Never fails a spawn: a read, a name or a decrypt that fails drops
/// what it covers (the resolver logs it), and a task that cannot finish delivers none.
pub async fn resolve_credential_env(
    store: &Store,
    loom_home: &Path,
    project_id: Option<&str>,
    key_missing: Arc<KeyMissingLog>,
) -> BTreeMap<String, Secret> {
    let sources = StoreCredentialSources::new(store.clone(), Handle::current());
    let (key_path, project) = (secret_key_path(loom_home), project_id.map(str::to_owned));
    match tokio::task::spawn_blocking(move || credential_env_blocking(&sources, project.as_deref(), &key_path, &key_missing)).await {
        Ok(env) => env,
        Err(error) => {
            tracing::error!(
                panicked = error.is_panic(),
                "[credential-session-env] the credential task did not finish - no credentials delivered"
            );
            BTreeMap::new()
        }
    }
}

#[cfg(test)]
mod tests;
