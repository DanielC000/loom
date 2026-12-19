//! Rows cite the TS test they port (`claude-mid-session-modal-hold.mjs` as MH, `workspace-trust-dialog-signature.mjs` as WT) or say
//! "hand-derived" with the prediction id of `judge/runs/964ca6a4/prediction.md`. The TS host-layer assertions (MH 87-448) need the session actor.

use super::*;
use crate::corpus;
use crate::dialog::detect_blocking_dialog_signature;

const MODAL: &str = "Some brand-new Claude Code prompt\n❯ 1. Yes\n  2. No\nEnter to confirm · Esc to cancel";
const ORDINARY: &str = "● Reading file…\nWorking (3s · esc to interrupt)\n> Ask Claude to do anything";
const ECHOED: &str = "please check whether the prompt shows: Enter to confirm · Esc to cancel";
const FOOTER: &str = "Enter to confirm · Esc to cancel";
const CHROME: &str = "\r\n⏵⏵ accept edits on (shift+tab to cycle)";
const TRUST_QUESTION: &str = "Is this a project you trust?";
const TRUST_ROWS: &str = "\n Yes, I trust this folder";

fn composer_box() -> String {
    format!("\n{}\n❯ \n{}\n  [Opus 5.5] 📁 loom | 🌿 main", "─".repeat(120), "─".repeat(120))
}

fn detect(raw: &str) -> Option<&'static str> {
    detect_mid_session_modal(raw, None, false)
}

