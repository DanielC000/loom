//! The canonical git root the engine keys a project's per-project state by: the MAIN checkout for a linked worktree. TS:
//! `resolveGitMainCheckoutRootSync` (git/repo-lock.ts:214-238) over `resolveGitToplevelSync` and `findExistingAncestorRealpath` (:52-95).
//!
//! A filesystem walk, no `git` child and no cache (decision 7673d096). It is deliberately NOT built on the skills crate's `GitDirs`: a
//! submodule has no `commondir`, and there the main-checkout rule answers the TOPLEVEL where a git-dir resolver answers the private git dir
//! (decision 472f14d1). Not replicated, as in the reference: the CLI's own cross-check that the private worktree dir sits under
//! `<commondir>/worktrees` and points back at this `.git` file. Windows drive-letter casing comes from the realpath, which the CLI does not
//! canonicalize (card 17237fba, open there too).

#![expect(clippy::disallowed_methods, reason = "synchronous filesystem walk the spawn path runs on the blocking pool")]

use std::path::{Path, PathBuf};

use loom_contract::number::{is_js_space, js_trim};
use loom_engine::{canonical_or_resolved, resolve, CanonicalRootResolver};

/// The resolver the spawn's trust write is given.
#[derive(Debug, Clone, Copy, Default)]
pub struct GitMainCheckoutRoot;

impl CanonicalRootResolver for GitMainCheckoutRoot {
    fn canonical_root(&self, dir: &Path) -> Option<PathBuf> {
        main_checkout_root(dir)
    }
}

// A path with a segment ending in a dot or space counts as missing in the walk below: Node's `fs` takes it literally (ENOENT where only the stripped
// sibling exists) and Windows strips it (@decision f120b18f). `cwd` is caller-supplied; the `gitdir:` pointer's own targets are not guarded.

/// The realpath of the nearest existing ancestor of `path` (itself included) with the missing tail re-attached, so the answer is the one
/// `path` would have once it exists. `path` resolved as it stands when nothing along the chain exists.
fn existing_ancestor_realpath(path: &Path) -> PathBuf {
    let input = resolve(path);
    let mut tail = Vec::new();
    let mut probe = input.clone();
    loop {
        if !loom_fspath::aliases_on_windows(&probe) && std::fs::canonicalize(&probe).is_ok() {
            let mut real = canonical_or_resolved(&probe);
            real.extend(tail.iter().rev());
            return real;
        }
        let Some(name) = probe.file_name().map(ToOwned::to_owned) else { return input };
        tail.push(name);
        if !probe.pop() {
            return input;
        }
    }
}

/// The nearest ancestor (itself included) holding a `.git` entry, a directory or a pointer file; the existing-ancestor realpath itself when
/// none does.
fn toplevel(path: &Path) -> PathBuf {
    let real = existing_ancestor_realpath(path);
    let mut dir = real.clone();
    loop {
        let git = dir.join(".git");
        if !loom_fspath::aliases_on_windows(&git) && git.exists() {
            return dir;
        }
        if !dir.pop() {
            return real;
        }
    }
}

const LINE_TERMINATORS: [char; 4] = ['\n', '\r', '\u{2028}', '\u{2029}'];

/// `pointer.match(/^gitdir:\s*(.+?)\s*$/m)[1]`: the first line that starts with `gitdir:`, then the text up to that line's end without trailing
/// whitespace. The whitespace after the colon may include line breaks (`\s` crosses them), so `gitdir:\n/a/b` answers `/a/b`; and when nothing
/// but whitespace follows, the regex backtracks and captures the last whitespace character that is not a line terminator.
fn gitdir_target(pointer: &str) -> Option<&str> {
    let line_starts =
        std::iter::once(0).chain(pointer.char_indices().filter(|(_, c)| LINE_TERMINATORS.contains(c)).map(|(at, c)| at + c.len_utf8()));
    line_starts.filter_map(|at| pointer[at..].strip_prefix("gitdir:")).find_map(capture_after_key)
}

fn capture_after_key(rest: &str) -> Option<&str> {
    let body = rest.trim_start_matches(is_js_space);
    if body.is_empty() {
        let kept = rest.trim_end_matches(LINE_TERMINATORS);
        return kept.char_indices().next_back().map(|(at, _)| &kept[at..]);
    }
    let line = body.split(LINE_TERMINATORS).next().unwrap_or(body);
    Some(line.trim_end_matches(is_js_space))
}

/// The directory holding a real `.git` directory for `dir`, or `None` when `dir` is in no repository. A linked worktree answers its MAIN
/// checkout; a pointer that cannot be followed answers the toplevel itself.
pub fn main_checkout_root(dir: &Path) -> Option<PathBuf> {
    let top = toplevel(dir);
    let git = top.join(".git");
    if loom_fspath::aliases_on_windows(&git) {
        return None;
    }
    if std::fs::metadata(&git).ok()?.is_dir() {
        return Some(top);
    }
    let Some(target) = std::fs::read_to_string(&git).ok().and_then(|pointer| gitdir_target(&pointer).map(str::to_owned)) else {
        return Some(top);
    };
    let private = resolve(&top.join(target));
    let Ok(raw) = std::fs::read_to_string(private.join("commondir")) else { return Some(top) };
    let common = resolve(&private.join(js_trim(&raw)));
    if common.file_name().is_some_and(|name| name == ".git") {
        return common.parent().map(Path::to_path_buf);
    }
    if common.join(".git").exists() {
        return Some(top);
    }
    Some(common)
}

#[cfg(test)]
mod tests;
