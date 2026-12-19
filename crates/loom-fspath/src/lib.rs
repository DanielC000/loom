//! `path.resolve` and the forward-slash project key built from it.
#![cfg_attr(test, allow(clippy::disallowed_methods, reason = "unit tests make and read their own temp files"))]

use std::ffi::OsString;
use std::path::{Component, Path, PathBuf, Prefix};

/// Node's `path.resolve(path)`: absolute against the working directory, with `.` and `..` folded away lexically and no trailing separator.
/// `std::path::absolute` leaves `..` in place on POSIX, so the fold is done here for both platforms.
pub fn resolve(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in anchored(path).components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                }
            }
            other => push_component(&mut out, other),
        }
    }
    out
}

/// `PathBuf::push` re-reads its argument as a path, and std documents that an argument with a prefix and no root REPLACES the buffer, so a
/// Normal segment `D:` would turn `C:\x` into the drive-relative `D:`. Node keeps it as a name. @decision d19b16a8 — never `push` a Normal segment.
fn push_component(out: &mut PathBuf, component: Component<'_>) {
    match component {
        Component::Normal(segment) => push_literal(out, segment),
        other => out.push(other.as_os_str()),
    }
}

/// `path.join(out, segment)` for one Normal segment: appended as a name, never re-read as a path. The one such join; a walk that re-joins a tail
/// onto a real path (`canonicalize_for_containment`) uses it too.
#[cfg(not(windows))]
pub fn push_literal(out: &mut PathBuf, segment: &std::ffi::OsStr) {
    out.push(segment);
}

/// A bare drive prefix (`C:`) with no root is never `out` here (`anchored` makes every path absolute first), so it gets a `\` it should not.
#[cfg(windows)]
pub fn push_literal(out: &mut PathBuf, segment: &std::ffi::OsStr) {
    use std::os::windows::ffi::OsStrExt;
    let mut joined = std::mem::take(out).into_os_string();
    if !matches!(joined.encode_wide().last(), None | Some(0x5C | 0x2F)) {
        joined.push("\\");
    }
    joined.push(segment);
    *out = PathBuf::from(joined);
}

#[cfg(not(windows))]
fn anchored(path: &Path) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Node's win32 `path.resolve` keeps a trailing dot or space in a segment (`C:\data\loom.` stays), but `std::path::absolute` is
/// `GetFullPathNameW`, which strips them. So the OS is asked only for the head a path lacks (the working directory, a drive's working
/// directory, or the current drive) and every segment is appended as written. @decision 2bac6209 — never call `absolute` on a whole path here.
#[cfg(windows)]
fn anchored(path: &Path) -> PathBuf {
    let normalised = verbatim_backslashed(path);
    let mut rest = normalised.components().peekable();
    let mut head = PathBuf::new();
    let prefixed = matches!(rest.peek(), Some(Component::Prefix(_)));
    if prefixed {
        head.push(rest.next().map(|c| backslashed(c.as_os_str())).unwrap_or_default());
    }
    let rooted = matches!(rest.peek(), Some(Component::RootDir));
    if rooted {
        head.push(Component::RootDir.as_os_str());
        rest.next();
    }
    if !(prefixed && rooted) {
        let base = if head.as_os_str().is_empty() { std::env::current_dir() } else { std::path::absolute(&head) };
        if let Ok(base) = base {
            head = base;
        }
    }
    for component in rest {
        push_component(&mut head, component);
    }
    head
}

/// std splits a `\\?\` path on `\` only, so a `/` stays inside its segment (`x./..`), while Node reads it as a separator. Only a verbatim path is
/// rewritten, on its own code units. @decision d19b16a8 — the old fold of these paths was `PathBuf::push` re-parsing them, which `push_literal` no longer does.
#[cfg(windows)]
fn verbatim_backslashed(path: &Path) -> PathBuf {
    match path.components().next() {
        Some(Component::Prefix(p)) if p.kind().is_verbatim() => PathBuf::from(backslashed(path.as_os_str())),
        _ => path.to_path_buf(),
    }
}

/// `text` with every `/` as `\`, on its code units so a lone surrogate survives. A UNC or device prefix written with `/` (`//server/share`,
/// `//./C:`) is answered with `\` by `path.win32.resolve`; a verbatim path is rewritten whole (see `verbatim_backslashed`).
#[cfg(windows)]
fn backslashed(text: &std::ffi::OsStr) -> OsString {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    let units: Vec<u16> = text.encode_wide().map(|u| if u == 0x2F { 0x5C } else { u }).collect();
    OsString::from_wide(&units)
}

