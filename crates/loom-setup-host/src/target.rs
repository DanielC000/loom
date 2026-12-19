//! Where a new project's directory goes: the leaf rules and the confinement under the workspace base. TS: `setup/bootstrap.ts` `slugifyProjectDir`,
//! `isSafeLeaf`, `resolveProjectInitTarget`. The caller never supplies a host path: the leaf is a single safe segment, joined under one fixed base.

use std::path::{Component, Path, PathBuf};

use loom_contract::number::js_trim;

const MAX_SLUG: usize = 64;

/// A name made filesystem-safe: lowercased, each run of characters outside `a-z0-9` one `-`, no leading or trailing `-`, at most 64 characters.
/// `None` when nothing is left (an all-symbol name); the caller then asks for an explicit `dirName`.
pub fn slugify_project_dir(name: &str) -> Option<String> {
    let mut slug = String::new();
    let mut dash = false;
    for c in name.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if dash && !slug.is_empty() {
                slug.push('-');
            }
            dash = false;
            slug.push(c);
        } else {
            dash = true;
        }
    }
    slug.truncate(MAX_SLUG);
    (!slug.is_empty()).then_some(slug)
}

const DEVICE_NAMES: [&str; 6] = ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"];

/// A Windows device name, with or without an extension, in any case: `con`, `NUL.txt`, `com1`, `LPT9.log`, `COM¹`, `con .txt`, `CONIN$`. Windows drops
/// trailing spaces from the name before the extension. The numbered ports are COM and LPT with one digit or superscript digit; the Microsoft naming
/// page ("Naming Files, Paths, and Namespaces") lists the superscripts and, in its current revision, COM0 and LPT0 too. Not confirmed offline: they are
/// refused here because a refused name costs the caller one different name, and an admitted device name makes a directory Windows cannot open.
fn is_device_name(leaf: &str) -> bool {
    let stem = leaf.split('.').next().unwrap_or(leaf).trim_end_matches(' ').to_uppercase();
    let digit = |n: &str| {
        let mut chars = n.chars();
        matches!((chars.next(), chars.next()), (Some('0'..='9' | '¹' | '²' | '³'), None))
    };
    let numbered = |prefix: &str| stem.strip_prefix(prefix).is_some_and(digit);
    DEVICE_NAMES.contains(&stem.as_str()) || numbered("COM") || numbered("LPT")
}

/// A single, safe path segment: no separator, no drive colon, no `.` or `..`, not absolute, no Windows device name, no trailing dot. Refused on
/// every platform so a project made on Linux can always be opened on Windows.
fn is_safe_leaf(leaf: &str) -> bool {
    if leaf.is_empty() || leaf.ends_with('.') || leaf.contains(['/', '\\', ':']) || is_device_name(leaf) {
        return false;
    }
    let mut parts = Path::new(leaf).components();
    matches!((parts.next(), parts.next()), (Some(Component::Normal(_)), None))
}

/// The leaf directory name: an explicit `dirName` (anything but null) else the slug of `name`, trimmed, and checked.
pub fn project_init_leaf(name: &str, dir_name: Option<&str>) -> Result<String, String> {
    let leaf = js_trim(&dir_name.map(str::to_owned).or_else(|| slugify_project_dir(name)).unwrap_or_default()).to_owned();
    if leaf.is_empty() {
        return Err("could not derive a directory name from the project name — pass an explicit dirName (letters, digits, dashes)".into());
    }
    if !is_safe_leaf(&leaf) {
        return Err(format!("invalid directory name \"{leaf}\" — must be a single path segment (no separators, no \"..\", not absolute)"));
    }
    Ok(leaf)
}

/// The directory a new project would get, strictly under `base`, or why not. Creates nothing; an entry of any kind already at the target (a dangling
/// link included) refuses.
pub fn resolve_project_init_target(base: &Path, name: &str, dir_name: Option<&str>) -> Result<PathBuf, String> {
    let target = base.join(project_init_leaf(name, dir_name)?);
    if target.parent() != Some(base) {
        return Err("refused: the target directory escapes the sanctioned workspace base".into());
    }
    if std::fs::symlink_metadata(&target).is_ok() {
        return Err(format!("a directory already exists at {} — choose a different name", target.display()));
    }
    Ok(target)
}

#[cfg(test)]
mod tests;
