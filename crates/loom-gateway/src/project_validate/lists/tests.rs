use serde_json::json;

use super::super::probe::fake::FakeProbe;
use super::*;

const HOST: Host<'static> = Host { home: "/home/u" };

#[test]
fn reference_repos_must_be_an_array_of_strings() {
    let probe = FakeProbe::default();
    for bad in [json!(null), json!("x"), json!({}), json!([1]), json!(["a", null]), json!([["a"]])] {
        assert_eq!(validate_reference_repos(&bad, HOST, &probe), Err("referenceRepos must be an array of strings".to_owned()), "{bad}");
    }
    assert_eq!(validate_reference_repos(&json!([]), HOST, &probe), Ok(vec![]));
}

#[cfg(unix)]
#[test]
fn a_reference_repo_is_expanded_absolute_and_a_git_repository_and_the_first_bad_entry_is_named() {
    let probe = FakeProbe::default().repo("/r/one").repo("/home/u/two");
    assert_eq!(
        validate_reference_repos(&json!(["/r/one", "~/two"]), HOST, &probe),
        Ok(vec!["/r/one".to_owned(), "/home/u/two".to_owned()])
    );
    assert_eq!(
        validate_reference_repos(&json!(["/r/one", "rel/x", "/nope"]), HOST, &probe),
        Err("referenceRepos entries must be absolute paths: rel/x".to_owned())
    );
    assert_eq!(
        validate_reference_repos(&json!(["/r/one", "/nope", "rel/x"]), HOST, &probe),
        Err("referenceRepos entry is not an existing git repository: /nope".to_owned())
    );
}

#[cfg(unix)]
#[test]
fn another_users_tilde_is_left_as_typed_and_so_refused_as_not_absolute() {
    assert_eq!(
        validate_reference_repos(&json!(["~bob/x"]), HOST, &FakeProbe::default()),
        Err("referenceRepos entries must be absolute paths: ~bob/x".to_owned())
    );
}

#[test]
fn deny_globs_must_be_an_array_of_strings() {
    for bad in [json!(null), json!("x"), json!({}), json!([1]), json!(["a", false])] {
        assert_eq!(validate_deny_globs(&bad), Err("denyGlobs must be an array of strings".to_owned()), "{bad}");
    }
}

#[test]
fn a_blank_deny_glob_refuses_the_whole_array_and_an_empty_array_is_the_opt_out() {
    for blank in ["", " ", "\t\n", "\u{a0}", "\u{feff}"] {
        assert_eq!(
            validate_deny_globs(&json!(["a/**", blank])),
            Err("denyGlobs entries must be non-empty strings".to_owned()),
            "{blank:?}"
        );
    }
    assert_eq!(validate_deny_globs(&json!([])), Ok(vec![]));
}

#[test]
fn deny_globs_are_stored_exactly_as_given_not_trimmed() {
    assert_eq!(validate_deny_globs(&json!([" mockups/** ", "a"])), Ok(vec![" mockups/** ".to_owned(), "a".to_owned()]));
}
