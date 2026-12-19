//! The reserved setup home, found by its stable marker. TS: `projects/reserved-home-markers.ts` 15 to 129 (`resolveReservedHomeByMarker`,
//! `resolveSetupHome`), decisions a47dd144 and 5dff8d08.
//!
//! The ONE resolver of the setup home: the seeder and the first-run path must call [`setup_home`], never a second lookup. It writes only to
//! backfill a missing or bad marker the moment a name match is found, exactly as the reference does; it never creates a home.

use loom_contract::agent::Agent;
use loom_contract::enums::SessionRole;
use loom_contract::project::Project;
use loom_contract::session::Session;
use rusqlite::Connection;

use crate::seed::homes;
use crate::seed::setup::{AUDITOR_AGENT_MARKER, COMPANION_AGENT_MARKER, LEAD_AGENT_MARKER, OPERATOR_NAME};
use crate::{agents, meta, profiles, projects, sessions, Store, StoreError};

pub(crate) const SETUP_MARKER: &str = "setup.homeProjectId";
pub(crate) const PLATFORM_MARKER: &str = "platform.homeProjectId";
/// The setup home's name now, then before the rebrand.
pub(crate) const SETUP_NAMES: [&str; 2] = ["Platform", "Getting Started"];
pub(crate) const PLATFORM_NAMES: [&str; 1] = ["Loom Platform"];

/// A marked row is trusted only when it is reserved, is not the row the OTHER home's marker holds, and (while the other marker is unset) is not
/// both named like the other home AND shadowed by a distinct LIVE row of this home's primary name. A name match never takes the other marker's row.
fn resolve_by_marker(
    conn: &Connection,
    marker: &str,
    other_marker: &str,
    names: &[&str],
    other_names: &[&str],
) -> Result<Option<Project>, StoreError> {
    let other_id = meta::get(conn, other_marker)?;
    if let Some(marked_id) = meta::get(conn, marker)? {
        let marked = projects::get(conn, &marked_id)?;
        let collides_by_id = other_id.as_deref() == Some(marked_id.as_str());
        let looks_like_other = other_id.is_none() && marked.as_ref().is_some_and(|m| other_names.contains(&m.name.as_str()));
        let shadowed = match names.first() {
            Some(primary) if looks_like_other => projects::reserved_by_name(conn, primary)?.is_some_and(|row| row.id != marked_id),
            _ => false,
        };
        if let Some(marked) = marked.filter(|m| m.reserved && !collides_by_id && !shadowed) {
            return Ok(Some(marked));
        }
    }
    for name in names {
        if let Some(found) = projects::reserved_by_name_including_archived(conn, name)? {
            if other_id.as_deref() != Some(found.id.as_str()) {
                meta::set(conn, marker, &found.id)?;
                return Ok(Some(found));
            }
        }
    }
    Ok(None)
}

/// The reserved setup home, archived or not, or `None` before one is seeded.
pub(crate) fn setup_home(conn: &Connection) -> Result<Option<Project>, StoreError> {
    resolve_by_marker(conn, SETUP_MARKER, PLATFORM_MARKER, &SETUP_NAMES, &PLATFORM_NAMES)
}

/// The reserved platform home (`resolvePlatformHome`, `platform/seed.ts` 240), archived or not, or `None` before one is seeded. Same resolver, the other marker.
pub(crate) fn platform_home(conn: &Connection) -> Result<Option<Project>, StoreError> {
    resolve_by_marker(conn, PLATFORM_MARKER, SETUP_MARKER, &PLATFORM_NAMES, &SETUP_NAMES)
}

/// The reserved setup home unless it is archived (`resolveLiveSetupHome`): every runtime caller reads this, never `setup_home`.
pub(crate) fn live_setup_home(conn: &Connection) -> Result<Option<Project>, StoreError> {
    Ok(setup_home(conn)?.filter(|home| home.archived_at.is_none()))
}

