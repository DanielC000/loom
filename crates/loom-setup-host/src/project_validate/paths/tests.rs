use super::super::probe::fake::FakeProbe;
use super::*;

#[test]
fn a_network_device_or_namespace_form_is_unsafe_and_the_verbatim_drive_form_is_not() {
    for unsafe_form in [r"\\server\share\x", "//server/share/x", r"\\?\UNC\server\share", r"\\.\pipe\x", r"\??\C:\x", r"\\?\Volume{1}\x"] {
        assert!(is_unsafe_to_canonicalize(unsafe_form), "{unsafe_form}");
    }
    for safe in [r"\\?\C:\x", "//?/c:/x", "/usr/lib", r"C:\x", "relative/x", ""] {
        assert!(!is_unsafe_to_canonicalize(safe), "{safe}");
    }
}

#[cfg(unix)]
mod unix {
    use super::*;

    fn fake(real: &[(&str, &str)]) -> FakeProbe {
        FakeProbe { real: real.iter().map(|(a, b)| ((*a).to_owned(), (*b).to_owned())).collect(), ..FakeProbe::default() }
    }

    #[test]
    fn resolve_collapses_dots_and_a_trailing_separator() {
        assert_eq!(resolve("/a/b/../c/./"), "/a/c");
        assert_eq!(resolve("/"), "/");
        assert_eq!(resolve("/a/../.."), "/");
    }

    #[test]
    fn properly_under_is_by_whole_components_and_a_dotdot_prefixed_name_is_outside() {
        assert!(is_properly_under("/p/x", "/p"));
        assert!(is_properly_under("/p/x/y", "/p"));
        assert!(!is_properly_under("/p", "/p"));
        assert!(!is_properly_under("/pp/x", "/p"));
        assert!(!is_properly_under("/q/x", "/p"));
        assert!(!is_properly_under("/p/..x/y", "/p"), "the reference reads `..x` as a step out, so this one is outside");
    }

    #[test]
    fn the_deepest_existing_ancestor_is_resolved_and_the_missing_tail_is_kept() {
        let probe = fake(&[("/a", "/real/a")]);
        assert_eq!(canonicalize_for_containment(&probe, "/a/b/c").unwrap(), "/real/a/b/c");
        assert_eq!(canonicalize_for_containment(&probe, "/a").unwrap(), "/real/a");
    }

    #[test]
    fn a_path_with_no_resolvable_ancestor_is_its_lexical_form() {
        assert_eq!(canonicalize_for_containment(&fake(&[]), "/x/y/../z").unwrap(), "/x/z");
    }

    #[test]
    fn an_unsafe_form_is_an_error_naming_the_path_and_never_compared() {
        let err = canonicalize_for_containment(&fake(&[]), "//srv/share").unwrap_err();
        assert_eq!(err, "path uses a network/device form that cannot be safely compared for containment: //srv/share");
        assert!(!canonically_paired(&fake(&[]), "//srv/share", "//srv/share"));
        assert!(paths_canonically_equal(&fake(&[]), "//srv/share", "/x").is_err());
    }

    #[test]
    fn two_spellings_of_one_real_directory_are_paired_and_two_directories_are_not() {
        let probe = fake(&[("/link", "/real/dir"), ("/real/dir", "/real/dir"), ("/other", "/real/other")]);
        assert!(canonically_paired(&probe, "/link", "/real/dir"));
        assert!(canonically_paired(&probe, "/link/", "/real/dir"));
        assert!(!canonically_paired(&probe, "/link", "/other"));
    }

    #[test]
    fn a_path_that_does_not_resolve_falls_back_to_its_lexical_form_for_the_registry_key() {
        assert_eq!(canonicalize_existing_path(&fake(&[("/a", "/real/a")]), "/a"), "/real/a");
        assert_eq!(canonicalize_existing_path(&fake(&[]), "/a/./b"), "/a/b");
    }
}

