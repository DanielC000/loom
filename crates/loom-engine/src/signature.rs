//! The content fingerprint of a session prompt and the one place its text is displayed. Matching uses the full-fidelity signature; a log line
//! shows `redacted_excerpt`, which never carries raw content unless the human-only opt-in is on (decisions 16c93a50 and 8b13a61e).

use crate::text16::units;
use std::fmt;
use std::ops::Deref;

const FNV_OFFSET: u32 = 0x811c_9dc5;
const FNV_PRIME: u32 = 0x0100_0193;

/// Below this many UTF-16 units a 32-bit unsalted hash of the excerpt is brute-forcible, so only its length is shown (decision 8b13a61e).
pub const REDACTED_EXCERPT_MIN_HASH_LEN: usize = 8;

/// The longest unmatched remainder shown whole; a longer one is cut to this many units and ends in `…`.
pub const REMAINDER_EXCERPT_MAX_UNITS: usize = 80;

fn fold(seed: u32, u: &[u16]) -> u32 {
    u.iter().fold(seed, |h, &c| (h ^ u32::from(c)).wrapping_mul(FNV_PRIME))
}

fn hex(hash: u32) -> String {
    format!("{hash:08x}")
}

pub(crate) fn fnv1a32_units(u: &[u16]) -> u32 {
    fold(FNV_OFFSET, u)
}

/// FNV-1a over the UTF-16 code units, as 8 hex digits: the `[pty-write]` and signature hash.
pub fn fnv1a32(s: &str) -> String {
    hex(fnv1a32_units(&units(s)))
}

/// `fnv1a32(a + b)` from the hash of `a` and the text `b`, without `a` (decision d005f55b).
pub fn fnv1a32_continue(prior_hash: u32, s: &str) -> String {
    hex(fnv1a32_continue_units(prior_hash, &units(s)))
}

pub(crate) fn fnv1a32_continue_units(prior_hash: u32, u: &[u16]) -> u32 {
    fold(prior_hash, u)
}

/// The value of a hash displayed as exactly 8 hex digits, the form every TS log and notice carries. Anything else (a short, long, signed or
/// non-hex string) is `None`: the caller that reads a hash out of a log or a stored row decides what a malformed one means.
pub fn parse_hash_hex(s: &str) -> Option<u32> {
    (s.len() == 8 && s.bytes().all(|b| b.is_ascii_hexdigit())).then(|| u32::from_str_radix(s, 16).ok()).flatten()
}

#[derive(Clone, PartialEq, Eq)]
pub struct TextSignature {
    pub len: usize,
    pub hash: u32,
}

impl TextSignature {
    pub fn hash_hex(&self) -> String {
        hex(self.hash)
    }
}

/// The hash of a short text is brute-forcible, so it shows only from `REDACTED_EXCERPT_MIN_HASH_LEN` units, as `redacted_excerpt` does.
impl fmt::Debug for TextSignature {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.len < REDACTED_EXCERPT_MIN_HASH_LEN {
            write!(f, "<redacted len={}>", self.len)
        } else {
            write!(f, "<redacted len={} hash={}>", self.len, self.hash_hex())
        }
    }
}

pub(crate) fn signature_of_units(u: &[u16]) -> TextSignature {
    TextSignature { len: u.len(), hash: fnv1a32_units(u) }
}

/// The length in UTF-16 units and the hash of a text.
pub fn text_signature(s: &str) -> TextSignature {
    signature_of_units(&units(s))
}

/// Whether a log line may show raw message content: the human-only `LOOM_LOG_MESSAGE_CONTENT` opt-in. The caller reads the variable once at
/// its own boundary and hands the value here; nothing in this crate reads the environment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContentLogging {
    Off,
    On,
}

impl From<bool> for ContentLogging {
    fn from(enabled: bool) -> Self {
        if enabled {
            Self::On
        } else {
            Self::Off
        }
    }
}

/// `JSON.stringify` of a string. A lone surrogate becomes a lower-case `\udXXX` escape, as the well-formed `JSON.stringify` writes it.
fn json_stringify_units(u: &[u16]) -> String {
    let mut out = String::with_capacity(u.len() + 2);
    out.push('"');
    for c in char::decode_utf16(u.iter().copied()) {
        match c {
            Ok('"') => out.push_str("\\\""),
            Ok('\\') => out.push_str("\\\\"),
            Ok('\u{8}') => out.push_str("\\b"),
            Ok('\u{c}') => out.push_str("\\f"),
            Ok('\n') => out.push_str("\\n"),
            Ok('\r') => out.push_str("\\r"),
            Ok('\t') => out.push_str("\\t"),
            Ok(c) if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            Ok(c) => out.push(c),
            Err(lone) => out.push_str(&format!("\\u{:04x}", lone.unpaired_surrogate())),
        }
    }
    out.push('"');
    out
}

/// The display of a content-bearing excerpt: its JSON when the opt-in is on, else its length and, from `REDACTED_EXCERPT_MIN_HASH_LEN` units
/// up, its hash. The single formatter of raw excerpt text; a caller passes the already-windowed excerpt, never the whole session text.
pub fn redacted_excerpt_units(excerpt: &[u16], logging: ContentLogging) -> String {
    if logging == ContentLogging::On {
        return json_stringify_units(excerpt);
    }
    if excerpt.len() < REDACTED_EXCERPT_MIN_HASH_LEN {
        return format!("<redacted len={}>", excerpt.len());
    }
    format!("<redacted len={} hash={}>", excerpt.len(), hex(fnv1a32_units(excerpt)))
}

pub fn redacted_excerpt(excerpt: &str, logging: ContentLogging) -> String {
    redacted_excerpt_units(&units(excerpt), logging)
}

/// Engine or prompt text as UTF-16 units that cannot reach a log through `Debug`: it prints the redacted form and never the units, so a
/// `{:?}` of any verdict carrying it is safe. Reading the text is deliberate (`Deref`, `units`), and showing it goes through
/// `redacted_excerpt_units` with the caller's `ContentLogging`.
#[derive(Clone, PartialEq, Eq)]
pub struct Content(Vec<u16>);

impl Content {
    pub fn from_units(u: Vec<u16>) -> Self {
        Self(u)
    }

    pub fn units(&self) -> &[u16] {
        &self.0
    }

    pub fn display(&self, logging: ContentLogging) -> String {
        redacted_excerpt_units(&self.0, logging)
    }

    /// The display of an unmatched remainder as `[prompt-mismatch-unmatched-remainder]` shows it (host.ts:10584): a text over
    /// `REMAINDER_EXCERPT_MAX_UNITS` units is cut to that many and gets a `…`, and the cut text is what the redacted display measures.
    pub fn display_remainder(&self, logging: ContentLogging) -> String {
        if self.0.len() <= REMAINDER_EXCERPT_MAX_UNITS {
            return self.display(logging);
        }
        let mut cut = self.0[..REMAINDER_EXCERPT_MAX_UNITS].to_vec();
        cut.push(0x2026);
        redacted_excerpt_units(&cut, logging)
    }
}

impl From<&str> for Content {
    fn from(s: &str) -> Self {
        Self(units(s))
    }
}

impl Deref for Content {
    type Target = [u16];

    fn deref(&self) -> &[u16] {
        &self.0
    }
}

impl fmt::Debug for Content {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&redacted_excerpt_units(&self.0, ContentLogging::Off))
    }
}

#[cfg(test)]
mod tests;
