//! JSON text as Node's `JSON.parse` reads it. `serde_json` is stricter in three ways: it refuses an unpaired surrogate escape, it refuses a
//! number too large for a double, and it refuses nesting deeper than its recursion limit. The first two are rewritten away before parsing
//! (the third is a named limit: [`parse_js_json`] fails on it). Both substitutions are lossy and recorded: a lone surrogate becomes U+FFFD
//! (JavaScript keeps the lone unit; no Rust `String` can), and an overflowing number becomes `null` plus a record of its path and sign
//! (`JSON.stringify` writes the `Infinity` it parses to as `null`).

use std::borrow::Cow;
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};

use serde_json::Value;

use crate::number::{Infinities, Sign};

/// A parsed text: its value, with `null` where a number was too large for a double, and where those numbers were.
pub struct JsParsed {
    pub value: Value,
    pub infinities: Infinities,
}

/// Parses `text` as `JSON.parse` would, within the two substitutions in the module doc.
pub fn parse_js_json(text: &str) -> Result<JsParsed, serde_json::Error> {
    let (rewritten, nonce) = js_compatible(text);
    let mut value: Value = serde_json::from_str(&rewritten)?;
    let mut infinities = Infinities::default();
    if let Some(nonce) = nonce {
        take_infinities(&mut value, &nonce, &mut Vec::new(), &mut infinities);
    }
    Ok(JsParsed { value, infinities })
}

/// JS own-key order: integer-like keys (a canonical array index) ascending first, then the rest in insertion order.
pub fn js_key_order<'a>(keys: impl Iterator<Item = &'a String>) -> Vec<&'a String> {
    let (mut ints, rest): (Vec<_>, Vec<_>) = keys.partition(|k| array_index(k).is_some());
    ints.sort_by_key(|k| array_index(k));
    ints.extend(rest);
    ints
}

/// A canonical array index (`"0"`, `"17"`; never `"01"`, `"+1"` or `"4294967295"`): JavaScript lists these first, ascending.
pub fn array_index(key: &str) -> Option<u32> {
    let n: u32 = key.parse().ok()?;
    (n != u32::MAX && n.to_string() == key).then_some(n)
}

/// JavaScript truthiness of a parsed value: `null`, `false`, `0` and `""` are falsy; every other value, an empty array or object included, is truthy.
pub fn is_js_truthy(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Bool(true) | Value::Array(_) | Value::Object(_) => true,
    }
}

/// [`parse_js_json`] for a reader that skips what it cannot parse and has no use for the overflow record (a transcript line).
pub fn parse_js_value(text: &str) -> Option<Value> {
    parse_js_json(text).ok().map(|parsed| parsed.value)
}

/// A marker for an overflowing number: 64 unpredictable bits (`RandomState`), regenerated while the raw text happens to contain it. A caller
/// cannot send a string starting with it without guessing the bits.
fn fresh_nonce(text: &str) -> String {
    nonce_from(text, || RandomState::new().build_hasher().finish())
}

fn nonce_from(text: &str, mut next: impl FnMut() -> u64) -> String {
    loop {
        let candidate = format!("loom-infinity-{:016x}", next());
        if !text.contains(&candidate) {
            return candidate;
        }
    }
}

/// Turns each stand-in written by `js_compatible` back into `null`, recording its path and sign.
fn take_infinities(value: &mut Value, nonce: &str, path: &mut Vec<String>, out: &mut Infinities) {
    let sign = match value {
        Value::String(s) => match s.strip_prefix(nonce) {
            Some("+") => Some(Sign::Positive),
            Some("-") => Some(Sign::Negative),
            _ => None,
        },
        _ => None,
    };
    if let Some(sign) = sign {
        out.record(path.clone(), sign);
        *value = Value::Null;
        return;
    }
    match value {
        Value::Array(items) => {
            for (i, item) in items.iter_mut().enumerate() {
                path.push(i.to_string());
                take_infinities(item, nonce, path, out);
                path.pop();
            }
        }
        Value::Object(members) => {
            for (key, member) in members.iter_mut() {
                path.push(key.clone());
                take_infinities(member, nonce, path, out);
                path.pop();
            }
        }
        _ => {}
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
pub fn is_json_number(token: &str) -> bool {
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
/// becomes a string made of a nonce and its sign (returned), which `take_infinities` turns into `null` and a record. Only strings and numbers
/// are looked at, so an escape in a string is read in its own context (an escaped backslash does not start one).
pub fn js_compatible(text: &str) -> (Cow<'_, str>, Option<String>) {
    let bytes = text.as_bytes();
    let (mut out, mut copied, mut nonce) = (String::new(), 0, None::<String>);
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
                    let nonce = nonce.get_or_insert_with(|| fresh_nonce(text));
                    replace(i, i + len, &format!("\"{nonce}{}\"", if token.starts_with('-') { '-' } else { '+' }));
                }
                i += len;
            }
            _ => i += 1,
        }
    }
    if copied == 0 {
        return (Cow::Borrowed(text), nonce);
    }
    out.push_str(&text[copied..]);
    (Cow::Owned(out), nonce)
}

#[cfg(test)]
mod tests;
