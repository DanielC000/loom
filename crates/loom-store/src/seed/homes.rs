//! What the setup and the platform seeders share: the reserved home row, the id markers of its standing agents, and the pristine-prompt refresh.
//! TS: `projects/reserved-home-markers.ts` 164 to 202, `setup/pristine-prompt-refresh.ts`, and the project literal both seeders build.

use loom_contract::agent::Agent;
use loom_contract::agent_name::{resolve_agent_name, unique_agent_name, NewNameScope, Sibling};
use loom_contract::project::Project;
use rusqlite::Connection;
use serde_json::json;

use crate::agents::{self, AgentPatch};
use crate::commondir::Walks;
use crate::project_write::{self, PinWrite};
use crate::time::iso_now;
use crate::{meta, migrate, StoreError};

/// A reserved home: no repository, `home` as both repo and vault path (a stable directory that is never a worktree), an empty config, and
/// `vaultOnly` so the two paths may be the same folder. Hidden from the picker; only a seeder mints one.
pub(super) fn reserved_home(name: &str, home: &str) -> Project {
    Project {
        id: migrate::new_id(),
        name: name.to_owned(),
        repo_path: home.to_owned(),
        vault_path: home.to_owned(),
        config: json!({}),
        created_at: iso_now(),
        archived_at: None,
        reserved: true,
        reference_repos: Vec::new(),
        no_gate_by_design: false,
        deny_globs: Vec::new(),
        repos: Vec::new(),
        vault_only: true,
    }
}

/// The ids of the profiles named `name`, in listing order.
fn profile_ids_named(conn: &Connection, name: &str) -> Result<Vec<String>, StoreError> {
    Ok(crate::profiles::list(conn)?.into_iter().filter(|p| p.name == name).map(|p| p.id).collect())
}

/// The id of the FIRST profile named `name` (the setup seeder's `.find`), or `None` (the agent is then seeded with no profile, so a seed never
/// fails for it).
pub(super) fn first_profile_id_named(conn: &Connection, name: &str) -> Result<Option<String>, StoreError> {
    Ok(profile_ids_named(conn, name)?.into_iter().next())
}

/// The id of the LAST profile named `name`: the platform seeder builds a name-to-id `Map`, so a later same-named profile overwrites an earlier one.
pub(super) fn last_profile_id_named(conn: &Connection, name: &str) -> Result<Option<String>, StoreError> {
    Ok(profile_ids_named(conn, name)?.pop())
}

pub(super) fn new_agent(project_id: &str, name: &str, prompt: &str, position: i64, profile_id: Option<String>) -> Agent {
    Agent {
        id: migrate::new_id(),
        project_id: project_id.to_owned(),
        name: name.to_owned(),
        startup_prompt: prompt.to_owned(),
        position,
        profile_id,
        endpoint: false,
        io_schema: serde_json::Value::Null,
        connections: Vec::new(),
        capabilities: Vec::new(),
    }
}

/// A standing agent of `home` found by the id its marker holds. Never writes and never looks at a name: a marker that is unset, dangling or
/// points outside the home finds nothing, and the seeder then seeds again.
pub(crate) fn seeded_agent(conn: &Connection, home: &Project, marker_key: &str) -> Result<Option<Agent>, StoreError> {
    let Some(id) = meta::get(conn, marker_key)? else { return Ok(None) };
    Ok(agents::get(conn, &id)?.filter(|agent| agent.project_id == home.id))
}

pub(super) fn migrated_key(marker_key: &str) -> String {
    format!("{marker_key}.nameMigrated")
}

