//! Which notes a kickoff asks for: the full-text query built from its text, the keys it cites, and the path glob that gates a pinned note.
//! TS: `isKeyCitedInText`, `extractTaskSection`, `buildRecallQuery`, `triggerMatchesKickoff`, `partitionPinnedForKickoff`
//! (sessions/project-memory-recall.ts:104, :749-914) and `extractPathTokens` (project-memory-path-tokens.ts).
//! @decision 7c74acd8 — the stopword filter belongs to this query builder, never to the shared tokenizer the near-duplicate check also uses.
//! @decision aeec1880 — a never-drop note bypasses its own trigger; a gated-out note stays reachable through the full-text query.

use std::collections::HashSet;

use unicode_general_category::{get_general_category, GeneralCategory};

use crate::memory::ProjectMemoryEntry;
use crate::number::{js_length, js_trim};

use super::glob::Glob;
use super::note::is_never_drop;

pub const RECALL_QUERY_MAX_TOKENS: usize = 32;
const TASK_SECTION_MIN_CONTENT_TOKENS: usize = 3;
const MIN_WORD_UTF16_LEN: usize = 3;
const STOPWORDS: &str = "the and for not but are was were with that this these those from into onto than then them they their \
there here have has had its our out all any can could should would will shall may might must does did \
you your yours who whom what when where which while about after before over under again also just only \
very more most some such each both other own same too per via etc how why use used using get got let \
one two see make made need needs now yet nor off task card";

/// The characters of `[\p{L}\p{N}_]`: Unicode letters and numbers and `_`. A combining mark is NOT one, so a Devanagari word splits at its vowel signs
/// exactly as it does in JavaScript; `char::is_alphabetic` would keep them.
pub fn is_word_char(c: char) -> bool {
    use GeneralCategory::{
        DecimalNumber, LetterNumber, LowercaseLetter, ModifierLetter, OtherLetter, OtherNumber, TitlecaseLetter, UppercaseLetter,
    };
    c == '_'
        || matches!(
            get_general_category(c),
            UppercaseLetter | LowercaseLetter | TitlecaseLetter | ModifierLetter | OtherLetter | DecimalNumber | LetterNumber | OtherNumber
        )
}

fn is_stopword(word: &str) -> bool {
    STOPWORDS.split_whitespace().any(|stop| stop == word)
}

/// The lowercased words of `text` that carry a topic: three or more UTF-16 units and not a stopword.
fn content_words(text: &str) -> impl Iterator<Item = String> + '_ {
    text.split(|c: char| !is_word_char(c))
        .filter(|word| !word.is_empty())
        .map(str::to_lowercase)
        .filter(|word| js_length(word) >= MIN_WORD_UTF16_LEN && !is_stopword(word))
}

/// True iff `key` occurs in `text` as a whole citation: an exact, case-sensitive match whose neighbours are outside the key charset
/// (`[A-Za-z0-9_-]`), so `foo-bar` is not found inside `foo-bar-baz`.
pub fn is_key_cited_in_text(text: &str, key: &str) -> bool {
    if key.is_empty() {
        return false;
    }
    let in_charset = |b: Option<&u8>| b.is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-');
    let bytes = text.as_bytes();
    let mut from = 0;
    while let Some(found) = text[from..].find(key) {
        let at = from + found;
        if !in_charset(at.checked_sub(1).and_then(|i| bytes.get(i))) && !in_charset(bytes.get(at + key.len())) {
            return true;
        }
        from = at + text[at..].chars().next().map_or(1, char::len_utf8);
    }
    false
}

fn is_line_break(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// Where a line opens `/^[ \t]*(?:#{1,6}[ \t]+)?\**TASK\**[ \t]*:/i` and how far that opener reaches.
fn task_opener_at(line: &str) -> bool {
    let blank = |c: char| c == ' ' || c == '\t';
    let mut rest = line.trim_start_matches(blank);
    let hashes = rest.bytes().take_while(|b| *b == b'#').count();
    if (1..=6).contains(&hashes) && rest[hashes..].starts_with(blank) {
        rest = rest[hashes..].trim_start_matches(blank);
    }
    let rest = rest.trim_start_matches('*');
    let Some(head) = rest.get(..4) else { return false };
    head.eq_ignore_ascii_case("task") && rest[4..].trim_start_matches('*').trim_start_matches(blank).starts_with(':')
}

/// Where the standing-constraints block starts in `text`: the line break before a line opening `STANDING` or `CONSTRAINT(S):` / `CONSTRAINT(S)(verbatim)`.
fn standing_block_start(text: &str) -> Option<usize> {
    let marker_chars = |c: char| matches!(c, ' ' | '\t' | '#' | '>' | '*' | '\u{26d4}' | '\u{26a0}' | '\u{fe0f}' | '-');
    let word_boundary = |s: &str| !s.chars().next().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    let bytes = text.as_bytes();
    (0..bytes.len()).filter(|&at| bytes[at] == b'\n' || (bytes[at] == b'\r' && bytes.get(at + 1) == Some(&b'\n'))).find(|&at| {
        let after_break = &text[at + if bytes[at] == b'\r' { 2 } else { 1 }..];
        let rest = after_break.trim_start_matches(marker_chars);
        let starts = |word: &str| rest.get(..word.len()).is_some_and(|head| head.eq_ignore_ascii_case(word));
        if starts("standing") && word_boundary(&rest[8..]) {
            return true;
        }
        if !starts("constraint") {
            return false;
        }
        let tail = rest[10..].strip_prefix(['s', 'S']).unwrap_or(&rest[10..]).trim_start_matches([' ', '\t']);
        tail.starts_with(':') || tail.get(..10).is_some_and(|head| head.eq_ignore_ascii_case("(verbatim)"))
    })
}

/// The kickoff's task section: from the first `TASK:` line to the first following standing-constraints line, or `None` when there is no such line or
/// the section has fewer than three content words.
pub fn extract_task_section(kickoff_text: &str) -> Option<&str> {
    let mut at = 0;
    let start = loop {
        if task_opener_at(&kickoff_text[at..]) {
            break at;
        }
        let rest = &kickoff_text[at..];
        let next = rest.find(is_line_break)?;
        at += next + rest[next..].chars().next().map_or(1, char::len_utf8);
    };
    let rest = &kickoff_text[start..];
    let section = standing_block_start(&rest[rest.chars().next().map_or(0, char::len_utf8)..]).map_or(rest, |stop| &rest[..stop + 1]);
    let distinct: HashSet<String> = content_words(section).collect();
    (distinct.len() >= TASK_SECTION_MIN_CONTENT_TOKENS).then_some(section)
}

/// Where a recall query's text came from; logged without content.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecallQuerySource {
    TitleAndTaskSection,
    TaskSection,
    TitleAndKickoff,
    Kickoff,
}

