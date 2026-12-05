//! Node's path rules the validators depend on: `path.resolve`, the comparison key, "properly under" and the canonical form a
//! containment check compares (`projects/repos.ts` 23-40, `projects/vault-path.ts` 95-188). All walks go through the probe.

use std::path::{Component, Path, PathBuf};

use super::{PathProbe, WINDOWS};

/// `path.resolve(raw)`: absolute against the working directory, `.` and `..` collapsed, no trailing separator.
pub fn resolve(raw: &str) -> String {
    let absolute = if raw.is_empty() {
        std::env::current_dir().unwrap_or_default()
    } else {
        std::path::absolute(raw).unwrap_or_else(|_| PathBuf::from(raw))
    };
    let mut out = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out.to_string_lossy().into_owned()
}

/// `comparisonKey`: lower-cased on Windows, as typed elsewhere.
pub fn comparison_key(canonical: &str) -> String {
    if WINDOWS {
        canonical.to_lowercase()
    } else {
        canonical.to_owned()
    }
}

/// `isProperlyUnder`: `path.relative(parent, child)` is non-empty, does not start with `..` (a child named `..x` is outside, as in
/// the reference) and is not absolute.
pub fn is_properly_under(child_key: &str, parent_key: &str) -> bool {
    Path::new(child_key).strip_prefix(parent_key).is_ok_and(|rel| !rel.as_os_str().is_empty() && !rel.to_string_lossy().starts_with(".."))
}

/// `canonicalizeExistingPath`: the real path when it resolves, else the lexical one.
pub fn canonicalize_existing_path(probe: &dyn PathProbe, p: &str) -> String {
    probe.realpath(p).unwrap_or_else(|| resolve(p))
}

fn is_sep(c: u8) -> bool {
    c == b'/' || c == b'\\'
}

/// `isUnsafeToCanonicalize`: a UNC, device or NT-namespace form, except the `\\?\C:\` form.
pub fn is_unsafe_to_canonicalize(p: &str) -> bool {
    let b = p.as_bytes();
    if b.len() >= 7
        && is_sep(b[0])
        && is_sep(b[1])
        && b[2] == b'?'
        && is_sep(b[3])
        && b[4].is_ascii_alphabetic()
        && b[5] == b':'
        && is_sep(b[6])
    {
        return false;
    }
    if b.len() >= 2 && is_sep(b[0]) && is_sep(b[1]) {
        return true;
    }
    p.starts_with(r"\??\")
}

/// A segment that ends in `.` or a space, which Windows strips (every `.` and `..` segment counts, as in the reference).
fn has_win32_unsafe_trailing_segment(p: &str) -> bool {
    WINDOWS && p.split(['/', '\\']).any(|seg| !seg.is_empty() && (seg.ends_with('.') || seg.ends_with(' ')))
}

/// `canonicalizeForContainment`: the real path of the deepest existing ancestor joined to the missing tail, or an error text for a
/// form that cannot be compared safely.
pub fn canonicalize_for_containment(probe: &dyn PathProbe, raw: &str) -> Result<String, String> {
    if is_unsafe_to_canonicalize(raw) {
        return Err(format!("path uses a network/device form that cannot be safely compared for containment: {raw}"));
    }
    if has_win32_unsafe_trailing_segment(raw) {
        return Err(format!(
            "path has a segment ending in '.' or ' ', which Windows silently strips and can alias a different real path: {raw}"
        ));
    }
    let mut current = resolve(raw);
    let mut tail: Vec<String> = Vec::new();
    loop {
        if let Some(real) = probe.realpath(&current) {
            let mut joined = PathBuf::from(real);
            for segment in tail.iter().rev() {
                joined.push(segment);
            }
            return Ok(joined.to_string_lossy().into_owned());
        }
        let Some(parent) = Path::new(&current).parent().map(|p| p.to_string_lossy().into_owned()) else {
            return Ok(resolve(raw));
        };
        let base = Path::new(&current).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        tail.push(base);
        current = parent;
    }
}

/// Whether two paths canonicalize to the same comparison key; an unsafe form on either side is an error.
pub fn paths_canonically_equal(probe: &dyn PathProbe, a: &str, b: &str) -> Result<bool, String> {
    let ra = canonicalize_for_containment(probe, a)?;
    let rb = canonicalize_for_containment(probe, b)?;
    Ok(comparison_key(&ra) == comparison_key(&rb))
}

/// `canonicallyPaired`: equal, with an unsafe form counting as not paired.
pub fn canonically_paired(probe: &dyn PathProbe, a: &str, b: &str) -> bool {
    paths_canonically_equal(probe, a, b).unwrap_or(false)
}

#[cfg(test)]
mod tests;
