//! Whether this daemon process runs the code mainline carries: the sha compiled into the binary against the checkout's HEAD, by ancestry. TS:
//! `deploy-staleness.ts` (`computeDeployStalenessAsync`), `sessions/service.ts` `preReadDeployStalenessForAgent`, and the notice in `manager-prompt.ts`.
//! The design is docs/architecture.md §6.3: no build clock (`distBuiltAt`, `runningCodeBuiltAt`), `commitsBehind` by ancestry instead of committer date,
//! the executable's mtime against the process start for `distAheadOfProcess`.
//! @decision 5e30c4bd — never cache a read: every manager start asks git again. @decision bba7a8ec — the read is async and the composer only renders
//! it; a read that fails renders the not-measured notice, never a clean claim.
//! @decision 637558ca — only commits touching the daemon's own sources count (`RESTART_RELEVANT_PATHSPECS`), never docs, judge or scripts.

mod compute;
mod git;
mod note;
mod source;

pub use compute::{compute, BuiltFacts, GitReadError, GitReader, RESTART_RELEVANT_PATHSPECS};
pub use git::CanonicalReader;
pub use note::{prefetch_note, render_note, DEPLOY_STALENESS_NOT_MEASURED_NOTICE};
pub use source::{resolve_repo_root, GitStalenessSource, Packaged, StalenessReadFailed, StalenessSource};

/// Whether staleness could ever be measured here: `NotApplicable` is a packaged install (no checkout) and stays silent; `CouldNotMeasure` is a step
/// that failed and is said out loud (decision d3d4d432).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReasonKind {
    NotApplicable,
    CouldNotMeasure,
}

/// A measured answer. `stale` is `commits_behind > 0` unless the shipped paths are byte-identical to the running build's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Measured {
    pub stale: bool,
    pub commits_behind: u64,
    pub mainline_head_sha: String,
    pub mainline_head_date: String,
    pub dist_ahead_of_process: bool,
    pub built_sha: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeployStaleness {
    Measured(Measured),
    Unavailable { reason: String, kind: ReasonKind },
}

#[cfg(test)]
pub(crate) mod tests;
