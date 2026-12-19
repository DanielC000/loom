//! What an agent sees of a stored row: an explicit allow-list of fields, in the reference's order, never the serialised struct. A field the list does not name never
//! reaches an MCP surface, so a field added to a row later (a session's `codexProvider`, say) is withheld until someone adds it here on purpose.

use loom_contract::agent::{Agent, Profile};
use loom_contract::project::Project;
use loom_contract::session::SessionListItem;
use loom_store::mask::{redact_alert_webhook_in_config, redact_session_env_in_config};
use serde::Serialize;
use serde_json::{Map, Value};

use crate::output::units;

const PROJECT_FIELDS: [&str; 13] = [
    "id",
    "name",
    "repoPath",
    "vaultPath",
    "referenceRepos",
    "repos",
    "config",
    "createdAt",
    "archivedAt",
    "reserved",
    "noGateByDesign",
    "denyGlobs",
    "vaultOnly",
];

const AGENT_FIELDS: [&str; 10] =
    ["id", "projectId", "name", "startupPrompt", "position", "profileId", "endpoint", "ioSchema", "connections", "capabilities"];

const PROFILE_FIELDS: [&str; 15] = [
    "id",
    "name",
    "role",
    "description",
    "allowDelta",
    "skills",
    "model",
    "icon",
    "browserTesting",
    "documentConversion",
    "restrictedTools",
    "noCommit",
    "vaultWrite",
    "harness",
    "codexProvider",
];

/// The `full:true` session row. `codexProvider`, `cutBaseSha`, `reviewOfTaskId`, `reachedReadyAt` and `forcedPlain` are internal spawn and merge plumbing and are absent.
const SESSION_FIELDS: [&str; 45] = [
    "id",
    "projectId",
    "agentId",
    "engineSessionId",
    "title",
    "cwd",
    "processState",
    "resumability",
    "busy",
    "createdAt",
    "lastActivity",
    "lastError",
    "role",
    "parentSessionId",
    "taskId",
    "worktreePath",
    "branch",
    "reviewBaseSha",
    "repoKey",
    "gen",
    "recycledFrom",
    "ctxInputTokens",
    "ctxTurns",
    "turnSeq",
    "ctxUpdatedAt",
    "model",
    "rateLimitedUntil",
    "rateLimitDeadline",
    "rateLimitBailedAt",
    "contextExhaustedAt",
    "browserTesting",
    "documentConversion",
    "restrictedTools",
    "noCommit",
    "skills",
    "connections",
    "vaultWrite",
    "companionLeadMode",
    "capabilities",
    "archivedAt",
    "pendingMerge",
    "scheduledSpawn",
    "harness",
    "projectName",
    "agentName",
];

const SESSION_SUMMARY_FIELDS: [&str; 15] = [
    "id",
    "projectId",
    "projectName",
    "agentId",
    "agentName",
    "role",
    "processState",
    "busy",
    "archivedAt",
    "createdAt",
    "lastActivity",
    "model",
    "ctxInputTokens",
    "ctxTurns",
    "turnSeq",
];

const AGENT_SUMMARY_FIELDS: [&str; 6] = ["id", "projectId", "name", "position", "profileId", "endpoint"];

fn row(value: &impl Serialize) -> Map<String, Value> {
    match serde_json::to_value(value) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    }
}

/// The named keys of `row`, in the order named; a key the row lacks is absent, as a field the reference leaves undefined is.
fn pick(row: &Map<String, Value>, keys: &[&str]) -> Map<String, Value> {
    keys.iter().filter_map(|k| row.get(*k).map(|v| ((*k).to_owned(), v.clone()))).collect()
}

/// A project with its delivered secrets masked: `sessionEnv` values and the alert webhook URL.
pub fn project_fields(project: &Project) -> Value {
    let mut picked = pick(&row(project), &PROJECT_FIELDS);
    picked.insert("config".into(), redact_alert_webhook_in_config(&redact_session_env_in_config(&project.config)));
    Value::Object(picked)
}

pub fn agent_fields(agent: &Agent) -> Value {
    Value::Object(pick(&row(agent), &AGENT_FIELDS))
}

/// A profile as an agent reads it: an unset `harness` reads `null`.
pub fn profile_fields(profile: &Profile) -> Value {
    Value::Object(pick(&with_harness(row(profile)), &PROFILE_FIELDS))
}

/// The row with an unset `harness` as `null`, so it keeps its place in the picked order.
fn with_harness(mut row: Map<String, Value>) -> Map<String, Value> {
    row.entry("harness").or_insert(Value::Null);
    row
}

pub fn agent_summary(agent: &Agent) -> Value {
    Value::Object(pick(&row(agent), &AGENT_SUMMARY_FIELDS))
}

pub fn session_summary(session: &SessionListItem) -> Value {
    Value::Object(pick(&row(session), &SESSION_SUMMARY_FIELDS))
}

pub fn session_full(session: &SessionListItem) -> Value {
    Value::Object(pick(&with_harness(row(session)), &SESSION_FIELDS))
}

/// The shortest id prefix that resolves, the short id Loom shows everywhere.
const MIN_ID_PREFIX_LEN: usize = 8;

