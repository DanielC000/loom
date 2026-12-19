//! JavaScript string semantics the screen and echo readers depend on: text as UTF-16 code units, the `\s` and `trim` whitespace set, and the
//! CSI and charset escapes the TUI footer is laid out with. Every length, index and hash the TS reports is in code units, so the readers work
//! on `[u16]` and never on byte or char offsets.

pub(crate) fn units(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

pub(crate) fn lossy(u: &[u16]) -> String {
    String::from_utf16_lossy(u)
}

/// JavaScript's `\s`, `trim` and `trimEnd` set. It has U+FEFF and not U+0085, the reverse of `char::is_whitespace`.
pub(crate) fn is_js_space(u: u16) -> bool {
    matches!(u, 0x09..=0x0D | 0x20 | 0xA0 | 0x1680 | 0x2000..=0x200A | 0x2028 | 0x2029 | 0x202F | 0x205F | 0x3000 | 0xFEFF)
}

pub(crate) fn trim_end(u: &[u16]) -> &[u16] {
    let end = u.iter().rposition(|&c| !is_js_space(c)).map_or(0, |p| p + 1);
    &u[..end]
}

pub(crate) fn trim(u: &[u16]) -> &[u16] {
    let t = trim_end(u);
    let start = t.iter().position(|&c| !is_js_space(c)).unwrap_or(t.len());
    &t[start..]
}

/// `indexOf`: the first position of `needle`, with an empty needle at 0.
pub(crate) fn index_of(hay: &[u16], needle: &[u16]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

/// `lastIndexOf` of a non-empty needle.
pub(crate) fn last_index_of(hay: &[u16], needle: &[u16]) -> Option<usize> {
    hay.windows(needle.len()).rposition(|w| w == needle)
}

/// `ESC [ [0-9;?]* [ -/]* [@-~]`: one complete CSI sequence at `at`, as its length. An unterminated one matches nothing, as the regex does.
fn csi_len(u: &[u16], at: usize) -> Option<usize> {
    if u.get(at) != Some(&0x1b) || u.get(at + 1) != Some(&u16::from(b'[')) {
        return None;
    }
    let mut i = at + 2;
    while u.get(i).is_some_and(|&c| (0x30..=0x39).contains(&c) || c == 0x3b || c == 0x3f) {
        i += 1;
    }
    while u.get(i).is_some_and(|&c| (0x20..=0x2f).contains(&c)) {
        i += 1;
    }
    u.get(i).filter(|&&c| (0x40..=0x7e).contains(&c)).map(|_| i + 1 - at)
}

/// `ESC [()][0-9A-Za-z] | ESC [=>]`: the charset-designation and keypad-mode escapes CSI misses.
fn other_len(u: &[u16], at: usize) -> Option<usize> {
    if u.get(at) != Some(&0x1b) {
        return None;
    }
    match u.get(at + 1).copied() {
        Some(0x28 | 0x29) => u.get(at + 2).filter(|&&c| c < 0x80 && (c as u8).is_ascii_alphanumeric()).map(|_| 3),
        Some(0x3d | 0x3e) => Some(2),
        _ => None,
    }
}

fn strip_with(u: &[u16], matcher: fn(&[u16], usize) -> Option<usize>) -> Vec<u16> {
    let mut out = Vec::with_capacity(u.len());
    let mut i = 0;
    while i < u.len() {
        match matcher(u, i) {
            Some(n) => i += n,
            None => {
                out.push(u[i]);
                i += 1;
            }
        }
    }
    out
}

pub(crate) fn strip_csi(u: &[u16]) -> Vec<u16> {
    strip_with(u, csi_len)
}

pub(crate) fn strip_other(u: &[u16]) -> Vec<u16> {
    strip_with(u, other_len)
}

pub(crate) fn drop_js_space(u: &[u16]) -> Vec<u16> {
    u.iter().copied().filter(|&c| !is_js_space(c)).collect()
}

#[cfg(test)]
mod tests;
