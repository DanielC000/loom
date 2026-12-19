use super::*;
use crate::corpus;
use crate::screen::collapse_boot;

#[test]
fn the_real_workspace_trust_dialog_is_named_by_both_detectors() {
    // workspace-trust-dialog-signature.mjs 15-17, fixtures/85ecb523 (claude 2.1.323 raw bytes)
    let flat = collapse_boot(&corpus::real_trust_dialog());
    let lower = flat.to_ascii_lowercase();
    assert!(
        lower.contains("entertoconfirm") && lower.contains("esctocancel"),
        "the fixture shows the generic footer too, so the specific name is what is under test"
    );
    assert_eq!(detect_blocking_dialog_signature(&flat), Some("workspace-trust"));
    assert_eq!(detect_newest_blocking_dialog_signature(&flat), Some("workspace-trust"));
}

#[test]
fn both_trust_wordings_and_the_priority_order() {
    // host.ts:1536, 1550-1559
    for text in ["Isthisaprojectyoutrust?", "Is this a project you created or one you trust?"] {
        assert_eq!(detect_blocking_dialog_signature(&collapse_boot(text)), Some("workspace-trust"), "{text}");
    }
    let both = collapse_boot("externalimports isthisaprojectyoutrust entertoconfirm esctocancel");
    assert_eq!(detect_blocking_dialog_signature(&both), Some("external-imports"));
    let trust_and_mcp = collapse_boot("isthisaprojectyoutrust 3 new MCP servers found. reject all");
    assert_eq!(detect_blocking_dialog_signature(&trust_and_mcp), Some("workspace-trust"));
    assert_eq!(detect_blocking_dialog_signature(&collapse_boot("3 new MCP servers found. reject all")), Some("mcp-server-enable"));
    assert_eq!(detect_blocking_dialog_signature(&collapse_boot("Enter to confirm   Esc to cancel")), Some("enter-esc-footer"));
    assert_eq!(detect_blocking_dialog_signature(&collapse_boot("Enter to confirm only")), None);
    assert_eq!(detect_blocking_dialog_signature(""), None);
}

#[test]
fn the_mcp_prompt_needs_both_of_its_patterns() {
    // host.ts:1564 (decision e29923e3)
    assert!(is_mcp_server_enable_signature("mcpserverfound rejectall"));
    assert!(!is_mcp_server_enable_signature("mcpserverfound"));
    assert!(!is_mcp_server_enable_signature("rejectall"));
    assert_eq!(detect_blocking_dialog_signature("mcpserverfound"), None);
    assert_eq!(detect_blocking_dialog_signature("rejectall entertoconfirm"), None);
}

#[test]
fn matching_is_ascii_case_insensitive_only() {
    // a JavaScript `/i` without the `u` flag does not fold the Kelvin sign onto `k`, nor `ſ` onto `s`
    assert_eq!(detect_blocking_dialog_signature("ENTERTOCONFIRMESCTOCANCEL"), Some("enter-esc-footer"));
    assert_eq!(detect_blocking_dialog_signature("EXTERNALIMPORTS"), Some("external-imports"));
    assert_eq!(detect_blocking_dialog_signature("e\u{212a}xternalimports"), None);
    assert!(!is_resume_summary_gate("resumefromsummary resumefullsesſion"));
    assert!(is_resume_summary_gate("Resumefromsummary(recommended)Resumefullsessionas-is"));
}

#[test]
fn the_newest_dialog_wins_by_position_not_priority() {
    // host.ts:1583, decision 44fcf9ba
    assert_eq!(detect_newest_blocking_dialog_signature("isthisaprojectyoutrust externalimports"), Some("external-imports"));
    assert_eq!(detect_newest_blocking_dialog_signature("externalimports isthisaprojectyoutrust"), Some("workspace-trust"));
    // the compound MCP prompt sits at the later of its two sub-patterns
    assert_eq!(detect_newest_blocking_dialog_signature("mcpserver isthisaprojectyoutrust rejectall"), Some("mcp-server-enable"));
    assert_eq!(detect_newest_blocking_dialog_signature("rejectall mcpserver isthisaprojectyoutrust"), Some("workspace-trust"));
    assert_eq!(detect_newest_blocking_dialog_signature("isthisaprojectyoutrust mcpserver"), Some("workspace-trust"));
    // the last occurrence of a repeated dialog is what counts
    assert_eq!(detect_newest_blocking_dialog_signature("externalimports isthisaprojectyoutrust externalimports"), Some("external-imports"));
    assert_eq!(
        detect_newest_blocking_dialog_signature("isthisaprojectyoucreatedoroneyoutrust externalimports isthisaprojectyoutrust"),
        Some("workspace-trust")
    );
    // the generic footer only when nothing specific matched, and never as a peer
    assert_eq!(detect_newest_blocking_dialog_signature("externalimports entertoconfirm esctocancel"), Some("external-imports"));
    assert_eq!(detect_newest_blocking_dialog_signature("entertoconfirm esctocancel"), Some("enter-esc-footer"));
    assert_eq!(detect_newest_blocking_dialog_signature("esctocancel"), None);
}

