//! The one place the secret-key health observation is composed from the store job and the pure `loom_keys::observe_key_health`: boot, the
//! status route and every credential resolve call it, so there is one implementation. @decision 832463ae

use std::path::{Path, PathBuf};

use loom_keys::Health;
use loom_store::Store;

/// Observes the key file and the episode in ONE store job: the file read, the meta read and the meta write cannot interleave with
/// another observer's. The file read runs on the store's own thread, never the async runtime. The error is path-free text.
pub async fn observe_secret_key_health(store: &Store, key_path: &Path) -> Result<Health, String> {
    let key_path: PathBuf = key_path.to_owned();
    let now = loom_store::iso_now();
    store
        .secret_key_job(move |s| loom_keys::observe_key_health(s, &key_path, &now))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}
