//! Hex and base64 as Node's `Buffer.from(text, "hex" | "base64")` reads them. A stored hash or envelope written by TS must
//! decode to the same bytes here, so the lenient rules are copied, not tidied: a strict decoder would reject a value TS accepts,
//! and a value TS rejects must not become accepted.

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;

pub fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Node reads a string as UTF-16 code units and keeps only each unit's low byte, so `\u{130}` reads as `'0'` and a surrogate
/// pair reads as two arbitrary bytes. Both decoders go through this to give the same bytes for the same string.
fn low_bytes(text: &str) -> impl Iterator<Item = u8> + '_ {
    text.encode_utf16().map(|unit| (unit & 0xFF) as u8)
}

/// Reads pairs of hex digits and stops at the first pair that is not two digits (an odd trailing digit is dropped).
pub fn hex_decode(text: &str) -> Vec<u8> {
    let mut units = low_bytes(text);
    let mut out = Vec::with_capacity(text.len() / 2);
    while let (Some(hi), Some(lo)) = (units.next(), units.next()) {
        match ((hi as char).to_digit(16), (lo as char).to_digit(16)) {
            (Some(h), Some(l)) => out.push((h * 16 + l) as u8),
            _ => break,
        }
    }
    out
}

pub fn base64_encode(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

pub fn base64url_encode_no_pad(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

fn base64_value(c: u8) -> Option<u32> {
    match c {
        b'A'..=b'Z' => Some(u32::from(c - b'A')),
        b'a'..=b'z' => Some(u32::from(c - b'a') + 26),
        b'0'..=b'9' => Some(u32::from(c - b'0') + 52),
        b'+' | b'-' => Some(62),
        b'/' | b'_' => Some(63),
        _ => None,
    }
}

/// Accepts both alphabets, skips every character outside them, stops at the first `=`, and drops the bits of an incomplete
/// trailing byte.
pub fn base64_decode(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in low_bytes(text) {
        if c == b'=' {
            break;
        }
        let Some(v) = base64_value(c) else { continue };
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vectors() -> serde_json::Value {
        crate::testing::vectors()
    }

    #[test]
    fn base64_decode_matches_node_on_every_probe() {
        let v = vectors();
        let probes = v["base64Decode"].as_array().map(Vec::as_slice).unwrap_or_default();
        assert!(probes.len() > 20);
        for p in probes {
            let input = p["input"].as_str().unwrap_or_default();
            assert_eq!(hex_encode(&base64_decode(input)), p["hex"].as_str().unwrap_or_default(), "{input:?}");
        }
    }

    #[test]
    fn hex_decode_matches_node_on_every_probe() {
        let v = vectors();
        let probes = v["hexDecode"].as_array().map(Vec::as_slice).unwrap_or_default();
        assert!(probes.len() > 10);
        for p in probes {
            let input = p["input"].as_str().unwrap_or_default();
            assert_eq!(hex_encode(&hex_decode(input)), p["hex"].as_str().unwrap_or_default(), "{input:?}");
        }
    }

    #[test]
    fn encoders_round_trip() {
        let bytes: Vec<u8> = (0..=255).collect();
        assert_eq!(hex_decode(&hex_encode(&bytes)), bytes);
        assert_eq!(base64_decode(&base64_encode(&bytes)), bytes);
        assert_eq!(base64_decode(&base64url_encode_no_pad(&bytes)), bytes);
        assert!(!base64url_encode_no_pad(&bytes).contains(['=', '+', '/']));
    }
}
