use super::*;

fn gate(version: Option<&str>) -> bool {
    meets_min_version(version, MIN_SESSION_NAME_VERSION)
}

#[test]
fn the_minimum_is_the_ts_constant() {
    assert_eq!(MIN_SESSION_NAME_VERSION, "2.1.196");
}

#[test]
fn a_version_at_or_above_the_minimum_passes_on_each_component() {
    for ok in ["2.1.196", "2.1.197", "2.2.0", "3.0.0", "2.1.196 (Claude Code)", "2.1.196-beta.1", "  2.1.196\n", "10.0.0", "2.1.1960"] {
        assert!(gate(Some(ok)), "{ok:?}");
    }
}

#[test]
fn a_version_below_the_minimum_fails_on_each_component() {
    for below in ["2.1.195", "2.0.999", "1.9.999", "2.1.19", "0.0.0"] {
        assert!(!gate(Some(below)), "{below:?}");
    }
}

#[test]
fn a_missing_or_unparseable_version_fails_closed() {
    assert!(!gate(None));
    for bad in ["", "   ", "latest", "2.1", "2.1.", "2..196", "v2.1.196", "2.1.x", ".2.1.196"] {
        assert!(!gate(Some(bad)), "{bad:?}");
    }
    assert!(!meets_min_version(Some("9.9.9"), "garbage"), "an unparseable minimum is closed too");
}

#[test]
fn the_comparison_is_numeric_not_textual() {
    assert!(meets_min_version(Some("2.10.0"), "2.9.0"));
    assert!(!meets_min_version(Some("2.9.0"), "2.10.0"));
    assert!(meets_min_version(Some("99999999999999999999.0.0"), "2.1.196"), "a run too long for an integer is still a number");
}

#[test]
fn the_name_is_kept_only_for_a_non_empty_name_and_a_confirmed_version() {
    assert_eq!(gated_session_name(Some("loom-p-mgr"), Some("2.1.196")), Some("loom-p-mgr"));
    assert_eq!(gated_session_name(Some("loom-p-mgr"), Some("2.1.195")), None, "too old");
    assert_eq!(gated_session_name(Some("loom-p-mgr"), None), None, "version unknown");
    assert_eq!(gated_session_name(Some(""), Some("2.1.196")), None, "an empty name is no name");
    assert_eq!(gated_session_name(None, Some("2.1.196")), None);
}
