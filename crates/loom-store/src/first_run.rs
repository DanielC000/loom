//! The first-run auto-launch gate of the home operator. TS: `setup/first-run.ts` 42 to 53 (`maybeAutoLaunchSetup`, up to the stamp), marker key line 13.
//!
//! The operator comes from `resolveHomeLeadAgent` (`projects/live-lead-home.ts` 61-91), which on a non-dev install back-fills the lead marker as TS does,
//! then from the name lookup (`first-run.ts` 49). The caller stamps (`Store::first_run_stamp`) before it launches anything.

use loom_contract::agent::Agent;
use rusqlite::Connection;

use crate::seed::setup::OPERATOR_NAME;
use crate::{agents, meta, projects, reserved_home, Store, StoreError};

/// `SETUP_FIRST_RUN_KEY`: daemon-global, so it outlives a restart and an emptied project list.
pub const FIRST_RUN_KEY: &str = "setup.firstRunLaunched";

#[derive(Debug, Clone, PartialEq)]
pub enum FirstRunGate {
    MarkerSet,
    HasProjects,
    AgentMissing,
    Ready(Box<Agent>),
}

fn gate(conn: &Connection, dev: bool) -> Result<FirstRunGate, StoreError> {
    if meta::get(conn, FIRST_RUN_KEY)?.is_some_and(|v| !v.is_empty()) {
        return Ok(FirstRunGate::MarkerSet);
    }
    if !projects::list_picker(conn)?.is_empty() {
        return Ok(FirstRunGate::HasProjects);
    }
    let Some(home) = reserved_home::live_setup_home(conn)? else { return Ok(FirstRunGate::AgentMissing) };
    let agent = match reserved_home::resolve_home_lead_agent(conn, dev)? {
        Some(agent) => Some(agent),
        None => agents::list(conn, &home.id)?.into_iter().find(|a| a.name == OPERATOR_NAME),
    };
    Ok(agent.map_or(FirstRunGate::AgentMissing, |a| FirstRunGate::Ready(Box::new(a))))
}

impl Store {
    pub async fn first_run_gate(&self, dev: bool) -> Result<FirstRunGate, StoreError> {
        self.call(move |conn| gate(conn, dev)).await
    }

    /// Spends the install's one auto-launch attempt: stamps the marker with the current time.
    pub async fn first_run_stamp(&self) -> Result<(), StoreError> {
        self.meta_set(FIRST_RUN_KEY.to_owned(), crate::iso_now()).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::seed::setup::LEAD_AGENT_MARKER;
    use crate::testing::{booted, insert_project, insert_row, mem};

    fn home_with_operator(conn: &Connection) {
        insert_row(conn, "projects", &[("id", "h"), ("name", "Platform"), ("reserved", "1"), ("created_at", "2026-01-01T00:00:00.000Z")]);
        insert_row(conn, "agents", &[("id", "op"), ("project_id", "h"), ("name", OPERATOR_NAME)]);
    }

    #[test]
    fn a_reserved_home_with_its_operator_is_ready_on_both_dev_states() {
        for dev in [false, true] {
            let conn = mem();
            home_with_operator(&conn);
            let FirstRunGate::Ready(agent) = gate(&conn, dev).unwrap() else { panic!("not ready, dev={dev}") };
            assert_eq!(agent.id, "op");
        }
    }

    /// TS `first-run.ts` 49 left half, `live-lead-home.ts` 66-83: a marked platform-role operator the owner renamed is found by the resolver, never by name,
    /// and a dev install has no resolver (`live-lead-home.ts` 62), so the name lookup finds nothing.
    #[test]
    fn a_renamed_platform_role_operator_is_found_by_the_resolver_on_a_non_dev_install_only() {
        let conn = mem();
        insert_row(&conn, "projects", &[("id", "h"), ("name", "Platform"), ("reserved", "1"), ("created_at", "2026-01-01T00:00:00.000Z")]);
        insert_row(&conn, "profiles", &[("id", "plat"), ("name", "plat"), ("role", "platform")]);
        insert_row(&conn, "agents", &[("id", "lead"), ("project_id", "h"), ("name", "Concierge"), ("profile_id", "plat")]);
        meta::set(&conn, LEAD_AGENT_MARKER, "lead").unwrap();
        let FirstRunGate::Ready(agent) = gate(&conn, false).unwrap() else { panic!("the resolver did not open the gate") };
        assert_eq!(agent.id, "lead");
        assert_eq!(gate(&conn, true).unwrap(), FirstRunGate::AgentMissing);
    }

    /// TS `first-run.ts` 43: an empty marker value is falsy, so it does not close the gate.
    #[test]
    fn an_empty_marker_does_not_close_the_gate() {
        let conn = mem();
        home_with_operator(&conn);
        meta::set(&conn, FIRST_RUN_KEY, "").unwrap();
        assert!(matches!(gate(&conn, false).unwrap(), FirstRunGate::Ready(_)));
    }

    #[test]
    fn a_set_marker_wins_over_everything() {
        let conn = mem();
        home_with_operator(&conn);
        meta::set(&conn, FIRST_RUN_KEY, "2026-01-01T00:00:00.000Z").unwrap();
        assert_eq!(gate(&conn, false).unwrap(), FirstRunGate::MarkerSet);
    }

    #[test]
    fn an_ordinary_project_closes_the_gate_but_an_archived_or_reserved_one_does_not() {
        let conn = mem();
        home_with_operator(&conn);
        insert_row(&conn, "projects", &[("id", "gone"), ("name", "gone"), ("archived_at", "2026-02-01T00:00:00.000Z")]);
        assert!(matches!(gate(&conn, false).unwrap(), FirstRunGate::Ready(_)));
        insert_project(&conn, "ordinary");
        assert_eq!(gate(&conn, false).unwrap(), FirstRunGate::HasProjects);
    }

    #[test]
    fn no_home_or_no_operator_leaves_the_gate_closed() {
        let conn = mem();
        assert_eq!(gate(&conn, false).unwrap(), FirstRunGate::AgentMissing);
        insert_row(&conn, "projects", &[("id", "h"), ("name", "Platform"), ("reserved", "1"), ("created_at", "2026-01-01T00:00:00.000Z")]);
        assert_eq!(gate(&conn, false).unwrap(), FirstRunGate::AgentMissing);
    }

    #[test]
    fn an_archived_home_is_no_home() {
        let conn = mem();
        home_with_operator(&conn);
        conn.execute("UPDATE projects SET archived_at = '2026-02-01T00:00:00.000Z' WHERE id = 'h'", []).unwrap();
        assert_eq!(gate(&conn, false).unwrap(), FirstRunGate::AgentMissing);
    }

    #[tokio::test]
    async fn the_stamp_is_a_parseable_time_under_the_marker_key() {
        let (store, _home) = booted("first-run-stamp").await;
        store.first_run_stamp().await.unwrap();
        let value = store.meta_get(FIRST_RUN_KEY.into()).await.unwrap().unwrap();
        assert!(value.ends_with('Z') && value.contains('T'), "{value}");
    }
}
