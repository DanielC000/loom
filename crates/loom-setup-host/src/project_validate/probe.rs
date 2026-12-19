//! The walks a validator may ask for, and the real implementation that performs them.
//!
//! `isGitRepo` is simple-git 3.36's `checkIsRepo()` default (`node_modules/.pnpm/simple-git@3.36.0/.../dist/cjs/index.js` 549-558:
//! `git rev-parse --is-inside-work-tree`, parsed as `text.trim() === "true"`; any error, including the "Not a git repository" exit 128
//! it special-cases, is `false` here as in `git/reader.ts` 43-51). The same exists/is-directory precheck and the 15 s bound
//! (`GIT_READER_TIMEOUT_MS`, reader.ts 14) apply; a timeout is `false`.

#![allow(clippy::disallowed_methods, reason = "the real probe runs only on the blocking pool, never on the async runtime")]

use std::collections::HashMap;
use std::path::{Component, Path, Prefix};

use crate::{Git, RealGit};

/// Every walk a validator can need. Implementations may block; callers run them on the blocking pool.
pub trait PathProbe: Send + Sync {
    /// `resolveTrustedToplevel` (git/bounded.ts 1713): the real directory that holds the first plain `.git` directory found walking up,
    /// or why none can be trusted. This is the walk a commondir pin is written and checked against.
    fn trusted_toplevel(&self, path: &str) -> Result<String, String>;
    /// `isExistingDir`: the path exists and is a directory (a link is followed). Never fails.
    fn is_dir(&self, path: &str) -> bool;
    /// `isGitRepo`: false on a missing path, a file, a non-repository directory, a timeout or any git error.
    fn is_git_repo(&self, path: &str) -> bool;
    /// `gitToplevel`: the toplevel git prints, or `None` for anything else.
    fn git_toplevel(&self, path: &str) -> Option<String>;
    /// `fs.realpathSync.native`: `None` when the path cannot be resolved.
    fn realpath(&self, path: &str) -> Option<String>;
}

/// The trusted-toplevel walk of every non-blank path: what a store write compares with the commondir pins it reads (a path with no entry counts
/// there as a failed walk).
pub fn pin_walks(probe: &dyn PathProbe, paths: &[String]) -> HashMap<String, Result<String, String>> {
    paths.iter().filter(|p| !p.is_empty()).map(|p| (p.clone(), probe.trusted_toplevel(p))).collect()
}

pub struct RealProbe;

/// The spelling `std::fs` is asked about. Node folds `.` and `..` lexically before it calls Win32, which Rust does not do for a `\\?\` path, so a
/// verbatim path is probed folded. Every other path goes raw: Win32 already folds plain, UNC and device paths, and the kernel resolves `link/..`
/// through the link as Node's `fs` does (`Prefix` is only ever parsed on Windows).
/// @decision 647839e6 — the git child still gets the raw path (CreateProcess folds its directory), so that call is not a missed site.
fn reachable(path: &str) -> std::borrow::Cow<'_, str> {
    let verbatim = matches!(
        Path::new(path).components().next(),
        Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Verbatim(_) | Prefix::VerbatimDisk(_) | Prefix::VerbatimUNC(..))
    );
    if verbatim {
        super::paths::resolve(path).into()
    } else {
        path.into()
    }
}

fn existing_dir(path: &str) -> bool {
    !path.is_empty() && !super::paths::aliases_on_windows(path) && Path::new(&*reachable(path)).metadata().is_ok_and(|m| m.is_dir())
}

/// Runs git in `dir` through the one bounded runner and returns its stdout when it exits successfully inside the bound.
fn git_stdout(dir: &str, args: &[&str]) -> Option<String> {
    let out = RealGit::new().run(Path::new(dir), args).ok()?;
    (out.code == Some(0)).then_some(out.stdout)
}

/// What Node's native realpath returns for a Windows verbatim path: the prefix is dropped (`\\?\UNC\` becomes `\\`).
fn strip_verbatim(path: String) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    match path.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest.to_owned(),
        _ => path,
    }
}

fn refuse(what: String) -> String {
    format!("canonicalGit: refusing — {what} (docs/decisions/3a5c5d4a).")
}

