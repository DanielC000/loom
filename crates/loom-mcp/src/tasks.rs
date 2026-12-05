//! `tasks_get` and `tasks_list`: pure functions from a project's task snapshot and the call arguments to the tool's output.

use loom_contract::task::{IdMatch, Task, TaskGraph};
use loom_store::TaskContext;
use serde::Deserialize;
use serde_json::{json, Map, Value};

/// Output above this many UTF-16 units would be spilled to a scratch file by the reference daemon.
const INLINE_BUDGET_UNITS: usize = 48_000;
const DEFAULT_LIST_CAP: u64 = 100;

/// What a tool call answers: the text of one content block, or a refusal that is a tool error.
#[derive(Debug, PartialEq)]
pub enum ToolOutput {
    Text(String),
    Error(String),
}

fn data(v: &Value) -> ToolOutput {
    ToolOutput::Text(v.to_string())
}

fn refusal(message: impl Into<String>) -> ToolOutput {
    data(&json!({ "error": message.into() }))
}

fn unsupported(what: &str) -> ToolOutput {
    ToolOutput::Error(format!("not supported by this build yet: {what}"))
}

fn units(s: &str) -> usize {
    s.encode_utf16().count()
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct GetArgs {
    id: Option<String>,
    task_id: Option<String>,
    /// Accepted and ignored: the project always comes from the session.
    #[serde(rename = "projectId")]
    _project_id: Option<serde::de::IgnoredAny>,
    fields: Option<Vec<String>>,
    body_grep: Option<String>,
    body_slice: Option<(u64, u64)>,
}

impl GetArgs {
    /// The card reference the caller named, by either spelling.
    pub fn reference(&self) -> Option<&str> {
        self.id.as_deref().or(self.task_id.as_deref())
    }
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
pub enum Priority {
    #[serde(rename = "p0")]
    P0,
    #[serde(rename = "p1")]
    P1,
    #[serde(rename = "p2")]
    P2,
    #[serde(rename = "p3")]
    P3,
}

impl Priority {
    fn parse(s: &str) -> Option<Self> {
        serde_json::from_value(json!(s)).ok()
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ListArgs {
    columns: Option<Vec<String>>,
    exclude_done: Option<bool>,
    include_body: Option<bool>,
    min_priority: Option<Priority>,
    id_prefix: Option<String>,
    title_contains: Option<String>,
    parent_id: Option<String>,
    ready: Option<bool>,
    limit: Option<u64>,
    offset: Option<u64>,
    counts_only: Option<bool>,
    fields: Option<Vec<String>>,
}

/// Keeps only the named top-level keys, in the order they were asked for; an unknown name is silently absent, and `id` is not added.
fn pick_fields(row: Map<String, Value>, fields: &Option<Vec<String>>) -> Map<String, Value> {
    match fields {
        Some(f) if !f.is_empty() => f.iter().filter_map(|k| row.get(k).map(|v| (k.clone(), v.clone()))).collect(),
        _ => row,
    }
}

fn task_map(t: &Task) -> Map<String, Value> {
    match serde_json::to_value(t) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    }
}

/// A card as the task tools show it: the raw `mergedVerification` is renamed, `mergedStampSource` never leaves the daemon, and no git
/// ship state is resolved. A tier a read-time scan cached (a marker is set) was not recorded at merge, so it reads `null`.
fn card(t: &Task) -> Map<String, Value> {
    let mut m = task_map(t);
    let verification = m.shift_remove("mergedVerification").unwrap_or(Value::Null);
    let scanned = m.shift_remove("mergedStampSource").is_some_and(|source| source.as_str().is_some_and(|s| !s.is_empty()));
    m.insert("merged".into(), Value::Null);
    m.insert("mergedVerificationAtMerge".into(), if scanned { Value::Null } else { verification });
    m
}

fn summary(full: &Map<String, Value>) -> Map<String, Value> {
    const KEYS: [&str; 16] = [
        "id",
        "title",
        "columnKey",
        "position",
        "priority",
        "updatedAt",
        "merged",
        "repoKey",
        "deferred",
        "deferredUntilTaskId",
        "deferredStuck",
        "deferredAt",
        "deferredReason",
        "held",
        "heldBy",
        "parentId",
    ];
    KEYS.iter().filter_map(|k| full.get(*k).map(|v| ((*k).to_owned(), v.clone()))).collect()
}

/// The body excerpt a caller asked for, with the length of the body it was taken from.
fn excerpt(card: &mut Map<String, Value>, args: &GetArgs) {
    let body = card.get("body").and_then(Value::as_str).unwrap_or_default().to_owned();
    let full_len = units(&body);
    let mut grep_matches = None;
    if let Some(needle) = &args.body_grep {
        let needle = needle.to_lowercase();
        let hits: Vec<&str> = body.split('\n').filter(|l| l.to_lowercase().contains(&needle)).collect();
        card.insert("body".into(), json!(hits.join("\n")));
        grep_matches = Some(hits.len());
    } else if let Some((start, end)) = args.body_slice {
        let u: Vec<u16> = body.encode_utf16().collect();
        let (start, end) =
            (usize::try_from(start).unwrap_or(usize::MAX).min(u.len()), usize::try_from(end).unwrap_or(usize::MAX).min(u.len()));
        let slice = if start < end { &u[start..end] } else { &[] };
        card.insert("body".into(), json!(String::from_utf16_lossy(slice)));
    } else {
        return;
    }
    card.insert("bodyExcerpt".into(), json!(true));
    card.insert("bodyCharsFull".into(), json!(full_len));
    if let Some(n) = grep_matches {
        card.insert("bodyGrepMatches".into(), json!(n));
    }
}

/// A card the slice cannot answer faithfully is refused, never guessed at.
fn guard(ctx: &TaskContext, t: &Task) -> Option<ToolOutput> {
    ctx.unsupported(t).map(unsupported)
}

pub fn tasks_get(ctx: &TaskContext, on_other_project: bool, args: &GetArgs) -> ToolOutput {
    let Some(reference) = args.reference() else {
        return refusal("id (or taskId) is required");
    };
    if args.body_grep.is_some() && args.body_slice.is_some() {
        return refusal("pass either bodyGrep or bodySlice, not both");
    }
    let t = match ctx.graph.resolve(reference) {
        IdMatch::Found(t) => t,
        IdMatch::Ambiguous(ids) => {
            return refusal(format!(
                "ambiguous task id-prefix '{reference}' — it matches {}; pass more characters or the full id",
                ids.join(", ")
            ))
        }
        IdMatch::None if on_other_project => {
            return refusal(format!(
                "task '{reference}' not found in this project — it exists on another project's board (out of scope for this session)"
            ))
        }
        IdMatch::None => return refusal("task not found in this project"),
    };
    if let Some(refused) = guard(ctx, t) {
        return refused;
    }
    let mut out = card(t);
    out.insert("mergeGate".into(), Value::Null);
    out.extend(ctx.graph.relation_view(t));
    out.insert("requests".into(), json!({ "total": 0, "pending": 0, "answered": 0, "cancelled": 0, "notices": 0, "items": [] }));
    out.insert("incomingDeferredItems".into(), json!({ "total": 0, "open": 0, "acknowledged": 0, "declined": 0, "items": [] }));
    out.insert("heldRequestState".into(), Value::Null);
    excerpt(&mut out, args);
    if units(&t.title) + 2 + out.get("body").and_then(Value::as_str).map_or(0, units) > INLINE_BUDGET_UNITS {
        return unsupported("a card whose title and body are too large to inline");
    }
    data(&Value::Object(pick_fields(out, &args.fields)))
}

fn matches_filters(ctx: &TaskContext, t: &Task, args: &ListArgs, parent: Option<&str>) -> bool {
    let terminal = ctx.terminal_key();
    (args.exclude_done == Some(false) || terminal != Some(t.column_key.as_str()))
        && args.columns.as_ref().is_none_or(|c| c.is_empty() || c.contains(&t.column_key))
        && args.min_priority.is_none_or(|p| Priority::parse(&t.priority).is_some_and(|tp| tp <= p))
        && args.id_prefix.as_ref().is_none_or(|p| p.is_empty() || t.id.starts_with(p.as_str()))
        && args.parent_id.as_ref().is_none_or(|p| p.is_empty() || parent.is_some_and(|id| t.parent_id.as_deref() == Some(id)))
        && args.title_contains.as_ref().is_none_or(|n| n.is_empty() || t.title.to_lowercase().contains(&n.to_lowercase()))
}

fn filtered<'a>(ctx: &'a TaskContext, args: &ListArgs) -> Result<Vec<&'a Task>, ToolOutput> {
    let graph: &TaskGraph = &ctx.graph;
    let parent = match args.parent_id.as_deref().filter(|p| !p.is_empty()) {
        None => None,
        Some(p) => match graph.resolve(p) {
            IdMatch::Found(t) => Some(t.id.as_str()),
            IdMatch::Ambiguous(ids) => {
                return Err(refusal(format!(
                    "ambiguous parent id-prefix '{p}' — it matches {}; pass more characters or the full id",
                    ids.join(", ")
                )))
            }
            IdMatch::None => Some(""),
        },
    };
    let mut rows: Vec<&Task> = graph.tasks.iter().filter(|t| matches_filters(ctx, t, args, parent)).collect();
    if args.ready == Some(true) {
        if let Some(t) = rows.iter().find(|t| ctx.unsupported(t).is_some()) {
            return Err(guard(ctx, t).unwrap_or_else(|| unsupported("a card in the ready filter")));
        }
        rows.retain(|t| graph.is_ready(t, ctx.work_ready_key()));
    }
    Ok(rows)
}

fn counts(rows: &[&Task]) -> Value {
    let (mut by_column, mut by_priority) = (Map::new(), Map::new());
    for t in rows {
        for (map, key) in [(&mut by_column, &t.column_key), (&mut by_priority, &t.priority)] {
            let n = map.get(key).and_then(Value::as_u64).unwrap_or(0);
            map.insert(key.clone(), json!(n + 1));
        }
    }
    json!({ "total": rows.len(), "byColumn": by_column, "byPriority": by_priority })
}

pub fn tasks_list(ctx: &TaskContext, args: &ListArgs) -> ToolOutput {
    if args.limit == Some(0) {
        return ToolOutput::Error("limit must be a positive integer".into());
    }
    let rows = match filtered(ctx, args) {
        Ok(r) => r,
        Err(out) => return out,
    };
    if args.counts_only == Some(true) {
        return data(&counts(&rows));
    }
    let total = rows.len();
    let offset = usize::try_from(args.offset.unwrap_or(0)).unwrap_or(usize::MAX);
    let limit = usize::try_from(args.limit.unwrap_or(DEFAULT_LIST_CAP)).unwrap_or(usize::MAX);
    let page: Vec<&Task> = rows.into_iter().skip(offset).take(limit).collect();
    if let Some(t) = page.iter().find(|t| ctx.unsupported(t).is_some()) {
        return guard(ctx, t).unwrap_or_else(|| unsupported("a card in the page"));
    }
    let projected: Vec<Value> = page
        .iter()
        .map(|t| {
            let full = card(t);
            let row = if args.include_body == Some(true) { full } else { summary(&full) };
            Value::Object(pick_fields(row, &args.fields))
        })
        .collect();
    let next_offset = (offset + projected.len() < total).then_some(offset + projected.len());
    let explicit = args.offset.is_some() || args.limit.is_some();
    let returned = projected.len();
    let page_meta =
        |rows: Value| json!({ "rows": rows, "total": total, "returned": returned, "offset": offset, "nextOffset": next_offset });
    if projected.is_empty() {
        return data(&page_meta(json!([])));
    }
    let text = projected.iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
    if units(&text) > INLINE_BUDGET_UNITS {
        return unsupported("a result too large to inline");
    }
    if !explicit && next_offset.is_none() {
        return ToolOutput::Text(text);
    }
    data(&page_meta(Value::Array(projected)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use loom_contract::number::JsNumber;

    fn task(stamp: Option<&str>) -> Task {
        Task {
            id: "t1".into(),
            project_id: "p".into(),
            title: "t".into(),
            body: String::new(),
            column_key: "todo".into(),
            position: JsNumber(1.0),
            priority: "p2".into(),
            held: false,
            deferred: false,
            deferred_until_task_id: None,
            parent_id: None,
            deferred_stuck: false,
            deferred_at: None,
            deferred_reason: None,
            deferred_items: vec![],
            deferred_until_event: None,
            held_by: None,
            held_request_id: None,
            repo_key: None,
            merged_sha: None,
            merged_repo_key: None,
            merged_date: None,
            merged_verification: Some("content".into()),
            merged_stamp_source: stamp.map(Into::into),
            created_at: "t".into(),
            updated_at: "t".into(),
            version: 1,
        }
    }

    #[test]
    fn the_stamp_source_never_reaches_a_task_tool_row() {
        for stamp in [None, Some("backfill"), Some("backfill-verification")] {
            assert!(!card(&task(stamp)).contains_key("mergedStampSource"), "{stamp:?}");
        }
    }

    #[test]
    fn an_empty_marker_is_no_marker_as_in_the_reference_truthiness_check() {
        assert_eq!(card(&task(Some("")))["mergedVerificationAtMerge"], "content");
    }

    #[test]
    fn a_tier_a_scan_cached_is_never_reported_as_recorded_at_merge() {
        assert_eq!(card(&task(None))["mergedVerificationAtMerge"], "content");
        assert_eq!(card(&task(Some("backfill")))["mergedVerificationAtMerge"], Value::Null);
        assert_eq!(card(&task(Some("backfill-verification")))["mergedVerificationAtMerge"], Value::Null);
    }
}
