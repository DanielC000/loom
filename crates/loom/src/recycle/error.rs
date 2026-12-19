//! Why a manager recycle did not happen, in the reference's own words: the tool answers `{error: <text>}` with exactly this text.

use loom_mcp::{RecycleRefusal, STORE_FAULT};
use loom_store::StoreError;

use crate::resume::{ResumeError, MANAGER_SESSION_BARRED};

#[derive(Debug, thiserror::Error)]
pub enum RecycleError {
    #[error("not a manager session")]
    NotManager,
    #[error("continuationPrompt must not be blank")]
    BlankContinuation,
    #[error("this manager has already been recycled — its successor is live")]
    AlreadyRecycled,
    #[error("the successor's startup prompt could not be composed — nothing was changed")]
    PromptNotComposed,
    #[error("project not found")]
    ProjectNotFound,
    #[error("agent not found")]
    AgentNotFound,
    #[error("{MANAGER_SESSION_BARRED}")]
    Barred,
    /// The successor could not be started; its row was unlinked and archived and `recycle_failed` filed under the predecessor.
    #[error("{0}")]
    SpawnFailed(String),
    /// A refusal with its own complete text (the halted successor's guard).
    #[error("{0}")]
    Refused(String),
    /// A step the recycle must not skip could not be recorded.
    #[error("the recycle could not be recorded: {0}")]
    Store(#[source] StoreError),
}

impl RecycleError {
    /// What the tool answers. A store fault keeps its cause in the daemon log and hands the agent only the crate's `STORE_FAULT` text.
    pub(super) fn into_refusal(self) -> RecycleRefusal {
        match self {
            RecycleError::Store(cause) => {
                tracing::error!(%cause, "[recycle] a manager recycle could not read or write the store");
                RecycleRefusal { message: STORE_FAULT.to_owned(), barred: false }
            }
            other => RecycleRefusal { barred: matches!(other, RecycleError::Barred), message: other.to_string() },
        }
    }
}

impl From<StoreError> for RecycleError {
    fn from(error: StoreError) -> Self {
        RecycleError::Store(error)
    }
}

impl From<ResumeError> for RecycleError {
    /// A spawn error keeps its own text; the refusals a recycle checks itself have their own variants above.
    fn from(error: ResumeError) -> Self {
        match error {
            ResumeError::ManagerBarred => RecycleError::Barred,
            ResumeError::AgentNotFound => RecycleError::AgentNotFound,
            ResumeError::ProjectNotFound => RecycleError::ProjectNotFound,
            ResumeError::Store(error) => RecycleError::Store(error),
            other => RecycleError::SpawnFailed(other.to_string()),
        }
    }
}

#[cfg(test)]
mod tests;
