use loom_contract::error::{Classify, ErrorKind};

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("database: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("stored json: {0}")]
    Json(#[from] serde_json::Error),
    #[error("home directory: {0}")]
    Io(#[from] std::io::Error),
    #[error("another daemon already holds this home ({0})")]
    HomeLocked(std::path::PathBuf),
    #[error("the home's lock file is a link ({0}): it could lock another home, so the claim refused it")]
    HomeLockLinked(std::path::PathBuf),
    #[error("the database thread is gone")]
    ThreadGone,
    #[error("a database call panicked")]
    Panicked,
    #[error("a write transaction was started inside another one")]
    NestedTransaction,
    #[error("a stored invariant would be broken: {0}")]
    Invariant(&'static str),
    #[error("not supported by this build: {0}")]
    Unsupported(&'static str),
    /// A stored bundled-profile snapshot the reference throws on while reading it; the text is that thrown error's.
    #[error("{0}")]
    ProfileSnapshot(String),
    /// A project insert refused because another project holds a commondir pin on one of its repos; the text is the refusal's.
    #[error("{0}")]
    PinConflict(String),
    /// A boot guard (`Store::boot_locked_guarded`, `take_backup_guarded`) refused to let the boot write.
    #[error("{0}")]
    Refused(GuardRefused),
}

/// What a boot guard refused with. The store only carries it: the caller that built the guard reads the cause back (`downcast`).
#[derive(Debug)]
pub struct GuardRefused(pub Box<dyn std::error::Error + Send + Sync>);

impl std::fmt::Display for GuardRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

impl From<GuardRefused> for StoreError {
    fn from(refused: GuardRefused) -> Self {
        Self::Refused(refused)
    }
}

/// A boot guard: called with the name of the point it stands at, right before a write the home must still be the claimed one for.
/// Asked on the DB thread right before it closes the connection for good: `false` means the home is not the one the connection was opened in, so the
/// connection is leaked (never closed) rather than closed. A permit that panics counts as `false`.
pub type ClosePermit = dyn Fn() -> bool + Send + Sync;

pub type BootGuard = dyn Fn(&'static str) -> Result<(), GuardRefused> + Send + Sync;

/// The check on a database handle right after SQLite opened it: called with the name of the point and the file the connection really holds, before
/// any statement runs on it. A refusal leaves the connection leaked, never closed (as `BootGuard`). @decision f7c02809 — a path assertion after the open
/// cannot tell which directory the open reached when the home was retargeted away and back; this sees the opened file.
pub type OpenedCheck = dyn Fn(&'static str, &loom_sqlite_handle::OpenedDb<'_>) -> Result<(), GuardRefused> + Send + Sync;

/// What `HomeAssert::claim` hands out: it keeps the home claimed while it lives, and nothing else is known of it.
pub type HomeClaim = Box<dyn Send>;

/// The home pin the boot took, as a runtime code path sees it: assert it as the first statement of the blocking job that writes under the home. The
/// implementor reads the boot's pin; a holder never takes a new one. Blocking, like `BootGuard`.
pub trait HomeAssert: Send + Sync {
    /// A share of the home claim, to move into the blocking job that writes under the home so the claim outlives the job, however late it ends (`run_in_home`).
    /// `None` once the boot released its pin (the store closed). Cheap and non-blocking: it clones a handle, it asserts nothing.
    fn claim(&self) -> Option<HomeClaim>;

    fn assert(&self, stage: &'static str) -> Result<(), GuardRefused>;

    /// `assert`, then the compare of the file `opened` really holds with the home (`OpenedCheck`).
    fn assert_opened(&self, stage: &'static str, opened: &loom_sqlite_handle::OpenedDb<'_>) -> Result<(), GuardRefused>;
}

/// `home` as the `BootGuard` that `take_backup_guarded` and the store open take.
#[allow(
    clippy::disallowed_methods,
    reason = "blocking fs check: the BootGuard is called as the first statement inside the job's spawn_blocking"
)]
pub fn boot_guard_of(home: std::sync::Arc<dyn HomeAssert>) -> std::sync::Arc<BootGuard> {
    std::sync::Arc::new(move |stage| home.assert(stage))
}

/// `home` as the `OpenedCheck` that `take_backup_guarded` and the store open take.
#[allow(
    clippy::disallowed_methods,
    reason = "blocking fs check: the OpenedCheck is called right after the open, inside the job's spawn_blocking"
)]
pub fn opened_check_of(home: std::sync::Arc<dyn HomeAssert>) -> std::sync::Arc<OpenedCheck> {
    std::sync::Arc::new(move |stage, opened| home.assert_opened(stage, opened))
}

/// The check that accepts every handle: what an unguarded caller passes.
pub fn no_opened_check() -> std::sync::Arc<OpenedCheck> {
    std::sync::Arc::new(|_, _| Ok(()))
}

impl StoreError {
    /// A write that SQLite refused because another row still names the one it removes.
    pub fn is_foreign_key_violation(&self) -> bool {
        matches!(self, Self::Sqlite(rusqlite::Error::SqliteFailure(e, _)) if e.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_FOREIGNKEY)
    }
}

impl Classify for StoreError {
    fn kind(&self) -> ErrorKind {
        match self {
            Self::Unsupported(_) => ErrorKind::Unsupported,
            Self::HomeLocked(_) => ErrorKind::Refusal("home_locked"),
            Self::HomeLockLinked(_) => ErrorKind::Refusal("home_lock_linked"),
            _ => ErrorKind::Fault,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;

    /// Refuses every assertion, naming the entry point and the stage it was asked at.
    struct Refuses;

    impl HomeAssert for Refuses {
        fn claim(&self) -> Option<HomeClaim> {
            None
        }

        fn assert(&self, stage: &'static str) -> Result<(), GuardRefused> {
            Err(GuardRefused(format!("assert at {stage}").into()))
        }

        fn assert_opened(&self, stage: &'static str, _opened: &loom_sqlite_handle::OpenedDb<'_>) -> Result<(), GuardRefused> {
            Err(GuardRefused(format!("assert_opened at {stage}").into()))
        }
    }

    #[test]
    fn a_refusal_propagates_through_the_boot_guard_adapter_with_its_stage() {
        let guard = boot_guard_of(Arc::new(Refuses));
        assert_eq!(guard("the backup").map_err(|refused| refused.to_string()), Err("assert at the backup".to_owned()));
    }

    #[test]
    fn a_refusal_propagates_through_the_opened_check_adapter_with_its_stage() {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        let check = opened_check_of(Arc::new(Refuses));
        let verdict = check("the DB opened", &loom_sqlite_handle::OpenedDb::of(&connection));
        assert_eq!(verdict.map_err(|refused| refused.to_string()), Err("assert_opened at the DB opened".to_owned()));
    }
}
