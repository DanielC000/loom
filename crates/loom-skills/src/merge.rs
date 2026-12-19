//! The 3-way adopt merge of a skill's `SKILL.md`. TS: `skills/store.ts` 697 to 720.

use serde_json::{json, Value};

use crate::diff3::{diff3_merge, Merged};
use crate::text::{normalize_for_compare, to_lf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConflictHunk {
    pub mine: String,
    pub base: String,
    pub shipped: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeResult {
    pub clean: bool,
    pub merged: String,
    pub conflicts: Vec<ConflictHunk>,
}

impl MergeResult {
    /// `{clean:true, merged}` or `{clean:false, merged, conflicts:[{mine, base, shipped}]}`.
    pub fn to_json(&self) -> Value {
        if self.clean {
            return json!({ "clean": true, "merged": self.merged });
        }
        let hunks: Vec<Value> = self.conflicts.iter().map(|c| json!({ "mine": c.mine, "base": c.base, "shipped": c.shipped })).collect();
        json!({ "clean": false, "merged": self.merged, "conflicts": hunks })
    }
}

fn lines(s: &str) -> Vec<String> {
    to_lf(s).split('\n').map(str::to_owned).collect()
}

/// Apply the shipped delta onto the user's edits, `base` being the common ancestor. A user who made no semantic edit gets `shipped` verbatim,
/// by the same comparison that decides `customized`; otherwise a line diff3 over LF-normalised lines, with conflicts written between
/// `<<<<<<< mine`, `||||||| base`, `=======` and `>>>>>>> shipped`.
pub fn merge_skill_content(base: &str, mine: &str, shipped: &str) -> MergeResult {
    if normalize_for_compare(mine) == normalize_for_compare(base) {
        return MergeResult { clean: true, merged: shipped.to_owned(), conflicts: Vec::new() };
    }
    let mut out: Vec<String> = Vec::new();
    let mut conflicts = Vec::new();
    for part in diff3_merge(&lines(mine), &lines(base), &lines(shipped)) {
        match part {
            Merged::Ok(l) => out.extend(l),
            Merged::Conflict { a, o, b } => {
                conflicts.push(ConflictHunk { mine: a.join("\n"), base: o.join("\n"), shipped: b.join("\n") });
                out.push("<<<<<<< mine".into());
                out.extend(a);
                out.push("||||||| base".into());
                out.extend(o);
                out.push("=======".into());
                out.extend(b);
                out.push(">>>>>>> shipped".into());
            }
        }
    }
    MergeResult { clean: conflicts.is_empty(), merged: out.join("\n"), conflicts }
}

#[cfg(test)]
mod tests;
