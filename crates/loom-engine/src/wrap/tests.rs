use super::*;
use crate::corpus;
use crate::signature::text_signature;

fn full(id: &str, inner: &str) -> Vec<u16> {
    units(&format!("\n\n<pasted_content id=\"{id}\">\n{inner}\n</pasted_content id=\"{id}\">\n"))
}

fn bare(id: &str, inner: &str) -> Vec<u16> {
    units(&format!("<pasted_content id=\"{id}\">\n{inner}\n</pasted_content id=\"{id}\">"))
}

fn inner_of(u: &[u16], kind: WrapKind) -> Option<String> {
    parse_wrap(u, kind).map(|w| lossy(w.inner))
}

#[test]
fn the_full_wrap_parses_its_id_and_body() {
    // host.ts:497 PASTED_CONTENT_WRAP_RE
    assert_eq!(inner_of(&full("abc123", "hello"), WrapKind::Full).as_deref(), Some("hello"));
    assert_eq!(parse_wrap(&full("abc123", "hello"), WrapKind::Full).map(|w| w.id_len), Some(6));
    assert_eq!(inner_of(&full("a", ""), WrapKind::Full).as_deref(), Some(""));
    assert_eq!(inner_of(&full("Zz09", "line one\r\nline two\n"), WrapKind::Full).as_deref(), Some("line one\r\nline two\n"));
    // the closing tag is anchored at the end, so a body that quotes one keeps it
    let quoted = "x\n</pasted_content id=\"abc\">\ny";
    assert_eq!(inner_of(&full("abc", quoted), WrapKind::Full).as_deref(), Some(quoted));
}

#[test]
fn the_wrap_refuses_what_the_regex_refuses() {
    let good = "\n\n<pasted_content id=\"ab\">\nbody\n</pasted_content id=\"ab\">\n";
    assert!(parse_wrap(&units(good), WrapKind::Full).is_some());
    let bad = [
        good.replace("</pasted_content id=\"ab\">", "</pasted_content id=\"ac\">"),
        good.trim_end_matches('\n').to_owned(),
        format!("{good}\n"),
        good.replacen("\n\n<", "\n<", 1),
        good.replace("id=\"ab\">\nbody", "id=\"ab\">body"),
        good.replace("\"ab\"", "\"a-b\""),
        good.replace("\"ab\"", "\"\""),
        good.replace("\"ab\"", "\"éa\""),
        format!(" {good}"),
    ];
    for text in bad {
        assert!(parse_wrap(&units(&text), WrapKind::Full).is_none(), "{text:?}");
    }
    assert!(parse_wrap(&full("ab", "x"), WrapKind::Bare).is_none());
    assert!(parse_wrap(&bare("ab", "x"), WrapKind::Full).is_none());
    assert!(parse_wrap(&[], WrapKind::Full).is_none());
}

#[test]
fn the_bare_wrap_is_the_corpus_wrapped_text() {
    // echo-texts.json's last text, host.ts:745
    let texts = corpus::echo_texts();
    let wrapped = units(texts.last().map_or("", String::as_str));
    assert_eq!(inner_of(&wrapped, WrapKind::Bare).as_deref(), Some("wrapped"));
    assert_eq!(parse_wrap(&wrapped, WrapKind::Bare).map(|w| w.id_len), Some(6));
    assert!(parse_wrap(&wrapped, WrapKind::Full).is_none());
    let mut with_newline = wrapped.clone();
    with_newline.push(u16::from(b'\n'));
    assert!(parse_wrap(&with_newline, WrapKind::Bare).is_none());
}

#[test]
fn the_escape_puts_a_backslash_after_the_angle_bracket() {
    // host.ts:530, decision aeb62a82
    let esc = |s: &str| lossy(&escape_nested_tag(&units(s)));
    assert_eq!(esc("a <pasted_content id=\"x\"> b"), "a <\\pasted_content id=\"x\"> b");
    assert_eq!(esc("</pasted_content id=\"x\">"), "<\\/pasted_content id=\"x\">");
    assert_eq!(esc("<pasted_content<pasted_content"), "<\\pasted_content<\\pasted_content");
    assert_eq!(esc("<<pasted_content"), "<<\\pasted_content");
    assert_eq!(esc("<pasted"), "<pasted");
    assert_eq!(esc("pasted_content <"), "pasted_content <");
    assert_eq!(esc("<"), "<");
    assert_eq!(esc(""), "");
    // not injective, like the CLI's own: an already-escaped tag is left alone, so two inputs give one output
    assert_eq!(esc("<\\pasted_content"), "<\\pasted_content");
}