impl RecallQuerySource {
    pub fn label(self) -> &'static str {
        match self {
            Self::TitleAndTaskSection => "title+task-section",
            Self::TaskSection => "task-section",
            Self::TitleAndKickoff => "title+kickoff",
            Self::Kickoff => "kickoff",
        }
    }
}

/// The text the related tier's full-text query is made from: up to 32 distinct content words, the task title first, then the task section or else the
/// whole kickoff. Empty when nothing carries a topic.
pub fn build_recall_query(kickoff_text: &str, task_title: Option<&str>) -> (String, RecallQuerySource) {
    let title = js_trim(task_title.unwrap_or_default());
    let section = extract_task_section(kickoff_text);
    let source = match (title.is_empty(), section.is_some()) {
        (false, true) => RecallQuerySource::TitleAndTaskSection,
        (false, false) => RecallQuerySource::TitleAndKickoff,
        (true, true) => RecallQuerySource::TaskSection,
        (true, false) => RecallQuerySource::Kickoff,
    };
    let mut seen: Vec<String> = Vec::new();
    for word in content_words(&format!("{title}\n{}", section.unwrap_or(kickoff_text))) {
        if !seen.contains(&word) {
            seen.push(word);
        }
        if seen.len() >= RECALL_QUERY_MAX_TOKENS {
            break;
        }
    }
    (seen.join(" "), source)
}

fn is_path_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')
}

/// `text.match(/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+/g)` with trailing dots removed: the path-like tokens of free prose.
pub fn extract_path_tokens(text: &str) -> Vec<&str> {
    let bytes = text.as_bytes();
    let run_end = |from: usize| from + bytes[from..].iter().take_while(|b| is_path_char(**b)).count();
    let mut tokens = Vec::new();
    let mut at = 0;
    while at < bytes.len() {
        if !is_path_char(bytes[at]) {
            at += 1;
            continue;
        }
        let first_end = run_end(at);
        let mut end = first_end;
        while bytes.get(end) == Some(&b'/') && run_end(end + 1) > end + 1 {
            end = run_end(end + 1);
        }
        if end > first_end {
            tokens.push(text[at..end].trim_end_matches('.'));
        }
        at = end.max(first_end);
    }
    tokens
}

/// True iff `trigger_glob` matches a path-like token of `kickoff_text`. A blank glob never matches, so a broken predicate makes a note less likely to ride.
pub fn trigger_matches_kickoff(trigger_glob: &str, kickoff_text: &str) -> bool {
    let glob = js_trim(trigger_glob);
    if glob.is_empty() {
        return false;
    }
    let glob = Glob::new(glob);
    extract_path_tokens(kickoff_text).into_iter().any(|token| glob.matches(token))
}

/// The pinned notes that ride this kickoff's pinned tier: every ungated note, every never-drop note, and a trigger-gated note whose glob matched.
pub fn partition_pinned_for_kickoff(pinned: &[ProjectMemoryEntry], kickoff_text: &str) -> Vec<ProjectMemoryEntry> {
    pinned
        .iter()
        .filter(|note| match note.trigger_glob.as_deref() {
            Some(glob) if !is_never_drop(note) => trigger_matches_kickoff(glob, kickoff_text),
            _ => true,
        })
        .cloned()
        .collect()
}

/// The resume-time dedup input: the pinned pool's `id@v<version>` pairs, sorted, as a JSON array. Invariant under the digest's own rotation and
/// truncation, so it changes only when a pinned note is added, removed or edited.
pub fn pinned_pool_identity_input(all_pinned: &[ProjectMemoryEntry]) -> String {
    let mut pairs: Vec<String> = all_pinned.iter().map(|note| format!("{}@v{}", note.id, note.version)).collect();
    pairs.sort();
    serde_json::to_string(&pairs).unwrap_or_else(|_| "[]".to_owned())
}
