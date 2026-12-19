//! The reserved "Platform" setup home and its standing agents. TS: `setup/seed.ts` (`seedSetupHome`, `seedSetupProjectRename`,
//! `seedSetupAgentRename`, `seedSetupAuditorAgent`, `seedCompanionAgent`, `refreshSetupHomePromptsPristine`).
//!
//! The home is found by its id marker, never by name alone (decisions a47dd144, 5dff8d08): that resolver is `reserved_home::setup_home`, the only one.

use loom_contract::config::{column_key_for_role, resolve_kanban_columns};
use loom_contract::enums::SessionRole;
use loom_contract::number::JsNumber;
use loom_contract::seed_text::seed_text;
use loom_contract::task::Task;
use rusqlite::Connection;
use serde_json::Value;

use super::homes::{
    first_profile_id_named, free_agent_name, insert_home, migrate_seeded_marker, new_agent, refresh_pristine, reserved_home, seeded_agent,
    PristineSpec,
};
use crate::agents::{self, AgentPatch};
use crate::commondir::Walks;
use crate::reserved_home::{setup_home, PLATFORM_MARKER, SETUP_MARKER, SETUP_NAMES};
use crate::{meta, projects, repo, tasks, StoreError};

/// The operator agent's display name, and the one it had before the rebrand (`SETUP_AGENT_NAME`, `LEGACY_SETUP_AGENT_NAME`).
pub(crate) const OPERATOR_NAME: &str = "Platform";
const LEGACY_OPERATOR_NAME: &str = "Setup Assistant";
/// The profile the operator runs under on a dev install, and the one it runs under everywhere else (the full Platform Lead, card f437d4e9).
pub(super) const SETUP_PROFILE: &str = "Setup Assistant";
pub(super) const LEAD_PROFILE: &str = "Platform-lead";
const AUDITOR_NAME: &str = "Workspace Auditor";
const AUDITOR_PROFILE: &str = "Workspace Auditor";
const COMPANION_NAME: &str = "Companion";
const COMPANION_PROFILE: &str = "Companion";

/// The app_meta markers: the operator agent (stamped on a non-dev seed so the one-Lead guard resolves it), and the two standing agents.
pub(crate) const LEAD_AGENT_MARKER: &str = "setup.platformLeadAgentId";
pub(crate) const AUDITOR_AGENT_MARKER: &str = "setup.workspaceAuditorAgentId";
pub(crate) const COMPANION_AGENT_MARKER: &str = "setup.companionAgentId";

/// The column a card lands in on a home with this config: its board's `defaultLanding`, never a hardcoded key.
pub(super) fn landing_column(home_config: &Value) -> Result<String, StoreError> {
    let columns = resolve_kanban_columns(home_config.get("kanbanColumns"))
        .map_err(|_| StoreError::Unsupported("a project whose board columns do not parse"))?;
    let first = columns.first().and_then(|c| c.get("key")).and_then(Value::as_str);
    Ok(column_key_for_role(&columns, "defaultLanding").or(first).unwrap_or("backlog").to_owned())
}

/// A new p2 card for a home's board.
pub(super) fn card(project_id: &str, title: &str, body: &str, column: &str, position: usize, now: &str) -> Task {
    Task {
        id: crate::migrate::new_id(),
        project_id: project_id.to_owned(),
        title: title.to_owned(),
        body: body.to_owned(),
        column_key: column.to_owned(),
        position: JsNumber(position as f64),
        priority: "p2".to_owned(),
        held: false,
        deferred: false,
        deferred_until_task_id: None,
        parent_id: None,
        deferred_stuck: false,
        deferred_at: None,
        deferred_reason: None,
        deferred_items: Vec::new(),
        deferred_until_event: None,
        held_by: None,
        held_request_id: None,
        repo_key: None,
        merged_sha: None,
        merged_repo_key: None,
        merged_date: None,
        merged_verification: None,
        merged_stamp_source: None,
        created_at: now.to_owned(),
        updated_at: now.to_owned(),
        version: 1,
    }
}

/// Seed the home, its operator agent and the five-card checklist, once. Does nothing when a home resolves (live or archived, by marker or
/// name), so a rename, an edit or an archive is never clobbered. On a non-dev install the operator is seeded directly as the full Platform
/// Lead and the Lead marker is stamped at once; on a dev install it keeps the Setup Assistant shape. A missing bundled profile seeds the agent
/// with no profile. One transaction where TS makes separate writes: a crash cannot leave a home without its marker, agent or checklist.
pub(super) fn seed_setup_home(conn: &Connection, dev: bool, home: &str, walks: &Walks) -> Result<Vec<String>, StoreError> {
    if setup_home(conn)?.is_some() {
        return Ok(Vec::new());
    }
    let text = &seed_text().setup;
    repo::in_tx(conn, |tx| {
        let project = reserved_home(SETUP_NAMES[0], home);
        insert_home(tx, &project, SETUP_MARKER, walks)?;
        let (profile_name, prompt) = if dev { (SETUP_PROFILE, &text.assistant.current) } else { (LEAD_PROFILE, &text.lead.current) };
        let agent = new_agent(&project.id, OPERATOR_NAME, prompt, 0, first_profile_id_named(tx, profile_name)?);
        agents::insert(tx, &agent)?;
        if !dev {
            meta::set(tx, LEAD_AGENT_MARKER, &agent.id)?;
        }
        let column = landing_column(&project.config)?;
        for (i, c) in text.checklist.iter().enumerate() {
            tasks::insert(tx, &card(&project.id, &c.title, &c.body, &column, i, &project.created_at))?;
        }
        Ok(vec![format!("project:{}", project.name), format!("agent:{}", agent.name), format!("checklist:{}", text.checklist.len())])
    })
}