#[cfg(unix)]
#[test]
fn a_trailing_dot_or_space_is_an_ordinary_name_on_posix() {
    assert_eq!(resolve("/work/repo."), "/work/repo.");
    assert_eq!(resolve("/work/repo "), "/work/repo ");
    assert!(!aliases_on_windows("/work/repo."));
}

#[cfg(windows)]
mod windows {
    use super::*;

    #[test]
    fn resolve_is_node_win32_path_resolve_as_a_string() {
        for (raw, node) in [
            (r"C:\work\repo.", r"C:\work\repo."),
            (r"C:\work\repo ", r"C:\work\repo "),
            (r"C:\work\repo.\sub", r"C:\work\repo.\sub"),
            (r"C:\..", r"C:\"),
            (r"C:\..\..\x", r"C:\x"),
            (r"C:\work\repo.\..\y", r"C:\work\y"),
            (r"C:\work\.\repo\", r"C:\work\repo"),
        ] {
            assert_eq!(resolve(raw), node, "{raw}");
        }
    }

    /// The mid-path drive-like segment reaches `walk_up_to_git` and the containment walk through `resolve`; values are Node's
    /// (`judge/runs/d19b16a8/node-resolve-measurement.txt`).
    #[test]
    fn a_drive_like_segment_stays_a_name_in_resolve_and_the_containment_walk() {
        assert_eq!(resolve(r"C:\x\D:\repo"), r"C:\x\D:\repo");
        assert_eq!(resolve(r"C:\x\D:repo"), r"C:\x\D:repo");
        assert_eq!(canonicalize_for_containment(&FakeProbe::default(), r"C:\x\D:\repo").unwrap(), r"C:\x\D:\repo");
    }

    /// The probe RESOLVES an ancestor, so the walk re-joins the missing tail onto a real path and that join must keep `D:` as a name too
    /// (`path.join` in TS `vault-path.ts`). No earlier guard refuses a `:` segment, so a real path reaches the loop.
    #[test]
    fn a_drive_like_segment_in_the_missing_tail_is_rejoined_as_a_name() {
        let probe = FakeProbe { real: [(r"C:\x".to_owned(), r"C:\real".to_owned())].into(), ..FakeProbe::default() };
        assert_eq!(canonicalize_for_containment(&probe, r"C:\x\D:\repo").unwrap(), r"C:\real\D:\repo");
        assert_eq!(canonicalize_for_containment(&probe, r"C:\x\D:repo").unwrap(), r"C:\real\D:repo");
    }

    #[test]
    fn a_resolved_segment_ending_in_a_dot_or_space_is_an_alias_but_a_dotdot_that_folds_away_is_not() {
        for bad in [
            r"C:\work\repo.",
            r"C:\work\repo ",
            r"C:\work\repo.\sub",
            r"\\?\C:\work\repo.",
            r"\\?\UNC\localhost\C$\work\repo.",
            r"\\localhost\C$\work\repo ",
        ] {
            assert!(aliases_on_windows(bad), "{bad}");
        }
        for fine in [
            r"C:\work\repo",
            r"C:\work\a\..\repo",
            r"C:\work\.\repo",
            r"C:\work\repo.\..\y",
            r"C:\work\x.\..\repo",
            r"\\.\C:\work\repo",
            r"\\.\C:\work\repo.",
            r"\\.\C:\work\repo \sub",
            r"\\?\C:\work\repo",
        ] {
            assert!(!aliases_on_windows(fine), "{fine}");
        }
    }

    #[test]
    fn a_segment_ending_in_a_dot_or_space_is_refused_and_the_key_folds_case() {
        let probe = FakeProbe::default();
        for bad in [r"C:\a\b.", r"C:\a\b ", r"C:\a\..\b", r"C:\a\.\b"] {
            let err = canonicalize_for_containment(&probe, bad).unwrap_err();
            assert!(err.starts_with("path has a segment ending in '.' or ' '"), "{bad}: {err}");
        }
        assert_eq!(comparison_key(r"C:\Repo\A"), r"c:\repo\a");
        assert!(is_properly_under(r"c:\p\x", r"c:\p"));
    }
}
