//! The environment of a canonical git child. TS: `prepareCanonicalEnv` (git/bounded.ts:2179), `scrubGitEnv`, `GIT_ENV_STRIP_KEYS`,
//! `GIT_ENV_TRANSPORT_KEYS`, `freshGitSentinelPath`.

use std::ffi::{OsStr, OsString};
use std::path::Path;

pub type EnvVars = Vec<(OsString, OsString)>;

/// Editors, pagers and the external diff: nothing a read-only call may be redirected through.
const STRIP: [&str; 6] = ["GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "EDITOR", "GIT_PAGER", "PAGER", "GIT_EXTERNAL_DIFF"];
/// The transport and template keys the reference strips for the one consumer that never talks to a remote.
const TRANSPORT: [&str; 7] =
    ["GIT_ASKPASS", "SSH_ASKPASS", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_PROXY_COMMAND", "GIT_TEMPLATE_DIR", "GIT_CONFIG_COUNT"];
/// Honoured only by the `git config` builtin, so left in place it would blind the driver enumeration to a file the real call never reads.
const CONFIG_FILE: &str = "GIT_CONFIG";
/// Pointing git at another repository: absent, so discovery starts from the working directory. The reference leaves these (its repository
/// probes strip them); an ambient `GIT_DIR` would otherwise answer for a different repository while succeeding.
const REPO_LOCATION: [&str; 7] = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
];
const CEILING: &str = "GIT_CEILING_DIRECTORIES";
/// Pinned to `0` so `git status` never takes the optional index lock: a call killed holding it leaves a stale `index.lock` that blocks every later
/// commit. Porcelain `diff` ignores it; that is `diff.autoRefreshIndex=false` in `CANONICAL_CONFIG`.
const OPTIONAL_LOCKS: &str = "GIT_OPTIONAL_LOCKS";
const SHALLOW_FILE: &str = "GIT_SHALLOW_FILE";
const TEST_PREFIX: &str = "GIT_TEST_";

fn named(key: &OsStr, name: &str, windows: bool) -> bool {
    let Some(key) = key.to_str() else { return false };
    if windows {
        key.eq_ignore_ascii_case(name)
    } else {
        key == name
    }
}

fn has_prefix(key: &OsStr, prefix: &str, windows: bool) -> bool {
    let Some(key) = key.to_str() else { return false };
    match key.get(..prefix.len()) {
        Some(head) if windows => head.eq_ignore_ascii_case(prefix),
        Some(head) => head == prefix,
        None => false,
    }
}

/// A fresh, nonexistent absolute path under `dir`, never created: a literal `NUL` or a fixed path would be plantable by a worker.
fn sentinel(dir: &Path, label: &str) -> OsString {
    dir.join(format!("{label}-{}", uuid::Uuid::new_v4().simple())).into_os_string()
}

/// `base` with the strips applied and the graft and shallow sentinels and the discovery ceiling added. The ceiling is the repository's own parent, so
/// a `.git` that vanishes between the shape check and the call reads as "not a repository" rather than discovering a planted one higher up; an ambient
/// ceiling is kept after it.
pub fn canonical_env(base: &[(OsString, OsString)], repo: &Path, sentinel_dir: &Path, windows: bool) -> EnvVars {
    build_env(base, repo, sentinel_dir, windows, false)
}

/// [`canonical_env`] for a read that must see a shallow checkout's real history (see `CanonicalGit::honouring_shallow`): the shallow file is neither
/// replaced by a sentinel nor inherited, so git reads the checkout's own. Everything else stays neutralised.
pub fn canonical_env_honouring_shallow(base: &[(OsString, OsString)], repo: &Path, sentinel_dir: &Path, windows: bool) -> EnvVars {
    build_env(base, repo, sentinel_dir, windows, true)
}

fn build_env(base: &[(OsString, OsString)], repo: &Path, sentinel_dir: &Path, windows: bool, honour_shallow: bool) -> EnvVars {
    let ambient_ceiling = base.iter().find(|(k, _)| named(k, CEILING, windows)).map(|(_, v)| v.clone());
    let mut out: EnvVars = base
        .iter()
        .filter(|(k, _)| {
            let drop = STRIP.iter().chain(&TRANSPORT).chain(&REPO_LOCATION).chain(&[CONFIG_FILE, CEILING]).any(|n| named(k, n, windows))
                || named(k, OPTIONAL_LOCKS, windows)
                || (honour_shallow && named(k, SHALLOW_FILE, windows))
                || has_prefix(k, TEST_PREFIX, windows);
            !drop
        })
        .cloned()
        .collect();
    out.push((OPTIONAL_LOCKS.into(), "0".into()));
    out.push(("GIT_GRAFT_FILE".into(), sentinel(sentinel_dir, "graft")));
    if !honour_shallow {
        out.push((SHALLOW_FILE.into(), sentinel(sentinel_dir, "shallow")));
    }
    if let Some(parent) = repo.parent() {
        let mut ceiling = parent.as_os_str().to_owned();
        if let Some(ambient) = ambient_ceiling {
            ceiling.push(if windows { ";" } else { ":" });
            ceiling.push(ambient);
        }
        out.push((CEILING.into(), ceiling));
    }
    out
}