/// `fs.realpathSync.native(path)`, or `path.resolve(path)` when it fails (TS `canonicalizeExistingPath`): a junction or symlink alias collapses
/// to the real directory, and a path that does not exist yet keeps its own spelling. Blocking: the spawn path runs it on the blocking pool.
pub fn canonical_or_resolved(path: &Path) -> PathBuf {
    real_path(path).unwrap_or_else(|_| resolve(path))
}

/// `fs.realpathSync.native(path)`: every link and junction followed, Node's spelling on Windows (no `\\?\` prefix), and the failure itself when the
/// path cannot be resolved. Blocking.
#[expect(clippy::disallowed_methods, reason = "the one blocking realpath, run on the blocking pool")]
pub fn real_path(path: &Path) -> std::io::Result<PathBuf> {
    std::fs::canonicalize(path).map(without_verbatim_prefix)
}

/// Rust's `canonicalize` answers a Windows path in its `\\?\` verbatim form; Node's `realpathSync.native` does not, and a rule or a key built from
/// the verbatim form would name a path the engine never sees.
/// The prefix is ASCII, so it is matched on the path's own code units and the rest keeps its exact bytes: a path that is not Unicode is never
/// re-encoded, and one with no such prefix comes back untouched.
fn without_verbatim_prefix(path: PathBuf) -> PathBuf {
    if let Some(rest) = strip_ascii_prefix(&path, r"\\?\UNC\") {
        let mut out = OsString::from(r"\\");
        out.push(rest);
        return PathBuf::from(out);
    }
    match strip_ascii_prefix(&path, r"\\?\") {
        Some(rest) => PathBuf::from(rest),
        None => path,
    }
}

#[cfg(unix)]
fn strip_ascii_prefix(path: &Path, prefix: &str) -> Option<OsString> {
    use std::os::unix::ffi::{OsStrExt, OsStringExt};
    path.as_os_str().as_bytes().strip_prefix(prefix.as_bytes()).map(|rest| OsString::from_vec(rest.to_vec()))
}

#[cfg(windows)]
fn strip_ascii_prefix(path: &Path, prefix: &str) -> Option<OsString> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    let units: Vec<u16> = path.as_os_str().encode_wide().collect();
    let head: Vec<u16> = prefix.encode_utf16().collect();
    units.strip_prefix(head.as_slice()).map(OsString::from_wide)
}

/// `path.resolve(dir).replace(/\\/g, "/")`: the key `~/.claude.json` files a project under. `None` for a path that is not valid UTF-8: a lossy
/// key would trust a directory that does not exist.
pub fn project_key(dir: &Path) -> Option<String> {
    slash_key(&resolve(dir))
}

/// `path` with its backslashes as forward slashes; `None` when it is not valid UTF-8.
pub fn slash_key(path: &Path) -> Option<String> {
    path.to_str().map(|text| text.replace('\\', "/"))
}

/// Whether Windows would address a different directory than Node does for `path`: the resolved path has a segment ending in `.` or a space,
/// which `std::fs` and a child's cwd strip but Node's `fs` takes literally (so Node says ENOENT). Only the segments AFTER the prefix count, and a
/// `\\.\` device path never aliases: Win32 normalises it for Node too, so Node finds the stripped directory as well. Always false off Windows.
/// @decision 647839e6 — a path that reaches `std::fs` and aliases is treated as missing, never as the stripped sibling.
pub fn aliases_on_windows(path: impl AsRef<Path>) -> bool {
    if !cfg!(windows) {
        return false;
    }
    let resolved = resolve(path.as_ref());
    let mut parts = resolved.components().peekable();
    if matches!(parts.peek(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::DeviceNS(_))) {
        return false;
    }
    parts.any(|c| matches!(c, Component::Normal(s) if s.to_string_lossy().ends_with(['.', ' '])))
}

