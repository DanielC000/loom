use serde_json::json;

use super::*;
use crate::testing::Tmp;

const TS_OLD: &str = "2026-12-07T10:00:00.000Z";
const TS_NEW: &str = "2026-12-07T11:00:00.000Z";

fn synthetic(text: &str, timestamp: &str) -> String {
    json!({
        "type": "assistant",
        "message": { "model": "<synthetic>", "content": [{ "type": "text", "text": text }] },
        "isApiErrorMessage": true,
        "error": "invalid_request",
        "timestamp": timestamp,
    })
    .to_string()
}

fn marker() -> String {
    synthetic("Prompt is too long", TS_OLD)
}

fn real_assistant() -> String {
    json!({ "type": "assistant", "message": { "model": "claude-x", "content": [{ "type": "text", "text": "hello" }] } }).to_string()
}

fn user(content: Value) -> String {
    json!({ "type": "user", "message": { "content": content } }).to_string()
}

fn tail(lines: &[String]) -> String {
    lines.join("\n")
}

fn detect(lines: &[String]) -> Option<ContextExhaustion> {
    detect_context_exhaustion_in_tail(&tail(lines), None)
}

#[test]
fn the_exhaustion_record_is_found_with_its_error_and_text_verbatim() {
    let found = detect(&[real_assistant(), marker()]).unwrap();
    assert_eq!(found, ContextExhaustion { error: Some("invalid_request".to_owned()), matched_text: "Prompt is too long".to_owned() });
    let found = detect(&[synthetic("PROMPT IS TOO LONG: 220000 tokens", TS_OLD)]).unwrap();
    assert_eq!(
        found.matched_text, "PROMPT IS TOO LONG: 220000 tokens",
        "the prefix is matched case-insensitively and the text kept verbatim"
    );
}

#[test]
fn only_the_exact_record_shape_counts() {
    let not_synthetic = json!({ "type": "assistant", "message": { "model": "claude-x", "content": [{ "type": "text", "text": "Prompt is too long" }] }, "isApiErrorMessage": true });
    let not_api_error = json!({ "type": "assistant", "message": { "model": "<synthetic>", "content": [{ "type": "text", "text": "Prompt is too long" }] } });
    let other_class = synthetic("Rate limit reached", TS_OLD);
    let text_not_first = json!({ "type": "assistant", "message": { "model": "<synthetic>", "content": [{ "type": "tool_use" }, { "type": "text", "text": "Prompt is too long" }] }, "isApiErrorMessage": true });
    let not_a_prefix = synthetic("Error: Prompt is too long", TS_OLD);
    let user_line = json!({ "type": "user", "message": { "content": "Prompt is too long" }, "isApiErrorMessage": true });
    for (name, line) in [
        ("not synthetic", not_synthetic.to_string()),
        ("not an api error", not_api_error.to_string()),
        ("another error class", other_class),
        ("text not the first block", text_not_first.to_string()),
        ("not a prefix", not_a_prefix),
        ("a user line", user_line.to_string()),
    ] {
        assert_eq!(detect(&[line]), None, "{name}");
    }
}

#[test]
fn a_later_real_assistant_line_means_the_session_went_on() {
    assert_eq!(detect(&[marker(), real_assistant()]), None);
    assert!(detect(&[marker(), real_assistant(), marker()]).is_some(), "a newer marker after the real line is exhausted again");
}

#[test]
fn a_genuine_user_turn_a_summary_or_a_compact_boundary_after_the_marker_clears_it() {
    let summary = json!({ "type": "summary", "summary": "s" }).to_string();
    let compact = json!({ "type": "system", "subtype": "compact_boundary" }).to_string();
    for (name, line) in [
        ("string user turn", user(json!("keep going"))),
        ("text-block user turn", user(json!([{ "type": "text", "text": "keep going" }]))),
        ("summary", summary),
        ("compact boundary", compact),
    ] {
        assert_eq!(detect(&[marker(), line]), None, "{name}");
    }
}

#[test]
fn bookkeeping_after_the_marker_does_not_clear_it() {
    let meta = json!({ "type": "user", "isMeta": true, "message": { "content": "hook caveat" } }).to_string();
    let system_other = json!({ "type": "system", "subtype": "other" }).to_string();
    for (name, line) in [
        ("tool results only", user(json!([{ "type": "tool_result", "content": "x" }]))),
        ("a meta user line", meta),
        ("a slash-command echo, string form", user(json!("  <command-name>/compact</command-name>"))),
        ("a slash-command echo, block form", user(json!([{ "type": "text", "text": "<command-name>/cost</command-name>" }]))),
        ("a user line with no content", json!({ "type": "user" }).to_string()),
        ("a system line that is not a compact boundary", system_other),
        ("trailing records of the exhaustion write", json!({ "type": "last-prompt" }).to_string()),
        ("a non-json line", "not json".to_owned()),
    ] {
        assert!(detect(&[marker(), line]).is_some(), "{name}");
    }
}

