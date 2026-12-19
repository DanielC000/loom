//! `path.resolve` and the forward-slash project key built from it (the std-only part lives in `loom-fspath`), and Node's `path.join`.

use crate::env::EnvPlatform;

pub use loom_fspath::*;

/// `path.join(base, rest)` as Node computes it: separators repeated or mixed collapse, `.` goes, `..` folds into the segment before it (a rooted
/// path cannot climb past its root, a drive or a UNC share), and a relative path stays relative. Windows treats `\` and `/` as separators and
/// reads a drive or a UNC prefix; POSIX reads only `/`. Always `/` in the answer. A rule built from a path the engine would resolve differently
/// names nothing and fails open.
pub fn join_normalized(base: &str, rest: &str, platform: EnvPlatform) -> String {
    if base.is_empty() {
        return join_normalized(rest, "", platform);
    }
    let joined = format!("{base}/{rest}");
    let is_sep = |c: char| c == '/' || (platform == EnvPlatform::Windows && c == '\\');
    let (prefix, tail) = split_root_prefix(&joined, platform);
    let rooted = prefix.starts_with("//") || tail.starts_with(is_sep);
    let mut parts: Vec<&str> = Vec::new();
    for part in tail.split(is_sep).filter(|p| !p.is_empty() && *p != ".") {
        if part != ".." {
            parts.push(part);
            continue;
        }
        match parts.last() {
            Some(&last) if last != ".." => {
                parts.pop();
            }
            _ if rooted => {}
            _ => parts.push(".."),
        }
    }
    format!("{prefix}{}{}", if rooted { "/" } else { "" }, parts.join("/"))
}

/// A Windows drive (`C:`) or UNC share (`//host/share`) and what follows it; any other path has no prefix.
fn split_root_prefix(path: &str, platform: EnvPlatform) -> (String, &str) {
    if platform == EnvPlatform::Windows {
        let bytes = path.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return (path[..2].to_owned(), &path[2..]);
        }
        if let Some(unc) = split_unc(path) {
            return unc;
        }
    }
    (String::new(), path)
}

fn split_unc(path: &str) -> Option<(String, &str)> {
    let rest = path.strip_prefix(['/', '\\'])?.strip_prefix(['/', '\\'])?;
    let is_sep = |c: char| c == '/' || c == '\\';
    let (host, after_host) = rest.split_once(is_sep)?;
    let after_host = after_host.trim_start_matches(is_sep);
    if host.is_empty() || after_host.is_empty() {
        return None;
    }
    let (share, tail) = after_host.split_once(is_sep).unwrap_or((after_host, ""));
    Some((format!("//{host}/{share}"), tail))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_posix_join_folds_dots_and_repeated_separators_the_way_node_does_and_never_makes_a_path_absolute() {
        let posix = |base: &str| join_normalized(base, "projects", EnvPlatform::Posix);
        assert_eq!(posix("/srv/x/../claude"), "/srv/claude/projects");
        assert_eq!(posix("/srv//claude"), "/srv/claude/projects");
        assert_eq!(posix("/a/./b/"), "/a/b/projects");
        assert_eq!(posix("/../c"), "/c/projects");
        assert_eq!(posix("/"), "/projects");
        assert_eq!(posix("cfg/../d"), "d/projects");
        assert_eq!(posix("../up"), "../up/projects");
        assert_eq!(posix("a/../../b"), "../b/projects");
        assert_eq!(posix(r"a\..\b"), r"a\..\b/projects", "a backslash is no separator on POSIX");
    }

    #[test]
    fn a_windows_join_reads_drives_and_unc_shares_and_treats_both_slashes_as_separators() {
        let windows = |base: &str| join_normalized(base, "projects", EnvPlatform::Windows);
        assert_eq!(windows(r"C:\a\..\b"), "C:/b/projects");
        assert_eq!(windows("C:/a/../../b"), "C:/b/projects");
        assert_eq!(windows(r"C:\a\\b"), "C:/a/b/projects");
        assert_eq!(windows(r"c:rel\..\x"), "c:x/projects");
        assert_eq!(windows(r"\a\..\..\b"), "/b/projects");
        assert_eq!(windows(r"\\srv\share\x\..\y"), "//srv/share/y/projects");
        assert_eq!(windows(r"\\srv\share\..\y"), "//srv/share/y/projects");
        assert_eq!(windows("/srv/x/../claude"), "/srv/claude/projects");
        assert_eq!(windows(r"..\up"), "../up/projects");
        assert_eq!(windows(r"\\srv\\share\cfg"), "//srv/share/cfg/projects");
        assert_eq!(windows(r"\\srv\"), "//srv/projects/");
    }

    #[test]
    fn a_join_with_an_empty_base_is_the_rest_alone_as_node_has_it() {
        assert_eq!(join_normalized("", "projects", EnvPlatform::Posix), "projects");
        assert_eq!(join_normalized("", "projects", EnvPlatform::Windows), "projects");
    }
}