/// The reserved platform home unless it is archived (`resolveLivePlatformHome`).
pub(crate) fn live_platform_home(conn: &Connection) -> Result<Option<Project>, StoreError> {
    Ok(platform_home(conn)?.filter(|home| home.archived_at.is_none()))
}

pub(crate) fn binds_platform_role(conn: &Connection, agent: &Agent) -> Result<bool, StoreError> {
    let Some(profile_id) = &agent.profile_id else { return Ok(false) };
    Ok(profiles::get(conn, profile_id)?.is_some_and(|p| p.role.as_ref().map(SessionRole::as_str) == Some("platform")))
}

/// The setup home's operator agent on a non-dev install (`resolveHomeLeadAgent`, `projects/live-lead-home.ts` 61 to 91, decision be9cb999), or `None`
/// on a dev install, with no live home, or when it cannot be told apart. In order: the lead marker when it names an agent of the home (any role);
/// else the ONE agent bound to a platform-role profile (the marker is re-stamped; two or more is `None`); else the agent named like the operator,
/// whatever its role (the marker is back-filled). It writes only the marker, so a caller already inside a store job gets a read and a repair in one.
pub(crate) fn resolve_home_lead_agent(conn: &Connection, dev: bool) -> Result<Option<Agent>, StoreError> {
    if dev {
        return Ok(None);
    }
    let Some(home) = live_setup_home(conn)? else { return Ok(None) };
    if let Some(marked) = homes::seeded_agent(conn, &home, LEAD_AGENT_MARKER)? {
        return Ok(Some(marked));
    }
    let in_home = agents::list(conn, &home.id)?;
    let mut platform_bound = Vec::new();
    for agent in &in_home {
        if binds_platform_role(conn, agent)? {
            platform_bound.push(agent);
        }
    }
    match platform_bound.as_slice() {
        [sole] => {
            meta::set(conn, LEAD_AGENT_MARKER, &sole.id)?;
            return Ok(Some((*sole).clone()));
        }
        [] => {}
        _ => return Ok(None),
    }
    let Some(named) = in_home.into_iter().find(|a| a.name == OPERATOR_NAME) else { return Ok(None) };
    if meta::get(conn, LEAD_AGENT_MARKER)?.as_deref() != Some(named.id.as_str()) {
        meta::set(conn, LEAD_AGENT_MARKER, &named.id)?;
    }
    Ok(Some(named))
}

/// Whether `agent_id` may run as the platform Lead (`isSanctionedPlatformLeadAgent`): always on a dev install; otherwise only the resolved lead
/// while its CURRENT profile role is platform.
pub(crate) fn is_sanctioned_platform_lead_agent(conn: &Connection, dev: bool, agent_id: &str) -> Result<bool, StoreError> {
    if dev {
        return Ok(true);
    }
    match resolve_home_lead_agent(conn, dev)? {
        Some(lead) if lead.id == agent_id => binds_platform_role(conn, &lead),
        _ => Ok(false),
    }
}

/// The names Loom's seeders find an agent of `project_id` by: the setup home's two operator names, and none in any other project.
pub(crate) fn reserved_agent_names(conn: &Connection, project_id: &str) -> Result<Vec<String>, StoreError> {
    let is_home = setup_home(conn)?.is_some_and(|home| home.id == project_id);
    Ok(if is_home { SETUP_AGENT_NAMES.iter().map(|n| (*n).to_owned()).collect() } else { Vec::new() })
}

/// The setup home's operator agent names, current then pre-rebrand (`NAME_KEYED_SETUP_HOME_AGENT_NAMES`, `setup/seed.ts` 690).
const SETUP_AGENT_NAMES: [&str; 2] = ["Platform", "Setup Assistant"];

/// What `GET /api/setup/home` and `GET /api/platform/home` answer from, read in ONE store job so the lead repair and the lists agree.
#[derive(Debug, Clone)]
pub struct HomePage {
    pub project: Project,
    pub agents: Vec<Agent>,
    /// Every live session of every agent above, agent by agent, most recently active first within each.
    pub live_sessions: Vec<Session>,
    /// The setup home only: the resolved operator, whether it may run as the Lead, and the two standing agents' ids.
    pub setup: Option<SetupFacts>,
}