/// Resolves `reference` against `candidates` as a full id or an unambiguous id prefix. An exact id always wins; a shorter non-exact reference resolves to nothing.
pub fn resolve_id_prefix<T: Clone>(candidates: &[T], id_of: impl Fn(&T) -> &str, reference: &str, label: &str) -> Result<T, String> {
    if let Some(exact) = candidates.iter().find(|c| id_of(c) == reference) {
        return Ok(exact.clone());
    }
    if units(reference) >= MIN_ID_PREFIX_LEN {
        let matches: Vec<&T> = candidates.iter().filter(|c| id_of(c).starts_with(reference)).collect();
        match matches.as_slice() {
            [one] => return Ok((*one).clone()),
            [] => {}
            many => {
                let ids: Vec<&str> = many.iter().map(|c| id_of(c)).collect();
                return Err(format!(
                    "ambiguous {label} id-prefix '{reference}' — it matches {}; pass more characters or the full id",
                    ids.join(", ")
                ));
            }
        }
    }
    Err(format!("{label} not found"))
}

/// One page of a list read: the rows after `offset`, at most `limit`.
pub fn page<T>(rows: Vec<T>, offset: Option<u64>, limit: Option<u64>) -> Vec<T> {
    let skip = usize::try_from(offset.unwrap_or(0)).unwrap_or(usize::MAX);
    let take = limit.map_or(usize::MAX, |l| usize::try_from(l).unwrap_or(usize::MAX));
    rows.into_iter().skip(skip).take(take).collect()
}

/// A list read's answer: the bare page when the whole matching set fitted one page and the caller did not page explicitly, otherwise a page envelope.
pub fn list_answer(
    key: &str,
    page: Vec<Value>,
    total: usize,
    offset: Option<u64>,
    limit: Option<u64>,
    effective_limit: Option<u64>,
) -> Value {
    let off = offset.unwrap_or(0);
    let returned = page.len();
    let consumed = off.saturating_add(returned as u64);
    let next = effective_limit.is_some() && consumed < total as u64;
    if offset.is_none() && limit.is_none() && !next {
        return Value::Array(page);
    }
    let mut out = Map::new();
    out.insert(key.to_owned(), Value::Array(page));
    out.insert("total".into(), total.into());
    out.insert("returned".into(), returned.into());
    out.insert("offset".into(), off.into());
    out.insert("nextOffset".into(), if next { consumed.into() } else { Value::Null });
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn ids() -> Vec<String> {
        ["aaaaaaaa-1", "aaaaaaaa-2", "bbbbbbbb-1", "cc"].map(str::to_owned).to_vec()
    }

    fn resolve(reference: &str) -> Result<String, String> {
        resolve_id_prefix(&ids(), String::as_str, reference, "agent")
    }

    #[test]
    fn an_exact_id_wins_at_any_length_and_a_unique_prefix_resolves() {
        assert_eq!(resolve("cc").unwrap(), "cc");
        assert_eq!(resolve("bbbbbbbb").unwrap(), "bbbbbbbb-1");
        assert_eq!(resolve("aaaaaaaa-1").unwrap(), "aaaaaaaa-1");
    }

    #[test]
    fn an_ambiguous_prefix_names_every_candidate_and_a_short_or_unknown_one_is_not_found() {
        assert_eq!(
            resolve("aaaaaaaa").unwrap_err(),
            "ambiguous agent id-prefix 'aaaaaaaa' — it matches aaaaaaaa-1, aaaaaaaa-2; pass more characters or the full id"
        );
        assert_eq!(resolve("bbbbbbb").unwrap_err(), "agent not found", "seven characters is too short to prefix-match");
        assert_eq!(resolve("zzzzzzzz").unwrap_err(), "agent not found");
        assert_eq!(resolve("").unwrap_err(), "agent not found");
    }

    #[test]
    fn a_page_skips_then_takes() {
        assert_eq!(page(vec![1, 2, 3, 4], None, None), [1, 2, 3, 4]);
        assert_eq!(page(vec![1, 2, 3, 4], Some(1), Some(2)), [2, 3]);
        assert_eq!(page(vec![1, 2, 3, 4], Some(9), None), Vec::<i32>::new());
    }

    #[test]
    fn a_read_that_fitted_one_page_and_was_not_paged_answers_a_bare_array() {
        assert_eq!(list_answer("agents", vec![json!(1)], 1, None, None, Some(100)), json!([1]));
        assert_eq!(list_answer("agents", vec![json!(1), json!(2)], 2, None, None, None), json!([1, 2]));
    }

    #[test]
    fn a_capped_or_explicitly_paged_read_answers_an_envelope_with_the_next_offset() {
        assert_eq!(
            list_answer("agents", vec![json!(1)], 3, None, None, Some(1)),
            json!({"agents": [1], "total": 3, "returned": 1, "offset": 0, "nextOffset": 1})
        );
        assert_eq!(
            list_answer("agents", vec![json!(3)], 3, Some(2), Some(5), Some(5)),
            json!({"agents": [3], "total": 3, "returned": 1, "offset": 2, "nextOffset": null})
        );
        assert_eq!(
            list_answer("sessions", vec![], 0, Some(0), None, None),
            json!({"sessions": [], "total": 0, "returned": 0, "offset": 0, "nextOffset": null})
        );
    }
}
