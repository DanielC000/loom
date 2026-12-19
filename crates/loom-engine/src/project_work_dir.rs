//! The one place a project's shared work directory path is built. TS: `projectWorkDir` (`paths.ts`), `path.join(PROJECTS_WORK_ROOT, id)`.

use std::path::{Path, PathBuf};

use crate::fspath::resolve;

/// A project id that is not a plain token. The id is daemon-made, so this is unreachable with a real one; it exists so a path built from a
/// caller's text can never leave the work root (an absolute id would REPLACE the root under `Path::join`, and `..` would climb out of it) or name
/// another directory on Windows, where `...` and a space resolve to the root itself and a trailing `.` or space is dropped. The TS joins
/// whatever it is given.
#[derive(Debug, thiserror::Error)]
#[error("the project id is not a plain token")]
pub struct ProjectIdRefused;

/// `[A-Za-z0-9_-]` with inner dots only: no empty id, no leading or trailing dot, no separator, drive colon or space.
fn is_plain_id(id: &str) -> bool {
    !id.is_empty()
        && !id.starts_with('.')
        && !id.ends_with('.')
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
}

/// `<root>/<project_id>` folded the way `path.join` folds it, so the string a session is handed, the manager prompt prints and the daemon creates,
/// measures and deletes is one spelling: `..`, `.` and repeated separators go, and a trailing dot or space in a segment `..` does not remove stays.
/// The root is the caller's as given; only the joined path is folded, and an id that is not a plain token is refused.
/// A root that is not fully qualified is anchored by `resolve`, not kept as `path.join` keeps it. @decision 126a7013 — do not "restore" TS's string.
pub fn project_work_dir(root: &Path, project_id: &str) -> Result<PathBuf, ProjectIdRefused> {
    if is_plain_id(project_id) {
        Ok(resolve(&root.join(project_id)))
    } else {
        Err(ProjectIdRefused)
    }
}

#[cfg(test)]
mod tests;
