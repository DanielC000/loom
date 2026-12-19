use serde_json::json;

use super::*;

fn parse(text: &str) -> Option<Value> {
    parse_js_json(text).ok().map(|p| p.value)
}

fn ok(text: &str) -> Value {
    parse(text).unwrap_or_else(|| panic!("{text} was refused"))
}

fn infinities(text: &str) -> Infinities {
    parse_js_json(text).unwrap_or_else(|e| panic!("{text} was refused: {e}")).infinities
}

#[test]
fn every_overflowing_number_is_recorded_at_its_path_with_its_sign_and_nothing_else_is() {
    let found = infinities(r#"{"a":1e400,"b":{"c":-1e999,"d":[1,1E400,{"e":1.5e+999}]},"f":"1e400","g":null,"h":1e308,"i":-12}"#);
    assert_eq!(found.at(&["a"]), Some(Sign::Positive));
    assert_eq!(found.at(&["b", "c"]), Some(Sign::Negative));
    assert_eq!(found.at(&["b", "d", "1"]), Some(Sign::Positive));
    assert_eq!(found.at(&["b", "d", "2", "e"]), Some(Sign::Positive));
    let nots: [&[&str]; 6] = [&["f"], &["g"], &["h"], &["i"], &["b", "d", "0"], &["b"]];
    for not in nots {
        assert_eq!(found.at(not), None, "{not:?}");
    }
    assert!(infinities(r#"{"a":1,"b":"x","c":[null]}"#).is_empty());
}

#[test]
fn a_string_that_looks_like_the_stand_in_is_never_read_as_an_infinity() {
    let text = r#"{"a":1e400,"b":"loom-infinity-0000000000000000+","c":"loom-infinity-","d":["loom-infinity-ffffffffffffffff-"]}"#;
    let parsed = parse_js_json(text).expect("well-formed");
    assert_eq!(parsed.value["b"], json!("loom-infinity-0000000000000000+"));
    assert_eq!(parsed.value["d"], json!(["loom-infinity-ffffffffffffffff-"]));
    assert_eq!(
        (parsed.infinities.at(&["a"]), parsed.infinities.at(&["b"]), parsed.infinities.at(&["d", "0"])),
        (Some(Sign::Positive), None, None)
    );
    assert_eq!(parsed.value["a"], Value::Null);
}

#[test]
fn a_nonce_that_the_input_contains_is_skipped_for_another() {
    let mut offered = Vec::new();
    let mut candidates = [1u64, 2, 3].into_iter();
    let chosen = nonce_from("x loom-infinity-0000000000000001 y loom-infinity-00000000000000022", || {
        let next = candidates.next().unwrap_or(9);
        offered.push(next);
        next
    });
    assert_eq!((chosen.as_str(), offered), ("loom-infinity-0000000000000003", vec![1, 2, 3]));
    assert_ne!(fresh_nonce(""), fresh_nonce(""), "random per call");
}

#[test]
fn an_unpaired_surrogate_escape_becomes_the_replacement_character_and_a_pair_is_kept() {
    // Built from the hex units: a literal escaped pair in this source would be read back as the character it spells.
    let escaped = |units: &[&str], raw: &str| format!("\"{}{raw}\"", units.iter().map(|u| format!("\\u{u}")).collect::<String>());
    for (units, raw, expected) in [
        (&["d800"][..], "", "\u{fffd}"),
        (&["DC00"], "", "\u{fffd}"),
        (&["d800", "0041"], "", "\u{fffd}A"),
        (&["d800", "d800", "dc00"], "", "\u{fffd}\u{10000}"),
        (&["dc00", "d800"], "", "\u{fffd}\u{fffd}"),
        (&["d83d", "de00"], "", "\u{1f600}"),
        (&["D83D", "DE00"], "", "\u{1f600}"),
        (&["d83d", "de00", "de00"], "", "\u{1f600}\u{fffd}"),
        (&["d83d", "d83d", "de00"], "", "\u{fffd}\u{1f600}"),
        (&["d83d", "de00", "d83d"], "", "\u{1f600}\u{fffd}"),
        (&["d800"], "b", "\u{fffd}b"),
        (&["D800"], "", "\u{fffd}"),
    ] {
        let text = escaped(units, raw);
        assert_eq!(ok(&text), json!(expected), "{text}");
    }
}

#[test]
fn a_surrogate_escape_is_read_in_its_own_string_context() {
    assert_eq!(ok(r#""\\ud800""#), json!("\\ud800"), "an escaped backslash does not start an escape");
    assert_eq!(ok(r#""\\\ud800""#), json!("\\\u{fffd}"), "three backslashes: one literal, one escape");
    assert_eq!(ok(r#"{"a\\":"\ud800","b":"\ud800"}"#), json!({ "a\\": "\u{fffd}", "b": "\u{fffd}" }));
    assert_eq!(ok(r#"["\"","\ud800"]"#), json!(["\"", "\u{fffd}"]), "an escaped quote does not end the string");
    assert_eq!(ok(r#"["A\ud800"]"#), json!(["A\u{fffd}"]));
}

#[test]
fn a_number_too_large_for_a_double_becomes_null_and_everything_else_is_untouched() {
    assert_eq!(ok(r#"{"a":1e400,"b":-1e999,"c":[1E400,2],"d":1.5e+999}"#), json!({ "a": null, "b": null, "c": [null, 2], "d": null }));
    assert_eq!(ok(r#"{"a":"1e400","b":1e308,"d":12,"e":1.5}"#), json!({ "a": "1e400", "b": 1e308, "d": 12, "e": 1.5 }));
    assert_eq!(ok(r#"{"a":"x\"1e400"}"#), json!({ "a": "x\"1e400" }));
    assert_eq!(parse("{\"a\":1.5.3}"), None);
}

/// The record follows the FINAL parsed value (`take_infinities` runs after serde resolved the duplicates), so the last duplicate decides.
#[test]
fn the_infinity_record_follows_the_last_of_a_duplicate_key() {
    let a = |text: &str| infinities(text).at(&["a"]);
    assert_eq!(a(r#"{"a":1e400,"a":5}"#), None);
    assert_eq!(a(r#"{"a":5,"a":1e400}"#), Some(Sign::Positive));
    assert_eq!(a(r#"{"a":1e400,"a":-1e400}"#), Some(Sign::Negative));
    assert_eq!(ok(r#"{"a":1e400,"a":5}"#), json!({ "a": 5 }));
}

#[test]
fn only_a_token_of_the_json_number_grammar_is_rewritten_so_a_malformed_one_is_still_refused() {
    for text in ["[1.e400]", "[01e400]", "[-.5e400]", "[1e]", "[1e+]", "[-]", "[1.]", "[.5e400]", "[+1e400]", "[00]"] {
        assert_eq!(parse(text), None, "{text}");
    }
    for token in ["0", "-0", "7", "10", "-12", "0.5", "1e5", "1E-5", "1.25e+400", "-1e400", "0e0"] {
        assert!(is_json_number(token), "{token}");
    }
    for token in ["", "-", "01", "1.", ".5", "1e", "1e+", "--1", "1.5.3", "1e5e5", "+1"] {
        assert!(!is_json_number(token), "{token}");
    }
    assert_eq!(ok("[1.25e+400,-0.5e400]"), json!([null, null]));
}

#[test]
fn a_lone_surrogate_inside_an_object_key_is_replaced_too() {
    let key = format!("{{\"a{}b\":1}}", "\\ud800");
    assert_eq!(ok(&key), json!({ "a\u{fffd}b": 1 }));
}

#[test]
fn truthiness_follows_javascript() {
    for truthy in ["1", "-0.5", "true", "\"0\"", "\"false\"", "[]", "{}", "[0]"] {
        assert!(is_js_truthy(&ok(truthy)), "{truthy}");
    }
    for falsy in ["0", "-0", "0.0", "false", "null", "\"\""] {
        assert!(!is_js_truthy(&ok(falsy)), "{falsy}");
    }
}

#[test]
fn nesting_beyond_serde_jsons_limit_is_refused_a_named_deviation_from_node() {
    let nested = |depth: usize| format!("{}{}", "[".repeat(depth), "]".repeat(depth));
    assert!(parse(&nested(100)).is_some());
    assert_eq!(parse(&nested(200)), None);
}
