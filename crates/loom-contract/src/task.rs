//! A task row and the pure views the board route and the task tools build from a project's whole task graph.

use std::collections::HashMap;

use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::number::JsNumber;

/// Children listed inline on a single-task read.
const CHILDREN_ITEMS_CAP: usize = 100;

/// Shortest id prefix that resolves; a shorter, non-exact reference is too short to match safely.
pub const MIN_ID_PREFIX_LEN: usize = 8;

#[derive(Debug)]
pub enum IdMatch<'a> {
    Found(&'a Task),
    Ambiguous(Vec<String>),
    None,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub body: String,
    pub column_key: String,
    pub position: JsNumber,
    pub priority: String,
    pub held: bool,
    pub deferred: bool,
    /// A bare id for one blocker, an array for several.
    pub deferred_until_task_id: Option<Value>,
    pub parent_id: Option<String>,
    pub deferred_stuck: bool,
    pub deferred_at: Option<String>,
    pub deferred_reason: Option<String>,
    pub deferred_items: Vec<Value>,
    pub deferred_until_event: Option<Value>,
    pub held_by: Option<String>,
    pub held_request_id: Option<String>,
    pub repo_key: Option<String>,
    pub merged_sha: Option<String>,
    pub merged_repo_key: Option<String>,
    pub merged_date: Option<String>,
    pub merged_verification: Option<String>,
    /// `"backfill"` or `"backfill-verification"` when the stamp is a read-time scan; `null` for a real landing or a legacy row.
    pub merged_stamp_source: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub version: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EdgeKind {
    Blocks,
    DiscoveredFrom,
    Related,
}

impl EdgeKind {
    /// The `task_relations.type` text.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Blocks => "blocks",
            Self::DiscoveredFrom => "discovered-from",
            Self::Related => "related",
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        [Self::Blocks, Self::DiscoveredFrom, Self::Related].into_iter().find(|k| k.as_str() == text)
    }
}

/// One stored relation row, as the planner's cycle check reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelationRow {
    pub id: String,
    pub project_id: String,
    pub relation: TaskRelation,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskRelation {
    pub from: String,
    pub to: String,
    pub kind: EdgeKind,
    pub declared: bool,
    pub gates_deferral: bool,
    pub released: bool,
}

impl TaskRelation {
    /// A live edge is a dependency; a released one is display-only history.
    fn is_live(&self) -> bool {
        self.declared || self.gates_deferral
    }
}

type OpenBlockers<'a> = HashMap<&'a str, (usize, Option<&'a Task>)>;

/// One project's tasks (in board order) and relation edges, read in one snapshot.
#[derive(Debug, Clone)]
pub struct TaskGraph {
    pub tasks: Vec<Task>,
    pub relations: Vec<TaskRelation>,
    pub terminal_key: Option<String>,
}

fn to_map<T: Serialize>(v: &T) -> Map<String, Value> {
    match serde_json::to_value(v) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    }
}

impl TaskGraph {
    pub fn find(&self, id: &str) -> Option<&Task> {
        self.tasks.iter().find(|t| t.id == id)
    }

