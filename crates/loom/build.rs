//! Bakes the commit sha of the checkout the binary is built from into `LOOM_BUILD_SHA`; a build outside a git checkout (a tarball, git missing) bakes the
//! explicit `unknown` and never fails. TS: `readBuildInfo` / `scripts/write-build-info.mjs`; the design is docs/architecture.md §6.3, and
//! `tests/build_script.rs` runs this file for both branches.
//! The build reruns when HEAD, the ref it names, `packed-refs`, HEAD's reflog or the branch's own reflog changes. HEAD's reflog is what every commit,
//! checkout and reset of THIS checkout appends to, whether the ref is loose or packed: after `git pack-refs` the loose ref file is gone, so the next
//! commit creates a file that was not watched when the script ran. The branch's reflog covers the branch moving from ANOTHER worktree, which never
//! touches this checkout's HEAD reflog. With `core.logAllRefUpdates=false` there is no reflog to watch and that case is not covered until
//! `packed-refs` or HEAD itself changes. Each path is asked of git, since a worktree's `.git` is a file, and only paths that exist are watched, because cargo
//! reruns a script on every build for a path that is missing.

#![expect(clippy::disallowed_methods, reason = "a build script reads its cargo-provided environment and runs git once, synchronously")]

use std::path::{Path, PathBuf};
use std::process::Command;

const UNKNOWN: &str = "unknown";

fn is_full_sha(text: &str) -> bool {
    (40..=64).contains(&text.len()) && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// A git call's trimmed stdout, or `None` when git is absent or the call failed.
fn git(manifest: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git").arg("-C").arg(manifest).args(args).output().ok()?;
    out.status.success().then(|| String::from_utf8(out.stdout).ok()).flatten().map(|text| text.trim().to_owned())
}

fn watched_git_paths(manifest: &Path) -> Vec<PathBuf> {
    let path_of = |name: &str| git(manifest, &["rev-parse", "--git-path", name]).filter(|path| !path.is_empty());
    let mut paths: Vec<String> = ["HEAD", "packed-refs", "logs/HEAD"].into_iter().filter_map(path_of).collect();
    if let Some(reference) = git(manifest, &["symbolic-ref", "-q", "HEAD"]) {
        paths.extend(path_of(&reference));
        paths.extend(path_of(&format!("logs/{reference}")));
    }
    paths.into_iter().map(PathBuf::from).map(|path| if path.is_absolute() { path } else { manifest.join(path) }).collect()
}

fn main() {
    let manifest = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap_or_default());
    println!("cargo:rerun-if-changed=build.rs");
    for path in watched_git_paths(&manifest).into_iter().filter(|path| path.exists()) {
        println!("cargo:rerun-if-changed={}", path.display());
    }
    let sha = git(&manifest, &["rev-parse", "HEAD"]).filter(|sha| is_full_sha(sha)).unwrap_or_else(|| UNKNOWN.to_owned());
    println!("cargo:rustc-env=LOOM_BUILD_SHA={sha}");
}
