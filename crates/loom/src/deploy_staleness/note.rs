//! The manager kickoff's deploy-staleness notice. TS: the `deployStaleNote` chain in `composeManagerStartupPrompt` (sessions/manager-prompt.ts).
//! It says nothing when the daemon is current or the check cannot apply (a packaged install), so a line that is nearly always present never trains
//! managers to skip it (decision 637558ca).

use super::{DeployStaleness, ReasonKind, StalenessSource};

/// One honest line for a start whose staleness read did not complete. It asserts neither stale nor current.
pub const DEPLOY_STALENESS_NOT_MEASURED_NOTICE: &str = "[loom:deploy-staleness-not-measured] Deploy staleness was not measured at spawn. This does NOT claim the daemon is current or stale; check `served_status`'s `deployStaleness` for the live answer.";

fn short(sha: &str) -> &str {
    sha.get(..8).unwrap_or(sha)
}

pub fn render_note(staleness: &DeployStaleness) -> String {
    match staleness {
        DeployStaleness::Measured(measured) if measured.stale => {
            let divergence = if measured.dist_ahead_of_process {
                " (the executable on disk was ALSO replaced after this process started, so restarting would additionally pick that up)"
            } else {
                ""
            };
            format!(
                "[loom:deploy-stale] ⚠️ THIS DAEMON PROCESS IS RUNNING STALE CODE. Mainline HEAD `{}` (committed {}) carries {} `crates`/`Cargo` \
                 commit(s) this process was NOT built with (it was built from `{}`{divergence}). Those changes are MERGED but NOT LIVE, for EVERY \
                 project this daemon serves. Don't assume a recently-merged daemon fix is in effect; a manager can bring it live via `daemon_restart`.",
                short(&measured.mainline_head_sha),
                measured.mainline_head_date,
                measured.commits_behind,
                short(&measured.built_sha),
            )
        }
        DeployStaleness::Unavailable { reason, kind: ReasonKind::CouldNotMeasure } => format!(
            "[loom:deploy-staleness-unknown] Could not determine whether this daemon is current, because {reason}. \
             This does NOT claim it is stale, only that the check failed. See `served_status`'s `deployStaleness`, or re-check later."
        ),
        _ => String::new(),
    }
}

/// The notice a manager start composes: the source's own read, rendered. A read that fails never fails the start: it renders the not-measured line,
/// or nothing when no read could ever apply here (a packaged install). TS: `preReadDeployStalenessForAgent`, then the composer's `undefined` case.
pub async fn prefetch_note(source: &dyn StalenessSource) -> String {
    match source.read().await {
        Ok(staleness) => render_note(&staleness),
        Err(_) if source.packaged() => String::new(),
        Err(_) => DEPLOY_STALENESS_NOT_MEASURED_NOTICE.to_owned(),
    }
}
