//! A JSON request body as the reference reads it: Node's `JSON.parse` (`loom_contract::js_json`) behind Fastify's `secure-json-parse`, so the
//! hook relay's re-stringified input is never lost (docs/cutover-notes.md, "Request bodies").

use loom_contract::js_json::parse_js_json;
use loom_contract::number::Infinities;
use serde_json::Value;

/// A parsed body: its value, with `null` where a number was too large for a double, and where those numbers were.
pub(crate) struct Parsed {
    pub(crate) value: Value,
    pub(crate) infinities: Infinities,
}

/// The parsed body, or `None` when it is malformed or poisoned: both are the same 400 (the caller closes the connection on it).
pub(crate) fn parse_with_infinities(bytes: &[u8]) -> Option<Parsed> {
    let decoded = String::from_utf8_lossy(bytes);
    let text = decoded.strip_prefix('\u{feff}').unwrap_or(&decoded);
    let parsed = parse_js_json(text).ok()?;
    (!poisoned(&parsed.value)).then_some(Parsed { value: parsed.value, infinities: parsed.infinities })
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

#[cfg(test)]
mod tests {
    use loom_contract::number::Sign;
    use serde_json::json;

    use super::*;

    fn parse(bytes: &[u8]) -> Option<Value> {
        parse_with_infinities(bytes).map(|p| p.value)
    }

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
    fn a_leading_byte_order_mark_and_invalid_utf8_are_tolerated_the_way_node_does() {
        assert_eq!(ok("\u{feff}{\"a\":1}"), json!({ "a": 1 }));
        assert_eq!(parse(b"{\"a\":\"x\xffy\"}"), Some(json!({ "a": "x\u{fffd}y" })));
        assert_eq!(parse(b"\xef\xbb\xbf[1]"), Some(json!([1])));
        assert_eq!(parse(b"{\"a\":1} x"), None);
        assert_eq!(parse(b"{not json"), None);
        assert_eq!(parse(b"\xef\xbb\xbf"), None);
    }

    #[test]
    fn an_overflowing_number_and_a_lone_surrogate_reach_the_body_the_way_the_shared_reader_reads_them() {
        let parsed = parse_with_infinities(br#"{"a":1e400,"b":"\ud800"}"#).expect("well-formed");
        assert_eq!(parsed.value, json!({ "a": null, "b": "\u{fffd}" }));
        assert_eq!(parsed.infinities.at(&["a"]), Some(Sign::Positive));
    }
}
