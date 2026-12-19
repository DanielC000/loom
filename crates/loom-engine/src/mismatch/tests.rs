use super::*;
use crate::signature::text_signature;
use crate::text16::lossy;

const TAG: &str = "[loom:possible-duplicate root:0123abcd] ";

fn u(s: &str) -> Vec<u16> {
    units(s)
}

fn w(gen: u64, s: &str) -> WrittenTurn {
    WrittenTurn::new(gen, s)
}

fn full(id: &str, inner: &str) -> Vec<u16> {
    u(&format!("\n\n<pasted_content id=\"{id}\">\n{inner}\n</pasted_content id=\"{id}\">\n"))
}

fn bare(id: &str, inner: &str) -> Vec<u16> {
    u(&format!("<pasted_content id=\"{id}\">\n{inner}\n</pasted_content id=\"{id}\">"))
}

#[test]
fn the_unaccounted_count_is_what_neither_end_explains() {
    // host.ts:305
    assert_eq!(compute_unaccounted_intended(&u("abcXYZdef"), &u("abcdef"), 3), (0, 3));
    assert_eq!(compute_unaccounted_intended(&u("abcQQQg"), &u("abcdefg"), 3), (3, 1));
    assert_eq!(compute_unaccounted_intended(&u(""), &u("abc"), 0), (3, 0));
    assert_eq!(compute_unaccounted_intended(&u("abc"), &u("abc"), 3), (0, 0));
    // the suffix never reaches back into the common prefix
    assert_eq!(compute_unaccounted_intended(&u("aaa"), &u("aaaaa"), 3), (2, 0));
    assert_eq!(common_prefix_len(&u("ab😀c"), &u("ab😀d")), 4);
}

#[test]
fn accumulation_needs_the_length_sum_and_the_hash() {
    // host.ts:320 (decision c2c750a9)
    let window = [w(1, "aa"), w(2, "bb"), w(3, "cc")];
    let hash = |s: &str| text_signature(s).hash;
    let two = detect_composer_accumulation(4, hash("bbcc"), &window);
    assert_eq!(two.as_ref().map(|a| (a.confirmed, a.span_gens.clone(), a.concatenated.len)), Some((true, vec![2, 3], 4)));
    let three = detect_composer_accumulation(6, hash("aabbcc"), &window);
    assert_eq!(three.as_ref().map(|a| (a.confirmed, a.span_gens.clone())), Some((true, vec![1, 2, 3])));
    assert_eq!(two.map(|a| a.concatenated.hash), Some(hash("bbcc")));
    // a sum-matching span with the wrong hash is an unconfirmed candidate
    let wrong = detect_composer_accumulation(4, 0, &window);
    assert_eq!(wrong.as_ref().map(|a| (a.confirmed, a.span_gens.clone())), Some((false, vec![2, 3])));
    assert!(detect_composer_accumulation(5, hash("bbcc"), &window).is_none());
    assert!(detect_composer_accumulation(2, hash("cc"), &window).is_none(), "one turn is not an accumulation");
    // with an empty turn two spans sum alike: the smaller is the candidate
    let with_empty = [w(1, ""), w(2, "ab"), w(3, "cd")];
    let candidate = detect_composer_accumulation(4, 0, &with_empty);
    assert_eq!(candidate.map(|a| a.span_gens), Some(vec![2, 3]));
    assert!(detect_composer_accumulation(4, hash("abcd"), &[]).is_none());
}

