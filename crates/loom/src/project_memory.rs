//! A fresh start's project-memory recall: read the project's pinned and matching notes, resolve each note's linked Requests live, compose the framed
//! digest, and mark the notes that went in as retrieved. TS: `retrieveProjectMemoryForKickoff` (sessions/project-memory-recall.ts:916),
//! `annotateRequestLink(s)` (project-memory-request-links.ts) and `stampProjectMemoryDigest` (sessions/service.ts:3407).
//! @decision 15503722 — a never-drop drop is an error-level log, a routine overflow a warning; never fold the two into one line.
//! @decision fddd58ef — a related-tier drop is a warning, never an alarm: that tier never promised full inclusion.
//! @decision ea5fb00a — a linked Request id is stripped of control bytes before it is rendered; the store rejects them too, and neither layer alone suffices.

use std::collections::HashMap;

use loom_contract::config::MemoryConfig;
use loom_contract::control_chars::strip_control_chars;
use loom_contract::current_plan::slice_by_code_points;
use loom_contract::iso_date::parse_iso_ms;
use loom_contract::memory::ProjectMemoryEntry;
use loom_contract::number::js_trim;
use loom_contract::project_memory::{
    build_recall_query, compose_project_memory_digest, framed_project_memory, is_key_cited_in_text, partition_pinned_for_kickoff,
    pinned_pool_identity_input, ComposeInput, NEVER_DROP_TAG,
};
use loom_store::{Store, StoreError};
use sha2::{Digest, Sha256};

/// What a start gets from the project's memory: the framed digest (none when there is nothing to recall) and the stamp of the pinned pool it was drawn
/// from, which the session row keeps so a later resume can tell whether the pool changed.
pub struct MemoryRecall {
    pub framed: Option<String>,
    pub pool_stamp: String,
}

/// One Request's annotation line: its live state, or why it cannot be shown. A Request of another project is never described.
fn annotation(id: &str, found: Option<(String, String)>, project_id: &str, today: &str) -> String {
    let shown = strip_control_chars(id);
    match found {
        None => format!("[linked request {shown}: request not found — may be deleted]"),
        Some((owner, _)) if owner != project_id => format!("[linked request {shown}: not found in this project]"),
        Some((_, state)) => format!("[linked request {shown}: {} as of {today}]", state.to_uppercase()),
    }
}

async fn annotations(
    store: &Store,
    project_id: &str,
    notes: &[&ProjectMemoryEntry],
    now_iso: &str,
) -> Result<HashMap<String, Vec<String>>, StoreError> {
    let today = slice_by_code_points(now_iso, 10);
    let mut by_note = HashMap::new();
    for note in notes {
        let mut lines = Vec::new();
        for id in note.request_ids.iter().flatten() {
            lines.push(annotation(id, store.question_project_and_state(id.clone()).await?, project_id, today));
        }
        if !lines.is_empty() {
            by_note.insert(note.id.clone(), lines);
        }
    }
    Ok(by_note)
}

/// `sha256` of the pinned pool's identity, hex: what a fresh session's row is stamped with.
pub fn pool_stamp(all_pinned: &[ProjectMemoryEntry]) -> String {
    Sha256::digest(pinned_pool_identity_input(all_pinned).as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn log_drops(project_id: &str, kickoff: &str, composed: &loom_contract::project_memory::Composed, related_count: usize) {
    let (floor, rest, related) = (&composed.dropped_floor_keys, &composed.dropped_rest_keys, &composed.dropped_related_keys);
    if !floor.is_empty() {
        tracing::error!(project = project_id, count = floor.len(), keys = %floor.join(", "), "[project-memory] ALARM: \"{NEVER_DROP_TAG}\"-tagged pinned notes dropped for budget (broken guarantee)");
    }
    if !rest.is_empty() {
        tracing::warn!(project = project_id, count = rest.len(), keys = %rest.join(", "), "[project-memory] pinned notes dropped for budget");
    }
    if !related.is_empty() {
        tracing::warn!(project = project_id, count = related.len(), of = related_count, keys = %related.join(", "), "[project-memory] related notes dropped for budget");
    }
    let cited: Vec<&String> = floor.iter().chain(rest).chain(related).filter(|key| is_key_cited_in_text(kickoff, key)).collect();
    if !cited.is_empty() {
        let keys = cited.iter().map(|key| key.as_str()).collect::<Vec<_>>().join(", ");
        if cited.iter().any(|key| floor.contains(key)) {
            tracing::error!(project = project_id, count = cited.len(), %keys, "[project-memory] notes this kickoff cited by key were dropped for budget");
        } else {
            tracing::warn!(project = project_id, count = cited.len(), %keys, "[project-memory] notes this kickoff cited by key were dropped for budget");
        }
    }
}

/// The recall for a kickoff whose text is `kickoff_text` (the agent's own prompt on a fresh start). `task_title` narrows the related-tier query for a
/// tasked spawn. Touches the retrieval stamp of the notes that went in; a note dropped for budget was never retrieved into context.
pub async fn recall_for_kickoff(
    store: &Store,
    project_id: &str,
    kickoff_text: &str,
    task_title: Option<&str>,
    config: &MemoryConfig,
    now_iso: &str,
) -> Result<MemoryRecall, StoreError> {
    let all_pinned = store.memory_pinned(project_id.to_owned()).await?;
    let stamp = pool_stamp(&all_pinned);
    let pinned = partition_pinned_for_kickoff(&all_pinned, kickoff_text);
    let related_raw = if js_trim(kickoff_text).is_empty() {
        Vec::new()
    } else {
        let (query, source) = build_recall_query(kickoff_text, task_title);
        let found = store.memory_search(project_id.to_owned(), query, config.top_k.0 as i64).await?;
        tracing::info!(project = project_id, source = source.label(), matched = found.len(), "[project-memory] related-tier query");
        found
    };
    let related: Vec<ProjectMemoryEntry> = related_raw.into_iter().filter(|note| !pinned.iter().any(|p| p.id == note.id)).collect();
    if all_pinned.is_empty() && related.is_empty() {
        return Ok(MemoryRecall { framed: None, pool_stamp: stamp });
    }
    let shown: Vec<&ProjectMemoryEntry> = pinned.iter().chain(&related).collect();
    let annotations = annotations(store, project_id, &shown, now_iso).await?;
    let composed = compose_project_memory_digest(&ComposeInput {
        pinned: &pinned,
        related: &related,
        budget_tokens: config.budget_tokens.0,
        annotations: &annotations,
        kickoff_text,
        now_ms: parse_iso_ms(now_iso).unwrap_or(f64::NAN),
    });
    log_drops(project_id, kickoff_text, &composed, related.len());
    let framed = composed.digest.as_deref().map(framed_project_memory);
    if framed.is_some() {
        store.memory_touch_retrieved(composed.included_ids).await?;
    }
    Ok(MemoryRecall { framed, pool_stamp: stamp })
}
