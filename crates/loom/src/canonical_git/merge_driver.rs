//! A worker can set `merge.<name>.driver` in the shared `.git/config`, and a command that can merge would run it. TS: `canRunMergeDriver`,
//! `configuredMergeDriverNames`, `defaultPrefixBuilder`, `assertNoLiveMergeDrivers` (git/bounded.ts:1497-2094): deny-by-default, so only a named
//! pure read skips the enumeration. The state is VERIFIED after blanking, never predicted from key spelling.

use super::GitError;

/// Subcommands that cannot run a merge driver unless an argument asks them to.
const PURE_READ: [&str; 25] = [
    "rev-parse",
    "rev-list",
    "log",
    "show",
    "cat-file",
    "ls-files",
    "ls-tree",
    "merge-base",
    "config",
    "diff-tree",
    "diff",
    "status",
    "branch",
    "update-ref",
    "symbolic-ref",
    "for-each-ref",
    "show-ref",
    "worktree",
    "remote",
    "count-objects",
    "describe",
    "name-rev",
    "grep",
    "init",
    "reflog",
];

/// The subcommand of `args` (the first argument; none of this port's calls carries a global option).
fn subcommand<'a>(args: &[&'a str]) -> Option<&'a str> {
    args.first().copied()
}

/// Could this command run a merge driver? Anything unrecognised can; a pure read can only if an argument names a remerge diff.
pub fn can_run_merge_driver(args: &[&str]) -> bool {
    let Some(sub) = subcommand(args) else { return true };
    if !PURE_READ.contains(&sub) {
        return true;
    }
    args.iter().any(|a| {
        let lower = a.to_ascii_lowercase();
        lower.contains("remerge") || lower.starts_with("--diff-merges") || is_short_m_flag(a)
    })
}

/// `-m` among short flags (`-m`, `-cm`): with `log.diffMerges=remerge` set, it remerges.
fn is_short_m_flag(a: &str) -> bool {
    a.strip_prefix('-').is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphabetic()) && rest.contains('m'))
}

/// The `<name>` of a `merge.<name>.driver` key (any name, including an empty one), or `None`. Section and variable are case-insensitive.
fn driver_name(key: &str) -> Option<&str> {
    const HEAD: &str = "merge.";
    const TAIL: &str = ".driver";
    if key.len() < HEAD.len() + TAIL.len() {
        return None;
    }
    let head = key.get(..HEAD.len())?;
    let tail = key.get(key.len() - TAIL.len()..)?;
    (head.eq_ignore_ascii_case(HEAD) && tail.eq_ignore_ascii_case(TAIL)).then(|| &key[HEAD.len()..key.len() - TAIL.len()])
}

/// A key that cannot be trusted to round-trip through argv and decoding: a non-UTF-8 byte decoded to U+FFFD would collide with our own `-c` key.
fn key_is_unsafe(key: &str) -> bool {
    key.contains('\u{fffd}') || key.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}

fn records(config_z: &str) -> impl Iterator<Item = (&str, Option<&str>)> {
    config_z.split('\0').filter(|r| !r.is_empty()).map(|r| match r.split_once('\n') {
        Some((key, value)) => (key, Some(value)),
        None => (r, None),
    })
}

/// Every `<name>` of a `merge.<name>.driver` visible in `config -z --list`, listed and filtered here, never by a git regex (a regex misses a name
/// with an invalid byte on glibc).
pub fn configured_names(config_z: &str) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for name in records(config_z).filter_map(|(key, _)| driver_name(key)) {
        if !names.iter().any(|n| n == name) {
            names.push(name.to_owned());
        }
    }
    names
}

/// The `-c merge.<name>.driver=` pairs that blank every configured driver. A name `-c` cannot carry (it splits at the first `=`) is refused.
pub fn blanking_prefix(names: &[String], args: &[&str]) -> Result<Vec<String>, GitError> {
    if let Some(bad) = names.iter().find(|n| n.contains('=') || key_is_unsafe(n)) {
        return Err(GitError::Refusal(format!(
            "canonicalGit: refusing to run \"git {}\" — the repository's git config defines merge driver key \"merge.{bad}.driver\", whose name contains \"=\", a control character or a non-UTF-8 byte, so it cannot be blanked",
            subcommand(args).unwrap_or("")
        )));
    }
    Ok(names.iter().flat_map(|n| ["-c".to_owned(), format!("merge.{n}.driver=")]).collect())
}

/// With the blanking applied, every `merge.*.driver` must read empty (last wins); anything not provably empty is live and refuses the call.
pub fn assert_none_live(config_z: &str, args: &[&str]) -> Result<(), GitError> {
    let mut effective: Vec<(&str, Option<&str>)> = Vec::new();
    for (key, value) in records(config_z).filter(|(k, _)| driver_name(k).is_some()) {
        match effective.iter_mut().find(|(k, _)| *k == key) {
            Some(slot) => slot.1 = value,
            None => effective.push((key, value)),
        }
    }
    let live: Vec<String> = effective.iter().filter(|(k, v)| *v != Some("") || key_is_unsafe(k)).map(|(k, _)| format!("{k:?}")).collect();
    if live.is_empty() {
        return Ok(());
    }
    Err(GitError::Refusal(format!(
        "canonicalGit: refusing to run \"git {}\" — merge driver key(s) {} would still be live after neutralising",
        subcommand(args).unwrap_or(""),
        live.join(", ")
    )))
}
