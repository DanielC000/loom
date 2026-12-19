//! The key two worktree paths share when they name the same directory (TS `normForCompare` and `worktreeIdentityKey`,
//! git/worktrees.ts 2005 and 2028). Only Set/Map identity comparisons route through it; a filesystem or git call keeps the
//! row's own raw path.

use std::path::Path;

const EXTENDED_UNC_PREFIX: &str = r"\\?\UNC\";
const EXTENDED_PREFIX: &str = r"\\?\";

/// A Windows extended-length path folded to its ordinary form (`\\?\UNC\s\x` to `\\s\x`, `\\?\C:\x` to `C:\x`), the prefix matched in any case;
/// any other path comes back unchanged. `realpath` can answer either form for one directory, so a comparison folds first.
pub fn fold_extended_prefix(path: &str) -> String {
    if let Some(rest) = strip_prefix_ignoring_case(path, EXTENDED_UNC_PREFIX) {
        return format!(r"\\{rest}");
    }
    strip_prefix_ignoring_case(path, EXTENDED_PREFIX).unwrap_or(path).to_owned()
}

fn strip_prefix_ignoring_case<'a>(path: &'a str, prefix: &str) -> Option<&'a str> {
    let head = path.get(..prefix.len())?;
    head.eq_ignore_ascii_case(prefix).then(|| &path[prefix.len()..])
}

/// `normForCompare`: resolved, no trailing separator (of either kind, on every platform), and on Windows with the extended prefix folded first and the
/// case folded. An empty path keeps the empty key where Node answers the working directory, so an empty identity never equals the working directory's
/// (@decision 0227fdcc).
pub fn norm_for_compare(path: &str) -> String {
    if path.is_empty() {
        return String::new();
    }
    let input = if cfg!(windows) { fold_extended_prefix(path) } else { path.to_owned() };
    let resolved = loom_fspath::resolve(Path::new(&input)).to_string_lossy().into_owned();
    let trimmed = resolved.trim_end_matches(['/', '\\']);
    if cfg!(windows) {
        trimmed.to_lowercase()
    } else {
        trimmed.to_owned()
    }
}

/// `worktreeIdentityKey`: the one key every worktree-protection set and map uses, so two rows naming one directory under a case or slash variant
/// are one entry.
pub fn worktree_identity_key(path: &str) -> String {
    norm_for_compare(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_extended_prefix_folds_to_the_ordinary_form_in_any_case() {
        assert_eq!(fold_extended_prefix(r"\\?\C:\a\b"), r"C:\a\b");
        assert_eq!(fold_extended_prefix(r"\\?\c:\a"), r"c:\a");
        assert_eq!(fold_extended_prefix(r"\\?\UNC\srv\share\x"), r"\\srv\share\x");
        assert_eq!(fold_extended_prefix(r"\\?\unc\srv\share"), r"\\srv\share");
        assert_eq!(fold_extended_prefix(r"\\?\"), "");
    }

    #[test]
    fn a_path_without_an_extended_prefix_is_not_touched() {
        for p in [r"C:\a", r"\\srv\share", "/a/b", "", r"\\?", r"\\.\C:\a", "né"] {
            assert_eq!(fold_extended_prefix(p), p);
        }
    }

    #[test]
    fn an_empty_path_keeps_the_empty_key_and_never_equals_the_working_directorys() {
        assert!(worktree_identity_key("").is_empty(), "an empty path keeps the empty key");
        let cwd = std::env::current_dir().unwrap().to_string_lossy().into_owned();
        assert!(worktree_identity_key(&cwd) != worktree_identity_key(""), "an empty identity must not equal the working directory's");
    }

    #[test]
    fn the_identity_key_is_the_comparison_form() {
        assert_eq!(worktree_identity_key("/a/b/"), norm_for_compare("/a/b/"));
    }

    #[cfg(not(windows))]
    mod posix {
        use super::*;

        #[test]
        fn separators_dots_and_a_trailing_slash_do_not_change_the_key() {
            for variant in ["/a/b", "/a/b/", "/a//b///", "/a/./b", "/a/x/../b/", "/a/b\\", "/../a/b"] {
                assert_eq!(worktree_identity_key(variant), "/a/b", "{variant}");
            }
        }

        #[test]
        fn case_is_kept() {
            assert_ne!(worktree_identity_key("/A/b"), worktree_identity_key("/a/b"));
        }

        #[test]
        fn the_root_has_an_empty_key_as_in_the_reference() {
            assert_eq!(worktree_identity_key("/"), "");
        }

        #[test]
        fn a_relative_path_resolves_against_the_working_directory() {
            let cwd = std::env::current_dir().unwrap();
            assert_eq!(worktree_identity_key("wt/x"), worktree_identity_key(&cwd.join("wt").join("x").to_string_lossy()));
        }

        #[test]
        fn a_windows_prefix_is_not_folded_off_windows() {
            assert_ne!(worktree_identity_key(r"\\?\C:\a"), worktree_identity_key(r"C:\a"));
        }
    }

    #[cfg(windows)]
    mod windows {
        use super::*;

        #[test]
        fn case_and_separator_variants_of_one_directory_share_a_key() {
            let key = worktree_identity_key(r"C:\Users\Dev\Wt\abc");
            assert_eq!(key, r"c:\users\dev\wt\abc");
            for variant in [r"c:\users\dev\wt\abc\", "C:/Users/Dev/Wt/abc", r"C:\Users\Dev\.\Wt\x\..\abc", r"C:\USERS\DEV\WT\ABC\\"] {
                assert_eq!(worktree_identity_key(variant), key, "{variant}");
            }
        }

        #[test]
        fn an_extended_length_form_and_its_plain_twin_share_a_key() {
            assert_eq!(worktree_identity_key(r"\\?\C:\Wt\a"), worktree_identity_key(r"c:\wt\A"));
            assert_eq!(worktree_identity_key(r"\\?\UNC\Srv\Share\a"), worktree_identity_key(r"\\srv\share\A"));
        }

        #[test]
        fn a_drive_root_loses_its_separator() {
            assert_eq!(worktree_identity_key(r"C:\"), "c:");
        }

        /// The expected strings are `path.win32.resolve` of each spelling, lower-cased (judge/runs/0227fdcc/node-measurement.txt).
        #[test]
        fn a_trailing_dot_or_space_segment_is_part_of_the_key_as_in_node() {
            assert_eq!(worktree_identity_key(r"C:\Wt\a."), r"c:\wt\a.");
            assert_eq!(worktree_identity_key(r"C:\Wt\a "), r"c:\wt\a ");
            assert_eq!(worktree_identity_key(r"C:\Wt\x. \..\b"), r"c:\wt\b");
            assert_eq!(worktree_identity_key(r"\\?\C:\Wt\a."), r"c:\wt\a.");
            assert_ne!(worktree_identity_key(r"C:\wt\a."), worktree_identity_key(r"C:\wt\a"));
            assert_ne!(worktree_identity_key(r"C:\wt\a "), worktree_identity_key(r"C:\wt\a"));
        }
    }
}