#[test]
fn a_diverged_prior_is_the_prior_reported_text_joined_to_this_write() {
    // host.ts:341 (decision d005f55b)
    let hash = |s: &str| text_signature(s).hash;
    let prior = PriorReported { gen: 2, len: 5, hash: hash("AAAAA") };
    let hit = detect_composer_accumulation_over_diverged_prior(8, hash("AAAAAxyz"), &u("xyz"), Some(&prior));
    assert_eq!(hit, Some(DivergedPrior { prior_gen: 2, sum_of_lens: 8 }));
    assert!(detect_composer_accumulation_over_diverged_prior(9, hash("AAAAAxyz"), &u("xyz"), Some(&prior)).is_none());
    assert!(detect_composer_accumulation_over_diverged_prior(8, hash("AAAAAxyw"), &u("xyz"), Some(&prior)).is_none());
    assert!(detect_composer_accumulation_over_diverged_prior(8, hash("AAAAAxyz"), &u("xyz"), None).is_none());
    let astral = PriorReported { gen: 1, len: 2, hash: hash("😀") };
    assert!(detect_composer_accumulation_over_diverged_prior(3, hash("😀!"), &u("!"), Some(&astral)).is_some());
}

#[test]
fn a_substring_hit_names_the_newest_unless_an_older_one_is_the_framing() {
    // host.ts:370 (decision fce93534)
    let plain = find_recognized_substring(&u("XhelloY"), &[w(1, "hello"), w(2, "other")]);
    assert_eq!(plain.as_ref().map(|r| (r.gen, r.matched_len)), Some((1, 5)));
    assert_eq!(plain.map(|r| (lossy(&r.leading_remainder), lossy(&r.trailing_remainder))), Some(("X".to_owned(), "Y".to_owned())));
    let wrapped = bare("a1", "hello");
    let window = [w(1, "hello"), w(2, "ell")];
    assert_eq!(
        find_recognized_substring(&wrapped, &window).map(|r| r.gen),
        Some(1),
        "the framing-explained candidate beats the newer substring"
    );
    let mut spaced = wrapped.clone();
    spaced.extend(u("\n "));
    assert_eq!(find_recognized_substring(&spaced, &window).map(|r| r.gen), Some(1), "outer trailing whitespace is tolerated");
    let mut full_missing_newline = full("a1", "hello");
    full_missing_newline.pop();
    assert_eq!(find_recognized_substring(&full_missing_newline, &window).map(|r| r.gen), Some(1));
    let mut suffixed = wrapped;
    suffixed.push(u16::from(b'x'));
    assert_eq!(find_recognized_substring(&suffixed, &window).map(|r| r.gen), Some(2), "a non-whitespace suffix disqualifies it");
    assert!(find_recognized_substring(&u("hello"), &[w(1, "hello")]).is_none(), "an entry as long as the report is not a substring");
    assert!(find_recognized_substring(&u("abc"), &[w(1, "")]).is_none());
    assert!(find_recognized_substring(&u("abc"), &[]).is_none());
}

#[test]
fn a_stripped_duplicate_tag_is_a_wrapper_deficit() {
    // host.ts:442 (decision d005f55b)
    let intended = u(&format!("{TAG}hello"));
    assert_eq!(detect_possible_duplicate_wrapper_deficit(&u("hello"), &intended), Some(40));
    assert!(detect_possible_duplicate_wrapper_deficit(&u("hello!"), &intended).is_none());
    assert!(detect_possible_duplicate_wrapper_deficit(&u("hello"), &u("hello")).is_none());
    assert!(detect_possible_duplicate_wrapper_deficit(&u(""), &u(TAG)).is_some(), "a bare tag stripped to an empty report");
}

