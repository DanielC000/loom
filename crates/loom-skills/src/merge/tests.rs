use serde_json::Value;

use super::*;

#[test]
fn the_merge_is_byte_for_byte_what_the_reference_builds_on_node_diff3() {
    let vectors: Value = serde_json::from_str(include_str!("../diff3/vectors.json")).unwrap();
    let cases = vectors["merges"].as_array().unwrap();
    assert!(cases.len() >= 100);
    let (mut conflicting, mut crlf) = (0, 0);
    for (i, c) in cases.iter().enumerate() {
        let (base, mine, shipped) = (c["base"].as_str().unwrap(), c["mine"].as_str().unwrap(), c["shipped"].as_str().unwrap());
        let got = merge_skill_content(base, mine, shipped).to_json();
        assert_eq!(got.to_string(), c["result"].to_string(), "case {i}: base={base:?} mine={mine:?} shipped={shipped:?}");
        conflicting += usize::from(c["result"]["clean"] == false);
        crlf += usize::from(base.contains('\r') || mine.contains('\r'));
    }
    assert!(conflicting > 20 && crlf > 5, "the vectors must hold conflicts ({conflicting}) and carriage returns ({crlf})");
}

/// Bundled `SKILL.md` texts of 87 to 268 lines with seeded edits (gen-diff3-vectors.mjs, its long section), merged by node-diff3 itself.
#[test]
fn a_long_real_document_merges_as_node_diff3_merges_it() {
    use sha2::{Digest, Sha256};
    let vectors: Value = serde_json::from_str(include_str!("../diff3/vectors-long.json")).unwrap();
    assert_eq!(vectors["source"], "node-diff3 3.2.1 dist/diff3.mjs");
    let cases = vectors["cases"].as_array().unwrap();
    assert!(cases.len() >= 8, "the vector file lost its cases");
    let (mut conflicting, mut clean, mut crlf) = (0, 0, 0);
    for (i, c) in cases.iter().enumerate() {
        let name = c["base"].as_str().unwrap();
        let eol = c["eol"].as_str().unwrap();
        let base = vectors["bases"][name].as_str().unwrap().replace('\n', eol);
        let got = merge_skill_content(&base, c["mine"].as_str().unwrap(), c["shipped"].as_str().unwrap());
        let want = &c["result"];
        assert_eq!(got.clean, want["clean"].as_bool().unwrap(), "case {i} ({name})");
        let hunks = got.to_json().get("conflicts").cloned().unwrap_or(Value::Null);
        assert_eq!(hunks.to_string(), want.get("conflicts").cloned().unwrap_or(Value::Null).to_string(), "case {i} ({name}): the hunks");
        assert_eq!(got.merged.split('\n').count() as u64, want["mergedLines"].as_u64().unwrap(), "case {i} ({name}): the line count");
        assert_eq!(crate::text::hex(&Sha256::digest(got.merged.as_bytes())), want["mergedSha256"].as_str().unwrap(), "case {i} ({name})");
        conflicting += usize::from(!got.clean);
        clean += usize::from(got.clean);
        crlf += usize::from(eol == "\r\n");
    }
    assert!(
        conflicting > 3 && clean > 0 && crlf > 0,
        "the vectors must hold conflicts ({conflicting}), clean merges ({clean}) and a CRLF base ({crlf})"
    );
}

#[test]
fn a_user_with_no_semantic_edit_gets_the_shipped_text_verbatim() {
    let r = merge_skill_content("a\nb\n", "a \r\nb\r\n\r\n", "a\nb\nc");
    assert_eq!((r.clean, r.merged.as_str()), (true, "a\nb\nc"));
}

#[test]
fn a_conflict_carries_the_markers_and_the_hunk_text() {
    let r = merge_skill_content("a\nb\nc", "a\nMINE\nc", "a\nSHIPPED\nc");
    assert!(!r.clean);
    assert_eq!(r.merged, "a\n<<<<<<< mine\nMINE\n||||||| base\nb\n=======\nSHIPPED\n>>>>>>> shipped\nc");
    assert_eq!(r.conflicts, vec![ConflictHunk { mine: "MINE".into(), base: "b".into(), shipped: "SHIPPED".into() }]);
    assert_eq!(r.to_json()["conflicts"][0]["shipped"], "SHIPPED");
}

#[test]
fn a_clean_result_has_no_conflicts_key() {
    let json = merge_skill_content("a\nb\nc\nd\ne", "A\nb\nc\nd\ne", "a\nb\nc\nd\nE").to_json();
    assert_eq!(json.to_string(), r#"{"clean":true,"merged":"A\nb\nc\nd\nE"}"#);
}