#[test]
fn the_resume_gate_cursor_is_the_last_numbered_marker() {
    // host.ts:1735
    assert_eq!(resume_gate_cursor_option("❯1.Resumefromsummary2.Resumefullsessionas-is"), Some(1));
    assert_eq!(resume_gate_cursor_option("❯1.a  ❯2.b"), Some(2));
    assert_eq!(resume_gate_cursor_option("❯2.a❯3.b"), Some(3));
    assert_eq!(resume_gate_cursor_option("❯3.a❯4.b"), None);
    assert_eq!(resume_gate_cursor_option("❯0.x"), None);
    assert_eq!(resume_gate_cursor_option("❯2x"), None);
    assert_eq!(resume_gate_cursor_option("❯ 2."), None);
    assert_eq!(resume_gate_cursor_option("❯2."), Some(2));
    assert_eq!(resume_gate_cursor_option(""), None);
    assert_eq!(resume_gate_cursor_option("❯"), None);
}

#[test]
fn a_question_ends_at_the_later_of_its_patterns() {
    // host.ts:1661-1665 (MODAL_QUESTION_RES): the compound MCP prompt ends at the later of its two sub-patterns, wherever each one sits
    let mcp_first = "mcpserver xx rejectall";
    let reject_first = "REJECTALL xx MCPSERVER";
    assert_eq!(question_end("mcp-server-enable", mcp_first), Some(mcp_first.len()));
    assert_eq!(question_end("mcp-server-enable", reject_first), Some(reject_first.len()));
    let reject_then_mcp_then_tail = "rejectall mcpserver tail";
    assert_eq!(question_end("mcp-server-enable", reject_then_mcp_then_tail), Some("rejectall mcpserver".len()));
    // the last match of a repeated pattern counts, and either trust wording
    assert_eq!(
        question_end("external-imports", "externalimports xx externalimports tail"),
        Some("externalimports xx externalimports".len())
    );
    assert_eq!(question_end("workspace-trust", TRUST_NEW), Some(TRUST_NEW.len()));
    assert_eq!(question_end("workspace-trust", "isthisaprojectyoutrust tail"), Some(TRUST_OLD.len()));
    assert_eq!(question_end("workspace-trust", &format!("{TRUST_NEW} {TRUST_OLD}")), Some(TRUST_NEW.len() + 1 + TRUST_OLD.len()));
    // not one of the three specific dialogs, or none of its patterns present
    assert_eq!(question_end("enter-esc-footer", "entertoconfirm esctocancel"), None);
    assert_eq!(question_end("workspace-trust", "nothing here"), None);
}

#[test]
fn the_older_trust_wording_and_an_unrelated_footer_dialog() {
    // workspace-trust-dialog-signature.mjs 19-22 and 24-25, inputs verbatim
    let footer = concat!("Enter to ", "confirm · Esc to ", "cancel");
    let old_wording = collapse_boot(&format!("Is this a project you trust?\n❯ Yes, I trust this folder\n  No\n{footer}"));
    assert_eq!(detect_blocking_dialog_signature(&old_wording), Some("workspace-trust"), "WT 21-22");
    assert_eq!(detect_newest_blocking_dialog_signature(&old_wording), Some("workspace-trust"), "WT 21-22");
    let other = collapse_boot(&format!("Some future dialog\n{footer}"));
    assert_eq!(detect_blocking_dialog_signature(&other), Some("enter-esc-footer"), "WT 24-25: a different dialog with the same footer");
}