#[derive(Debug, Clone)]
pub struct SetupFacts {
    pub lead: Option<Agent>,
    pub lead_sanctioned: bool,
    pub workspace_auditor_id: Option<String>,
    pub companion_id: Option<String>,
}

/// The live sessions of one agent (`liveSessions`): not archived, `live`, most recently active first.
pub(crate) fn live_sessions_of(conn: &Connection, agent_id: &str) -> Result<Vec<Session>, StoreError> {
    sessions::query(conn, "agent_id = ? AND archived_at IS NULL AND process_state = 'live' ORDER BY last_activity DESC", [agent_id])
}

fn page_of(conn: &Connection, project: Project, setup: Option<SetupFacts>) -> Result<HomePage, StoreError> {
    let agents = agents::list(conn, &project.id)?;
    let mut live_sessions = Vec::new();
    for agent in &agents {
        live_sessions.extend(live_sessions_of(conn, &agent.id)?);
    }
    Ok(HomePage { project, agents, live_sessions, setup })
}

fn setup_page(conn: &Connection, dev: bool) -> Result<Option<HomePage>, StoreError> {
    let Some(home) = live_setup_home(conn)? else { return Ok(None) };
    let lead = resolve_home_lead_agent(conn, dev)?;
    let lead_sanctioned = match &lead {
        Some(lead) => is_sanctioned_platform_lead_agent(conn, dev, &lead.id)?,
        None => false,
    };
    let standing = |key: &str| Ok::<_, StoreError>(homes::seeded_agent(conn, &home, key)?.map(|a| a.id));
    let facts = SetupFacts {
        lead,
        lead_sanctioned,
        workspace_auditor_id: standing(AUDITOR_AGENT_MARKER)?,
        companion_id: standing(COMPANION_AGENT_MARKER)?,
    };
    page_of(conn, home, Some(facts)).map(Some)
}

impl Store {
    pub async fn setup_home_project_id(&self) -> Result<Option<String>, StoreError> {
        self.call(|conn| Ok(setup_home(conn)?.map(|home| home.id))).await
    }

    /// The live setup home with its agents, live sessions, resolved lead and standing agents; `None` when no live home exists.
    pub async fn setup_home_page(&self, dev: bool) -> Result<Option<HomePage>, StoreError> {
        self.call(move |conn| setup_page(conn, dev)).await
    }

    /// The live platform home with its agents and live sessions; `None` when no live home exists (a non-dev install seeds none, but a stale dev home left in the database still resolves).
    pub async fn platform_home_page(&self) -> Result<Option<HomePage>, StoreError> {
        self.call(|conn| match live_platform_home(conn)? {
            Some(home) => page_of(conn, home, None).map(Some),
            None => Ok(None),
        })
        .await
    }

    pub async fn live_setup_home(&self) -> Result<Option<Project>, StoreError> {
        self.call(live_setup_home).await
    }

    pub async fn live_platform_home(&self) -> Result<Option<Project>, StoreError> {
        self.call(live_platform_home).await
    }

    /// `resolveHomeLeadAgent`: see [`resolve_home_lead_agent`]. `dev` is `LOOM_DEV`, passed by the caller.
    pub async fn home_lead_agent(&self, dev: bool) -> Result<Option<Agent>, StoreError> {
        self.call(move |conn| resolve_home_lead_agent(conn, dev)).await
    }

    pub async fn is_sanctioned_platform_lead_agent(&self, dev: bool, agent_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| is_sanctioned_platform_lead_agent(conn, dev, &agent_id)).await
    }

    /// Every live session of one agent, most recently active first (`db.liveSessions`).
    pub async fn agent_live_sessions(&self, agent_id: String) -> Result<Vec<Session>, StoreError> {
        self.call(move |conn| live_sessions_of(conn, &agent_id)).await
    }
}

#[cfg(test)]
mod tests;