#[test]
fn the_cutoff_rejects_only_a_record_provably_older_than_the_turn() {
    let at = |lines: &[String], cutoff: Option<f64>| detect_context_exhaustion_in_tail(&tail(lines), cutoff).is_some();
    let old = parse_iso_ms(TS_OLD).unwrap();
    let new = parse_iso_ms(TS_NEW).unwrap();
    assert!(!at(&[marker()], Some(new)), "older than the cutoff: stale");
    assert!(at(&[marker()], Some(old)), "a tie is still current");
    assert!(at(&[marker()], Some(old - 1.0)));
    assert!(at(&[marker()], None), "no cutoff, no rejection");
    assert!(at(&[synthetic("Prompt is too long", "not a date")], Some(new)), "an unreadable timestamp fails open");
    let no_stamp = json!({ "type": "assistant", "message": { "model": "<synthetic>", "content": [{ "type": "text", "text": "Prompt is too long" }] }, "isApiErrorMessage": true });
    assert!(at(&[no_stamp.to_string()], Some(new)), "a missing timestamp fails open");
}

#[test]
fn a_truncated_first_line_of_a_byte_bounded_tail_is_skipped() {
    let text = format!("ext\":\"x\"}}}}\n{}\n", marker());
    assert!(detect_context_exhaustion_in_tail(&text, None).is_some());
    assert_eq!(detect_context_exhaustion_in_tail("", None), None);
}

#[test]
fn recovery_needs_real_output_after_the_marker_and_a_user_line_never_counts() {
    let summary = json!({ "type": "summary" }).to_string();
    let compact = json!({ "type": "system", "subtype": "compact_boundary" }).to_string();
    let recovered = |lines: &[String]| has_recovery_evidence_in_tail(&tail(lines));
    assert!(!recovered(&[]));
    assert!(!recovered(&[user(json!("retry"))]));
    assert!(!recovered(&[marker()]));
    assert!(!recovered(&[marker(), user(json!("retry"))]));
    assert!(recovered(&[marker(), real_assistant()]));
    assert!(!recovered(&[real_assistant(), marker()]), "the latest assistant line decides");
    assert!(recovered(&[marker(), summary]));
    assert!(recovered(&[marker(), compact]));
    assert!(!has_recovery_evidence_in_tail("not json at all"));
}

#[test]
fn a_synthetic_model_or_the_api_error_flag_alone_makes_a_line_not_real_output() {
    let assistant = |model: &str, flag: Option<bool>| {
        let mut line = json!({ "type": "assistant", "message": { "model": model, "content": [{ "type": "text", "text": "x" }] } });
        if let Some(flag) = flag {
            line["isApiErrorMessage"] = json!(flag);
        }
        line.to_string()
    };
    let recovered = |lines: &[String]| has_recovery_evidence_in_tail(&tail(lines));
    assert!(recovered(&[marker(), assistant("claude-x", None)]), "control: neither marker present");
    assert!(recovered(&[marker(), assistant("claude-x", Some(false))]), "control: a false flag is not the marker");
    assert!(!recovered(&[marker(), assistant("<synthetic>", None)]), "the model alone");
    assert!(!recovered(&[marker(), assistant("claude-x", Some(true))]), "the flag alone");
}

#[test]
fn an_empty_content_array_is_a_genuine_user_turn_and_absent_content_is_not() {
    assert_eq!(detect(&[marker(), user(json!([]))]), None);
    assert!(detect(&[marker(), user(json!(null))]).is_some(), "no content is bookkeeping, as in the reference");
    assert!(detect(&[marker(), user(json!([{ "type": "tool_result", "content": "x" }]))]).is_some());
}

#[test]
fn a_line_with_an_unpaired_surrogate_escape_or_an_overflowing_number_is_read_not_dropped() {
    let lone = r#"{"type":"assistant","message":{"model":"<synthetic>","content":[{"type":"text","text":"Prompt is too long \ud800"}]},"isApiErrorMessage":true,"extra":1e400}"#;
    let found = detect(&[real_assistant(), lone.to_owned()]).expect("the line is valid JSON to a JavaScript reader");
    assert_eq!(found.matched_text, "Prompt is too long \u{fffd}");
    let user_lone = r#"{"type":"user","message":{"content":"say \ud800"}}"#;
    assert_eq!(detect(&[marker(), user_lone.to_owned()]), None, "the user turn after the marker is seen");
    let real_lone = r#"{"type":"assistant","message":{"model":"claude-x","content":[{"type":"text","text":"ok \ud83d"}]}}"#;
    assert!(has_recovery_evidence_in_tail(&tail(&[marker(), real_lone.to_owned()])));
}

#[test]
fn the_tail_is_the_last_bytes_the_whole_file_when_shorter_and_nothing_for_a_missing_or_empty_file() {
    let tmp = Tmp::new();
    let file = tmp.write("t.jsonl", "0123456789");
    assert_eq!(read_tail(&file, 4), "6789");
    assert_eq!(read_tail(&file, 10), "0123456789");
    assert_eq!(read_tail(&file, 1000), "0123456789");
    assert_eq!(read_tail(&file, 0), "");
    assert_eq!(read_tail(&tmp.join("none.jsonl"), 10), "");
    assert_eq!(read_tail(&tmp.write("empty.jsonl", ""), 10), "");
}

#[test]
fn a_cut_inside_a_multibyte_character_decodes_lossily() {
    let tmp = Tmp::new();
    let file = tmp.write("u.jsonl", "aé");
    assert_eq!(read_tail(&file, 1), "\u{fffd}");
    assert_eq!(read_tail(&file, 2), "é");
}