    /// Resolves a full id, or an id prefix of at least 8 characters, to one card.
    pub fn resolve(&self, reference: &str) -> IdMatch<'_> {
        if let Some(t) = self.find(reference) {
            return IdMatch::Found(t);
        }
        if reference.chars().count() < MIN_ID_PREFIX_LEN {
            return IdMatch::None;
        }
        let hits: Vec<&Task> = self.tasks.iter().filter(|t| t.id.starts_with(reference)).collect();
        match hits.as_slice() {
            [] => IdMatch::None,
            [one] => IdMatch::Found(one),
            many => IdMatch::Ambiguous(many.iter().map(|t| t.id.clone()).collect()),
        }
    }

    /// Done means in the terminal lane or carrying a merged ship-state.
    fn is_done(&self, t: &Task) -> bool {
        self.terminal_key.as_deref() == Some(t.column_key.as_str()) || t.merged_sha.is_some()
    }

    fn open_blockers(&self) -> OpenBlockers<'_> {
        let mut out: OpenBlockers<'_> = HashMap::new();
        for e in self.relations.iter().filter(|e| e.kind == EdgeKind::Blocks && e.is_live()) {
            let Some(blocker) = self.find(&e.from) else { continue };
            if self.is_done(blocker) {
                continue;
            }
            let entry = out.entry(e.to.as_str()).or_insert((0, None));
            entry.0 += 1;
            entry.1.get_or_insert(blocker);
        }
        out
    }

    fn children_of(&self, id: &str) -> Vec<&Task> {
        self.tasks.iter().filter(|k| k.parent_id.as_deref() == Some(id)).collect()
    }

    /// The board-list roll-up fields every task row carries.
    fn rollup(&self, t: &Task, open: &OpenBlockers<'_>) -> [(&'static str, Value); 4] {
        let kids = self.children_of(&t.id);
        let (blocked, first) = open.get(t.id.as_str()).copied().unwrap_or((0, None));
        [
            ("childCount", json!(kids.len())),
            ("childDone", json!(kids.iter().filter(|k| self.is_done(k)).count())),
            ("blockedByOpen", json!(blocked)),
            ("blockedByFirst", first.map_or(Value::Null, |b| json!({ "id": b.id, "title": b.title }))),
        ]
    }

    /// The board route's rows: a done card drops its body to a `hasBody` flag.
    pub fn board_rows(&self) -> Vec<Value> {
        let open = self.open_blockers();
        self.tasks
            .iter()
            .map(|t| {
                let mut row = to_map(t);
                if self.terminal_key.as_deref() == Some(t.column_key.as_str()) {
                    row.shift_remove("body");
                }
                row.insert("hasBody".into(), Value::Bool(!t.body.trim().is_empty()));
                for (k, v) in self.rollup(t, &open) {
                    row.insert(k.into(), v);
                }
                Value::Object(row)
            })
            .collect()
    }

    /// A card as a relation entry; `blocker` is the edge's blocker, whose state `resolved` reports.
    fn reference(&self, id: &str, blocker: Option<&str>, released_only: bool) -> Option<Value> {
        let t = self.find(id)?;
        let mut m = json!({ "id": t.id, "title": t.title, "columnKey": t.column_key });
        if let Some(blocker_id) = blocker {
            // a dangling blocker never reads as a block
            m["resolved"] = Value::Bool(released_only || self.find(blocker_id).is_none_or(|b| self.is_done(b)));
            if released_only {
                m["released"] = Value::Bool(true);
            }
        }
        Some(m)
    }

    /// The parent, children and relations view of one task.
    pub fn relation_view(&self, task: &Task) -> Map<String, Value> {
        let history = |e: &TaskRelation| e.released && !e.is_live();
        let edges = |kind: EdgeKind| self.relations.iter().filter(move |e| e.kind == kind);
        let collect = |items: Vec<Option<Value>>| Value::Array(items.into_iter().flatten().collect());
        let kids = self.children_of(&task.id);
        let parent = task.parent_id.as_deref().and_then(|p| self.find(p));
        let mut out = Map::new();
        out.insert("parentId".into(), json!(task.parent_id));
        out.insert("parent".into(), parent.map_or(Value::Null, |p| json!({ "id": p.id, "title": p.title, "columnKey": p.column_key })));
        out.insert(
            "children".into(),
            json!({
                "done": kids.iter().filter(|k| self.is_done(k)).count(),
                "total": kids.len(),
                "items": kids.iter().take(CHILDREN_ITEMS_CAP)
                    .map(|k| json!({ "id": k.id, "title": k.title, "columnKey": k.column_key, "priority": k.priority }))
                    .collect::<Vec<_>>(),
            }),
        );
        out.insert(
            "relations".into(),
            json!({
                "blockedBy": collect(edges(EdgeKind::Blocks).filter(|e| e.to == task.id)
                    .map(|e| self.reference(&e.from, Some(&e.from), history(e))).collect()),
                "blocks": collect(edges(EdgeKind::Blocks).filter(|e| e.from == task.id)
                    .map(|e| self.reference(&e.to, Some(&e.from), history(e))).collect()),
                "related": collect(edges(EdgeKind::Related).filter(|e| e.from == task.id || e.to == task.id)
                    .map(|e| self.reference(if e.from == task.id { &e.to } else { &e.from }, None, false)).collect()),
                "discoveredFrom": collect(edges(EdgeKind::DiscoveredFrom).filter(|e| e.from == task.id)
                    .map(|e| self.reference(&e.to, None, false)).collect()),
                "discoveries": collect(edges(EdgeKind::DiscoveredFrom).filter(|e| e.to == task.id)
                    .map(|e| self.reference(&e.from, None, false)).collect()),
            }),
        );
        out
    }

    /// Ready work: in the workReady lane, not held, no open blocker.
    pub fn is_ready(&self, t: &Task, work_ready_key: Option<&str>) -> bool {
        work_ready_key == Some(t.column_key.as_str()) && !t.held && !t.deferred && !self.open_blockers().contains_key(t.id.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task(id: &str, column: &str, parent: Option<&str>) -> Task {
        Task {
            id: id.into(),
            project_id: "p".into(),
            title: format!("title {id}"),
            body: " ".into(),
            column_key: column.into(),
            position: JsNumber(1.0),
            priority: "p2".into(),
            held: false,
            deferred: false,
            deferred_until_task_id: None,
            parent_id: parent.map(Into::into),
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
            merged_verification: None,
            merged_stamp_source: None,
            created_at: "t".into(),
            updated_at: "t".into(),
            version: 1,
        }
    }

    fn blocks(from: &str, to: &str) -> TaskRelation {
        TaskRelation { from: from.into(), to: to.into(), kind: EdgeKind::Blocks, declared: true, gates_deferral: false, released: false }
    }

    fn graph(tasks: Vec<Task>, relations: Vec<TaskRelation>) -> TaskGraph {
        TaskGraph { tasks, relations, terminal_key: Some("done".into()) }
    }

    #[test]
    fn a_blocker_stops_blocking_once_in_the_terminal_lane() {
        let open = graph(vec![task("a", "todo", None), task("b", "todo", None)], vec![blocks("a", "b")]);
        let rows = open.board_rows();
        assert_eq!(rows[1]["blockedByOpen"], 1);
        assert_eq!(rows[1]["blockedByFirst"]["id"], "a");

        let closed = graph(vec![task("a", "done", None), task("b", "todo", None)], vec![blocks("a", "b")]);
        assert_eq!(closed.board_rows()[1]["blockedByOpen"], 0);
        assert_eq!(closed.relation_view(&closed.tasks[1])["relations"]["blockedBy"][0]["resolved"], true);
    }

    #[test]
    fn a_released_edge_is_history_not_a_dependency() {
        let edge = TaskRelation { declared: false, gates_deferral: false, released: true, ..blocks("a", "b") };
        let g = graph(vec![task("a", "todo", None), task("b", "todo", None)], vec![edge]);
        assert_eq!(g.board_rows()[1]["blockedByOpen"], 0);
        let view = g.relation_view(&g.tasks[1]);
        assert_eq!(view["relations"]["blockedBy"][0]["released"], true);
    }

    #[test]
    fn a_board_row_carries_the_stamp_source_right_after_the_verification() {
        let mut marked = task("a", "todo", None);
        marked.merged_stamp_source = Some("backfill".into());
        let rows = graph(vec![marked, task("b", "todo", None)], vec![]).board_rows();
        for (row, expected) in rows.iter().zip([json!("backfill"), Value::Null]) {
            let keys: Vec<&String> = row.as_object().unwrap().keys().collect();
            let at = keys.iter().position(|k| *k == "mergedVerification").unwrap();
            assert_eq!(keys[at + 1], "mergedStampSource");
            assert_eq!(row["mergedStampSource"], expected);
        }
    }

    #[test]
    fn a_done_card_keeps_has_body_but_drops_its_body() {
        let mut done = task("a", "done", None);
        done.body = "text".into();
        let g = graph(vec![done], vec![]);
        let row = &g.board_rows()[0];
        assert!(row.get("body").is_none());
        assert_eq!(row["hasBody"], true);
    }

    #[test]
    fn children_count_toward_the_parent_roll_up() {
        let g = graph(vec![task("p", "todo", None), task("c1", "done", Some("p")), task("c2", "todo", Some("p"))], vec![]);
        let row = &g.board_rows()[0];
        assert_eq!((row["childCount"].as_i64(), row["childDone"].as_i64()), (Some(2), Some(1)));
        assert_eq!(g.relation_view(&g.tasks[0])["children"]["total"], 2);
    }

    #[test]
    fn an_id_resolves_exactly_or_by_an_unambiguous_prefix_of_eight_or_more() {
        let g = graph(vec![task("aaaaaaaa-1", "todo", None), task("aaaaaaaa-2", "todo", None), task("bbbbbbbb-1", "todo", None)], vec![]);
        assert!(matches!(g.resolve("aaaaaaaa-1"), IdMatch::Found(t) if t.id == "aaaaaaaa-1"));
        assert!(matches!(g.resolve("bbbbbbbb"), IdMatch::Found(t) if t.id == "bbbbbbbb-1"));
        assert!(matches!(g.resolve("aaaaaaaa"), IdMatch::Ambiguous(ids) if ids.len() == 2));
        assert!(matches!(g.resolve("bbbbbbb"), IdMatch::None), "seven characters is too short");
        assert!(matches!(g.resolve("cccccccc"), IdMatch::None));
    }

    #[test]
    fn ready_requires_the_lane_no_hold_and_no_open_blocker() {
        let mut held = task("h", "todo", None);
        held.held = true;
        let g = graph(vec![task("a", "todo", None), task("b", "todo", None), held], vec![blocks("a", "b")]);
        let ready: Vec<bool> = g.tasks.iter().map(|t| g.is_ready(t, Some("todo"))).collect();
        assert_eq!(ready, vec![true, false, false]);
        assert!(!g.is_ready(&g.tasks[0], Some("review")));
    }
}
