//! A reader and editor of a JSON object's STRUCTURE that never rewrites a byte it does not edit. The engine's config is the CLI's own file, and
//! JavaScript reads things `serde_json` refuses (an unpaired surrogate escape, a number past the double range, nesting past its recursion
//! limit); parsing the whole file into a `Value` and writing it back would either refuse a valid config or silently change what is in it.
//! Only the values this code owns are ever parsed; every other member keeps its exact text.
//!
//! The scan is iterative (no recursion, so no depth limit) and checks the JSON grammar, but does not decode what it skips.

use std::ops::Range;

use loom_contract::js_json::{is_json_number, parse_js_value};

const UNEXPECTED_END: &str = "the text ends inside a value";

/// One member of a scanned object: its decoded key and the byte range of its value's text.
pub(super) struct Member {
    pub key: String,
    pub value: Range<usize>,
}

pub(super) struct Object {
    open: usize,
    close: usize,
    members: Vec<Member>,
}

impl Object {
    /// The member JavaScript would read for `key`: the last of that name.
    pub fn last(&self, key: &str) -> Option<&Member> {
        self.members.iter().rev().find(|m| m.key == key)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Want {
    Value,
    ValueOrEnd,
    KeyOrEnd,
    Key,
    Colon,
    Next,
}

fn skip_ws(bytes: &[u8], mut at: usize) -> usize {
    while matches!(bytes.get(at), Some(b' ' | b'\t' | b'\n' | b'\r')) {
        at += 1;
    }
    at
}

/// The index just past the string that starts (at its opening quote) at `start`.
fn skip_string(bytes: &[u8], start: usize) -> Result<usize, String> {
    let mut at = start + 1;
    loop {
        match bytes.get(at) {
            None => return Err("an unterminated string".to_owned()),
            Some(b'"') => return Ok(at + 1),
            Some(b'\\') => match bytes.get(at + 1) {
                Some(b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't') => at += 2,
                Some(b'u') if bytes.get(at + 2..at + 6).is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit)) => at += 6,
                _ => return Err(format!("a bad escape at byte {at}")),
            },
            Some(c) if *c < 0x20 => return Err(format!("a control character in a string at byte {at}")),
            Some(_) => at += 1,
        }
    }
}

/// The index just past the number or keyword at `start`.
fn skip_literal(text: &str, start: usize) -> Result<usize, String> {
    let len = text.as_bytes()[start..].iter().take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.')).count();
    let token = text.get(start..start + len).filter(|t| !t.is_empty()).ok_or_else(|| format!("an unexpected byte at {start}"))?;
    if matches!(token, "true" | "false" | "null") || is_json_number(token) {
        Ok(start + len)
    } else {
        Err(format!("an unexpected token at byte {start}"))
    }
}

/// The index just past the value that starts at `start`.
fn skip_value(text: &str, start: usize) -> Result<usize, String> {
    let bytes = text.as_bytes();
    let mut stack: Vec<u8> = Vec::new();
    let (mut at, mut want) = (start, Want::Value);
    loop {
        at = skip_ws(bytes, at);
        let c = *bytes.get(at).ok_or(UNEXPECTED_END)?;
        let mut finished = false;
        match (want, c) {
            (Want::ValueOrEnd, b']') | (Want::KeyOrEnd, b'}') | (Want::Next, b']' | b'}') => {
                let opener = if c == b']' { b'[' } else { b'{' };
                if stack.pop() != Some(opener) {
                    return Err(format!("a mismatched closer at byte {at}"));
                }
                at += 1;
                finished = true;
            }
            (Want::Value | Want::ValueOrEnd, b'{') => {
                stack.push(b'{');
                at += 1;
                want = Want::KeyOrEnd;
            }
            (Want::Value | Want::ValueOrEnd, b'[') => {
                stack.push(b'[');
                at += 1;
                want = Want::ValueOrEnd;
            }
            (Want::Value | Want::ValueOrEnd, b'"') => {
                at = skip_string(bytes, at)?;
                finished = true;
            }
            (Want::Value | Want::ValueOrEnd, _) => {
                at = skip_literal(text, at)?;
                finished = true;
            }
            (Want::KeyOrEnd | Want::Key, b'"') => {
                at = skip_string(bytes, at)?;
                want = Want::Colon;
            }
            (Want::Colon, b':') => {
                at += 1;
                want = Want::Value;
            }
            (Want::Next, b',') => {
                at += 1;
                want = if stack.last() == Some(&b'{') { Want::Key } else { Want::Value };
            }
            _ => return Err(format!("an unexpected byte at {at}")),
        }
        if finished {
            if stack.is_empty() {
                return Ok(at);
            }
            want = Want::Next;
        }
    }
}

