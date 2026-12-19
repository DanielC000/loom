//! What `<repo>` must be before a canonical call. TS: `checkCommondirTrust` (git/bounded.ts:1741-1998), reduced to the shapes a primary checkout has
//! (decision `eae46e99`). A durable commondir-trust pin is consulted FIRST, whatever is on disk: the live trusted-toplevel walk must confirm it. With
//! no pin, `.git` must be the plain directory git made, never missing, a link, a pointer file or a directory that carries a `commondir` redirect.

use std::path::Path;

use loom_setup_host::project_validate::probe::RealProbe;
use loom_setup_host::project_validate::PathProbe;

use super::GitError;

fn refuse(text: String) -> Result<(), GitError> {
    Err(GitError::Refusal(text))
}

fn fold(path: &str) -> String {
    if cfg!(windows) {
        path.to_lowercase()
    } else {
        path.to_owned()
    }
}

/// `pin_toplevel` is the toplevel the repository was pinned to, if it was.
pub fn check(repo: &Path, pin_toplevel: Option<&str>) -> Result<(), GitError> {
    match pin_toplevel {
        Some(pinned) => check_pinned(repo, pinned),
        None => check_unpinned(repo),
    }
}

fn check_pinned(repo: &Path, pinned: &str) -> Result<(), GitError> {
    let live = match RealProbe.trusted_toplevel(&repo.to_string_lossy()) {
        Ok(live) => live,
        Err(why) => {
            return refuse(format!(
                "canonicalGit: refusing — \"{}\" has a durable commondir-trust pin (toplevel \"{pinned}\") and a live walk right now fails to confirm it: {why}",
                repo.display()
            ))
        }
    };
    if fold(&live) == fold(pinned) {
        return Ok(());
    }
    refuse(format!(
        "canonicalGit: refusing — live toplevel is now \"{live}\" (was pinned to \"{pinned}\") for \"{}\". A worker can cause this (e.g. running \"git init\" inside a pinned subdir).",
        repo.display()
    ))
}

fn check_unpinned(repo: &Path) -> Result<(), GitError> {
    let git = repo.join(".git");
    let Ok(meta) = std::fs::symlink_metadata(&git) else {
        return refuse(format!(
            "canonicalGit: refusing — \"{}\" does not exist, and no durable commondir-trust pin is recorded for \"{}\" — refusing rather than letting git discover a DIFFERENT .git by walking up",
            git.display(),
            repo.display()
        ));
    };
    if meta.file_type().is_symlink() {
        return refuse(format!(
            "canonicalGit: refusing — \"{}\" is itself a symlink/junction, not a real file or directory git created",
            git.display()
        ));
    }
    if meta.is_dir() {
        let commondir = git.join("commondir");
        return if commondir.exists() {
            refuse(format!(
                "canonicalGit: refusing — \"{}\" is a plain checkout .git directory that also carries its own commondir file; a real main checkout never has one",
                git.display()
            ))
        } else {
            Ok(())
        };
    }
    refuse(format!(
        "canonicalGit: refusing — \"{}\" has a FILE-shaped .git (a linked worktree or --separate-git-dir pointer) and no trusted main root was supplied to verify it",
        repo.display()
    ))
}
