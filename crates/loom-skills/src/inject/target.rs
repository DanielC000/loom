//! Where a session's skills are placed: `<cwd>/.claude/skills`, refused before any write when `.claude` or `.claude/skills` resolves outside
//! the working directory. A link that resolves INSIDE it keeps working, as in the reference; every write and delete below then runs under
//! [`crate::fs_guard`] with the real path of the validated directory as its root, so nothing below that root is ever followed. TS:
//! `skills/inject.ts` 367 to 503.

use std::io;
use std::path::{Component, Path, PathBuf};

use crate::fs_guard::UserRoot;

pub(crate) const CLAUDE_DIR: &str = ".claude";
pub(crate) const SKILLS_SUBDIR: &str = "skills";
pub(crate) const QUARANTINED_SKILLS_DIRNAME: &str = ".loom-quarantined-skills";

/// The doctrine directories of a cwd, before anything has been created or resolved.
#[derive(Debug, Clone)]
pub struct Located {
    pub claude_dir: PathBuf,
    pub target_dir: PathBuf,
}

/// `real` of the first of `candidates` that exists and resolves outside `cwd`'s real path. A missing candidate cannot redirect anywhere, and a
/// `cwd` that cannot be resolved is left to the caller's own mkdir to report.
fn escaped_ancestor(cwd: &Path, candidates: &[&Path]) -> Option<(PathBuf, PathBuf)> {
    let cwd_real = std::fs::canonicalize(cwd).ok()?;
    candidates.iter().find_map(|c| {
        let real = std::fs::canonicalize(c).ok()?;
        // As the reference reads `path.relative(..).startsWith("..")`: an in-cwd child literally named `..foo` also counts as escaped.
        let escaped = match real.strip_prefix(&cwd_real) {
            Ok(rel) => rel.components().next().is_some_and(|first| first.as_os_str().to_string_lossy().starts_with("..")),
            Err(_) => true,
        };
        escaped.then(|| ((*c).to_path_buf(), real))
    })
}

/// `resolveSkillsTargetDir`: the one chokepoint every reader and writer of the doctrine directory shares. `None` (logged) when it escapes, or when
/// `cwd` has a segment ending in a dot or space: Node's `realpath` takes it literally and creates a directory of that exact name, where `std::fs` would
/// place the skills into the stripped sibling, another directory's tree (@decision f120b18f).
pub fn locate(cwd: &Path, action: &str) -> Option<Located> {
    let claude_dir = cwd.join(CLAUDE_DIR);
    let target_dir = claude_dir.join(SKILLS_SUBDIR);
    if loom_fspath::aliases_on_windows(&target_dir) {
        tracing::warn!(
            "[skills] refusing {action}: this working directory ({}) has a segment ending in a dot or space — {action} skipped",
            cwd.display()
        );
        return None;
    }
    if let Some((path, real)) = escaped_ancestor(cwd, &[&claude_dir, &target_dir]) {
        tracing::warn!(
            "[skills] refusing {action}: {} resolves to {}, outside this working directory ({}) — {action} skipped",
            path.display(),
            real.display(),
            cwd.display()
        );
        return None;
    }
    Some(Located { claude_dir, target_dir })
}

/// `perSkillDirEscapes`: the per-skill directory itself resolves outside `cwd`.
pub fn per_skill_dir_escapes(cwd: &Path, dest: &Path) -> bool {
    escaped_ancestor(cwd, &[dest]).is_some()
}

/// The roots every write below the validated directory is guarded under: the real path of `cwd`, and the real `.claude` and `.claude/skills`
/// directories as components below it.
#[derive(Debug, Clone)]
pub struct Placement {
    pub root: UserRoot,
    claude: Vec<String>,
    skills: Vec<String>,
}

impl Placement {
    /// Creates `.claude/skills` when missing, then resolves it. `None` when the real directories are not under the real `cwd`.
    pub fn create(cwd: &Path, located: &Located) -> io::Result<Option<Self>> {
        std::fs::create_dir_all(&located.target_dir)?;
        Self::resolve(cwd, located)
    }

    /// The same, for a directory that may not exist: `Ok(None)` also when it does not.
    pub fn resolve(cwd: &Path, located: &Located) -> io::Result<Option<Self>> {
        let root = std::fs::canonicalize(cwd)?;
        let (Ok(claude), Ok(skills)) = (std::fs::canonicalize(&located.claude_dir), std::fs::canonicalize(&located.target_dir)) else {
            return Ok(None);
        };
        let (Some(claude), Some(skills)) = (components_below(&root, &claude), components_below(&root, &skills)) else { return Ok(None) };
        Ok(Some(Self { root: UserRoot(root), claude, skills }))
    }

    /// The real `.claude/skills` directory as a guarded directory.
    pub fn skills(&self) -> Dir {
        Dir { root: self.root.clone(), comps: self.skills.clone() }
    }

    /// The real `.claude` directory as a guarded directory.
    pub fn claude(&self) -> Dir {
        Dir { root: self.root.clone(), comps: self.claude.clone() }
    }
}

/// A directory addressed as a root plus validated components, the form every guarded write takes.
#[derive(Debug, Clone)]
pub struct Dir {
    pub root: UserRoot,
    pub comps: Vec<String>,
}

impl Dir {
    /// `<this dir>/<tail...>` as components below the root.
    pub fn with(&self, tail: &[&str]) -> Vec<String> {
        self.comps.iter().cloned().chain(tail.iter().map(|s| (*s).to_owned())).collect()
    }

    pub fn path(&self) -> PathBuf {
        self.comps.iter().fold(self.root.0.clone(), |p, c| p.join(c))
    }
}

pub(crate) fn as_refs(comps: &[String]) -> Vec<&str> {
    comps.iter().map(String::as_str).collect()
}

fn components_below(root: &Path, p: &Path) -> Option<Vec<String>> {
    let rel = p.strip_prefix(root).ok()?;
    rel.components()
        .map(|c| match c {
            Component::Normal(n) => n.to_str().map(str::to_owned),
            _ => None,
        })
        .collect()
}

/// Components of `path.resolve(p)`, lower-cased on Windows: what `path.relative` compares. A trailing dot or space is part of its segment.
fn folded_components(p: &Path) -> Vec<String> {
    loom_fspath::resolve(p)
        .components()
        .map(|c| {
            let s = c.as_os_str().to_string_lossy().into_owned();
            if cfg!(windows) {
                s.to_lowercase()
            } else {
                s
            }
        })
        .collect()
}

/// `isWorktreeCwd`: `cwd` is a directory below the worktrees directory, so it belongs to one session alone. A purely lexical test. An empty
/// directory or cwd names nothing, where Node would read it as the working directory: never a worktree cwd (@decision 0227fdcc).
pub fn is_worktree_cwd(worktrees_dir: &Path, cwd: &Path) -> bool {
    if worktrees_dir.as_os_str().is_empty() || cwd.as_os_str().is_empty() {
        return false;
    }
    let (base, dir) = (folded_components(worktrees_dir), folded_components(cwd));
    dir.len() > base.len() && dir.starts_with(&base)
}

#[cfg(test)]
mod tests;
