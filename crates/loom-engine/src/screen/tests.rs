use super::*;
use crate::corpus;
use crate::dialog::detect_blocking_dialog_signature;
use crate::signature::{redacted_excerpt, ContentLogging};
use serde_json::Value;

/// expected.json was written before card 85ecb523 taught the TS the claude 2.1.323 trust wording, so for exactly the cases below its `dialog` is
/// stale (the key is present with this value): the current TS source names that wording `workspace-trust`. Any other value, a missing key, or a
/// case not listed (or listed and no longer carrying the wording) fails, so a regenerated corpus is noticed whatever it now says.
const STALE_TRUST_DIALOG: [(&str, Option<&str>); 2] =
    [("recording linux-acceptEdits.bin", Some("enter-esc-footer")), ("synthetic 7", None)];

fn reading(label: &str, case: &Value, screen: &str) {
    let flat = collapse_boot(screen);
    assert_eq!(redacted_excerpt(&flat, ContentLogging::Off), case["collapse_boot"].as_str().unwrap_or("?"), "collapse of {screen:?}");
    assert_eq!(detect_permission_mode(screen).mode.as_str(), case["mode"].as_str().unwrap_or("?"), "mode of {screen:?}");
    let current_wording = flat.to_ascii_lowercase().contains("isthisaprojectyoucreatedoroneyoutrust");
    let stale = STALE_TRUST_DIALOG.iter().find(|(l, _)| *l == label);
    assert_eq!(current_wording, stale.is_some(), "{label}: the trust-wording carve-out table no longer matches the corpus");
    let want_dialog = match stale {
        Some((_, stale_value)) => {
            let recorded = case.get("dialog").unwrap_or_else(|| panic!("{label}: the corpus has no dialog key: drop the carve-out"));
            assert_eq!(recorded.as_str(), *stale_value, "{label}: the corpus was regenerated: drop the carve-out");
            assert_eq!(recorded.is_null(), stale_value.is_none(), "{label}: the corpus was regenerated: drop the carve-out");
            Some("workspace-trust")
        }
        None => case["dialog"].as_str(),
    };
    assert_eq!(detect_blocking_dialog_signature(&flat), want_dialog, "dialog of {screen:?}");
}

#[test]
fn the_recorded_pty_bytes_read_as_the_ts_reads_them() {
    // expected.json is written by the TS collapseBoot / detectPermissionMode / detectBlockingDialogSignature
    let expected = corpus::expected();
    assert_eq!(corpus::RECORDINGS.len(), 6);
    for (name, bytes) in corpus::RECORDINGS {
        reading(&format!("recording {name}"), &expected["recordings"][name], &String::from_utf8_lossy(bytes));
    }
}

#[test]
fn the_synthetic_screens_read_as_the_ts_reads_them() {
    let expected = corpus::expected();
    let screens = corpus::synthetic_screens();
    assert_eq!(screens.len(), 14);
    assert_eq!(expected["synthetic_screens"].as_array().map_or(0, Vec::len), 14);
    for (i, screen) in screens.iter().enumerate() {
        reading(&format!("synthetic {i}"), &expected["synthetic_screens"][i], screen);
    }
}

#[test]
fn the_footer_label_names_the_mode() {
    // resume-mode-detect.mjs 27-47 (captured claude 2.1.163 fragments and minimal synthetic variants)
    let cases = [
        (
            "⏵⏵accepteditson (shift+tabtocycle)·←foragents●high·/effortRemoteControlconnecting…  ⚠ 1 setup issue: MCP · /doctor",
            "acceptEdits",
        ),
        ("accept edits on (shift+tab to cycle)", "acceptEdits"),
        ("\u{1b}[>4;2m⏸planmodeon(shift+tabocycle)·←foragents", "plan"),
        ("⏸ plan mode on (shift+tab to cycle)", "plan"),
        ("⏵⏵automodeon(shift+tabtocycle)·←foragents", "auto"),
        ("⏵⏵ bypass permissions on (shift+tab to cycle)", "bypassPermissions"),
        ("⏸manualmodeon·←foragents", "default"),
        ("something (shift+tabocycle)", "default"),
        ("", "unknown"),
        ("✳ Claude Code v2.1.163  Opus 4.8 (1M context) · Claude Max  Initializing…", "unknown"),
        ("⏵⏵accepteditson(shift+tabtocycle) ... later repaint ... ⏸planmodeon(shift+tabtocycle)", "plan"),
        ("\u{1b}[2m\u{1b}[38;5;244m⏵⏵ accept edits on \u{1b}[0m(shift+tab to cycle)", "acceptEdits"),
    ];
    for (input, want) in cases {
        assert_eq!(detect_permission_mode(input).mode.as_str(), want, "{input:?}");
    }
}

