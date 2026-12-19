use serde_json::Value;

use super::*;

fn strs(v: &Value) -> Vec<String> {
    v.as_array().unwrap().iter().map(|s| s.as_str().unwrap().to_owned()).collect()
}

fn expected(out: &Value) -> Vec<Merged> {
    out.as_array()
        .unwrap()
        .iter()
        .map(|part| match part.get("ok") {
            Some(ok) => Merged::Ok(strs(ok)),
            None => {
                let c = &part["conflict"];
                Merged::Conflict { a: strs(&c["a"]), o: strs(&c["o"]), b: strs(&c["b"]) }
            }
        })
        .collect()
}

fn lines(s: &[&str]) -> Vec<String> {
    s.iter().map(|l| (*l).to_owned()).collect()
}

#[test]
fn the_port_answers_what_node_diff3_answers_on_every_generated_vector() {
    let vectors: Value = serde_json::from_str(include_str!("vectors.json")).unwrap();
    assert_eq!(vectors["source"], "node-diff3 3.2.1 dist/diff3.mjs");
    let cases = vectors["regions"].as_array().unwrap();
    assert!(cases.len() >= 400, "the vector file lost its cases");
    let mut conflicts = 0;
    for (i, case) in cases.iter().enumerate() {
        let want = expected(&case["out"]);
        conflicts += usize::from(want.iter().any(|p| matches!(p, Merged::Conflict { .. })));
        let got = diff3_merge(&strs(&case["a"]), &strs(&case["o"]), &strs(&case["b"]));
        assert_eq!(got, want, "case {i}: a={} o={} b={}", case["a"], case["o"], case["b"]);
    }
    assert!(conflicts > 100, "the vectors must hold real conflicts, held {conflicts}");
}

#[test]
fn a_line_both_sides_changed_to_different_text_is_a_conflict() {
    let got = diff3_merge(&lines(&["a", "X", "c"]), &lines(&["a", "b", "c"]), &lines(&["a", "Y", "c"]));
    assert_eq!(
        got,
        vec![
            Merged::Ok(lines(&["a"])),
            Merged::Conflict { a: lines(&["X"]), o: lines(&["b"]), b: lines(&["Y"]) },
            Merged::Ok(lines(&["c"])),
        ]
    );
}

#[test]
fn the_same_change_on_both_sides_is_not_a_conflict() {
    let got = diff3_merge(&lines(&["a", "X", "c"]), &lines(&["a", "b", "c"]), &lines(&["a", "X", "c"]));
    assert_eq!(got, vec![Merged::Ok(lines(&["a", "X", "c"]))]);
}

#[test]
fn nothing_merges_to_nothing_and_a_prototype_member_name_is_an_ordinary_line() {
    assert!(diff3_merge(&[], &[], &[]).is_empty());
    let got = diff3_merge(&lines(&["__proto__", "constructor"]), &lines(&["constructor"]), &lines(&["__proto__"]));
    assert!(!got.is_empty());
}

#[test]
fn a_negative_slice_bound_counts_from_the_end_as_javascript_does() {
    let v = lines(&["a", "b", "c", "d"]);
    assert_eq!(js_slice(&v, -2, 4), lines(&["c", "d"]));
    assert_eq!(js_slice(&v, 1, -1), lines(&["b", "c"]));
    assert_eq!(js_slice(&v, -9, 2), lines(&["a", "b"]));
    assert!(js_slice(&v, 3, 1).is_empty());
    assert_eq!(js_slice(&v, 2, 99), lines(&["c", "d"]));
}