/// One-shot per key: an install from before the marker may hold the standing agent only by its name, so pin the first match in the home when
/// the marker is unset, and record the sentinel whether or not anything matched. Once the sentinel is set no lookup falls back to a name, so an
/// agent a human makes later under the bundled name is never adopted. The pin and the sentinel land together.
pub(super) fn migrate_seeded_marker(conn: &Connection, home: &Project, marker_key: &str, name: &str) -> Result<(), StoreError> {
    let sentinel = migrated_key(marker_key);
    if meta::get(conn, &sentinel)?.is_some() {
        return Ok(());
    }
    crate::repo::in_tx(conn, |tx| {
        if meta::get(tx, marker_key)?.is_none() {
            let matches: Vec<Agent> = agents::list(tx, &home.id)?.into_iter().filter(|a| a.name == name).collect();
            if let Some(first) = matches.first() {
                if matches.len() > 1 {
                    tracing::warn!(
                        "[setup] {} agents named \"{name}\" in the setup home; pinning the first ({}) as the seeded one",
                        matches.len(),
                        first.id
                    );
                }
                meta::set(tx, marker_key, &first.id)?;
            }
        }
        meta::set(tx, &sentinel, &iso_now())
    })
}

/// The name a re-seeded standing agent is inserted under: the bundled `name` when free, else the first free numbered variant. A human may
/// hold the name, or its slug twin, by the time the next boot re-seeds a deleted agent. Never fails: past the suffix limit it falls back to `name`.
pub(super) fn free_agent_name(conn: &Connection, home: &Project, name: &str) -> Result<String, StoreError> {
    let scope = NewNameScope {
        siblings: agents::list(conn, &home.id)?.into_iter().map(|a| Sibling { id: a.id, name: a.name }).collect(),
        reserved_names: Vec::new(),
    };
    Ok(resolve_agent_name(name, &scope).or_else(|_| unique_agent_name(name, &scope, 2)).unwrap_or_else(|_| name.to_owned()))
}

/// What the refresh needs to know about one bundled agent: how to find it, and every text Loom shipped for it.
pub(super) struct PristineSpec<'a> {
    pub agent_name: &'a str,
    /// When set, the agent is the one this marker names (so a rename keeps being refreshed) and `agent_name` is not consulted.
    pub marker_key: Option<&'a str>,
    pub current: &'a str,
    pub prior: &'a [String],
}

/// Move each agent of ONE home whose stored prompt is byte-identical to a prior shipped value onto the spec's current text. A customized
/// prompt, one already current, and an agent no spec names are never touched. Marker-less on purpose: each edit adds a prior entry, so a
/// once-ever marker would strand every later one. Returns the names refreshed.
pub(super) fn refresh_pristine(conn: &Connection, home: &Project, specs: &[PristineSpec<'_>]) -> Result<Vec<String>, StoreError> {
    let mut refreshed = Vec::new();
    for agent in agents::list(conn, &home.id)? {
        let mut found = None;
        for spec in specs {
            let is_it = match spec.marker_key {
                Some(key) => meta::get(conn, key)?.as_deref() == Some(agent.id.as_str()),
                None => spec.agent_name == agent.name,
            };
            if is_it {
                found = Some(spec);
                break;
            }
        }
        let Some(spec) = found else { continue };
        if agent.startup_prompt == spec.current || !spec.prior.contains(&agent.startup_prompt) {
            continue;
        }
        agents::update(conn, &agent.id, &AgentPatch { startup_prompt: Some(spec.current.to_owned()), ..AgentPatch::default() })?;
        refreshed.push(agent.name);
    }
    Ok(refreshed)
}

/// Insert a new reserved home through the same pinning insert a project create uses, and stamp its marker, in the caller's transaction. A pin
/// another project holds on the home path refuses the seed (`insertProject` throws there), so nothing of the home is written.
pub(super) fn insert_home(conn: &Connection, project: &Project, marker_key: &str, walks: &Walks) -> Result<(), StoreError> {
    if let PinWrite::PinConflict(refusal) = project_write::insert_in_tx(conn, project, walks)? {
        return Err(StoreError::PinConflict(refusal));
    }
    meta::set(conn, marker_key, &project.id)
}
