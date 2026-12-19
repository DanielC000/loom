//! The records of `git status --porcelain -z` that count as a worker's own work. TS: `parsePorcelainStatusZ` and `filteredWorkEntries`
//! (git/worktrees.ts:2944, :2976). `-z` prints every path verbatim, so a path with a space, an arrow or non-ASCII bytes needs no unquoting.

/// The doctrine directory Loom injects skills and settings into, and the codex doctrine file (TS `CLAUDE_DOCTRINE_DIR`, `CODEX_DOCTRINE_FILE`).
const CLAUDE_DIR: &str = ".claude";
const CODEX_DOCTRINE_FILE: &str = "AGENTS.md";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Entry {
    /// The two status columns.
    pub status: String,
    pub path: String,
    pub untracked: bool,
}

/// One record per file; a rename or copy record is followed by a field holding its OLD path, which is read past and dropped (the scan looks at the
/// new path only). A record shorter than three bytes is skipped.
fn parse(porcelain_z: &str) -> Vec<Entry> {
    let mut fields = porcelain_z.split('\0').collect::<Vec<_>>();
    if fields.last() == Some(&"") {
        fields.pop();
    }
    let mut out = Vec::new();
    let mut fields = fields.into_iter();
    while let Some(record) = fields.next() {
        let (Some(status), Some(path)) = (record.get(..2), record.get(3..)) else { continue };
        if status.bytes().any(|c| c == b'R' || c == b'C') {
            fields.next();
        }
        out.push(Entry { status: status.to_owned(), path: path.to_owned(), untracked: status == "??" });
    }
    out
}

/// The parsed records minus Loom's own injections: an untracked path under `.claude/`, any path under `.claude/skills/` at any status, and an
/// untracked `AGENTS.md`.
pub(super) fn work_entries(porcelain_z: &str) -> Vec<Entry> {
    parse(porcelain_z)
        .into_iter()
        .filter(|e| {
            let under_claude = e.path.starts_with(&format!("{CLAUDE_DIR}/"));
            let under_skills = e.path.starts_with(&format!("{CLAUDE_DIR}/skills/"));
            let noise = (e.untracked && under_claude) || under_skills || (e.untracked && e.path == CODEX_DOCTRINE_FILE);
            !noise
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paths(z: &str) -> Vec<String> {
        work_entries(z).into_iter().map(|e| e.path).collect()
    }

    #[test]
    fn a_record_keeps_its_two_status_columns_and_its_path_verbatim() {
        let entries = parse(" M a b.rs\0?? caf\u{e9} -> x.txt\0A  new.rs\0");
        assert_eq!(entries.len(), 3);
        assert_eq!((entries[0].status.as_str(), entries[0].path.as_str(), entries[0].untracked), (" M", "a b.rs", false));
        assert_eq!((entries[1].path.as_str(), entries[1].untracked), ("caf\u{e9} -> x.txt", true));
        assert_eq!(entries[2].status, "A ");
    }

    #[test]
    fn a_rename_or_copy_consumes_its_old_path_field_in_either_column() {
        assert_eq!(paths("R  new.rs\0old.rs\0 M kept.rs\0"), ["new.rs", "kept.rs"]);
        assert_eq!(paths(" C copy.rs\0src.rs\0?? u.rs\0"), ["copy.rs", "u.rs"]);
    }

    #[test]
    fn a_short_record_is_skipped_and_an_empty_listing_is_empty() {
        assert_eq!(paths("ab\0 M ok.rs\0"), ["ok.rs"]);
        assert!(paths("").is_empty());
    }

    #[test]
    fn loom_injections_are_dropped_and_a_tracked_change_under_claude_is_kept() {
        let z = "?? .claude/settings.local.json\0 M .claude/skills/a/SKILL.md\0?? AGENTS.md\0 M .claude/agents/x.md\0 M AGENTS.md\0?? src/a.rs\0";
        assert_eq!(paths(z), [".claude/agents/x.md", "AGENTS.md", "src/a.rs"]);
    }
}