/// Rename an existing install's legacy "Getting Started" home to "Platform", BEFORE `seed_setup_home` (else that would mint a second, empty
/// home beside it). Once the setup marker is stamped this is permanently done, whatever the marked row is named now (decision 247d0977).
/// Before it: only the exact legacy literal on a reserved, live row, only when "Platform" is free, and never the row the platform marker holds.
pub(super) fn rename_legacy_home(conn: &Connection) -> Result<Option<String>, StoreError> {
    let [current, legacy] = SETUP_NAMES;
    if meta::get(conn, SETUP_MARKER)?.is_some() {
        return Ok(None);
    }
    if !projects::has_reserved(conn, Some(legacy))? || projects::has_reserved(conn, Some(current))? {
        return Ok(None);
    }
    let Some(home) = projects::reserved_by_name(conn, legacy)? else { return Ok(None) };
    if meta::get(conn, PLATFORM_MARKER)?.as_deref() == Some(home.id.as_str()) {
        return Ok(None);
    }
    projects::rename_row(conn, &home.id, current)?;
    Ok(Some(current.to_owned()))
}

/// Rename the home's operator agent from the legacy literal to "Platform": only the exact old name, and only an agent bound to a `setup`-role
/// profile, so a user-renamed agent or a stray namesake is left alone.
pub(super) fn rename_legacy_agent(conn: &Connection) -> Result<Option<String>, StoreError> {
    let Some(home) = setup_home(conn)? else { return Ok(None) };
    let Some(legacy) = agents::list(conn, &home.id)?.into_iter().find(|a| a.name == LEGACY_OPERATOR_NAME) else { return Ok(None) };
    let Some(profile_id) = &legacy.profile_id else { return Ok(None) };
    if crate::profiles::get(conn, profile_id)?.and_then(|p| p.role) != Some(SessionRole::Setup) {
        return Ok(None);
    }
    agents::update(conn, &legacy.id, &AgentPatch { name: Some(OPERATOR_NAME.to_owned()), ..AgentPatch::default() })?;
    Ok(Some(OPERATOR_NAME.to_owned()))
}

/// Seed one standing agent into the home, once, keyed by its id marker: a rename never seeds a second copy, an edit is kept, a deleted agent
/// is seeded again. Pins a pre-marker install's same-named agent first (one-shot). Returns the name it was seeded under.
fn seed_standing_agent(conn: &Connection, marker: &str, name: &str, profile: &str, prompt: &str) -> Result<Option<String>, StoreError> {
    let Some(home) = setup_home(conn)? else { return Ok(None) };
    migrate_seeded_marker(conn, &home, marker, name)?;
    if seeded_agent(conn, &home, marker)?.is_some() {
        return Ok(None);
    }
    repo::in_tx(conn, |tx| {
        let position = agents::list(tx, &home.id)?.len() as i64;
        let agent = new_agent(&home.id, &free_agent_name(tx, &home, name)?, prompt, position, first_profile_id_named(tx, profile)?);
        agents::insert(tx, &agent)?;
        meta::set(tx, marker, &agent.id)?;
        Ok(Some(agent.name))
    })
}

pub(super) fn seed_auditor_agent(conn: &Connection) -> Result<Option<String>, StoreError> {
    seed_standing_agent(conn, AUDITOR_AGENT_MARKER, AUDITOR_NAME, AUDITOR_PROFILE, &seed_text().setup.auditor.current)
}

pub(super) fn seed_companion_agent(conn: &Connection) -> Result<Option<String>, StoreError> {
    seed_standing_agent(conn, COMPANION_AGENT_MARKER, COMPANION_NAME, COMPANION_PROFILE, &seed_text().setup.companion.current)
}

/// Move the home's pristine bundled agents to their current prompt text (see `homes::refresh_pristine`). The operator is found by name, the
/// other two by their markers. Not gated by `dev`: an agent only matches when it already carries one of that agent's own prior texts.
pub(super) fn refresh_prompts_pristine(conn: &Connection) -> Result<Vec<String>, StoreError> {
    let Some(home) = setup_home(conn)? else { return Ok(Vec::new()) };
    let text = &seed_text().setup;
    let specs = [
        PristineSpec { agent_name: OPERATOR_NAME, marker_key: None, current: &text.lead.current, prior: &text.lead.prior },
        PristineSpec {
            agent_name: AUDITOR_NAME,
            marker_key: Some(AUDITOR_AGENT_MARKER),
            current: &text.auditor.current,
            prior: &text.auditor.prior,
        },
        PristineSpec {
            agent_name: COMPANION_NAME,
            marker_key: Some(COMPANION_AGENT_MARKER),
            current: &text.companion.current,
            prior: &text.companion.prior,
        },
    ];
    refresh_pristine(conn, &home, &specs)
}