#[test]
fn a_wrap_is_recognized_for_the_text_trimmed_or_escaped() {
    // host.ts:511, 763 (decision 7c1487c8)
    let check = |inner: &str, intended: &str, kind: WrapKind| {
        let reported = if kind == WrapKind::Full { full("id1", inner) } else { bare("id1", inner) };
        is_recognized_wrap(&reported, &units(intended), kind)
    };
    for kind in [WrapKind::Full, WrapKind::Bare] {
        assert!(check("hello", "hello", kind));
        assert!(check("hello", "hello  \n", kind), "the engine trims trailing whitespace");
        assert!(!check("hello  ", "hello", kind));
        assert!(!check("hellO", "hello", kind));
        assert!(check("a <\\pasted_content id=\"x\"> b", "a <pasted_content id=\"x\"> b", kind));
        assert!(check("a <\\pasted_content id=\"x\"> b", "a <pasted_content id=\"x\"> b \n", kind));
        assert!(
            !check("a <pasted_content id=\"x\"> b", "a <\\pasted_content id=\"x\"> b", kind),
            "no reverse direction (decision aeb62a82)"
        );
        assert!(!check("", "x", kind));
    }
    assert!(!is_recognized_wrap(&units("hello"), &units("hello"), WrapKind::Full));
}

#[test]
fn a_late_echo_matches_by_raw_unwrapped_or_escaped_signature() {
    // host.ts:537-553 (card 3c8db740)
    let text = "a <pasted_content id=\"x\"> b";
    let entry = GiveUpEntrySignature { sig: text_signature(text), escaped_sig: signature_of_units(&escape_nested_tag(&units(text))) };
    let raw = text_signature(text);
    assert!(give_up_signature_matches(&entry, &raw, None));
    let wrapped = lossy(&full("id9", text));
    let unwrapped = give_up_signature_unwrap(&wrapped);
    assert_eq!(unwrapped, Some(raw.clone()));
    assert!(give_up_signature_matches(&entry, &text_signature(&wrapped), unwrapped.as_ref()));
    let escaped_wrapped = lossy(&full("id9", &lossy(&escape_nested_tag(&units(text)))));
    let escaped_unwrapped = give_up_signature_unwrap(&escaped_wrapped);
    assert!(give_up_signature_matches(&entry, &text_signature(&escaped_wrapped), escaped_unwrapped.as_ref()));
    assert!(!give_up_signature_matches(&entry, &text_signature("other"), give_up_signature_unwrap("other").as_ref()));
    // only a FULL wrap unwraps
    assert_eq!(give_up_signature_unwrap(&lossy(&bare("id9", text))), None);
}

#[test]
fn the_possible_duplicate_tag_is_idempotent_and_exactly_invertible() {
    // host.ts:395-436 (decision 78e4b3f2)
    assert_eq!(possible_duplicate_root_label("0123abcdef-rest"), "0123abcd");
    assert_eq!(possible_duplicate_root_label("0123ABCD"), fnv1a32("0123ABCD"));
    assert_eq!(possible_duplicate_root_label("0123abc"), fnv1a32("0123abc"));
    assert_eq!(possible_duplicate_root_label(""), fnv1a32(""));
    assert_eq!(possible_duplicate_root_label("0123abcg"), fnv1a32("0123abcg"));
    let framed = frame_possible_duplicate("hello", "0123abcdef");
    assert_eq!(framed, "[loom:possible-duplicate root:0123abcd] hello");
    assert_eq!(frame_possible_duplicate(&framed, "ffffffff-x"), "[loom:possible-duplicate root:ffffffff] hello");
    assert_eq!(strip_possible_duplicate_frame(&framed), "hello");
    for text in [
        "",
        "plain",
        "[loom:possible-duplicate root:0123abcd]x",
        "[loom:possible-duplicate root:0123ABCD] x",
        "[loom:possible-duplicate root:0123abc] x",
    ] {
        assert_eq!(strip_possible_duplicate_frame(text), text, "{text:?} carries no valid tag");
    }
    assert_eq!(strip_possible_duplicate_frame("[loom:possible-duplicate root:00000000] "), "");
    // only one tag comes off
    assert_eq!(
        strip_possible_duplicate_frame("[loom:possible-duplicate root:00000000] [loom:possible-duplicate root:11111111] x"),
        "[loom:possible-duplicate root:11111111] x"
    );
    assert_eq!(possible_duplicate_root_label("😀😀😀😀"), fnv1a32("😀😀😀😀"));
}