fn fold(p: &str) -> String {
    if cfg!(windows) {
        p.to_lowercase()
    } else {
        p.to_owned()
    }
}

fn walk_up_to_git(start: &str) -> Result<String, String> {
    let resolved = super::paths::resolve(start);
    let missing = || refuse(format!("\"{start}\" does not resolve to a real, existing directory"));
    if super::paths::aliases_on_windows(start) {
        return Err(missing());
    }
    let real = std::fs::canonicalize(&resolved).map(|p| strip_verbatim(p.to_string_lossy().into_owned())).map_err(|_| missing())?;
    let mut current = std::path::PathBuf::from(real);
    loop {
        let git = current.join(".git");
        let found = std::fs::symlink_metadata(&git);
        if let Ok(meta) = found {
            let (git_text, from) = (git.to_string_lossy(), format!("the first \".git\" found walking up from \"{start}\""));
            if meta.file_type().is_symlink() {
                return Err(refuse(format!("\"{git_text}\" ({from}) is a symlink/junction, not a real directory git created")));
            }
            if !meta.is_dir() {
                return Err(refuse(format!(
                    "\"{git_text}\" ({from}) is a FILE, not a plain checkout directory — refusing rather than treating a worktree/submodule pointer as a repo toplevel"
                )));
            }
            if git.join("commondir").exists() {
                return Err(refuse(format!(
                    "\"{git_text}\" ({from}) carries its own \"commondir\" file — a real repo toplevel's own .git directory never legitimately has one"
                )));
            }
            return Ok(current.to_string_lossy().into_owned());
        }
        match current.parent() {
            Some(parent) if fold(&parent.to_string_lossy()) != fold(&current.to_string_lossy()) => current = parent.to_path_buf(),
            _ => return Err(refuse(format!("walking up from \"{start}\" reached the filesystem root without finding any \".git\""))),
        }
    }
}

impl PathProbe for RealProbe {
    fn trusted_toplevel(&self, path: &str) -> Result<String, String> {
        walk_up_to_git(path)
    }

    fn is_dir(&self, path: &str) -> bool {
        existing_dir(path)
    }

    fn is_git_repo(&self, path: &str) -> bool {
        existing_dir(path) && git_stdout(path, &["rev-parse", "--is-inside-work-tree"]).is_some_and(|out| out.trim() == "true")
    }

    fn git_toplevel(&self, path: &str) -> Option<String> {
        if !existing_dir(path) {
            return None;
        }
        let out = git_stdout(path, &["rev-parse", "--show-toplevel"])?;
        let top = out.trim();
        (!top.is_empty()).then(|| top.to_owned())
    }

    fn realpath(&self, path: &str) -> Option<String> {
        if super::paths::aliases_on_windows(path) {
            return None;
        }
        std::fs::canonicalize(&*reachable(path)).ok().map(|p| strip_verbatim(p.to_string_lossy().into_owned()))
    }
}

#[cfg(any(test, feature = "test-support"))]
pub mod fake {
    use super::PathProbe;
    use std::collections::HashMap;

    /// A probe answering only what a test registered; everything else is a failed walk.
    #[derive(Default)]
    pub struct FakeProbe {
        pub dirs: Vec<String>,
        pub repos: Vec<String>,
        pub toplevels: HashMap<String, String>,
        pub real: HashMap<String, String>,
    }

    impl FakeProbe {
        pub fn repo(mut self, path: &str) -> Self {
            self.repos.push(path.to_owned());
            self.dirs.push(path.to_owned());
            self
        }
    }

    impl PathProbe for FakeProbe {
        fn trusted_toplevel(&self, path: &str) -> Result<String, String> {
            self.toplevels.get(path).cloned().ok_or_else(|| format!("no trusted toplevel for {path}"))
        }
        fn is_dir(&self, path: &str) -> bool {
            self.dirs.iter().any(|d| d == path)
        }
        fn is_git_repo(&self, path: &str) -> bool {
            self.repos.iter().any(|d| d == path)
        }
        fn git_toplevel(&self, path: &str) -> Option<String> {
            self.toplevels.get(path).cloned()
        }
        fn realpath(&self, path: &str) -> Option<String> {
            self.real.get(path).cloned()
        }
    }
}

#[cfg(test)]
mod tests;
