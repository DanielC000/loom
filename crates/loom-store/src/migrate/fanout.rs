//! One-shot fan-out of every profile credential grant onto the agents bound to that profile. Resolution is
//! agent-only afterwards, so a boot where this did not run leaves every agent without grants.
//! @decision afe1bc90 — never re-run it (the marker is the guard), never clear the profile columns, and write the
//! exemption record only inside this transaction.

use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection};
use serde_json::{json, Map, Value};

use super::meta;
use crate::StoreError;

type Grant = Value;
type ProfileRow = (String, String, Option<String>, Option<String>, Option<String>);

struct Agent {
    id: String,
    project_id: String,
    name: String,
    connections: Vec<String>,
    capabilities: Vec<Grant>,
}

pub(super) fn profile_credential_grants_to_agents(conn: &Connection) -> Result<(), StoreError> {
    if meta::get(conn, meta::CREDENTIAL_GRANT_FANOUT_MARKER)?.is_some() {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    let at = meta::now_iso(&tx)?;
    let scopes = connection_scopes(&tx)?;
    let mut exemptions = Map::new();
    let mut profiles_out = Vec::new();
    let mut agents_updated = 0usize;

    let profiles: Vec<ProfileRow> = tx
        .prepare("SELECT id, name, role, connections, capabilities FROM profiles ORDER BY name, id")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?
        .collect::<Result<_, _>>()?;
    for (profile_id, profile_name, role, conns, caps) in profiles {
        let p_conns = parse_connections(conns.as_deref());
        let p_caps = profile_grants(caps.as_deref());
        if p_conns.is_empty() && p_caps.is_empty() {
            continue;
        }
        let agents = bound_agents(&tx, &profile_id)?;
        let mut agent_entries = Vec::new();
        for agent in &agents {
            let dead = |id: &str| matches!(scopes.get(id), Some(Some(scope)) if *scope != agent.project_id);
            let union_c = dedup(p_conns.iter().chain(&agent.connections).cloned());
            let union_k = union_grants(&p_caps, &agent.capabilities);
            let (mut dropped, mut stripped) = (Vec::new(), Vec::new());
            let kept_c: Vec<String> = union_c
                .into_iter()
                .filter(|id| {
                    let drop = dead(id);
                    if drop {
                        dropped.push(json!({ "kind": "connection", "connectionId": id }));
                    }
                    !drop
                })
                .collect();
            let kept_k: Vec<Grant> = union_k
                .into_iter()
                .map(|g| match str_field(&g, "connectionId").filter(|c| !c.is_empty() && dead(c)) {
                    Some(connection_id) => {
                        stripped.push(json!({ "slug": g.get("slug"), "connectionId": connection_id }));
                        let mut bare = Map::new();
                        if let Some(slug) = g.get("slug") {
                            bare.insert("slug".into(), slug.clone());
                        }
                        Value::Object(bare)
                    }
                    None => g,
                })
                .collect();
            let dangling = dedup(
                kept_c
                    .iter()
                    .cloned()
                    .chain(kept_k.iter().filter_map(|g| str_field(g, "connectionId")).filter(|c| !c.is_empty()))
                    .filter(|id| !scopes.contains_key(id)),
            );
            tx.execute(
                "UPDATE agents SET connections = ?, capabilities = ? WHERE id = ?",
                params![serde_json::to_string(&kept_c)?, serde_json::to_string(&kept_k)?, agent.id],
            )?;
            agents_updated += 1;
            let moved_c: Vec<&String> = kept_c.iter().filter(|id| p_conns.contains(id)).collect();
            let moved_k: Vec<&Grant> = kept_k.iter().filter(|g| p_caps.iter().any(|pg| pg.get("slug") == g.get("slug"))).collect();
            if role.is_none() {
                let own_slugs: Vec<Option<&Value>> = agent.capabilities.iter().map(|g| g.get("slug")).collect();
                let ex_c: Vec<&&String> = moved_c.iter().filter(|id| !agent.connections.contains(**id)).collect();
                let ex_k: Vec<Option<&Value>> = moved_k.iter().map(|g| g.get("slug")).filter(|s| !own_slugs.contains(s)).collect();
                if !ex_c.is_empty() || !ex_k.is_empty() {
                    exemptions.insert(agent.id.clone(), json!({ "connections": ex_c, "capabilities": ex_k }));
                }
            }
            agent_entries.push(json!({
                "agentId": agent.id, "agentName": agent.name, "projectId": agent.project_id,
                "movedConnections": moved_c, "movedCapabilities": moved_k,
                "droppedCrossProject": dropped, "strippedCapabilityBindings": stripped, "dangling": dangling,
            }));
        }
        profiles_out.push(json!({
            "profileId": profile_id, "profileName": profile_name, "orphaned": agents.is_empty(),
            "profileConnections": p_conns, "profileCapabilities": p_caps, "agents": agent_entries,
        }));
    }
    let profile_count = profiles_out.len();
    let summary = json!({ "v": 1, "at": at, "profiles": profiles_out });
    meta::set(&tx, meta::CREDENTIAL_GRANT_FANOUT_EXEMPT_KEY, &json!({ "v": 1, "agents": exemptions }).to_string())?;
    meta::set(&tx, meta::CREDENTIAL_GRANT_FANOUT_SUMMARY_KEY, &summary.to_string())?;
    meta::set(&tx, meta::CREDENTIAL_GRANT_FANOUT_MARKER, &at)?;
    tx.commit()?;
    if profile_count > 0 {
        tracing::info!(profile_count, agents_updated, "credential-grant fan-out");
    }
    Ok(())
}

fn connection_scopes(conn: &Connection) -> Result<HashMap<String, Option<String>>, StoreError> {
    Ok(conn.prepare("SELECT id, project_id FROM connections")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?)
}

fn bound_agents(conn: &Connection, profile_id: &str) -> Result<Vec<Agent>, StoreError> {
    Ok(conn
        .prepare(
            "SELECT id, project_id, name, connections, capabilities FROM agents WHERE profile_id = ? ORDER BY project_id, position, id",
        )?
        .query_map([profile_id], |r| {
            let conns: Option<String> = r.get(3)?;
            let caps: Option<String> = r.get(4)?;
            Ok(Agent {
                id: r.get(0)?,
                project_id: r.get(1)?,
                name: r.get(2)?,
                connections: parse_connections(conns.as_deref()),
                capabilities: parse_array(caps.as_deref()),
            })
        })?
        .collect::<Result<_, _>>()?)
}

fn parse_array(text: Option<&str>) -> Vec<Value> {
    match serde_json::from_str(text.filter(|t| !t.is_empty()).unwrap_or("[]")) {
        Ok(Value::Array(items)) => items,
        _ => Vec::new(),
    }
}

fn parse_connections(text: Option<&str>) -> Vec<String> {
    parse_array(text).into_iter().filter_map(|v| v.as_str().map(str::to_owned)).collect()
}

/// Only a profile's own grants are filtered to those with a string slug; an agent's are carried as stored.
fn profile_grants(text: Option<&str>) -> Vec<Grant> {
    let mut grants = parse_array(text);
    grants.retain(|g| g.get("slug").is_some_and(Value::is_string));
    grants
}

fn str_field(grant: &Value, key: &str) -> Option<String> {
    grant.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn dedup(items: impl Iterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    items.filter(|i| seen.insert(i.clone())).collect()
}

fn union_grants(profile: &[Grant], agent: &[Grant]) -> Vec<Grant> {
    let mut seen = HashSet::new();
    profile.iter().chain(agent).filter(|g| seen.insert(g.get("slug").map(Value::to_string))).cloned().collect()
}
