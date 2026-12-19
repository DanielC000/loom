use super::*;
use crate::corpus;

const SOURCES: [(&str, &str); 14] = [
    ("argv.rs", include_str!("../argv.rs")),
    ("boot_mode.rs", include_str!("../boot_mode.rs")),
    ("classify.rs", include_str!("../classify.rs")),
    ("cmdline.rs", include_str!("../cmdline.rs")),
    ("dialog.rs", include_str!("../dialog.rs")),
    ("disallow.rs", include_str!("../disallow.rs")),
    ("env.rs", include_str!("../env.rs")),
    ("mismatch.rs", include_str!("../mismatch.rs")),
    ("modes.rs", include_str!("../modes.rs")),
    ("screen.rs", include_str!("../screen.rs")),
    ("signature.rs", include_str!("../signature.rs")),
    ("text16.rs", include_str!("../text16.rs")),
    ("wrap.rs", include_str!("../wrap.rs")),
    ("lib.rs", include_str!("../lib.rs")),
];

#[test]
fn the_echo_corpus_shows_what_the_ts_shows() {
    // host.ts:253 against expected.json `echo`, written by the TS functions
    let texts = corpus::echo_texts();
    let expected = corpus::expected();
    let want: Vec<&str> = expected["echo"].as_array().map(|a| a.iter().filter_map(|v| v.as_str()).collect()).unwrap_or_default();
    assert_eq!(texts.len(), 9);
    assert_eq!(want.len(), texts.len());
    for (text, want) in texts.iter().zip(want) {
        assert_eq!(redacted_excerpt(text, ContentLogging::Off), want, "{text:?}");
    }
}

#[test]
fn fnv1a32_matches_the_published_vectors() {
    // the FNV-1a 32-bit reference vectors, independent of the TS
    assert_eq!(fnv1a32(""), "811c9dc5");
    assert_eq!(fnv1a32("a"), "e40c292c");
    assert_eq!(fnv1a32("foobar"), "bf9cf968");
}

#[test]
fn the_hash_and_length_are_over_utf16_code_units() {
    // host.ts:206 `charCodeAt`, 229 `text.length`: a surrogate pair is two units
    let sig = text_signature("😀");
    assert_eq!(sig.len, 2);
    assert_eq!(sig.hash, fnv1a32_units(&[0xd83d, 0xde00]));
    assert_eq!(text_signature("emoji 😀 pair and ZWJ 👨\u{200d}👩\u{200d}👧 family").len, 37);
    assert_eq!(text_signature("日本語").len, 3);
}

#[test]
fn continue_extends_a_hash_without_the_prefix_text() {
    // host.ts:217 `fnv1a32Continue(fnv1a32(A), B) == fnv1a32(A + B)`; the seed is the u32 value of the prior hash
    for (a, b) in [("", "x"), ("abc", "def"), ("😀", "tail ✓"), ("line one\nline two\r\n", "")] {
        assert_eq!(fnv1a32_continue(text_signature(a).hash, b), fnv1a32(&format!("{a}{b}")), "{a:?} + {b:?}");
    }
    // the seed is the prior hash itself: 0 is not the FNV offset basis, and a different seed gives a different hash
    assert_ne!(fnv1a32_continue(0, "ab"), fnv1a32("ab"));
    assert_ne!(fnv1a32_continue(1, "ab"), fnv1a32_continue(0, "ab"));
    assert_eq!(fnv1a32_continue(0x811c_9dc5, "ab"), fnv1a32("ab"));
}

#[test]
fn a_hash_string_parses_only_as_exactly_eight_hex_digits() {
    assert_eq!(parse_hash_hex("811c9dc5"), Some(0x811c_9dc5));
    assert_eq!(parse_hash_hex("0000000f"), Some(15));
    assert_eq!(parse_hash_hex("FFFFFFFF"), Some(u32::MAX));
    for bad in ["", "f", "811c9dc", "811c9dc55", "811c9dcg", "-811c9dc", "+811c9dc", " 811c9dc", "0x811c9d"] {
        assert_eq!(parse_hash_hex(bad), None, "{bad:?}");
    }
}