#[test]
fn the_cycle_hint_tolerates_up_to_three_dropped_characters() {
    // host.ts:1795 `shift\+tab[a-z]{0,3}cycle`
    for hint in ["shift+tabcycle", "shift+tabtcycle", "shift+tabtocycle", "shift+tabxyzcycle"] {
        assert_eq!(detect_permission_mode(hint).mode, LandedMode::Default, "{hint}");
    }
    for hint in ["shift+tabwxyzcycle", "shift+tab1cycle", "shift+tabcyc", "shift tabcycle2", "shifttabcycle"] {
        assert_eq!(detect_permission_mode(hint).mode, LandedMode::Unknown, "{hint}");
    }
}

#[test]
fn a_label_wins_over_the_hint_and_the_last_label_wins() {
    assert_eq!(detect_permission_mode("auto mode on (shift+tab to cycle)").matched_token, Some("automodeon"));
    assert_eq!(detect_permission_mode("x (shift+tab to cycle)").matched_token, None);
    assert_eq!(detect_permission_mode("").matched_token, None);
    assert_eq!(detect_permission_mode("plan mode on ... auto mode on").mode, LandedMode::Auto);
    assert_eq!(detect_permission_mode("auto mode on ... plan mode on").mode, LandedMode::Plan);
}

#[test]
fn the_real_claude_2_1_322_repaints_read_as_their_own_mode() {
    // fixtures/13ab48c5: the real default footer is the labelled `manual mode on` with no cycle hint
    for (mode, want) in [("plan", LandedMode::Plan), ("auto", LandedMode::Auto), ("default", LandedMode::Default)] {
        let repaint = corpus::real_footer(mode);
        assert!(!repaint.is_empty(), "{mode}");
        assert_eq!(detect_permission_mode(&repaint).mode, want, "{mode}");
        assert_eq!(detect_permission_mode_since(&repaint).mode, want, "{mode} since");
    }
    assert!(!corpus::real_footer("default").contains("shift+tab"));
    let (auto, default) = (corpus::real_footer("auto"), corpus::real_footer("default"));
    assert_eq!(detect_permission_mode_since(&format!("{auto}{default}")).mode, LandedMode::Default);
    assert_eq!(detect_permission_mode_since(&format!("{default}{auto}")).mode, LandedMode::Auto);
    assert_eq!(detect_permission_mode_since(&default.replace("manual mode on", "manual mo")).mode, LandedMode::Unknown);
}

#[test]
fn the_since_reader_needs_a_complete_unlabelled_footer_for_default() {
    // pty-mode-default-confirm.mjs 51-65, decision d0c1e76d
    let tail = "(shift+tab to cycle) · ← for agents";
    let full = format!("❯ Try \"how does <filepath> work?\" ──────────── {tail}");
    let cases: [(&str, String, LandedMode); 15] = [
        ("complete default footer", format!("❯ Try \"x\"\n{full}"), LandedMode::Default),
        ("ansi-laden", "❯ Try x ──────── \u{1b}[2m(shift+tab to cycle)\u{1b}[0m · ← for agents".to_owned(), LandedMode::Default),
        ("labelled auto with the same tail", format!("⏵⏵ auto mode on {tail}"), LandedMode::Auto),
        ("stale auto then complete default", format!("auto mode on {tail}\n{full}"), LandedMode::Default),
        ("default then later auto", format!("{full}\nauto mode on {tail}"), LandedMode::Auto),
        ("hint fragment only", "(shift+tab to cycle)".to_owned(), LandedMode::Unknown),
        ("corrupted label residue before the hint", format!("⏵⏵ auto mde on {tail}"), LandedMode::Unknown),
        ("label glyphs only", format!("⏵⏵ {tail}"), LandedMode::Unknown),
        ("hint and tail with nothing before", tail.to_owned(), LandedMode::Unknown),
        ("pause glyph residue", format!("⏸ plan {tail}"), LandedMode::Unknown),
        ("no opening paren", "shift+tab to cycle) · ← for agents".to_owned(), LandedMode::Unknown),
        ("wrap-dropped character", "(shift+tab ocycle) · ← for agents".to_owned(), LandedMode::Unknown),
        ("hint cut before its tail", "(shift+tab to cycle) · ← for".to_owned(), LandedMode::Unknown),
        ("unrelated output", "✳ Thinking… (12s · esc to interrupt)".to_owned(), LandedMode::Unknown),
        ("empty window", String::new(), LandedMode::Unknown),
    ];
    for (label, input, want) in cases {
        assert_eq!(detect_permission_mode_since(&input).mode, want, "{label}");
    }
}

