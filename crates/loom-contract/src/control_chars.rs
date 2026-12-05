//! The ESC / C0 / C1 control bytes that have no place in stored free text.
//!
//! `\t`, `\n` and `\r` are ordinary multi-line text and never a violation. DEL (0x7f) is deliberately not covered.

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum ByteClass {
    #[serde(rename = "ESC")]
    Esc,
    #[serde(rename = "C0")]
    C0,
    #[serde(rename = "C1")]
    C1,
}

impl ByteClass {
    pub fn label(self) -> &'static str {
        match self {
            Self::Esc => "ESC",
            Self::C0 => "C0",
            Self::C1 => "C1",
        }
    }
}

/// The first violation: its class and its offset in UTF-16 code units (what JavaScript reports), never the byte itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Violation {
    pub class: ByteClass,
    pub index: usize,
}

fn class_of(c: char) -> Option<ByteClass> {
    match c {
        '\u{1b}' => Some(ByteClass::Esc),
        '\u{00}'..='\u{08}' | '\u{0b}' | '\u{0c}' | '\u{0e}'..='\u{1f}' => Some(ByteClass::C0),
        '\u{80}'..='\u{9f}' => Some(ByteClass::C1),
        _ => None,
    }
}

pub fn find_violation(text: &str) -> Option<Violation> {
    let mut index = 0;
    for c in text.chars() {
        if let Some(class) = class_of(c) {
            return Some(Violation { class, index });
        }
        index += c.len_utf16();
    }
    None
}

/// `text` without its ESC, C0 and C1 bytes. Used where a write must never be refused (a startup prompt seeded at boot).
pub fn strip_control_chars(text: &str) -> String {
    text.chars().filter(|c| class_of(*c).is_none()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whitespace_and_del_are_clean_and_each_class_is_named() {
        assert_eq!(find_violation("a\tb\nc\rd\u{7f}"), None);
        assert_eq!(find_violation("x\u{1b}"), Some(Violation { class: ByteClass::Esc, index: 1 }));
        assert_eq!(find_violation("\u{0}"), Some(Violation { class: ByteClass::C0, index: 0 }));
        assert_eq!(find_violation("\u{85}"), Some(Violation { class: ByteClass::C1, index: 0 }));
    }

    #[test]
    fn stripping_removes_every_class_and_keeps_whitespace_and_del() {
        assert_eq!(strip_control_chars("a\u{1b}[31m\tb\n\u{0}\u{85}c\u{7f}"), "a[31m\tb\nc\u{7f}");
        assert_eq!(strip_control_chars("clean"), "clean");
    }

    #[test]
    fn the_index_counts_utf16_units_not_chars() {
        assert_eq!(find_violation("\u{1F600}\u{1b}").map(|v| v.index), Some(2));
    }
}
