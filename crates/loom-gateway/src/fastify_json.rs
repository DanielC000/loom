//! A JSON request body as the reference reads it: Node's `JSON.parse` behind Fastify's `secure-json-parse`. Where `serde_json` is stricter than
//! `JSON.parse`, the text is rewritten first so the hook relay's re-stringified input is never lost (docs/cutover-notes.md, "Request bodies").

use std::borrow::Cow;

use serde_json::Value;

/// The parsed body, or `None` when it is malformed or poisoned: both are the same 400 (the caller closes the connection on it).
pub(crate) fn parse(bytes: &[u8]) -> Option<Value> {
    let decoded = String::from_utf8_lossy(bytes);
    let text = decoded.strip_prefix('\u{feff}').unwrap_or(&decoded);
    let value: Value = serde_json::from_str(&js_compatible(text)).ok()?;
    (!poisoned(&value)).then_some(value)
}

/// The prototype-poisoning refusal Fastify 5 applies by default: an object with an own `__proto__` key, or an own `constructor` object that has
/// an own `prototype`, anywhere in the parsed value.
fn poisoned(value: &Value) -> bool {
    match value {
        Value::Object(map) => {
            map.contains_key("__proto__")
                || map.get("constructor").and_then(Value::as_object).is_some_and(|c| c.contains_key("prototype"))
                || map.values().any(poisoned)
        }
        Value::Array(items) => items.iter().any(poisoned),
        _ => false,
    }
}

fn hex4(bytes: &[u8], at: usize) -> Option<u32> {
    let digits = bytes.get(at..at + 4)?;
    digits.iter().try_fold(0u32, |acc, b| Some(acc * 16 + char::from(*b).to_digit(16)?))
}

fn skip_digits(bytes: &[u8], mut at: usize) -> usize {
    while bytes.get(at).is_some_and(u8::is_ascii_digit) {
        at += 1;
    }
    at
}

/// Whether `token` is a number by the JSON grammar: `-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?`.
fn is_json_number(token: &str) -> bool {
    let bytes = token.as_bytes();
    let mut at = usize::from(bytes.first() == Some(&b'-'));
    let int_end = match bytes.get(at) {
        Some(b'0') => at + 1,
        Some(b'1'..=b'9') => skip_digits(bytes, at),
        _ => return false,
    };
    at = int_end;
    if bytes.get(at) == Some(&b'.') {
        let end = skip_digits(bytes, at + 1);
        if end == at + 1 {
            return false;
        }
        at = end;
    }
    if matches!(bytes.get(at), Some(b'e' | b'E')) {
        let start = at + 1 + usize::from(matches!(bytes.get(at + 1), Some(b'+' | b'-')));
        let end = skip_digits(bytes, start);
        if end == start {
            return false;
        }
        at = end;
    }
    at == bytes.len()
}

