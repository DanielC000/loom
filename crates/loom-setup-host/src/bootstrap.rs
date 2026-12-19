//! Creating the directory: exclusive `mkdir` under the workspace base, `git init`, the decision-record seed (decision 097902b9), and the rollback of
//! a directory this call made.

use std::io;
use std::path::{Path, PathBuf};

use crate::git::{git_init, Git};

/// The seed written into `docs/decisions/README.md` of BOTH kinds, byte for byte (decision 097902b9: generic text, no product names, no commit).
pub const DECISION_RECORD_README: &str = concat!(
    "# Decision records\n",
    "\n",
    "This folder holds durable decision records: the WHY behind a load-bearing choice made somewhere in this\n",
    "project, kept out of the code itself so a long comment does not have to grow inline forever.\n",
    "\n",
    "A record lives here as `<id>-slug.md`. The choice it explains is marked at its point of use with a short\n",
    "anchor comment: `@decision <id> — <the prohibition or consequence>`. A future reader who lands on that\n",
    "anchor gets the record's title and its guidance surfaced automatically, without needing to open this file.\n",
    "\n",
    "The full rules for writing and anchoring a record — when to extract one, the anchor grammar, and the split\n",
    "between a mutable record here and an immutable architecture decision under `docs/adr/` — live in the\n",
    "shipped `/worker` doctrine (\"Extracting a decision record\"), not here. This file exists only so the store\n",
    "itself is present from the start.\n",
);

/// A write hiccup here is no reason to strand or reject an otherwise good project directory.
fn seed_decision_record_store(dir: &Path) {
    let store = dir.join("docs").join("decisions");
    if std::fs::create_dir_all(&store).is_ok() {
        let _ = std::fs::write(store.join("README.md"), DECISION_RECORD_README);
    }
}

/// `ensureVaultRoot` (vault/writer.ts 194): makes the vault folder and its parents so a first vault write finds its root. Best effort: a failure
/// surfaces at the first write.
pub fn ensure_vault_root(vault_path: &Path) {
    let _ = std::fs::create_dir_all(vault_path);
}

/// Makes `target` (a child of `base`, resolved by `resolve_project_init_target`) and, when `git` is given, `git init`s it. The directory is made
/// EXCLUSIVELY: an entry that appeared since the resolve is refused, so a failed init can only ever remove what this call made.
pub fn bootstrap_project_dir(base: &Path, target: &Path, git: Option<&dyn Git>) -> Result<PathBuf, String> {
    std::fs::create_dir_all(base).map_err(|e| format!("could not create the project directory: {e}"))?;
    if std::fs::symlink_metadata(base).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err("refused: the workspace base is a link, so a new project directory could land anywhere".into());
    }
    match std::fs::create_dir(target) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            return Err(format!("a directory already exists at {} — choose a different name", target.display()));
        }
        Err(e) => return Err(format!("could not create the project directory: {e}")),
    }
    if let Some(git) = git {
        if let Err(e) = git_init(git, target) {
            remove_created(base, target);
            return Err(format!("git init failed: {e}"));
        }
    }
    seed_decision_record_store(target);
    Ok(target.to_path_buf())
}

/// Removes a directory this daemon just made, best effort. Only a real directory that is a direct child of `base` goes: a link at that name (swapped
/// in since) and anything elsewhere are left alone, and a link is never followed. True when it was removed.
pub fn remove_created(base: &Path, dir: &Path) -> bool {
    let ours = dir.parent() == Some(base) && std::fs::symlink_metadata(dir).is_ok_and(|m| m.file_type().is_dir());
    let removed = ours && std::fs::remove_dir_all(dir).is_ok();
    if !removed {
        tracing::warn!(refused_as_not_ours = !ours, "the directory of a refused project-init was left in place");
    }
    removed
}

#[cfg(test)]
mod tests;