#[test]
fn a_prior_write_joined_to_the_stripped_current_text_is_a_wrapper_aware_fusion() {
    // host.ts:454 (decision c23e2869)
    let current = u(&format!("{TAG}CCC"));
    let window = [w(1, "AAA"), w(2, "BBB")];
    let after = detect_recognized_fusion_with_wrapper_stripped_current(&u("AAACCC"), &current, &window);
    assert_eq!(after, Some(WrapperAwareFusion { recognized_gen: 1, matched_len: 3, leading_remainder_len: 0, trailing_remainder_len: 3 }));
    let before = detect_recognized_fusion_with_wrapper_stripped_current(&u("CCCBBB"), &current, &window);
    assert_eq!(before, Some(WrapperAwareFusion { recognized_gen: 2, matched_len: 3, leading_remainder_len: 3, trailing_remainder_len: 0 }));
    assert!(detect_recognized_fusion_with_wrapper_stripped_current(&u("AAACCD"), &current, &window).is_none());
    assert!(detect_recognized_fusion_with_wrapper_stripped_current(&u("AAACCC"), &u("CCC"), &window).is_none(), "no tag to strip");
    assert!(detect_recognized_fusion_with_wrapper_stripped_current(&u("AAA"), &u(TAG), &[w(1, "AAA")]).is_none(), "a bare tag has no body");
    assert!(detect_recognized_fusion_with_wrapper_stripped_current(&u("CCC"), &current, &[w(1, "")]).is_none());
}

#[test]
fn engine_stripped_escapes_are_an_ansi_deficit() {
    // host.ts:479 (decision a640c110)
    assert_eq!(detect_ansi_escape_strip_deficit(&u("ab"), &u("a\u{1b}[31mb\u{1b}[0m")), Some(9));
    assert!(detect_ansi_escape_strip_deficit(&u("a b"), &u("a\u{1b}[31mb")).is_none());
    assert!(detect_ansi_escape_strip_deficit(&u("ab"), &u("ab")).is_none());
    assert!(detect_ansi_escape_strip_deficit(&u("a"), &u("a\u{1b}[1;2")).is_none(), "an unterminated escape is not stripped");
    assert_eq!(detect_ansi_escape_strip_deficit(&u("a"), &u("a\u{1b}[b")), Some(3), "ESC [ b is a complete sequence");
}

#[test]
fn a_task_notification_block_is_recognized_after_trimming() {
    // host.ts:489 (decision 41950a38)
    assert!(is_engine_task_notification_report(&u("\u{feff} <task-notification>x</task-notification>\n ")));
    assert!(!is_engine_task_notification_report(&u("x<task-notification></task-notification>")));
    assert!(!is_engine_task_notification_report(&u("<task-notification>x")));
    assert!(!is_engine_task_notification_report(&u("")));
}

#[test]
fn one_dropped_unit_inside_the_wrap_is_named_with_its_place() {
    // host.ts:569 (card b1cc4f01)
    let dropped = |inner: &str, intended: &str| detect_wrap_single_char_deficit(&full("ab", inner), &u(intended));
    assert_eq!(dropped("hllo", "hello"), Some((1, u16::from(b'e'))));
    assert_eq!(dropped("hell", "hello"), Some((4, u16::from(b'o'))));
    assert_eq!(dropped("ello", "hello"), Some((0, u16::from(b'h'))));
    assert!(dropped("hlo", "hello").is_none());
    assert!(dropped("hxllo", "hello").is_none());
    assert!(dropped("hello", "hello").is_none());
    assert!(dropped("", "").is_none());
    assert_eq!(dropped("", "x"), Some((0, u16::from(b'x'))));
    assert!(detect_wrap_single_char_deficit(&u("hllo"), &u("hello")).is_none());
}