/// The object whose `{` is at `open`, with each member's key and value range.
pub(super) fn scan_object(text: &str, open: usize) -> Result<Object, String> {
    let bytes = text.as_bytes();
    if bytes.get(open) != Some(&b'{') {
        return Err("not an object".to_owned());
    }
    let mut members = Vec::new();
    let mut at = skip_ws(bytes, open + 1);
    if bytes.get(at) == Some(&b'}') {
        return Ok(Object { open, close: at, members });
    }
    loop {
        if bytes.get(at) != Some(&b'"') {
            return Err(format!("a member without a key at byte {at}"));
        }
        let key_end = skip_string(bytes, at)?;
        let key = parse_js_value(&text[at..key_end]).and_then(|v| v.as_str().map(str::to_owned)).ok_or("a key that cannot be decoded")?;
        at = skip_ws(bytes, key_end);
        if bytes.get(at) != Some(&b':') {
            return Err(format!("a key without a colon at byte {at}"));
        }
        let value_start = skip_ws(bytes, at + 1);
        let value_end = skip_value(text, value_start)?;
        members.push(Member { key, value: value_start..value_end });
        at = skip_ws(bytes, value_end);
        match bytes.get(at) {
            Some(b',') => at = skip_ws(bytes, at + 1),
            Some(b'}') => return Ok(Object { open, close: at, members }),
            _ => return Err(format!("a member not followed by `,` or `}}` at byte {at}")),
        }
    }
}

/// The top-level object of `text`: nothing but whitespace may surround it (a byte-order mark is refused, as `JSON.parse` refuses it).
pub(super) fn scan_root(text: &str) -> Result<Object, String> {
    let bytes = text.as_bytes();
    let object = scan_object(text, skip_ws(bytes, 0))?;
    if skip_ws(bytes, object.close + 1) != bytes.len() {
        return Err("data after the top-level object".to_owned());
    }
    Ok(object)
}

/// `value` (JSON text, two-space indented from column 0) moved to sit at `indent` columns.
fn indent_block(value: &str, indent: usize) -> String {
    value.replace('\n', &format!("\n{}", " ".repeat(indent)))
}

/// `text` with `key` of `object` (scanned from `text`) set to `value`: the last member of that name has its value text replaced, else a member
/// is appended after the last one. `indent` is the column the object's members sit at. Every other byte is untouched.
pub(super) fn set_member(text: &str, object: &Object, indent: usize, key: &str, value: &str) -> String {
    let value = indent_block(value, indent);
    if let Some(member) = object.last(key) {
        return format!("{}{value}{}", &text[..member.value.start], &text[member.value.end..]);
    }
    let member = format!("{}{}: {value}", " ".repeat(indent), serde_json::Value::String(key.to_owned()));
    match object.members.last() {
        Some(last) => format!("{},\n{member}{}", &text[..last.value.end], &text[last.value.end..]),
        None => format!("{}\n{member}\n{}{}", &text[..=object.open], " ".repeat(indent.saturating_sub(2)), &text[object.close..]),
    }
}

#[cfg(test)]
mod tests;
