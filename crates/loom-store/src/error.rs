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
}

impl Classify for StoreError {
    fn kind(&self) -> ErrorKind {
        match self {
            Self::Unsupported(_) => ErrorKind::Unsupported,
            Self::HomeLocked(_) => ErrorKind::Refusal("home_locked"),
            _ => ErrorKind::Fault,
        }
    }
}