#[test]
fn one_or_two_extra_units_inside_the_wrap_are_named_or_declined_with_a_reason() {
    // host.ts:599 (cards ff871b77, 79999395)
    let excess = |inner: &str, intended: &str| detect_wrap_small_excess(&full("ab", inner), &u(intended));
    assert_eq!(excess("heXllo", "hello"), SmallExcess::Found { excess_index: 2, excess_chars: Content::from("X") });
    assert_eq!(excess("heXYllo", "hello"), SmallExcess::Found { excess_index: 2, excess_chars: Content::from("XY") });
    assert_eq!(excess("helloXY", "hello"), SmallExcess::Found { excess_index: 5, excess_chars: Content::from("XY") });
    assert_eq!(excess("Xhello", "hello"), SmallExcess::Found { excess_index: 0, excess_chars: Content::from("X") });
    for (inner, delta) in [("XYZhello", 3), ("hello", 0), ("hell", -1)] {
        assert_eq!(
            excess(inner, "hello"),
            SmallExcess::Declined(SmallExcessDecline::ExcessLenOutOfRange { wrap_id_len: 2, inner_len: inner.len(), excess_len: delta })
        );
    }
    assert_eq!(
        excess("hXellYo", "hello"),
        SmallExcess::Declined(SmallExcessDecline::NonContiguousPlacement {
            wrap_id_len: 2,
            inner_len: 7,
            excess_len: 2,
            common_prefix_len: 1,
            common_suffix_len: 1
        })
    );
    assert_eq!(detect_wrap_small_excess(&u("heXllo"), &u("hello")), SmallExcess::Declined(SmallExcessDecline::RegexNoMatch));
}

#[test]
fn a_same_length_body_that_differs_names_the_first_difference() {
    // host.ts:629 (decision dccb6290)
    assert_eq!(detect_wrap_content_divergence(&full("ab", "heLlo"), &u("hello")), Some((2, u16::from(b'L'), u16::from(b'l'))));
    assert!(detect_wrap_content_divergence(&full("ab", "hello"), &u("hello")).is_none());
    assert!(detect_wrap_content_divergence(&full("ab", "hell"), &u("hello")).is_none());
    assert!(detect_wrap_content_divergence(&u("heLlo"), &u("hello")).is_none());
}

#[test]
fn a_wrapped_prior_write_needs_the_inner_and_the_stripped_current_to_match_one_entry() {
    // host.ts:647 (decisions dc92f4b6, 1c7a5e12)
    let current = u(&format!("{TAG}hello"));
    let window = [w(1, "hello"), w(2, "world")];
    let find = |reported: &[u16], current: &[u16], window: &[WrittenTurn], kind, resolved: &[u64], echoed: &[u64]| {
        find_recognized_wrap_of_prior_write(reported, current, window, kind, resolved, echoed)
    };
    let hit = find(&full("ab", "hello"), &current, &window, WrapKind::Full, &[], &[]);
    assert_eq!(hit, Some(WrapReplay { gen: 1, matched_len: 5 }));
    assert_eq!(find(&bare("ab", "hello"), &current, &window, WrapKind::Bare, &[], &[]), Some(WrapReplay { gen: 1, matched_len: 5 }));
    assert!(find(&bare("ab", "hello"), &current, &window, WrapKind::Full, &[], &[]).is_none(), "the framing must be the asked-for one");
    assert!(
        find(&full("ab", "hello"), &u("hello"), &window, WrapKind::Full, &[], &[]).is_none(),
        "an untagged current carries nothing to prove"
    );
    assert!(
        find(&full("ab", "world"), &current, &window, WrapKind::Full, &[], &[]).is_none(),
        "the current text must match the same entry"
    );
    assert!(find(&u("hello"), &current, &window, WrapKind::Full, &[], &[]).is_none());
    // an unresolved older entry beats a resolved newer one; with none unresolved the newest resolved is the fallback
    let twins = [w(1, "hello"), w(2, "hello")];
    assert_eq!(find(&full("ab", "hello"), &current, &twins, WrapKind::Full, &[], &[]).map(|r| r.gen), Some(2));
    assert_eq!(find(&full("ab", "hello"), &current, &twins, WrapKind::Full, &[2], &[]).map(|r| r.gen), Some(1));
    assert_eq!(find(&full("ab", "hello"), &current, &twins, WrapKind::Full, &[], &[2]).map(|r| r.gen), Some(1));
    assert_eq!(find(&full("ab", "hello"), &current, &twins, WrapKind::Full, &[1, 2], &[]).map(|r| r.gen), Some(2));
    assert_eq!(find(&full("ab", "hello"), &current, &twins, WrapKind::Full, &[1], &[2]).map(|r| r.gen), Some(2));
    // an entry with trailing whitespace matches the engine-trimmed body
    assert_eq!(find(&full("ab", "hello"), &current, &[w(1, "hello  ")], WrapKind::Full, &[], &[]).map(|r| r.gen), Some(1));
    assert!(find(&full("ab", "hello"), &current, &[w(1, "")], WrapKind::Full, &[], &[]).is_none());
}

