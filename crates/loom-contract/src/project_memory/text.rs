//! The JavaScript string behaviour the digest's sizes and orderings depend on. TS: `project-memory-recall.ts` (`sanitizeTitle`, `estimateTokens`) and
//! `localeCompare` as the pinned-tier sort uses it.

use std::cmp::Ordering;

use crate::number::is_js_space;

/// `title.replace(/\s+/g, " ").trim()`: every run of JavaScript whitespace becomes one space.
pub fn collapse_whitespace(text: &str) -> String {
    text.split(is_js_space).filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" ")
}

/// `String.prototype.trimEnd`.
pub fn js_trim_end(text: &str) -> &str {
    text.trim_end_matches(is_js_space)
}

/// `Math.ceil(Buffer.byteLength(text, "utf8") / 4)`: a rough count that never calls a tokenizer.
pub fn estimate_tokens(text: &str) -> f64 {
    (text.len() as f64 / 4.0).ceil()
}

/// `a.localeCompare(b)` for the characters a stored timestamp or a memory key is made of: ICU's root order compares letters without case first, puts
/// `_ - : .` before digits and digits before letters, and only then lets a lowercase letter precede its uppercase twin. A character outside that set
/// compares by code point after all of them.
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    let by_weight = a.chars().map(weight).cmp(b.chars().map(weight));
    by_weight.then_with(|| a.chars().map(is_upper).cmp(b.chars().map(is_upper)))
}

fn weight(c: char) -> u32 {
    match c {
        '_' => 1,
        '-' => 2,
        ':' => 3,
        '.' => 4,
        '0'..='9' => 10 + (c as u32 - '0' as u32),
        'a'..='z' | 'A'..='Z' => 100 + (c.to_ascii_lowercase() as u32 - 'a' as u32),
        other => 1000 + other as u32,
    }
}

fn is_upper(c: char) -> bool {
    c.is_ascii_uppercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whitespace_runs_collapse_to_one_space_and_the_ends_are_trimmed() {
        assert_eq!(collapse_whitespace(" a \n\t b\u{a0}\u{feff}c  "), "a b c");
        assert_eq!(collapse_whitespace("\n\n"), "");
    }

    #[test]
    fn tokens_are_the_utf8_byte_length_over_four_rounded_up() {
        assert_eq!(estimate_tokens(""), 0.0);
        assert_eq!(estimate_tokens("abcd"), 1.0);
        assert_eq!(estimate_tokens("abcde"), 2.0);
        assert_eq!(estimate_tokens("\u{1F600}"), 1.0);
        assert_eq!(estimate_tokens("\u{e9}\u{e9}\u{e9}"), 2.0);
    }

    #[test]
    fn locale_compare_orders_case_blind_first_then_lowercase_first() {
        assert_eq!(locale_compare("a", "B"), Ordering::Less);
        assert_eq!(locale_compare("a", "A"), Ordering::Less);
        assert_eq!(locale_compare("Ab", "aC"), Ordering::Less);
        assert_eq!(locale_compare("a_b", "a-b"), Ordering::Less);
        assert_eq!(locale_compare("a-b", "a1"), Ordering::Less);
        assert_eq!(locale_compare("a9", "aa"), Ordering::Less);
        assert_eq!(locale_compare("ab", "abc"), Ordering::Less);
        assert_eq!(locale_compare("same", "same"), Ordering::Equal);
        assert_eq!(locale_compare("2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z"), Ordering::Less);
    }
}