#[test]
fn the_hash_shows_from_eight_units_not_eight_characters() {
    // host.ts:236 REDACTED_EXCERPT_MIN_HASH_LEN, 255: `excerpt.length`
    assert_eq!(redacted_excerpt("1234567", ContentLogging::Off), "<redacted len=7>");
    assert_eq!(redacted_excerpt("", ContentLogging::Off), "<redacted len=0>");
    assert_eq!(redacted_excerpt("12345678", ContentLogging::Off), format!("<redacted len=8 hash={}>", fnv1a32("12345678")));
    // four characters, eight units
    assert_eq!(redacted_excerpt("😀😀😀😀", ContentLogging::Off), format!("<redacted len=8 hash={}>", fnv1a32("😀😀😀😀")));
    // three characters, six units
    assert_eq!(redacted_excerpt("😀😀😀", ContentLogging::Off), "<redacted len=6>");
}

#[test]
fn the_default_display_never_carries_the_text() {
    let secret = "super-secret-token-value \"q\" \n tail";
    let shown = redacted_excerpt(secret, ContentLogging::Off);
    assert!(shown.starts_with("<redacted len="), "{shown}");
    assert!(!shown.contains("secret") && !shown.contains("tail"), "{shown}");
    for text in corpus::echo_texts() {
        let shown = redacted_excerpt(&text, ContentLogging::Off);
        assert!(shown.len() < 40 && shown.starts_with("<redacted len="), "{shown}");
    }
}

#[test]
fn the_opt_in_shows_the_json_of_the_text_at_any_length() {
    // host.ts:254 `JSON.stringify`
    assert_eq!(redacted_excerpt("hi", ContentLogging::On), "\"hi\"");
    assert_eq!(
        redacted_excerpt("a\"b\\c\n\r\t\u{8}\u{c}\u{1}\u{1f}\u{7f}é😀\u{2028}", ContentLogging::On),
        "\"a\\\"b\\\\c\\n\\r\\t\\b\\f\\u0001\\u001f\u{7f}é😀\u{2028}\""
    );
    assert_eq!(redacted_excerpt("", ContentLogging::On), "\"\"");
}

#[test]
fn the_opt_in_is_the_typed_flag() {
    // the caller reads `LOOM_LOG_MESSAGE_CONTENT` once into its typed environment flag (crates/loom/src/env.rs `flag()`); only `true` opens it
    assert_eq!(ContentLogging::from(true), ContentLogging::On);
    assert_eq!(ContentLogging::from(false), ContentLogging::Off);
}

fn builds_redacted_display(text: &str) -> bool {
    text.contains("<redacted")
}

fn reads_environment(text: &str) -> bool {
    text.contains("std::env") || text.contains("env::var")
}

#[test]
fn only_the_signature_module_builds_the_redacted_display() {
    // A hand-built `<redacted` display elsewhere would bypass the opt-in. This does NOT see a `format!`/`{:?}` of content: for a verdict, that
    // is covered by `Content`'s redacting Debug and the tests that format a verdict (`debug_of_a_verdict_never_carries_the_text`,
    // `content_debug_prints_the_redacted_form_and_never_the_units`); a deliberate read through `Deref`/`units()` is not covered at all.
    // Gap: a source file added later is not scanned until it is listed in SOURCES.
    let outside: Vec<&str> =
        SOURCES.iter().filter(|(name, text)| *name != "signature.rs" && builds_redacted_display(text)).map(|(n, _)| *n).collect();
    assert!(outside.is_empty(), "{outside:?}");
    let owner = SOURCES.iter().find(|(name, _)| *name == "signature.rs").map(|(_, t)| *t).unwrap_or("");
    assert!(builds_redacted_display(owner));
    assert!(builds_redacted_display("format!(\"<redacted len={}>\", n)"));
}