#[test]
fn the_unresolved_prior_entry_search_skips_resolved_and_echo_confirmed_turns() {
    // host.ts:714 (decision 437daade)
    let window = [w(1, "hello"), w(2, "hello"), w(3, "other")];
    let reported = full("ab", "hello");
    let pick = |resolved: &[u64], echoed: &[u64]| {
        find_most_recent_unresolved_prior_entry_accepted(&reported, &window, WrapKind::Full, resolved, echoed).map(|e| e.gen)
    };
    assert_eq!(pick(&[], &[]), Some(2));
    assert_eq!(pick(&[2], &[]), Some(1));
    assert_eq!(pick(&[], &[2]), Some(1));
    assert_eq!(pick(&[1, 2], &[]), None);
    assert_eq!(pick(&[1], &[2]), None);
    let bare_reported = bare("ab", "hello");
    assert!(find_most_recent_unresolved_prior_entry_accepted(&bare_reported, &window, WrapKind::Full, &[], &[]).is_none());
    assert_eq!(find_most_recent_unresolved_prior_entry_accepted(&bare_reported, &window, WrapKind::Bare, &[], &[]).map(|e| e.gen), Some(2));
}

#[test]
fn a_dropped_unit_is_classified_without_disclosing_it() {
    // host.ts:781 (card b1cc4f01)
    let table = [
        (0xd800, "surrogate-half"),
        (0xdbff, "surrogate-half"),
        (0xdc00, "surrogate-half"),
        (0xdfff, "surrogate-half"),
        (0xd7ff, "non-ascii"),
        (0xe000, "non-ascii"),
        (0x20, "whitespace"),
        (0x09, "whitespace"),
        (0x0a, "newline"),
        (0x0d, "newline"),
        (0x00, "control"),
        (0x0b, "control"),
        (0x1f, "control"),
        (0x7f, "control"),
        (0x21, "ascii-printable"),
        (0x7e, "ascii-printable"),
        (u16::from(b'a'), "ascii-printable"),
        (0x80, "non-ascii"),
        (0x4e2d, "non-ascii"),
    ];
    for (unit, want) in table {
        assert_eq!(classify_dropped_char(unit), want, "{unit:#x}");
    }
}

#[test]
fn extra_units_are_classified_by_repeat_first_then_by_class() {
    // host.ts:800 (card ff871b77)
    let class = |excess: &str, intended: &str, at: usize| classify_excess_chars(&u(excess), &u(intended), at);
    assert_eq!(class("bc", "abcd", 3), "local-duplicate-preceding");
    assert_eq!(class("12", "ab12", 2), "local-duplicate-following");
    assert_eq!(class("aa", "aaaa", 2), "local-duplicate-preceding", "the preceding repeat is checked first");
    assert_eq!(class("  ", "xyz", 0), "whitespace");
    assert_eq!(class(" \n", "xyz", 0), "mixed");
    assert_eq!(class("\r\n", "xyz", 0), "newline");
    assert_eq!(class("é中", "xyz", 0), "non-ascii");
    assert_eq!(class("a", "zz", 0), "ascii-printable");
    assert_eq!(class("😀", "xyz", 0), "surrogate-half", "a pair classifies by its first unit, as one character");
    assert_eq!(class("😀😀", "xyz", 0), "surrogate-half");
    assert_eq!(class("😀a", "xyz", 0), "mixed");
    assert_eq!(class("x", "ab", 9), "ascii-printable", "an index past the end clamps");
}
