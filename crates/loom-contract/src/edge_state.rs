//! The state of a `blocks` edge and the one pure rule that turns a patch into the edge set that follows it. The planner's
//! cycle check and the store's writer both use it, so what is validated and what is written cannot diverge.
//!
//! `declared` (the user's explicit dependency) and `gates` (backs the target's deferral alias) are two independent bits on one
//! edge. A row exists while either is set, or while `released` keeps it as history; never fold them into one flag.

use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EdgeBits {
    /// The blocker.
    pub from: String,
    /// The blocked card.
    pub to: String,
    pub declared: bool,
    pub gates: bool,
    /// History only: the alias auto-released this edge and nothing declared it. Never a live dependency.
    pub released: bool,
}

impl EdgeBits {
    pub fn is_live(&self) -> bool {
        self.declared || self.gates
    }
}

/// The blocks-graph part of a structure write for the card `task_id`. `None` leaves a bit alone, `Some(vec![])` clears it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EdgePatch {
    pub task_id: String,
    /// Replaces `declared` on every edge into `task_id`.
    pub blocked_by: Option<Vec<String>>,
    /// Replaces `declared` on every edge out of `task_id`.
    pub blocks: Option<Vec<String>>,
    /// Replaces `gates` on every edge into `task_id` (the `deferredUntilTaskId` alias).
    pub deferral: Option<Vec<String>>,
}

/// The `blocks` edges that exist after `patch`, in the order the rows were given with new edges after them. Each part of the
/// patch touches only its own bit, so the parts commute. A row survives while any of the three bits is set; a live bit
/// clears `released`.
pub fn edges_after_patch(rows: &[EdgeBits], patch: &EdgePatch) -> Vec<EdgeBits> {
    let mut edges = Edges::default();
    for r in rows {
        edges.insert(r.clone());
    }
    let task = patch.task_id.as_str();
    if let Some(blocked_by) = &patch.blocked_by {
        for e in edges.list.iter_mut().filter(|e| e.to == task) {
            e.declared = blocked_by.contains(&e.from);
        }
        for b in blocked_by {
            edges.ensure(b, task).declared = true;
        }
    }
    if let Some(blocks) = &patch.blocks {
        for e in edges.list.iter_mut().filter(|e| e.from == task) {
            e.declared = blocks.contains(&e.to);
        }
        for y in blocks {
            edges.ensure(task, y).declared = true;
        }
    }
    if let Some(deferral) = &patch.deferral {
        for e in edges.list.iter_mut().filter(|e| e.to == task) {
            e.gates = deferral.contains(&e.from);
        }
        for d in deferral {
            edges.ensure(d, task).gates = true;
        }
    }
    edges
        .list
        .into_iter()
        .map(|mut e| {
            if e.is_live() {
                e.released = false;
            }
            e
        })
        .filter(|e| e.is_live() || e.released)
        .collect()
}

/// Edges in first-seen order, one per `(from, to)` pair.
#[derive(Default)]
struct Edges {
    list: Vec<EdgeBits>,
    index: HashMap<(String, String), usize>,
}

impl Edges {
    fn insert(&mut self, e: EdgeBits) {
        match self.index.get(&(e.from.clone(), e.to.clone())) {
            Some(&at) => self.list[at] = e,
            None => {
                self.index.insert((e.from.clone(), e.to.clone()), self.list.len());
                self.list.push(e);
            }
        }
    }

    fn ensure(&mut self, from: &str, to: &str) -> &mut EdgeBits {
        let at = match self.index.get(&(from.to_owned(), to.to_owned())) {
            Some(&at) => at,
            None => {
                self.insert(EdgeBits { from: from.into(), to: to.into(), declared: false, gates: false, released: false });
                self.list.len() - 1
            }
        };
        &mut self.list[at]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edge(from: &str, to: &str, declared: bool, gates: bool, released: bool) -> EdgeBits {
        EdgeBits { from: from.into(), to: to.into(), declared, gates, released }
    }

    fn ids(list: &[&str]) -> Option<Vec<String>> {
        Some(list.iter().map(|s| (*s).to_owned()).collect())
    }

    #[test]
    fn a_blocked_by_patch_declares_new_edges_and_drops_undeclared_ones() {
        let rows = [edge("old", "t", true, false, false)];
        let out = edges_after_patch(&rows, &EdgePatch { task_id: "t".into(), blocked_by: ids(&["new"]), ..Default::default() });
        assert_eq!(out, vec![edge("new", "t", true, false, false)]);
    }

    #[test]
    fn dropping_the_declared_bit_keeps_an_edge_the_alias_still_gates() {
        let rows = [edge("b", "t", true, true, false)];
        let out = edges_after_patch(&rows, &EdgePatch { task_id: "t".into(), blocked_by: ids(&[]), ..Default::default() });
        assert_eq!(out, vec![edge("b", "t", false, true, false)]);
    }

    #[test]
    fn dropping_the_alias_keeps_an_edge_the_user_declared() {
        let rows = [edge("b", "t", true, true, false)];
        let out = edges_after_patch(&rows, &EdgePatch { task_id: "t".into(), deferral: ids(&[]), ..Default::default() });
        assert_eq!(out, vec![edge("b", "t", true, false, false)]);
    }

    #[test]
    fn a_blocks_patch_replaces_declared_on_the_outgoing_edges_only() {
        let rows = [edge("t", "x", true, false, false), edge("t", "y", true, false, false), edge("z", "t", true, false, false)];
        let out = edges_after_patch(&rows, &EdgePatch { task_id: "t".into(), blocks: ids(&["y", "w"]), ..Default::default() });
        assert_eq!(out, vec![edge("t", "y", true, false, false), edge("z", "t", true, false, false), edge("t", "w", true, false, false)]);
    }

    #[test]
    fn a_released_row_is_history_until_a_live_bit_is_set_and_then_it_is_live() {
        let rows = [edge("b", "t", false, false, true)];
        let kept = edges_after_patch(&rows, &EdgePatch { task_id: "t".into(), ..Default::default() });
        assert_eq!(kept, rows.to_vec());
        let live = edges_after_patch(&rows, &EdgePatch { task_id: "t".into(), blocked_by: ids(&["b"]), ..Default::default() });
        assert_eq!(live, vec![edge("b", "t", true, false, false)]);
    }

    #[test]
    fn an_edge_left_with_no_bit_and_no_history_is_dropped() {
        let rows = [edge("b", "t", true, false, false)];
        let out = edges_after_patch(&rows, &EdgePatch { task_id: "t".into(), blocked_by: ids(&[]), ..Default::default() });
        assert!(out.is_empty());
    }

    #[test]
    fn the_three_parts_commute() {
        let rows = [edge("a", "t", true, false, false), edge("t", "c", true, false, false)];
        let all = EdgePatch { task_id: "t".into(), blocked_by: ids(&["a", "b"]), blocks: ids(&["d"]), deferral: ids(&["e"]) };
        let at_once = edges_after_patch(&rows, &all);
        let mut step = rows.to_vec();
        for part in [
            EdgePatch { task_id: "t".into(), deferral: all.deferral.clone(), ..Default::default() },
            EdgePatch { task_id: "t".into(), blocks: all.blocks.clone(), ..Default::default() },
            EdgePatch { task_id: "t".into(), blocked_by: all.blocked_by.clone(), ..Default::default() },
        ] {
            step = edges_after_patch(&step, &part);
        }
        let sorted = |mut v: Vec<EdgeBits>| {
            v.sort_by(|a, b| (&a.from, &a.to).cmp(&(&b.from, &b.to)));
            v
        };
        assert_eq!(sorted(at_once), sorted(step));
    }
}