fn rows(label: &str, table: &[(String, Option<&'static str>)]) {
    for (i, (input, expected)) in table.iter().enumerate() {
        assert_eq!(detect(input), *expected, "{label} row {i}: {input:?}");
    }
}

fn row(input: &str, expected: Option<&'static str>) -> (String, Option<&'static str>) {
    (input.to_owned(), expected)
}

#[test]
fn the_fixture_constants_load_from_the_ts_files() {
    let first = corpus::teach_auto_mode_modal("REAL_FIRST_SCREEN_RAW");
    assert!(first.contains("Teach") && first.ends_with("\u{1b}[?2026l"), "{first:?}");
    assert!(corpus::teach_auto_mode_modal("REAL_STATUS_REPAINT_AFTER").contains("Checking for updates"));
    assert!(corpus::teach_auto_mode_modal("OWNER_SECOND_SCREEN").ends_with("Esc to cancel"));
    assert!(corpus::real_quoted_trust_reply().len() > 100);
    assert!(corpus::real_trust_dialog().len() > 100);
}

#[test]
fn the_synthetic_screens_name_what_hand_derivation_says() {
    // hand-derived section A of the prediction; the corpus carries no TS value for the mid-session check
    let expected = [
        None,
        None,
        None,
        None,
        None,
        None,
        Some("workspace-trust"),
        Some("workspace-trust"),
        // "external CLAUDE.md file imports" collapses to externalCLAUDE.mdfileimports, which holds no `externalimports`
        Some("unknown-modal"),
        Some("mcp-server-enable"),
        Some("unknown-modal"),
        None,
        None,
        None,
    ];
    let screens = corpus::synthetic_screens();
    assert_eq!(screens.len(), expected.len());
    for (i, (screen, want)) in screens.iter().zip(expected).enumerate() {
        assert_eq!(detect(screen), want, "synthetic screen {i}: {screen:?}");
    }
}

#[test]
fn live_modals_are_named() {
    let first = corpus::teach_auto_mode_modal("REAL_FIRST_SCREEN_RAW");
    let repaint = corpus::teach_auto_mode_modal("REAL_STATUS_REPAINT_AFTER");
    let second = corpus::teach_auto_mode_modal("OWNER_SECOND_SCREEN");
    let ansi_split = "\x1b[1mEnter\x1b[1Cto\x1b[1Cconfirm\x1b[0m · \x1b[2mEsc\x1b[0m to cancel";
    let bordered = format!("{MODAL}\n╰{}╯", "─".repeat(110));
    let known = format!("Is this a project you trust?\n❯ Yes, I trust this folder\n{FOOTER}");
    let after_erase = format!("{ORDINARY}\x1b[2J\x1b[H{MODAL}");
    rows(
        "MH",
        &[
            row(MODAL, Some("unknown-modal")),                                    // MH 59
            row(ansi_split, Some("unknown-modal")),                               // MH 60-61
            row(&bordered, Some("unknown-modal")),                                // MH 62
            row(&known, Some("workspace-trust")),                                 // MH 63-64
            row(&first, Some("unknown-modal")),                                   // MH 70
            row(&format!("{first}{}", repaint.repeat(8)), Some("unknown-modal")), // MH 71-72
            row(&second, Some("unknown-modal")),                                  // MH 73
            row(&after_erase, Some("unknown-modal")),                             // MH 79
        ],
    );
}

#[test]
fn ordinary_output_and_half_footers_are_not_modals() {
    let second = corpus::teach_auto_mode_modal("OWNER_SECOND_SCREEN");
    let body_only = second.split("←/→").next().unwrap_or_default();
    rows(
        "MH",
        &[
            row(ORDINARY, None),                      // MH 65
            row("", None),                            // MH 66
            row("press Esc to cancel the run", None), // MH 67
            row("Enter to confirm", None),            // MH 67
            row(body_only, None),                     // MH 76
        ],
    );
}

#[test]
fn stale_and_quoted_frames_are_not_modals() {
    let first = corpus::teach_auto_mode_modal("REAL_FIRST_SCREEN_RAW");
    let second = corpus::teach_auto_mode_modal("OWNER_SECOND_SCREEN");
    let boxed = composer_box();
    rows(
        "MH",
        &[
            row(&format!("{MODAL}{boxed}"), None),                                   // MH 68
            row(&format!("● The dialog says:\n{second}\n{boxed}"), None),            // MH 74-75
            row(&format!("● He quoted it:\n{first}{boxed}"), None),                  // MH 74-75
            row(&format!("{MODAL}{}", "x".repeat(MODAL_TAIL_MAX_CHARS + 50)), None), // MH 77
            row(&format!("{MODAL}\x1b[2J\x1b[H{ORDINARY}"), None),                   // MH 78
            row(&format!("● The dialog says: {FOOTER}{boxed}"), None),               // MH 80-81
        ],
    );
}

#[test]
fn the_sessions_own_echoed_prompt_is_not_matched() {
    let tail = format!("> {ECHOED}");
    assert_eq!(detect_mid_session_modal(&tail, Some(ECHOED), false), None, "MH 83-84");
    assert_eq!(detect(&tail), Some("unknown-modal"), "MH 85: the exclusion is what suppresses it");
}

#[test]
fn the_echo_is_removed_from_sixteen_code_units() {
    // hand-derived H11-H13 and H16: collapsed echoes of 15, 16 and 17 units over the one footer
    assert_eq!(detect_mid_session_modal(FOOTER, Some("Enter to confirm ·"), false), Some("unknown-modal"), "15 units stay");
    assert_eq!(detect_mid_session_modal(FOOTER, Some("Enter to confirm ·E"), false), None, "16 units are removed");
    assert_eq!(detect_mid_session_modal(FOOTER, Some("Enter to confirm · Es"), false), None, "17 units are removed");
    let twice = format!("{FOOTER}x{FOOTER}");
    assert_eq!(detect_mid_session_modal(&twice, Some(FOOTER), false), None, "every occurrence goes");
    assert_eq!(detect(&twice), Some("unknown-modal"));
}

#[test]
fn the_real_trust_dialog_and_its_quoted_reply() {
    // WT 30-35, fixtures/85ecb523 and fixtures/1e837254
    let quoted = corpus::real_quoted_trust_reply();
    assert_eq!(
        detect_blocking_dialog_signature(&crate::screen::collapse_boot(&quoted)),
        Some("workspace-trust"),
        "WT 30-31: the case is falsifiable"
    );
    assert_eq!(detect(&quoted), None, "WT 32-33");
    assert_eq!(detect(&corpus::real_trust_dialog()), Some("workspace-trust"), "WT 34-35");
}

#[test]
fn the_trust_file_shapes() {
    let mock = format!("{TRUST_QUESTION}\r\n❯ No, exit\r\n  Yes, I trust this folder\r\n{FOOTER}\r\n{}❯ ", "─".repeat(40));
    let external =
        format!("Allow external CLAUDE.md file imports?\r\n❯ No, disable external imports\r\n  Yes, allow external imports\r\n{FOOTER}");
    let mcp = "2 new MCP servers found\r\n❯ Enable\r\n  Reject all";
    rows(
        "WT",
        &[
            row("Is this a project you trust?\r\n", Some("workspace-trust")), // WT 37-38
            row(&format!("Some new dialog\r\n{FOOTER}"), Some("unknown-modal")), // WT 40-41
            row("Is this a project you trust?\r\n❯ No, exit\r\n  Yes, I trust this folder", Some("workspace-trust")), // WT 42-43
            row(&external, Some("external-imports")),                         // WT 46-47
            row(mcp, Some("mcp-server-enable")),                              // WT 48-49
            row(&format!("{mcp}{CHROME}"), Some("mcp-server-enable")),        // WT 50-51
            row(&format!("● You can allow external imports in CLAUDE.md{CHROME}"), Some("external-imports")), // WT 52-53
            row(&mock, None),                                                 // WT 54-55
        ],
    );
}

#[test]
fn bare_question_text_with_the_live_chrome_after_it_is_quoted() {
    // hand-derived H1-H3; H1 is the pure half of MH 347
    let chrome_cancel = "\n⏵⏵ accept edits on (shift+tab to cycle) · ctrl+c to cancel";
    rows(
        "H1-H3",
        &[
            row(&format!("● The trust question reads: {TRUST_QUESTION}{chrome_cancel}"), None),
            row(&format!("{FOOTER} {TRUST_QUESTION} ⏵⏵ accept edits on"), Some("unknown-modal")),
            row(&format!("Enter to confirm {TRUST_QUESTION} ⏵⏵ accept edits on Esc to cancel"), Some("unknown-modal")),
        ],
    );
}

#[test]
fn option_rows_count_as_structure_and_a_box_after_the_last_of_it_is_stale() {
    // hand-derived H4 and H5
    let rule = "─".repeat(30);
    rows(
        "H4-H5",
        &[
            row(&format!("{TRUST_QUESTION}{TRUST_ROWS}{rule}❯"), None),
            row(&format!("{TRUST_QUESTION}{TRUST_ROWS}{rule}❯ {FOOTER}"), Some("workspace-trust")),
        ],
    );
}

#[test]
fn the_last_footer_and_every_hint_wording_count() {
    // hand-derived H6, H9, H10
    let rule = "─".repeat(30);
    rows(
        "H6-H10",
        &[
            row(&format!("Esc to cancel · Enter to confirm{rule}❯Esc to cancel"), Some("unknown-modal")),
            row("Enter to choose · Esc to cancel", Some("unknown-modal")),
            row("Enter to select · Esc to cancel", Some("unknown-modal")),
            row("Enter to accept · Esc to cancel", Some("unknown-modal")),
        ],
    );
}

#[test]
fn only_a_full_screen_erase_resets_the_frame() {
    // hand-derived H7, H8, H17, H18
    rows("H7-H8", &[row(&format!("{MODAL}\x1b[3J{ORDINARY}"), None), row(&format!("{MODAL}\x1b[1J{ORDINARY}"), Some("unknown-modal"))]);
    assert_eq!(after_last_frame_reset("a\x1b[2Jb\x1b[3Jc"), Some("c"));
    assert_eq!(after_last_frame_reset("a\x1b[2Jb"), Some("b"));
    assert_eq!(after_last_frame_reset("a\x1b[Hb\x1b[1Jc\x1b[2;3J"), None);
    assert_eq!(after_last_frame_reset(""), None);
}

#[test]
fn the_tail_is_capped_at_three_thousand_code_units() {
    // hand-derived H14 and H15
    let filler = "x".repeat(MODAL_TAIL_MAX_CHARS + 50);
    assert_eq!(MODAL_TAIL_MAX_CHARS, 3000);
    rows("H14-H15", &[row(&format!("{TRUST_QUESTION}{filler}"), None), row(&format!("{filler}{TRUST_QUESTION}"), Some("workspace-trust"))]);
    let bisected = format!("{MODAL}😀{}", "x".repeat(MODAL_TAIL_MAX_CHARS - 1));
    assert_eq!(detect(&bisected), None, "the cut leaves a lone low surrogate: no panic and no match");
}

#[test]
fn dismissal_is_a_composer_box_after_the_last_footer() {
    // hand-derived H19-H24, on collapsed text
    let boxed = format!("{}❯", "─".repeat(25));
    assert!(!modal_dismissed_by(""), "H19");
    assert!(modal_dismissed_by(&boxed), "H20: a box with no footer at all");
    assert!(modal_dismissed_by(&format!("Entertoconfirm·Esctocancel{boxed}")), "H21");
    assert!(!modal_dismissed_by(&format!("{boxed}Entertoconfirm·Esctocancel")), "H22: erase, box, modal means still up");
    assert!(!modal_dismissed_by("Entertoconfirm·Esctocancel"), "H23");
    assert!(!modal_dismissed_by(&format!("{}❯", "─".repeat(19))), "H24: nineteen is not a box");
    assert!(modal_dismissed_by(&format!("{}❯", "━".repeat(20))), "the heavy rule counts too");
}

#[test]
fn dismissal_reads_the_last_box() {
    // hand-derived D1 (reviewer ruling): box, footer, box means the LAST box is after the footer
    let boxed = format!("{}❯", "─".repeat(25));
    assert!(modal_dismissed_by(&format!("{boxed}Entertoconfirm·Esctocancel{boxed}")));
}

// ---- reviewer rulings: the two trust wordings and the footer's two halves ----
const CONFIRM: &str = concat!("Enter to ", "confirm");
const CANCEL: &str = concat!("Esc to ", "cancel");
const CHOOSE: &str = concat!("Enter to ", "choose");
const CONTINUE: &str = concat!("Enter to ", "continue");

fn foot() -> String {
    format!("{CONFIRM} · {CANCEL}")
}

#[test]
fn a_trust_question_ends_at_the_later_of_its_two_wordings() {
    // hand-derived (reviewer's oracle): old wording, live chrome, new wording. The question ends after the new wording, so the chrome is
    // before the end and not evidence of quoting.
    let both = "Is this a project you trust?\n⏵⏵ accept edits on (shift+tab to cycle)\nIs this a project you created or one you trust?";
    assert_eq!(detect(both), Some("workspace-trust"));
}

#[test]
fn the_footer_ends_at_its_later_half() {
    // hand-derived F1: the cancel half, a box, then the confirm half
    let rule = "─".repeat(30);
    assert_eq!(detect(&format!("{CANCEL}{rule}❯{CONFIRM}")), Some("unknown-modal"));
}

#[test]
fn the_footer_takes_the_last_enter_hint_across_wordings() {
    // hand-derived F2: the first hint (confirm) is before the box, the last (choose) after it
    let rule = "─".repeat(30);
    assert_eq!(detect(&format!("{CANCEL} · {CONFIRM}{rule}❯ {CHOOSE}")), Some("unknown-modal"));
}

// ---- the quoted-footer rules (card 961ef636), QF = claude-mid-session-modal-quoted-footer.mjs ----
const ANSI_BG: &str = "\x1b[48;2;55;55;55m";
const ANSI_WHITE: &str = "\x1b[38;2;255;255;255m";
const ANSI_RESET: &str = "\x1b[m";
const MOVE_RIGHT: &str = "\x1b[1C";

fn spaced(words: &[&str]) -> String {
    words.join(MOVE_RIGHT)
}

fn worker_foot() -> String {
    format!("{CONFIRM}   {CANCEL}")
}

/// The Lead's delivered message as the worker renders it, the footer in double quotes.
fn worker_window() -> String {
    let (bg, w, r) = (ANSI_BG, ANSI_WHITE, ANSI_RESET);
    let before = format!(
        "{bg}  {w}2. Write PREDICTION first: commit each hand-derived expected value and each   {r}\r\n{bg}  {w}mutant's predicted failing assertion BEFORE the first test run. Your corpus   {r}\r\n{bg}  {w}paragraph for \""
    );
    let after =
        format!("\" contradicts itself. Derive   {r}\r\n{bg}  {w}that row step by step from the prediction file, and report a    {r}\r\n");
    format!("{before}{}{after}", worker_foot())
}

/// The plain prompt Loom submitted, which the engine rendered into the window above.
fn plain_worker_prompt() -> String {
    format!(
        "2. Write PREDICTION first: commit each hand-derived expected value and each mutant's predicted failing assertion BEFORE the first test run. Your corpus paragraph for \"{}\" contradicts itself. Derive that row step by step from the prediction file, and report a",
        worker_foot()
    )
}

/// The Lead's own prose quoting the footer, with cursor-move word spacing.
fn lead_window() -> String {
    let first = spaced(&["The", "modal", "alert", "is", "a", "false", "alarm,", "so", "I", "left"]);
    let second =
        spaced(&["the", "worker", "running.", "Nothing", "was", "on", "its", "screen:", "it", "read", "a", "test", "fixture", "that"]);
    let after = spaced(&["detector", "took", "that", "for", "a", "live", "dialog."]);
    format!(
        "\x1b[15;1H●{ANSI_RESET}{MOVE_RIGHT}{first}\x1b[16;3H{second}\r\n  contains the text \"{}\", and Loom's modal          {after}",
        foot()
    )
}

/// The window cut exactly at the footer's last word, before any closing quote could arrive.
fn cut_at_the_footer(window: &str) -> &str {
    &window[..window.find(CANCEL).map_or(window.len(), |at| at + CANCEL.len())]
}

#[test]
fn a_footer_inside_quotes_or_the_own_prompt_is_not_a_modal() {
    // QF 60-68
    let worker = worker_window();
    let echo = plain_worker_prompt();
    let lead = lead_window();
    let read_output = format!(
        "\x1b[38;2;153;153;153m⎿  Read 1 line{ANSI_RESET}\r\n     7  export const SCREEN = \"  Teach auto mode about your environment?\\n\\n  ←/→ to change · {CONTINUE} · {CANCEL}\";\r\n"
    );
    let hazard = format!("Run this command?\r\n  1. Yes\r\n  2. No, and tell Claude what to do instead `npm run build`\r\n{}", foot());
    assert_eq!(detect(&worker), None, "QF 60: closing quote after the footer");
    let cut = cut_at_the_footer(&worker);
    assert_eq!(detect_mid_session_modal(cut, Some(echo.as_str()), true), None, "QF 61: closing quote not yet arrived, own prompt echoed");
    assert_eq!(detect_mid_session_modal(cut, Some(echo.as_str()), false), Some("unknown-modal"), "QF 62: turn closed");
    assert_eq!(detect(&lead), None, "QF 63");
    assert_eq!(detect(cut_at_the_footer(&lead)), Some("unknown-modal"), "QF 65: the named residual");
    assert_eq!(detect(&hazard), Some("unknown-modal"), "QF 67: a quote BEFORE the footer is no evidence");
    assert_eq!(detect(&read_output), None, "QF 68: a Read of a fixture line");
}

/// The footer of a collapsed frame as the QF rows find it: from the first enter hint to the end of the first cancel hint.
fn footer_in(flat: &str) -> (Vec<u16>, Footer) {
    let low = ci(flat);
    let enter = index_of(&low, &units("enterto")).unwrap_or(0);
    let esc = index_of(&low, &units("esctocancel")).unwrap_or(0);
    (units(flat), Footer { esc, enter, start: enter, end: esc + ESC_TO_CANCEL.len() })
}

fn span(start: usize, end: usize) -> Footer {
    Footer { esc: 0, enter: 0, start, end }
}

#[test]
fn only_a_closing_quote_right_after_the_footer_quotes_it() {
    // QF 80-91 (the isQuotedFooter rows)
    let foot = collapse_boot(&foot());
    let rows = [
        (format!("\"{foot}\""), true, "straight double quotes"),
        (format!("“{foot}”"), true, "curly double quotes"),
        (format!("'{foot}'"), true, "single quotes"),
        (format!("`{foot}`"), true, "backtick"),
        (format!("see:{foot}\""), true, "only a closing quote"),
        (format!("3.Allow`npmrunbuild`{foot}"), false, "opening backtick only (a real dialog's last row)"),
        (format!("says\"{foot}"), false, "opening straight quote only"),
        (format!("{foot}⏵⏵automodeon(shift+tabtocycle)"), false, "idle mode chrome after"),
        (format!("{foot}◐medium·/effort"), false, "the /effort statusline after"),
        (format!("Thedialogsays:{foot}"), false, "unquoted prose"),
        (foot.clone(), false, "the bare footer"),
        (format!("{foot}esctointerrupt"), false, "the interrupt hint after"),
    ];
    for (flat, want, label) in rows {
        let (u, f) = footer_in(&flat);
        assert_eq!(is_quoted_footer(&u, &f), want, "QF 88-91: {label}");
    }
}

#[test]
fn a_footer_that_continues_the_own_prompt_is_a_fragment_of_it() {
    // QF 98-100 and 107 (the footerIsOwnEchoFragment rows)
    let echo_long = units(&collapse_boot(&format!("Please verify that the prompt shows {} and then continue the long task", foot())));
    let flat_frag = collapse_boot(&format!("Please verify that the prompt shows {}", foot()));
    let (u, f) = footer_in(&flat_frag);
    assert!(footer_is_own_echo_fragment(&u, &f, &echo_long), "QF 98: a partial echo");
    let unrelated = units(&collapse_boot(&format!("Completelydifferentscreentext:{}", collapse_boot(&foot()))));
    let end = 31 + units(&collapse_boot(&foot())).len();
    assert!(
        !footer_is_own_echo_fragment(&unrelated, &span(31, end), &echo_long),
        "QF 99: unrelated text (the end is past the frame and clamps)"
    );
    assert!(!footer_is_own_echo_fragment(&u, &f, &units("short")), "QF 100: an echo under the minimum");
    let short_flat = collapse_boot(&format!("Hi {}", foot()));
    let (u, f) = footer_in(&short_flat);
    let short_echo = units(&collapse_boot(&format!("Hi {} and a long enough continuation", foot())));
    assert!(!footer_is_own_echo_fragment(&u, &f, &short_echo), "QF 107: under 16 units of context before the footer");
}

fn closed_by(quote: char) -> bool {
    let (u, f) = footer_in(&format!("see:{}{quote}", collapse_boot(&foot())));
    is_quoted_footer(&u, &f)
}

#[test]
fn a_closing_left_double_quote_quotes_the_footer() {
    assert!(closed_by('\u{201c}'), "QF 80");
}

#[test]
fn a_closing_left_single_quote_quotes_the_footer() {
    assert!(closed_by('\u{2018}'), "QF 81");
}

#[test]
fn a_closing_right_single_quote_quotes_the_footer() {
    assert!(closed_by('\u{2019}'), "QF 82");
}

const CONTEXT_24: &str = "abcdefghijklmnopqrstuvwx";
const LONG_TAIL: &str = " and a long enough continuation";

/// Whether the footer after `frame_before` is a fragment of an echo that holds `echo_before`, the footer and a long tail.
fn fragment_of(frame_before: &str, echo_before: &str) -> bool {
    let (u, f) = footer_in(&collapse_boot(&format!("{frame_before}{}", foot())));
    footer_is_own_echo_fragment(&u, &f, &units(&collapse_boot(&format!("{echo_before}{}{LONG_TAIL}", foot()))))
}

#[test]
fn an_echo_holding_exactly_the_context_width_is_a_fragment() {
    // QF 119: the 24 units before the footer are in the echo, the 25th need not be
    assert!(fragment_of(&format!("ZZZZ{CONTEXT_24}"), CONTEXT_24));
}

#[test]
fn an_echo_one_unit_short_of_the_context_width_is_not_a_fragment() {
    // QF 121: a 23-unit echo
    assert!(!fragment_of(&format!("ZZZZ{CONTEXT_24}"), &CONTEXT_24[1..]));
}

#[test]
fn sixteen_units_of_context_pass_the_fragment_minimum() {
    // QF 125: the bound is `< 16`
    assert!(fragment_of(&CONTEXT_24[..16], &CONTEXT_24[..16]));
}

#[test]
fn fifteen_units_of_context_fail_the_fragment_minimum() {
    // QF 128
    assert!(!fragment_of(&CONTEXT_24[..15], &CONTEXT_24[..15]));
}

#[test]
fn a_footer_chunk_landing_mid_render_of_the_own_prompt_is_ignored_only_while_its_turn_is_open() {
    // QF 101-104, 113
    let tail = format!("> Please verify that the prompt shows: {}", foot());
    let echo = format!("Please verify that the prompt shows: {} and then continue the long task", foot());
    assert_eq!(detect_mid_session_modal(&tail, Some(echo.as_str()), true), None, "QF 103");
    assert_eq!(detect_mid_session_modal(&tail, Some(echo.as_str()), false), Some("unknown-modal"), "QF 104");
    assert_eq!(detect(&tail), Some("unknown-modal"), "QF 113: the same tail without an echo");
}

#[test]
fn a_quoted_footer_gives_the_specific_classifier_no_footer() {
    // QF 108-112
    let quoted = format!("Is this a project you trust?\r\n\"{}\"", foot());
    assert_eq!(detect(&quoted), Some("workspace-trust"), "QF 111: bare text keeps the specific name, failing toward visible");
    assert_eq!(detect(&format!("{quoted}\r\n⏵⏵ auto mode on (shift+tab to cycle)")), None, "QF 112: quoted output");
}

#[test]
fn idle_chrome_and_unquoted_prose_never_hide_a_footer() {
    // QF 114-116
    let foot = foot();
    let rows = [
        format!("● The dialog says: {foot}"),
        format!("{foot}⏵⏵ auto mode on (shift+tab to cycle)"),
        format!("{foot}\x1b[10;59H◐ medium · /effort"),
        format!("{foot}\r\nWorking (3s · esc to interrupt)"),
    ];
    for (i, row) in rows.iter().enumerate() {
        assert_eq!(detect(row), Some("unknown-modal"), "QF 114-116 row {i}");
    }
}
