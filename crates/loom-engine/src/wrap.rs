//! The engine composer's `<pasted_content id="ID">…</pasted_content id="ID">` framing and Loom's own `[loom:possible-duplicate …]` tag: the two
//! framings a prompt echo can carry. One hand-written parser per wrap shape, because the framing repeats its id and the `regex` crate has no
//! backreference.

use crate::signature::{fnv1a32, signature_of_units, TextSignature};
use crate::text16::{lossy, trim_end, units};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WrapKind {
    /// `^\n\n<pasted_content id="ID">\n…\n</pasted_content id="ID">\n$`
    Full,
    /// `^<pasted_content id="ID">\n…\n</pasted_content id="ID">$`
    Bare,
}

pub(crate) struct Wrap<'a> {
    pub id_len: usize,
    pub inner: &'a [u16],
}

fn is_id_unit(c: u16) -> bool {
    u8::try_from(c).is_ok_and(|b| b.is_ascii_alphanumeric())
}

/// The whole-string wrap shape. The id has no `"`, so the header is unambiguous, and the closing tag is anchored at the end, so the inner is
/// everything between the header and the last closing tag.
pub(crate) fn parse_wrap(u: &[u16], kind: WrapKind) -> Option<Wrap<'_>> {
    let head = units(if kind == WrapKind::Full { "\n\n<pasted_content id=\"" } else { "<pasted_content id=\"" });
    let rest = u.strip_prefix(head.as_slice())?;
    let id_len = rest.iter().take_while(|&&c| is_id_unit(c)).count();
    if id_len == 0 {
        return None;
    }
    let body = rest[id_len..].strip_prefix(units("\">\n").as_slice())?;
    let mut tail = units("\n</pasted_content id=\"");
    tail.extend_from_slice(&rest[..id_len]);
    tail.extend(units(if kind == WrapKind::Full { "\">\n" } else { "\">" }));
    let inner = &body[..body.len().checked_sub(tail.len())?];
    (body.ends_with(&tail)).then_some(Wrap { id_len, inner })
}

/// The CLI's forward escape of a literal `<pasted_content` or `</pasted_content` inside the pasted body: a `\` right after the `<` (decision
/// aeb62a82). Not injective, like the CLI's own.
pub(crate) fn escape_nested_tag(u: &[u16]) -> Vec<u16> {
    let tag = units("pasted_content");
    let mut out = Vec::with_capacity(u.len());
    let mut i = 0;
    while i < u.len() {
        out.push(u[i]);
        if u[i] == u16::from(b'<') {
            let slash = u.get(i + 1) == Some(&u16::from(b'/'));
            let name = i + 1 + usize::from(slash);
            if u[name.min(u.len())..].starts_with(&tag) {
                out.push(u16::from(b'\\'));
                if slash {
                    out.push(u16::from(b'/'));
                    i += 1;
                }
            }
        }
        i += 1;
    }
    out
}

/// Whether `reported` is `intended` inside the given wrap: the inner is `intended`, `intended` with trailing whitespace trimmed (the engine
/// trims the pasted body), or either with the nested-tag escape applied (decision 7c1487c8).
pub(crate) fn is_recognized_wrap(reported: &[u16], intended: &[u16], kind: WrapKind) -> bool {
    let Some(wrap) = parse_wrap(reported, kind) else { return false };
    let trimmed = trim_end(intended);
    wrap.inner == intended || wrap.inner == trimmed || wrap.inner == escape_nested_tag(intended) || wrap.inner == escape_nested_tag(trimmed)
}

/// The signature of the inner of a full wrap, for matching a late echo of a wrapped prompt (card 3c8db740).
pub fn give_up_signature_unwrap(text: &str) -> Option<TextSignature> {
    parse_wrap(&units(text), WrapKind::Full).map(|wrap| signature_of_units(wrap.inner))
}

/// A recorded give-up entry: its signature and the signature of its text with the nested-tag escape applied.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GiveUpEntrySignature {
    pub sig: TextSignature,
    pub escaped_sig: TextSignature,
}

/// The three-arm match: the raw signature, the unwrapped inner, or the unwrapped inner against the entry's escaped signature. The purge path
/// and the read-only diagnostic both call this, never a narrower subset.
pub fn give_up_signature_matches(entry: &GiveUpEntrySignature, sig: &TextSignature, unwrapped: Option<&TextSignature>) -> bool {
    entry.sig == *sig || unwrapped.is_some_and(|u| entry.sig == *u || entry.escaped_sig == *u)
}

const POSSIBLE_DUPLICATE_HEAD: &str = "[loom:possible-duplicate root:";

fn is_lower_hex(c: u16) -> bool {
    u8::try_from(c).is_ok_and(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The length of a leading `[loom:possible-duplicate root:xxxxxxxx] ` tag, 0 when there is none.
fn possible_duplicate_tag_len(u: &[u16]) -> usize {
    let head = units(POSSIBLE_DUPLICATE_HEAD);
    let Some(rest) = u.strip_prefix(head.as_slice()) else { return 0 };
    if rest.len() >= 10 && rest[..8].iter().all(|&c| is_lower_hex(c)) && rest[8..10] == units("] ")[..] {
        head.len() + 10
    } else {
        0
    }
}

pub(crate) fn strip_possible_duplicate_frame_units(u: &[u16]) -> &[u16] {
    &u[possible_duplicate_tag_len(u)..]
}

/// The label naming a re-delivered message: its first 8 units when they are lowercase hex, else the hash of the whole id (the id is an
/// unvalidated string, and the tag grammar needs exactly 8 hex digits).
pub fn possible_duplicate_root_label(root_msg_id: &str) -> String {
    let u = units(root_msg_id);
    let head = &u[..u.len().min(8)];
    if head.len() == 8 && head.iter().all(|&c| is_lower_hex(c)) {
        lossy(head)
    } else {
        fnv1a32(root_msg_id)
    }
}

/// Removes a leading possible-duplicate tag, if any.
pub fn strip_possible_duplicate_frame(text: &str) -> String {
    lossy(strip_possible_duplicate_frame_units(&units(text)))
}

/// Prefixes the tag, replacing any existing one first so the framing is idempotent across lineages.
pub fn frame_possible_duplicate(text: &str, root_msg_id: &str) -> String {
    format!("[loom:possible-duplicate root:{}] {}", possible_duplicate_root_label(root_msg_id), strip_possible_duplicate_frame(text))
}

#[cfg(test)]
mod tests;
