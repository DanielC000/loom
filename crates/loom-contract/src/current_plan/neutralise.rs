//! Makes a plan body unable to forge a Loom frame or the closing fence, however the frame is disguised. TS: `neutraliseLoomFrames` and
//! `projectCodePoint` in `sessions/current-plan.ts`. The match runs on a PROJECTION of the stripped text (what a reader may see each code point as),
//! and the backslash is inserted into the stripped ORIGINAL, so everything that is not a frame survives byte for byte.
//! Unicode: general categories from `unicode-general-category` 1.1.0 and NFKD from `unicode-normalization` 0.1.24, both Unicode 16.0.0 as node 22.16
//! implements it; the confusable table and the ignorable ranges are generated (`scripts/gen-frame-tables.mjs`).
//! @decision 14015517 — match on the projection, escape in the original; never NFKC-fold and emit the body, never hand-type a table.

use unicode_general_category::{get_general_category, GeneralCategory};
use unicode_normalization::UnicodeNormalization;

use super::frame_tables::{DEFAULT_IGNORABLE, FRAME_CONFUSABLES};

const DEL: char = '\u{7f}';
const BRAILLE_BLANK: char = '\u{2800}';

fn is_default_ignorable(c: char) -> bool {
    let cp = u32::from(c);
    DEFAULT_IGNORABLE.iter().any(|&(lo, hi)| (lo..=hi).contains(&cp))
}

fn is_stripped(c: char) -> bool {
    c == DEL || get_general_category(c) == GeneralCategory::Format || is_default_ignorable(c)
}

fn is_mark(c: char) -> bool {
    use GeneralCategory::{EnclosingMark, NonspacingMark, SpacingMark};
    matches!(get_general_category(c), NonspacingMark | SpacingMark | EnclosingMark)
}

/// Dropped from the projection only: spaces, tab, CR, line and paragraph separators, U+2800. A line feed is a genuine break and stays.
fn is_blank(c: char) -> bool {
    use GeneralCategory::{LineSeparator, ParagraphSeparator, SpaceSeparator};
    matches!(get_general_category(c), SpaceSeparator | LineSeparator | ParagraphSeparator) || matches!(c, '\t' | '\r' | BRAILLE_BLANK)
}

fn confusable(c: char) -> Option<char> {
    let cp = u32::from(c);
    FRAME_CONFUSABLES.binary_search_by_key(&cp, |&(source, _)| source).ok().map(|at| FRAME_CONFUSABLES[at].1)
}

fn is_non_ascii_open_punct(c: char) -> bool {
    !c.is_ascii() && get_general_category(c) == GeneralCategory::OpenPunctuation
}

/// What a reader may see `c` as, appended to `out`: nothing (dropped), or its folded or confusable form. The order is the rule: table first (some
/// confusable sources are themselves marks), then non-ASCII opening punctuation, then drop marks and blanks, then NFKD with the same rules per char.
fn project_into(c: char, out: &mut Vec<char>) {
    if let Some(direct) = confusable(c) {
        out.push(direct);
    } else if is_non_ascii_open_punct(c) {
        out.push('[');
    } else if !is_mark(c) && !is_blank(c) {
        for u in std::iter::once(c).nfkd() {
            if is_mark(u) || is_blank(u) {
                continue;
            }
            out.push(confusable(u).unwrap_or(if is_non_ascii_open_punct(u) { '[' } else { u }));
        }
    }
}

/// The collapsed paste placeholder prefix `[Pasted text #`: the projection has no blanks, so the spaces are bridged. The `#` is required.
const PASTE_PREFIX: &str = "pastedtext#";

fn starts_with_ignoring_case(rest: &[char], word: &str) -> bool {
    let len = word.chars().count();
    rest.len() >= len && rest[..len].iter().map(char::to_ascii_lowercase).eq(word.chars())
}

/// Where a frame opener (`[loom:`, `[/loom:` or `[Pasted text #`, ASCII case-insensitive) starts in `projection`, as an index of its `[`.
fn frame_starts(projection: &[char]) -> impl Iterator<Item = usize> + '_ {
    projection.iter().enumerate().filter(|&(_, &c)| c == '[').map(|(at, _)| at).filter(|&at| {
        let rest = &projection[at + 1..];
        let after_slash = rest.strip_prefix(&['/']).unwrap_or(rest);
        starts_with_ignoring_case(after_slash, "loom:") || starts_with_ignoring_case(rest, PASTE_PREFIX)
    })
}

/// Strips every Default_Ignorable, Cf and DEL char, then prefixes with a backslash the original code point behind every `[loom:` / `[/loom:` /
/// `[Pasted text #` the projection finds, unless the run of backslashes already before it is odd (an escape already). An even run, an attacker-written pair included,
/// gets one more, so a second pass changes nothing.
///
/// PRECONDITION: `body` has already been through `strip_control_chars` (C0 and C1 controls are not bridged here), and any length cap is applied
/// BEFORE this call, so the escape is never cut off. `assemble_block` does both; a new caller must too, or a control char hides a frame.
pub(super) fn neutralise_loom_frames(body: &str) -> String {
    let text: Vec<char> = body.chars().filter(|&c| !is_stripped(c)).collect();
    let mut projection = Vec::with_capacity(text.len());
    let mut origin = Vec::with_capacity(text.len());
    for (at, &c) in text.iter().enumerate() {
        let before = projection.len();
        project_into(c, &mut projection);
        origin.resize(origin.len() + projection.len() - before, at);
    }
    let mut out = String::with_capacity(body.len() + 8);
    let mut last = 0;
    for start in frame_starts(&projection) {
        let at = origin[start];
        let run = text[..at].iter().rev().take_while(|&&c| c == '\\').count();
        out.extend(&text[last..at]);
        if run % 2 == 0 {
            out.push('\\');
        }
        last = at;
    }
    out.extend(&text[last..]);
    out
}

#[cfg(test)]
mod tests;