/// Rewrites what `JSON.parse` accepts and `serde_json` refuses: an unpaired surrogate escape becomes U+FFFD, and a number too large for a double
/// becomes `null` (`JSON.stringify` turns the `Infinity` it parses to into `null`). Only strings and numbers are looked at, so an escape in a
/// string is read in its own context (an escaped backslash does not start one).
fn js_compatible(text: &str) -> Cow<'_, str> {
    let bytes = text.as_bytes();
    let (mut out, mut copied) = (String::new(), 0);
    let mut replace = |from: usize, to: usize, with: &str| {
        out.push_str(&text[copied..from]);
        out.push_str(with);
        copied = to;
    };
    let (mut i, mut in_string) = (0, false);
    while i < bytes.len() {
        match (in_string, bytes[i]) {
            (_, b'"') => {
                in_string = !in_string;
                i += 1;
            }
            (true, b'\\') => match (bytes.get(i + 1), hex4(bytes, i + 2)) {
                (Some(b'u'), Some(unit @ 0xD800..=0xDFFF)) => {
                    let low_follows = bytes.get(i + 6..i + 8) == Some(&b"\\u"[..]) && matches!(hex4(bytes, i + 8), Some(0xDC00..=0xDFFF));
                    if unit < 0xDC00 && low_follows {
                        i += 12;
                    } else {
                        replace(i, i + 6, "\\uFFFD");
                        i += 6;
                    }
                }
                _ => i += 2,
            },
            (false, b'-' | b'0'..=b'9') => {
                let len = bytes[i..].iter().take_while(|b| matches!(b, b'-' | b'+' | b'.' | b'0'..=b'9' | b'e' | b'E')).count();
                let token = &text[i..i + len];
                if is_json_number(token) && token.parse::<f64>().is_ok_and(f64::is_infinite) {
                    replace(i, i + len, "null");
                }
                i += len;
            }
            _ => i += 1,
        }
    }
    if copied == 0 {
        return Cow::Borrowed(text);
    }
    out.push_str(&text[copied..]);
    Cow::Owned(out)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn ok(text: &str) -> Value {
        parse(text.as_bytes()).unwrap_or_else(|| panic!("{text} was refused"))
    }

    #[test]
    fn a_prototype_poisoned_body_is_refused_wherever_the_key_sits_and_however_it_is_spelled() {
        for text in [
            r#"{"__proto__":{"x":1}}"#,
            r#"{"a":{"__proto__":1}}"#,
            r#"[{"__proto__":1}]"#,
            r#"{"__proto__":1}"#,
            r#"{"__proto__":1,"__proto__":2}"#,
            r#"{"hook":{"tool_input":{"constructor":{"prototype":1}}}}"#,
            r#"{"constructor":{"prototype":null}}"#,
            r#"{"a":[[{"b":{"constructor":{"prototype":{}}}}]]}"#,
        ] {
            assert!(serde_json::from_str::<Value>(text).is_ok(), "{text} is well-formed, so only the poison rule can refuse it");
            assert_eq!(parse(text.as_bytes()), None, "{text}");
        }
    }

    #[test]
    fn a_body_that_only_mentions_the_poisoned_names_is_accepted() {
        for text in [
            r#"{"hook":{"hook_event_name":"UserPromptSubmit","prompt":"__proto__"}}"#,
            r#"{"hook":{"tool_name":"Grep","tool_input":{"pattern":"__proto__"}}}"#,
            r#"{"a":"constructor","b":"prototype"}"#,
            r#"{"constructor":{"x":1}}"#,
            r#"{"constructor":[1]}"#,
            r#"{"constructor":null}"#,
            r#"{"constructor":"prototype"}"#,
            r#"{"constructor":{"prototype":1},"constructor":2}"#,
            r#"{"prototype":1}"#,
            r#"1"#,
            r#""__proto__""#,
        ] {
            ok(text);
        }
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
    fn a_leading_byte_order_mark_and_invalid_utf8_are_tolerated_the_way_node_does() {
        assert_eq!(ok("\u{feff}{\"a\":1}"), json!({ "a": 1 }));
        assert_eq!(parse(b"{\"a\":\"x\xffy\"}"), Some(json!({ "a": "x\u{fffd}y" })));
        assert_eq!(parse(b"\xef\xbb\xbf[1]"), Some(json!([1])));
        assert_eq!(parse(b"{\"a\":1} x"), None);
        assert_eq!(parse(b"{not json"), None);
        assert_eq!(parse(b"\xef\xbb\xbf"), None);
    }

    #[test]
    fn a_number_too_large_for_a_double_becomes_null_and_everything_else_is_untouched() {
        assert_eq!(ok(r#"{"a":1e400,"b":-1e999,"c":[1E400,2],"d":1.5e+999}"#), json!({ "a": null, "b": null, "c": [null, 2], "d": null }));
        assert_eq!(ok(r#"{"a":"1e400","b":1e308,"d":12,"e":1.5}"#), json!({ "a": "1e400", "b": 1e308, "d": 12, "e": 1.5 }));
        assert_eq!(ok(r#"{"a":"x\"1e400"}"#), json!({ "a": "x\"1e400" }));
        assert_eq!(parse(b"{\"a\":1.5.3}"), None);
    }

    #[test]
    fn only_a_token_of_the_json_number_grammar_is_rewritten_so_a_malformed_one_is_still_refused() {
        for text in ["[1.e400]", "[01e400]", "[-.5e400]", "[1e]", "[1e+]", "[-]", "[1.]", "[.5e400]", "[+1e400]", "[00]"] {
            assert_eq!(parse(text.as_bytes()), None, "{text}");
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
    fn nesting_beyond_serde_jsons_limit_is_refused_a_named_deviation_from_node() {
        let nested = |depth: usize| format!("{}{}", "[".repeat(depth), "]".repeat(depth));
        assert!(parse(nested(100).as_bytes()).is_some());
        assert_eq!(parse(nested(200).as_bytes()), None);
    }
}
