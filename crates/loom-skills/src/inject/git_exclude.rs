//! Hiding the injected skills from git through the COMMON git directory's `info/exclude`, so a linked worktree hides them too and a blind
//! `git add -A` never stages them. Local only: a tracked `.gitignore` is never edited. TS: `skills/inject.ts` 1569 to 1592 and
//! `pty/claude-doctrine.ts` 44 to 70.

use std::path::Path;

use super::target::{CLAUDE_DIR, QUARANTINED_SKILLS_DIRNAME, SKILLS_SUBDIR};
use crate::fs_guard::{append_text, UserRoot};

const HEADER: &str = "# loom-managed exclusions (injected per session; do not commit)";

/// `doctrineGitExcludeEntries`: each name as a skills path, plus Claude Code's own `settings.local.json` (its permission persistence writes
/// one into every worktree) and the quarantine directory. Only that one settings file, never `.claude/` whole: a repo may track a shared
/// `.claude/settings.json`.
pub(crate) fn exclude_entries(names: &[String]) -> Vec<String> {
    names
        .iter()
        .map(|n| format!("/{CLAUDE_DIR}/{SKILLS_SUBDIR}/{n}"))
        .chain([format!("/{CLAUDE_DIR}/settings.local.json"), format!("/{CLAUDE_DIR}/{QUARANTINED_SKILLS_DIRNAME}/")])
        .collect()
}

/// Append the entries `common_dir/info/exclude` does not already list. Best effort: a failure only means a skill shows in `git status`.
pub(crate) fn hide_from_git(common_dir: &Path, names: &[String]) {
    let exclude = common_dir.join("info").join("exclude");
    let current = std::fs::read(&exclude).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    let listed: Vec<&str> = current.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let missing: Vec<String> = exclude_entries(names).into_iter().filter(|e| !listed.contains(&e.as_str())).collect();
    if missing.is_empty() {
        return;
    }
    let prefix = if current.is_empty() || current.ends_with('\n') { "" } else { "\n" };
    if let Err(e) =
        append_text(&UserRoot(common_dir.to_path_buf()), &["info", "exclude"], &format!("{prefix}{HEADER}\n{}\n", missing.join("\n")))
    {
        tracing::warn!("[skills] could not update {}: {e}", exclude.display());
    }
}

#[cfg(test)]
mod tests;