#[test]
fn the_since_reader_looks_back_24_units_for_residue() {
    let tail = "(shift+tab to cycle) · ← for agents";
    // `mode` of the label starts at unit 4: with 18 filler units the 24-unit window still holds it, with 19 it does not
    let far = format!("planmodeon{}{tail}", "x".repeat(19));
    let near = format!("planmodeon{}{tail}", "x".repeat(18));
    assert_eq!(detect_permission_mode_since(&far).mode, LandedMode::Default);
    assert_eq!(detect_permission_mode_since(&near).mode, LandedMode::Plan);
    let ending_on = format!("hello on{tail}");
    assert_eq!(detect_permission_mode_since(&ending_on).mode, LandedMode::Unknown);
}

#[test]
fn collapse_uses_the_javascript_whitespace_set() {
    // host.ts:1248 `\s+` — BOM and NBSP are whitespace, the next-line character is not; CRLF collapses
    assert_eq!(collapse_boot("a\u{feff}b\u{a0}c\u{2028}d\r\ne\tf g"), "abcdefg");
    assert_eq!(collapse_boot("a\u{85}b"), "a\u{85}b");
    assert_eq!(collapse_footer("pl\u{1b}(Ban\u{1b}= mode"), "planmode");
    assert_eq!(collapse_boot("pl\u{1b}(Ban"), "pl\u{1b}(Ban");
    assert_eq!(detect_permission_mode("plan mode\u{85}on").mode, LandedMode::Unknown);
    assert_eq!(detect_permission_mode("plan\u{feff} mode on").mode, LandedMode::Plan);
}

#[test]
fn the_notice_names_the_direction_of_the_miss() {
    // pty-mode-default-confirm.mjs 199-202
    let more = mode_unconfirmed_notice(LandedMode::Auto, LandedMode::Default);
    assert!(
        more.contains("\"auto\" is MORE permissive than \"default\"") && more.contains("cycle to \"default\" unless you chose"),
        "{more}"
    );
    assert!(mode_unconfirmed_notice(LandedMode::AcceptEdits, LandedMode::Default).contains("MORE permissive"));
    let less = mode_unconfirmed_notice(LandedMode::Plan, LandedMode::Auto);
    assert!(less.contains("blocked from writes") && !less.contains("MORE permissive"), "{less}");
    assert!(
        less.starts_with("[loom:mode-unconfirmed] Your permission mode settled at \"plan\" rather than the configured \"auto\" after boot")
    );
    // equal permissiveness and an unreadable landing take the blocked-from-writes advice
    assert!(mode_unconfirmed_notice(LandedMode::Auto, LandedMode::Auto).contains("blocked from writes"));
    assert!(mode_unconfirmed_notice(LandedMode::Unknown, LandedMode::Plan).contains("blocked from writes"));
    assert!(mode_unconfirmed_notice(LandedMode::Plan, LandedMode::Unknown).contains("blocked from writes"));
    assert!(mode_unconfirmed_notice(LandedMode::BypassPermissions, LandedMode::AcceptEdits).contains("MORE permissive"));
}

#[test]
fn the_cycle_loop_stops_at_the_target_before_it_counts_presses() {
    // resume-mode-feedback.mjs, host.ts:1882
    use CycleAction::{Done, GiveUp, Press};
    let at = |current, target, presses, max| next_cycle_action(current, target, presses, max);
    assert_eq!(at(LandedMode::Auto, LandedMode::Auto, 0, 4), Done);
    assert_eq!(at(LandedMode::Auto, LandedMode::Auto, 4, 4), Done);
    assert_eq!(at(LandedMode::AcceptEdits, LandedMode::Auto, 0, 4), Press);
    assert_eq!(at(LandedMode::Plan, LandedMode::Auto, 3, 4), Press);
    assert_eq!(at(LandedMode::Plan, LandedMode::Auto, 4, 4), GiveUp);
    assert_eq!(at(LandedMode::Unknown, LandedMode::Auto, 9, 4), GiveUp);
}
