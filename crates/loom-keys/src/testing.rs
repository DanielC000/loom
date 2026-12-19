//! Test support: the reference vectors and a self-cleaning temp directory.

use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

pub(crate) fn vectors() -> serde_json::Value {
    serde_json::from_str(include_str!("../fixtures/vectors.json")).expect("vectors.json is valid JSON")
}

/// `encrypt_secret` on a host with no sealed rows, for the tests that are not about the sealed-row check.
pub(crate) fn encrypt_secret(plaintext: &str, key_path: &Path) -> Result<String, crate::KeysError> {
    crate::encrypt_secret(plaintext, &loom_contract::test_support::NO_SEALED_ROWS, key_path)
}

pub(crate) struct TempDir(PathBuf);

impl TempDir {
    pub(crate) fn key(&self) -> PathBuf {
        self.0.join("secret.key")
    }
}

impl Deref for TempDir {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(crate) fn temp_dir(tag: &str) -> TempDir {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!("lk-{tag}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    TempDir(dir)
}

/// An in-memory `SecretKeyStore`: `sealed` rows are plain connections named by index; `listed` replaces them with an exact list.
#[derive(Default)]
pub(crate) struct FakeKeyStore {
    pub(crate) meta: std::cell::RefCell<std::collections::HashMap<String, String>>,
    pub(crate) sealed: std::cell::RefCell<Vec<loom_contract::secret::Secret>>,
    pub(crate) listed: std::cell::RefCell<Option<Vec<loom_contract::secret_key::SealedRow>>>,
    pub(crate) effective: std::cell::RefCell<std::collections::HashSet<String>>,
    pub(crate) projects: std::cell::RefCell<std::collections::HashMap<String, String>>,
    pub(crate) sealed_fails: std::cell::Cell<bool>,
    pub(crate) set_fails: std::cell::Cell<bool>,
}

impl loom_contract::secret_key::SecretKeyStore for FakeKeyStore {
    fn meta_get(&self, key: &str) -> Result<Option<String>, loom_contract::secret_key::KeyStoreFault> {
        Ok(self.meta.borrow().get(key).cloned())
    }
    fn meta_set(&self, key: &str, value: &str) -> Result<(), loom_contract::secret_key::KeyStoreFault> {
        if self.set_fails.get() {
            return Err(loom_contract::secret_key::KeyStoreFault("meta write failed".into()));
        }
        self.meta.borrow_mut().insert(key.to_owned(), value.to_owned());
        Ok(())
    }
    fn meta_delete(&self, key: &str) -> Result<(), loom_contract::secret_key::KeyStoreFault> {
        self.meta.borrow_mut().remove(key);
        Ok(())
    }
    fn has_sealed_secret_rows(&self) -> Result<bool, loom_contract::secret_key::KeyStoreFault> {
        Ok(!self.sealed.borrow().is_empty() || self.listed.borrow().as_ref().is_some_and(|rows| !rows.is_empty()))
    }
    fn sealed_rows(&self) -> Result<Vec<loom_contract::secret_key::SealedRow>, loom_contract::secret_key::KeyStoreFault> {
        use loom_contract::secret_key::{KeyStoreFault, SealedKind, SealedRow};
        if self.sealed_fails.get() {
            return Err(KeyStoreFault("read failed".into()));
        }
        if let Some(rows) = self.listed.borrow().as_ref() {
            return Ok(rows.clone());
        }
        let sealed = self.sealed.borrow();
        let rows = sealed.iter().enumerate().map(|(i, blob)| SealedRow {
            kind: SealedKind::Connection,
            id: i.to_string(),
            name: i.to_string(),
            project_id: None,
            blob: blob.clone(),
            revoked: false,
        });
        Ok(rows.collect())
    }
    fn effective_delivered_ids(&self) -> Result<std::collections::HashSet<String>, loom_contract::secret_key::KeyStoreFault> {
        Ok(self.effective.borrow().clone())
    }
    fn project_name(&self, project_id: &str) -> Result<Option<String>, loom_contract::secret_key::KeyStoreFault> {
        Ok(self.projects.borrow().get(project_id).cloned())
    }
}