#[test]
fn a_lone_surrogate_changes_the_hash_and_the_json_escape() {
    // TS "abcdefg\ud83d": 8 units, hash 2168ccbe (captured from the frozen host.ts redactedExcerpt); the unit entry point keeps the lone half
    let lone: Vec<u16> = "abcdefg".encode_utf16().chain([0xd83d]).collect();
    assert_eq!(redacted_excerpt_units(&lone, ContentLogging::Off), "<redacted len=8 hash=2168ccbe>");
    // a `&str` cannot hold it: the lossy form hashes differently, which is why the units entry point exists
    assert_ne!(redacted_excerpt("abcdefg\u{fffd}", ContentLogging::Off), redacted_excerpt_units(&lone, ContentLogging::Off));
    assert_eq!(redacted_excerpt_units(&lone, ContentLogging::On), "\"abcdefg\\ud83d\"");
    assert_eq!(redacted_excerpt_units(&[0xde01, 0x61], ContentLogging::On), "\"\\ude01a\"");
    // a valid pair is the character, not two escapes
    assert_eq!(redacted_excerpt_units(&[0xd83d, 0xde00], ContentLogging::On), "\"😀\"");
}

#[test]
fn a_remainder_over_eighty_units_is_cut_and_ellipsised_before_it_is_measured() {
    // host.ts:10584 `s.length > 80 ? `${s.slice(0, 80)}…` : s`, then redactedExcerpt
    let at = |n: usize| Content::from("a".repeat(n).as_str());
    assert_eq!(at(80).display_remainder(ContentLogging::Off), redacted_excerpt(&"a".repeat(80), ContentLogging::Off));
    let cut = format!("{}…", "a".repeat(80));
    assert_eq!(at(81).display_remainder(ContentLogging::Off), format!("<redacted len=81 hash={}>", fnv1a32(&cut)));
    assert_eq!(at(500).display_remainder(ContentLogging::Off), at(81).display_remainder(ContentLogging::Off));
    assert_eq!(at(81).display_remainder(ContentLogging::On), format!("\"{cut}\""));
    assert_ne!(at(81).display_remainder(ContentLogging::Off), at(81).display(ContentLogging::Off));
    assert_eq!(at(3).display_remainder(ContentLogging::Off), "<redacted len=3>");
}

#[test]
fn content_debug_prints_the_redacted_form_and_never_the_units() {
    let secret = "SENTINEL-secret-value";
    let shown = format!("{:?}", Content::from(secret));
    assert_eq!(shown, redacted_excerpt(secret, ContentLogging::Off));
    assert!(!shown.contains("SENTINEL") && !shown.contains("83, 69"), "{shown}");
    assert_eq!(format!("{:?}", Content::from("short")), "<redacted len=5>");
    assert_eq!(format!("{:?}", Content::from_units(vec![0x2603])), "<redacted len=1>", "one unit is as redacted as many");
    // a signature of a short text shows no hash, as the display does
    assert_eq!(format!("{:?}", text_signature("abc")), "<redacted len=3>");
    assert!(format!("{:?}", text_signature("abcdefgh")).contains(&fnv1a32("abcdefgh")));
}

#[test]
fn no_screen_or_echo_code_reads_the_environment() {
    // the opt-in is read at the call boundary: these modules take the value and never touch `std::env`
    let readers: Vec<&str> = SOURCES
        .iter()
        .filter(|(n, _)| ["signature.rs", "screen.rs", "dialog.rs", "mismatch.rs", "classify.rs", "wrap.rs", "text16.rs"].contains(n))
        .filter(|(_, text)| reads_environment(text))
        .map(|(n, _)| *n)
        .collect();
    assert!(readers.is_empty(), "{readers:?}");
    assert!(reads_environment("let v = std::env::var(\"LOOM_LOG_MESSAGE_CONTENT\");"));
}