/// A segment that ends in `.` or a space, which Windows strips (every `.` and `..` segment counts, as in the reference). Always false off Windows.
pub fn has_win32_unsafe_trailing_segment(p: &str) -> bool {
    cfg!(windows) && p.split(['/', '\\']).any(|seg| !seg.is_empty() && (seg.ends_with('.') || seg.ends_with(' ')))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A temp directory removed on drop: `std::env::temp_dir()` plus the process id and a counter, the pattern the workspace's other tests use.
    struct Tmp(PathBuf);

    impl Tmp {
        fn new() -> Self {
            static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let dir = std::env::temp_dir().join(format!("lfp-{}-{n}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            Tmp(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }

        fn join(&self, rest: &str) -> PathBuf {
            self.0.join(rest)
        }
    }

    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[cfg(unix)]
    #[test]
    fn dot_dot_and_dot_fold_away_and_the_root_is_never_climbed_past() {
        assert_eq!(resolve(Path::new("/a/b/../c/./d/")), Path::new("/a/c/d"));
        assert_eq!(resolve(Path::new("/../../x")), Path::new("/x"));
        assert_eq!(project_key(Path::new("/a/b/..")).as_deref(), Some("/a"));
    }

    #[cfg(unix)]
    #[test]
    fn a_path_that_is_not_utf8_has_no_key_rather_than_a_lossy_one() {
        use std::os::unix::ffi::OsStrExt;
        let bad = Path::new(std::ffi::OsStr::from_bytes(b"/v/caf\xE9"));
        assert_eq!(project_key(bad), None);
        assert_eq!(slash_key(bad), None);
    }

    #[cfg(windows)]
    #[test]
    fn a_windows_path_folds_and_keys_with_forward_slashes_keeping_the_drive_letters_case() {
        assert_eq!(resolve(Path::new(r"C:\a\b\..\c\")), Path::new(r"C:\a\c"));
        assert_eq!(project_key(Path::new(r"C:\Users\Me\.loom\w")).as_deref(), Some("C:/Users/Me/.loom/w"));
        assert_eq!(project_key(Path::new(r"c:\users\me")).as_deref(), Some("c:/users/me"));
    }

    /// Compared as strings: `PathBuf` equality ignores drive case, trailing separators and interior `.`, so it could not tell these spellings apart.
    #[cfg(windows)]
    #[test]
    fn a_windows_path_keeps_the_trailing_dots_and_spaces_of_its_segments_as_node_does() {
        let text = |p: &str| resolve(Path::new(p)).to_string_lossy().into_owned();
        assert_eq!(text(r"C:\data\loom."), r"C:\data\loom.");
        assert_eq!(text(r"C:\data\loom "), r"C:\data\loom ");
        assert_eq!(text(r"C:\data\a. \..\loom.."), r"C:\data\loom..");
        assert_eq!(text("c:/data/x../"), r"c:\data\x..");
        assert_eq!(text(r"\\server\share\a\..\..\b"), r"\\server\share\b");
        assert_eq!(text(r"\\?\C:\x\..\.loom"), r"\\?\C:\.loom");
        assert_eq!(text("//server/share/a"), r"\\server\share\a");
        assert_eq!(text("//./C:/x"), r"\\.\C:\x");
        let cwd = std::env::current_dir().unwrap().to_string_lossy().into_owned();
        assert_eq!(text("loom."), format!(r"{}\loom.", cwd.trim_end_matches('\\')), "a relative name keeps its dot");
        assert!(text(r"\rooted. ").ends_with(r":\rooted. "), "a rooted path takes the current drive and keeps its spelling");
        let relative = text(r"C:rel.\..\z.");
        assert!(relative.to_ascii_lowercase().starts_with("c:\\") && relative.ends_with(r"\z."), "{relative}");
    }

    /// Expected values are `path.win32.resolve`'s (`judge/runs/d19b16a8/node-resolve-measurement.txt`, rows 1-11); compared as strings. Rows 12-13 (`..` above a verbatim UNC share) are pinned apart, in their own test.
    #[cfg(windows)]
    #[test]
    fn a_drive_like_segment_stays_a_name_and_verbatim_forward_slashes_fold_as_node_does() {
        let text = |p: &str| resolve(Path::new(p)).to_string_lossy().into_owned();
        for (row, raw, node) in [
            (1, r"C:\x\D:\repo", r"C:\x\D:\repo"),
            (2, r"C:\x\D:repo", r"C:\x\D:repo"),
            (3, r"C:\x\a\..\D:\repo", r"C:\x\D:\repo"),
            (4, r"\\?\C:\x\D:\repo", r"\\?\C:\x\D:\repo"),
            (5, r"\\?\C:\fake\x./../repo", r"\\?\C:\fake\repo"),
            (6, r"\\?\C:\fake\repo/.", r"\\?\C:\fake\repo"),
            (7, r"\\?\C:\fake\repo/./", r"\\?\C:\fake\repo"),
            (8, r"\\?\UNC\srv\share\x./../repo", r"\\?\UNC\srv\share\repo"),
            (9, r"\\?\UNC\srv\share\repo/.", r"\\?\UNC\srv\share\repo"),
            (10, r"\\?\C:/../x", r"\\?\C:\x"),
            (11, r"\\?\C:\a/../../x", r"\\?\C:\x"),
        ] {
            assert_eq!(text(raw), node, "row {row}");
        }
        assert_eq!(project_key(Path::new(r"C:\x\D:\repo")).as_deref(), Some("C:/x/D:/repo"));
    }

    /// `resolve` rewrites on code units, so a lone surrogate in a verbatim path keeps its unit and the `/` after it still folds.
    #[cfg(windows)]
    #[test]
    fn a_verbatim_path_with_a_lone_surrogate_keeps_its_unit_and_folds_its_slash() {
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        let mut units: Vec<u16> = r"\\?\C:\fake\".encode_utf16().collect();
        units.push(0xD800);
        units.extend(r"/../repo/./".encode_utf16());
        let resolved = resolve(Path::new(&std::ffi::OsString::from_wide(&units)));
        let want: Vec<u16> = r"\\?\C:\fake\repo".encode_utf16().collect();
        assert_eq!(resolved.as_os_str().encode_wide().collect::<Vec<u16>>(), want, "the slash folded the surrogate segment away");
        units.truncate(r"\\?\C:\fake\".encode_utf16().count() + 1);
        units.extend(r"/x".encode_utf16());
        let kept = resolve(Path::new(&std::ffi::OsString::from_wide(&units)));
        assert!(kept.as_os_str().encode_wide().any(|u| u == 0xD800), "the surrogate unit survives the rewrite");
    }

    /// A PIN of Rust's measured value, not a parity test: Node climbs out of a verbatim UNC share on `..` (`\\?\UNC\srv\x`, rows 12-13 of
    /// `judge/runs/d19b16a8/node-resolve-measurement.txt`), Rust stops at the share root (Windows run 49810417536, row 12 only; row 13 was never reached by that
    /// run and is not pinned). Its own test so rows 1-11 stay Node parity.
    #[cfg(windows)]
    #[test]
    fn a_dotdot_above_a_verbatim_unc_share_stops_at_the_share_root_unlike_node() {
        let text = |p: &str| resolve(Path::new(p)).to_string_lossy().into_owned();
        let known = "known divergence from Node (it gives \\\\?\\UNC\\srv\\x), clamp-or-climb decided in card a97c8560";
        assert_eq!(text(r"\\?\UNC\srv\share/../x"), r"\\?\UNC\srv\share\x", "row 12: {known}");
    }

    /// Premise first: Rust's `std` finds the folded directory and does not find the raw verbatim spelling. Then the drive-like spelling stays under
    /// the directory it was written under, where the old push re-anchored it on drive D.
    #[cfg(windows)]
    #[test]
    fn a_drive_like_segment_is_resolved_under_its_own_directory_and_reaches_nothing_else() {
        let tmp = Tmp::new();
        std::fs::create_dir(tmp.join("repo")).unwrap();
        let verbatim = format!(r"\\?\{}", resolve(tmp.path()).display());
        assert!(!Path::new(&format!(r"{verbatim}\x./../repo")).exists(), "premise: std does not fold a verbatim path itself");
        assert!(resolve(Path::new(&format!(r"{verbatim}\x./../repo"))).is_dir(), "a folded verbatim path reaches the directory");
        let base = resolve(tmp.path());
        let drive_like = resolve(&PathBuf::from(format!(r"{}\x\D:\repo", base.display())));
        assert!(drive_like.starts_with(&base), "the D: segment kept its place under the directory it was written under");
        assert!(!drive_like.exists(), "no directory is there (not discriminating: starts_with above is)");
        let relative = resolve(&PathBuf::from(format!(r"{}\D:repo", base.display())));
        assert!(relative.starts_with(&base), "a drive-relative spelling after a name is a name too");
    }

    #[cfg(unix)]
    #[test]
    fn a_colon_segment_is_an_ordinary_name_off_windows() {
        assert_eq!(resolve(Path::new("/x/D:/repo")), Path::new("/x/D:/repo"));
        assert_eq!(resolve(Path::new("/x/a/../D:repo")), Path::new("/x/D:repo"));
    }

    #[test]
    fn the_verbatim_prefix_is_stripped_for_a_drive_and_for_a_unc_path_and_nothing_else_changes() {
        assert_eq!(without_verbatim_prefix(PathBuf::from(r"\\?\C:\x\y")), PathBuf::from(r"C:\x\y"));
        assert_eq!(without_verbatim_prefix(PathBuf::from(r"\\?\UNC\srv\share")), PathBuf::from(r"\\srv\share"));
        assert_eq!(without_verbatim_prefix(PathBuf::from("/a/b")), PathBuf::from("/a/b"));
    }

    #[test]
    fn an_existing_path_canonicalizes_to_a_stable_real_dir_and_a_missing_one_keeps_its_resolved_spelling() {
        let tmp = Tmp::new();
        let missing = tmp.join("nope/../nope2");
        assert_eq!(canonical_or_resolved(&missing), resolve(&missing));
        let real = canonical_or_resolved(tmp.path());
        assert!(real.is_dir());
        assert_eq!(canonical_or_resolved(&real), real);
        assert!(!real.to_string_lossy().starts_with(r"\\?\"), "{}", real.display());
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_alias_canonicalizes_to_its_target() {
        let tmp = Tmp::new();
        let target = tmp.join("real");
        std::fs::create_dir(&target).unwrap();
        std::os::unix::fs::symlink(&target, tmp.join("alias")).unwrap();
        assert_eq!(canonical_or_resolved(&tmp.join("alias")), canonical_or_resolved(&target));
        assert_ne!(canonical_or_resolved(&tmp.join("alias")), tmp.join("alias"));
    }

    #[cfg(unix)]
    #[test]
    fn a_path_that_is_not_unicode_keeps_its_bytes_through_the_prefix_strip_and_without_a_prefix() {
        use std::os::unix::ffi::{OsStrExt, OsStringExt};
        let bytes = |text: &[u8]| PathBuf::from(std::ffi::OsString::from_vec(text.to_vec()));
        assert_eq!(without_verbatim_prefix(bytes(b"\\\\?\\C:\\caf\xE9")), bytes(b"C:\\caf\xE9"));
        assert_eq!(without_verbatim_prefix(bytes(b"\\\\?\\UNC\\srv\\caf\xE9")), bytes(b"\\\\srv\\caf\xE9"));
        assert_eq!(without_verbatim_prefix(bytes(b"/v/caf\xE9")).as_os_str().as_bytes(), b"/v/caf\xE9");
    }

    #[cfg(windows)]
    #[test]
    fn a_path_with_a_lone_surrogate_keeps_its_units_through_the_prefix_strip() {
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        let wide = |text: &str, tail: &[u16]| {
            let mut units: Vec<u16> = text.encode_utf16().collect();
            units.extend_from_slice(tail);
            PathBuf::from(std::ffi::OsString::from_wide(&units))
        };
        let stripped = without_verbatim_prefix(wide(r"\\?\C:\x", &[0xD800]));
        assert_eq!(
            stripped.as_os_str().encode_wide().collect::<Vec<u16>>(),
            wide(r"C:\x", &[0xD800]).as_os_str().encode_wide().collect::<Vec<u16>>()
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_trailing_dot_or_space_is_an_ordinary_name_off_windows() {
        assert!(!aliases_on_windows("/work/repo."));
        assert!(!aliases_on_windows(Path::new("/work/repo ")));
        assert!(!has_win32_unsafe_trailing_segment("/work/repo."));
    }

    #[cfg(windows)]
    #[test]
    fn a_resolved_segment_after_the_prefix_ending_in_a_dot_or_space_aliases_except_under_a_device_prefix() {
        for bad in [r"C:\work\repo.", r"C:\work\repo ", r"C:\work\repo.\sub", r"\\?\C:\work\repo.", r"\\srv\share\repo "] {
            assert!(aliases_on_windows(bad), "{bad}");
            assert!(has_win32_unsafe_trailing_segment(bad), "{bad}");
        }
        for fine in [r"C:\work\repo", r"C:\work\x.\..\repo", r"\\.\C:\work\repo.", r"\\?\C:\work\repo"] {
            assert!(!aliases_on_windows(fine), "{fine}");
        }
    }

    #[test]
    fn a_relative_path_resolves_against_the_working_directory() {
        let resolved = resolve(Path::new("some/where"));
        assert!(resolved.is_absolute() && resolved.ends_with("some/where"), "{}", resolved.display());
    }
}
