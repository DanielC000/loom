use super::*;
use crate::corpus;
use crate::mismatch::{classify_dropped_char, SmallExcessDecline};
use crate::signature::{fnv1a32, text_signature};

const TAG: &str = "[loom:possible-duplicate root:0123abcd] ";

fn ring(turns: &[(u64, &str)]) -> Vec<WrittenTurn> {
    turns.iter().map(|&(gen, text)| WrittenTurn::new(gen, text)).collect()
}

fn full(id: &str, inner: &str) -> String {
    format!("\n\n<pasted_content id=\"{id}\">\n{inner}\n</pasted_content id=\"{id}\">\n")
}

fn bare(id: &str, inner: &str) -> String {
    format!("<pasted_content id=\"{id}\">\n{inner}\n</pasted_content id=\"{id}\">")
}

struct Case<'a> {
    reported: String,
    ring: Vec<WrittenTurn>,
    prior: Option<PriorReported>,
    resolved: &'a [u64],
    echoed: &'a [u64],
    own: bool,
}

/// The echo `reported` of the last turn in `turns`, whose text is the intended one.
fn case<'a>(reported: &str, turns: &[(u64, &str)]) -> Case<'a> {
    Case { reported: reported.to_owned(), ring: ring(turns), prior: None, resolved: &[], echoed: &[], own: false }
}

impl Case<'_> {
    fn run(&self) -> Verdict {
        let current = self.ring.last().map_or(0, |t| t.gen);
        let intended = self.ring.last().map_or(String::new(), |t| String::from_utf16_lossy(&t.text));
        classify_prompt_mismatch(&MismatchInput {
            reported: &self.reported,
            intended: &intended,
            current_gen: current,
            recent_written: &self.ring,
            prior_reported: self.prior.as_ref(),
            resolved_gens: self.resolved,
            echo_confirmed_gens: self.echoed,
            intended_is_own_notice: self.own,
            chunk_units: 1024,
        })
    }

    fn classified(&self) -> (Classified, Vec<u64>) {
        let verdict = self.run();
        match verdict.outcome {
            Outcome::Classified(c) => (*c, verdict.resolved_marks),
            Outcome::Suppressed(why) => panic!("suppressed: {why:?}"),
        }
    }

    fn arm(&self) -> Arm {
        self.classified().0.arm
    }

    fn diag(&self) -> Diagnostics {
        self.run().diagnostics
    }

    fn suppressed(&self) -> Option<Suppression> {
        match self.run().outcome {
            Outcome::Suppressed(why) => Some(why),
            Outcome::Classified(_) => None,
        }
    }
}

#[test]
fn a_confirmed_accumulation_is_a_fusion_unless_the_text_is_a_replay() {
    // host.ts:10849 `replayedEntry === undefined && accumulation?.confirmed`
    let (c, marks) = case("bbcc", &[(1, "aa"), (2, "bb"), (3, "cc")]).classified();
    assert_eq!(c.arm, Arm::ConfirmedFusion);
    assert_eq!(c.confirmed_fusion.map(|f| f.span_gens), Some(vec![2, 3]));
    assert!(marks.contains(&2) && marks.contains(&3), "{marks:?}");
    // the same accumulation, but the report is also an earlier write verbatim: a replay, not a fusion
    let (c, marks) = case("abab", &[(1, "abab"), (2, "ab"), (3, "ab")]).classified();
    assert_eq!(c.arm, Arm::FallbackReplayAwaitingResolution);
    assert!(c.confirmed_fusion.is_none());
    assert!(case("abab", &[(1, "abab"), (2, "ab"), (3, "ab")]).diag().accumulation.is_some_and(|a| a.confirmed));
    assert_eq!(marks, vec![1]);
}

#[test]
fn a_hash_less_accumulation_is_not_a_fusion() {
    let c = case("bbXX", &[(1, "aa"), (2, "bb"), (3, "cc")]);
    assert_eq!(c.diag().accumulation.map(|a| a.confirmed), Some(false));
    assert_eq!(c.arm(), Arm::FallbackUnrecognized);
}

#[test]
fn the_prior_reported_text_plus_this_write_is_a_diverged_prior() {
    // host.ts:10862
    let mut c = case("AAAyy", &[(1, "x"), (2, "yy")]);
    c.prior = Some(PriorReported { gen: 1, len: 3, hash: text_signature("AAA").hash });
    let (classified, _) = c.classified();
    assert_eq!(classified.arm, Arm::ConfirmedDivergedPrior);
    assert_eq!(classified.confirmed_diverged_prior.map(|d| d.prior_gen), Some(1));
    // without the prior signature the same echo is only a recognised offset insertion
    c.prior = None;
    assert_eq!(c.arm(), Arm::FallbackBenignOffsetInsertion);
}

#[test]
fn the_confirmed_arms_keep_their_precedence() {
    // host.ts:10849-10896: each later confirmed arm yields to every earlier one
    // wrapper deficit alone, then with the report also a verbatim earlier write
    let tagged = format!("{TAG}hello");
    let (c, _) = case("hello", &[(1, "z"), (2, tagged.as_str())]).classified();
    assert_eq!((c.arm, c.confirmed_wrapper_deficit_tag_len, c.explained_benign), (Arm::ConfirmedWrapperDeficit, Some(40), None));
    let replay = case("hello", &[(1, "hello"), (2, tagged.as_str())]);
    let (c, marks) = replay.classified();
    assert_eq!((c.arm, c.explained_benign), (Arm::ConfirmedWrapperDeficit, Some(ExplainedBenign::WrapperDeficit)));
    assert_eq!((replay.diag().replayed.map(|r| r.gen), marks), (Some(1), vec![1]));
    // an ANSI strip is record-only and outranks the wrapper-aware fusion beneath it
    let (c, _) = case("ab", &[(1, "q"), (2, "a\u{1b}[31mb")]).classified();
    assert_eq!((c.arm, c.confirmed_ansi_strip_len, c.record_only_eligible), (Arm::ConfirmedAnsiStrip, Some(5), true));
    // wrapper-aware fusion
    let tagged_c = format!("{TAG}CCC");
    let (c, marks) = case("AAACCC", &[(1, "AAA"), (2, tagged_c.as_str())]).classified();
    assert_eq!(c.arm, Arm::ConfirmedWrapperAwareFusion);
    assert_eq!(marks, vec![1, 2]);
}

#[test]
fn a_wrapped_echo_of_a_prior_write_with_a_tagged_current_is_a_confirmed_wrap_replay() {
    // host.ts:10896 (decisions dc92f4b6, 1c7a5e12)
    let tagged = format!("{TAG}hello");
    let turns = [(1, "hello"), (2, tagged.as_str())];
    for (reported, kind) in [(full("ab", "hello"), WrapKind::Full), (bare("ab", "hello"), WrapKind::Bare)] {
        let (c, marks) = case(&reported, &turns).classified();
        assert_eq!(c.arm, Arm::ConfirmedPastedContentWrapReplay, "{kind:?}");
        assert_eq!(c.confirmed_wrap_replay.map(|(r, k)| (r.gen, k)), Some((1, kind)));
        assert_eq!(marks, vec![1, 2]);
    }
}

#[test]
fn a_wrapped_echo_of_an_earlier_write_without_a_tag_awaits_resolution() {
    // host.ts:11118-11124 (decision 437daade)
    let turns = [(1, "hello"), (2, "world")];
    let echo = case(&bare("ab", "hello"), &turns);
    let (c, marks) = echo.classified();
    assert_eq!(c.arm, Arm::FallbackWrappedReplayAwaitingResolution);
    assert_eq!(
        (echo.diag().identical_bare.map(|i| (i.gen, i.text_len, i.is_immediate_prior, i.wrap_id_len)), marks),
        (Some((1, 5, true, Some(2))), vec![1])
    );
    let echo = case(&full("ab", "hello"), &turns);
    assert_eq!(echo.arm(), Arm::FallbackFullWrappedReplayAwaitingResolution);
    assert!(echo.arm().awaits_resolution() && echo.diag().identical_full.is_some());
}

#[test]
fn a_verbatim_earlier_write_awaits_resolution() {
    // host.ts:11113
    let echo = case("hello", &[(1, "hello"), (2, "world")]);
    let (c, marks) = echo.classified();
    assert_eq!(c.arm, Arm::FallbackReplayAwaitingResolution);
    assert_eq!(echo.diag().replayed.map(|r| (r.gen, r.is_immediate_prior)), Some((1, true)));
    assert_eq!(marks, vec![1]);
    assert!(c.has_prior_entry && !c.unmatchable);
    let echo = case("a1", &[(1, "a1"), (2, "b2"), (3, "c3")]);
    assert_eq!(echo.diag().replayed.map(|r| (r.gen, r.is_immediate_prior)), Some((1, false)));
    // a single-entry ring has no prior entry
    let (c, _) = case("zzz", &[(1, "world")]).classified();
    assert!(!c.has_prior_entry);
}

#[test]
fn an_unmatchable_echo_is_unrecognized_and_small_ones_record_only() {
    // host.ts:11236-11268 (decision d1ac9fed)
    let (c, _) = case("hellX world", &[(1, "aa"), (2, "hello world")]).classified();
    assert_eq!(
        (c.arm, c.unmatchable, c.unaccounted_intended, c.small_unrecognized, c.record_only_eligible),
        (Arm::FallbackUnrecognized, true, Some(1), false, false)
    );
    // a pure extra tail of 1..=96 units is small
    for extra in [1usize, 96] {
        let (c, _) = case(&format!("hello world{}", "!".repeat(extra)), &[(1, "aa"), (2, "hello world")]).classified();
        assert!(c.small_unrecognized && c.record_only_eligible, "{extra}");
    }
    let (c, _) = case(&format!("hello world{}", "!".repeat(97)), &[(1, "aa"), (2, "hello world")]).classified();
    assert!(!c.small_unrecognized && !c.record_only_eligible);
    // the unaccounted bound is 64
    let a64 = "a".repeat(64);
    let (c, _) = case(&"Z".repeat(70), &[(1, "q"), (2, a64.as_str())]).classified();
    assert_eq!((c.unaccounted_intended, c.small_unrecognized), (Some(64), true));
    let a65 = "a".repeat(65);
    let (c, _) = case(&"Z".repeat(100), &[(1, "q"), (2, a65.as_str())]).classified();
    assert_eq!((c.unaccounted_intended, c.small_unrecognized), (Some(65), false));
    // a shorter or equal-length report is never small
    let (c, _) = case("hellX world", &[(1, "q"), (2, "hello world")]).classified();
    assert!(!c.small_unrecognized);
    let (c, _) = case("hello wor", &[(1, "q"), (2, "hello world")]).classified();
    assert!(!c.small_unrecognized);
}

#[test]
fn a_disqualifying_control_character_or_a_recognized_write_keeps_a_small_echo_loud() {
    // the chunk-seam form feed (decision 2b57b5a9) must never read as benign-small
    for control in ['\u{0c}', '\u{00}', '\u{08}', '\u{0b}', '\u{0e}', '\u{1f}', '\u{7f}'] {
        let (c, _) = case(&format!("hello world{control}"), &[(1, "aa"), (2, "hello world")]).classified();
        assert!(c.has_disqualifying_control_char && !c.small_unrecognized && !c.record_only_eligible, "{control:?}");
    }
    for ok in ['\t', '\n', '\r', ' '] {
        let (c, _) = case(&format!("hello world{ok}"), &[(1, "aa"), (2, "hello world")]).classified();
        assert!(!c.has_disqualifying_control_char, "{ok:?}");
    }
    // condition 5: the report contains an earlier write, so it names a recognized substring and stays loud
    let echo = case("hello world and AAA", &[(1, "AAA"), (2, "hello world")]);
    let (c, _) = echo.classified();
    assert!(echo.diag().unmatched_recognized.is_some() && !c.small_unrecognized && c.arm == Arm::FallbackUnrecognized);
}

#[test]
fn small_offsets_are_benign_and_record_only_but_an_empty_report_is_not() {
    // host.ts:10783-10785 (decision 00b5066e), 11267
    let (c, _) = case("XXhello", &[(1, "aa"), (2, "hello")]).classified();
    assert_eq!((c.arm, c.offset_insertion, c.record_only_eligible), (Arm::FallbackBenignOffsetInsertion, true, true));
    for (reported, arm) in [
        ("hell", Arm::FallbackBenignOffsetOmission),
        ("hel", Arm::FallbackBenignOffsetOmission),
        ("he", Arm::FallbackUnrecognized),
        ("", Arm::FallbackUnrecognized),
    ] {
        assert_eq!(case(reported, &[(1, "aa"), (2, "hello")]).arm(), arm, "{reported:?}");
    }
    let (c, _) = case("", &[(1, "aa"), (2, "hi")]).classified();
    assert_eq!((c.arm, c.offset_omission, c.record_only_eligible), (Arm::FallbackBenignOffsetOmission, true, false));
    // insertion is an `endsWith`, not a `contains`
    assert_eq!(case("helloXX", &[(1, "aa"), (2, "hello")]).arm(), Arm::FallbackUnrecognized);
    // a recognized earlier write in the report outranks the offset reading
    let echo = case("XAAhello", &[(1, "AA"), (2, "hello")]);
    let (c, _) = echo.classified();
    assert_eq!((c.arm, c.offset_insertion, echo.diag().unmatched_recognized.is_some()), (Arm::FallbackUnrecognized, true, true));
}

#[test]
fn explained_echoes_are_suppressed() {
    // host.ts:10717-10723, 10787
    let mut own = case("zzz", &[(1, "aa"), (2, "hello")]);
    own.own = true;
    assert_eq!(own.suppressed(), Some(Suppression::OwnNotice));
    assert_eq!(case("a  b\r\nc", &[(1, "q"), (2, "a b\nc")]).suppressed(), Some(Suppression::BenignWhitespaceRerender));
    assert_eq!(case("a\tb", &[(1, "q"), (2, "a b")]).suppressed(), Some(Suppression::BenignWhitespaceRerender));
    assert_eq!(case("ab", &[(1, "q"), (2, "a b")]).suppressed(), None, "whitespace removal is a loss");
    for prefix in ["[Pasted text #1]", "[Pasted text #12 +34 lines]", "[Pasted text #1][Pasted text #2 +3 lines]"] {
        assert_eq!(
            case(&format!("{prefix}hello"), &[(1, "q"), (2, "hello")]).suppressed(),
            Some(Suppression::StalePlaceholderPrefix),
            "{prefix}"
        );
    }
    for bad in ["[Pasted text #]hello", "[Pasted text #1 +x lines]hello", "[Pasted text #1 + 3 lines]hello", "[Pasted text #1]helloX"] {
        assert_eq!(case(bad, &[(1, "q"), (2, "hello")]).suppressed(), None, "{bad}");
    }
    let seam_intended = format!("{}b", "a".repeat(1024));
    let seam = format!("{}\u{0c}b", "a".repeat(1024));
    assert_eq!(case(&seam, &[(1, "q"), (2, seam_intended.as_str())]).suppressed(), Some(Suppression::ChunkSeamFormFeed));
    let off_seam = format!("{}\u{0c}b", "a".repeat(1023));
    let off_seam_intended = format!("{}b", "a".repeat(1023));
    assert_eq!(case(&off_seam, &[(1, "q"), (2, off_seam_intended.as_str())]).suppressed(), None, "the seam is at a chunk multiple only");
    let wrong_rest = format!("{}\u{0c}c", "a".repeat(1024));
    assert_eq!(
        case(&wrong_rest, &[(1, "q"), (2, seam_intended.as_str())]).suppressed(),
        None,
        "strip-and-compare, never the signature alone"
    );
}

#[test]
fn a_wrapped_echo_of_the_current_text_is_confirmed_unless_an_earlier_entry_is_identical() {
    // host.ts:10627-10632, 37acd59f
    let (reported_full, reported_bare) = (full("ab", "hello"), bare("ab", "hello"));
    let single = case(&reported_full, &[(1, "q"), (2, "hello")]);
    assert_eq!(single.suppressed(), Some(Suppression::ConfirmedFullWrapOfCurrent));
    assert_eq!(single.run().resolved_marks, vec![2]);
    assert_eq!(case(&reported_bare, &[(1, "q"), (2, "hello")]).suppressed(), Some(Suppression::ConfirmedBareWrapOfCurrent));
    // an earlier unresolved entry with the same text makes it ambiguous: one echo resolves one lineage
    let echo = case(&reported_full, &[(1, "hello"), (2, "hello")]);
    assert_eq!(echo.suppressed(), None, "an earlier identical entry makes the full wrap ambiguous");
    let (c, marks) = echo.classified();
    assert_eq!((c.arm, c.ambiguous_identical_gen, marks), (Arm::FallbackFullWrappedReplayAwaitingResolution, Some(1), vec![1]));
    let echo = case(&reported_bare, &[(1, "hello"), (2, "hello")]);
    assert_eq!(echo.suppressed(), None, "an earlier identical entry makes the bare wrap ambiguous");
    let (c, _) = echo.classified();
    assert_eq!((c.arm, c.ambiguous_identical_gen), (Arm::FallbackWrappedReplayAwaitingResolution, Some(1)));
}

#[test]
fn the_resolved_set_is_read_as_one_snapshot_and_the_marks_are_returned() {
    // ORDER: the wrap-of-prior-write reads (host.ts:10547, 10549) come before the first add (10573); the identical-entry reads (10605, 10608)
    // come after it but are gated on `replayedEntry === undefined`. So the caller's snapshot is what is read, and this call's own marks are
    // returned for the actor to apply afterwards (the replay gate is `a_replayed_generation_gates_the_identical_entry_reads_in_the_same_tick`).
    let reported = full("ab", "hello");
    let turns = [(1, "hello"), (2, "hello")];
    let mut c = case(&reported, &turns);
    assert_eq!(c.run().resolved_marks, vec![1]);
    c.resolved = &[1];
    assert_eq!(
        c.suppressed(),
        Some(Suppression::ConfirmedFullWrapOfCurrent),
        "gen 1 resolved: the echo is unambiguously the current turn's"
    );
    assert_eq!(c.run().resolved_marks, vec![2]);
    c.resolved = &[];
    c.echoed = &[1];
    assert_eq!(c.suppressed(), Some(Suppression::ConfirmedFullWrapOfCurrent), "an echo-confirmed gen is skipped the same way");
}

#[test]
fn the_wrap_near_misses_are_reported_only_for_an_unrecognized_wrap() {
    // host.ts:10728-10770
    let near = case(&full("ab", "hllo"), &[(1, "q"), (2, "hello")]).diag().near_misses;
    assert_eq!(near.single_char_deficit, Some((1, Content::from("e"))));
    assert_eq!(near.single_char_deficit.as_ref().map(|(_, c)| classify_dropped_char(c[0])), Some("ascii-printable"));
    assert_eq!(near.content_divergence, None);
    let near = case(&full("ab", "heLlo"), &[(1, "q"), (2, "hello")]).diag().near_misses;
    assert_eq!(near.content_divergence, Some((2, Content::from("L"), Content::from("l"))));
    let near = case(&full("ab", "heXllo"), &[(1, "q"), (2, "hello")]).diag().near_misses;
    assert!(matches!(near.small_excess, Some(SmallExcess::Found { excess_index: 2, .. })));
    let near = case("plain", &[(1, "q"), (2, "hello")]).diag().near_misses;
    assert!(matches!(near.small_excess, Some(SmallExcess::Declined(_))) && near.single_char_deficit.is_none());
}

#[test]
fn the_verdict_carries_the_numbers_the_notice_prints() {
    // host.ts:11063-11070 noticeSignature, positionInfo
    let v = case("hellX world", &[(1, "aa"), (2, "hello world")]).run();
    assert_eq!((v.diverges_at, v.reported_len, v.intended_len, v.len_delta), (4, 11, 11, 0));
    assert_eq!((v.reported_signature.hash_hex(), v.written_signature.hash_hex()), (fnv1a32("hellX world"), fnv1a32("hello world")));
    assert_eq!(v.reported_signature.len, 11);
    let v = case("😀", &[(1, "aa"), (2, "ab")]).run();
    assert_eq!((v.reported_len, v.intended_len, v.len_delta, v.diverges_at), (2, 2, 0, 0), "lengths are UTF-16 units");
    let v = case("", &[(1, "aa"), (2, "hi")]).run();
    assert_eq!(v.len_delta, -2);
    assert!(case("<task-notification>x</task-notification>", &[(1, "aa"), (2, "hi")]).diag().task_notification);
}

#[test]
fn a_suppressed_echo_still_carries_the_diagnostics_the_ts_logs_before_the_gate() {
    // host.ts:10457-10785 log before the suppression gate (10786, 10806)
    // (a) the echo is the engine's own task-notification block while Loom's own notice was intended
    let mut own = case("<task-notification>x</task-notification>", &[(1, "aa"), (2, "[loom:prompt-mismatch] hi")]);
    own.own = true;
    let v = own.run();
    assert_eq!(v.outcome, Outcome::Suppressed(Suppression::OwnNotice));
    assert!(v.diagnostics.task_notification);
    assert_eq!(v.diagnostics.near_misses.small_excess, Some(SmallExcess::Declined(SmallExcessDecline::RegexNoMatch)));
    // a wrapped echo with one extra unit names the excess, and a dropped unit the deficit, though the notice is suppressed
    let mut excess = case(&full("ab", "heXllo"), &[(1, "q"), (2, "hello")]);
    excess.own = true;
    let near = excess.diag().near_misses;
    assert!(matches!(near.small_excess, Some(SmallExcess::Found { excess_index: 2, .. })), "{near:?}");
    let mut deficit = case(&full("ab", "hllo"), &[(1, "q"), (2, "hello")]);
    deficit.own = true;
    assert_eq!(deficit.diag().near_misses.single_char_deficit, Some((1, Content::from("e"))));
    // a whitespace re-render is suppressed, and the verbatim replay it also is stays named
    let rerender = case("a  b", &[(1, "a  b"), (2, "a b")]);
    assert_eq!(rerender.suppressed(), Some(Suppression::BenignWhitespaceRerender));
    assert_eq!(rerender.diag().replayed, Some(Replayed { gen: 1, is_immediate_prior: true }));
    // the wrapper deficit is logged before the gate too
    let tagged = format!("{TAG}hello");
    let deficit_echo = case("hello", &[(1, "z"), (2, tagged.as_str())]);
    assert_eq!(deficit_echo.diag().wrapper_deficit_tag_len, Some(40));
    // a confirmed wrap of the current text is suppressed, and its wrap-of-current fact is unambiguous
    let confirmed = case(&full("ab", "hello"), &[(1, "q"), (2, "hello")]);
    assert_eq!(confirmed.suppressed(), Some(Suppression::ConfirmedFullWrapOfCurrent));
    assert_eq!(confirmed.diag().wrap_of_current_full, Some(WrapOfCurrent { resolved_prior: None }));
}

#[test]
fn the_raw_diverged_prior_candidate_is_kept_even_when_a_replay_hides_the_confirmation() {
    // host.ts:10502-10508 logs the candidate for any echo that is not a confirmed accumulation; 10851 then hides it behind a replay
    let mut echo = case("AB", &[(3, "AB"), (4, "X"), (5, "B")]);
    echo.prior = Some(PriorReported { gen: 4, len: 1, hash: text_signature("A").hash });
    let (c, _) = echo.classified();
    assert_eq!(c.arm, Arm::FallbackReplayAwaitingResolution);
    assert_eq!(c.confirmed_diverged_prior, None);
    assert_eq!(echo.diag().diverged_prior, Some(DivergedPrior { prior_gen: 4, sum_of_lens: 2 }));
    assert_eq!(echo.diag().replayed.map(|r| r.gen), Some(3));
    assert!(!c.unmatched_longer);
}

#[test]
fn an_unmatched_longer_echo_needs_no_replay_no_accumulation_and_no_diverged_prior() {
    // host.ts:10817
    let (c, _) = case("hello world!!", &[(1, "aa"), (2, "hello world")]).classified();
    assert!(c.unmatched_longer);
    let mut prior = case("AAAyy", &[(1, "x"), (2, "yy")]);
    prior.prior = Some(PriorReported { gen: 1, len: 3, hash: text_signature("AAA").hash });
    assert!(!prior.classified().0.unmatched_longer, "a diverged prior (raw) already answers it");
    let (c, _) = case("bbcc!", &[(1, "aa"), (2, "bb"), (3, "cc")]).classified();
    assert!(c.unmatched_longer);
    let (c, _) = case("hello", &[(1, "hello"), (2, "x")]).classified();
    assert!(!c.unmatched_longer, "a replay and a shorter echo");
}

#[test]
fn a_replayed_generation_gates_the_identical_entry_reads_in_the_same_tick() {
    // host.ts:10573 adds the replayed gen to the resolved set BEFORE the identical-entry reads (10605, 10608), but those reads are gated on
    // `replayedEntry === undefined`, so the one snapshot is still sound: with a replay there is no identical entry and no second mark.
    let wrapped = bare("ab", "hello");
    let turns = [(1, wrapped.as_str()), (2, "hello"), (3, "x")];
    let echo = case(&wrapped, &turns);
    let v = echo.run();
    assert_eq!(v.diagnostics.replayed, Some(Replayed { gen: 1, is_immediate_prior: false }));
    assert_eq!((v.diagnostics.identical_bare, v.diagnostics.identical_full), (None, None));
    assert_eq!(v.resolved_marks, vec![1]);
    // control: without the replay the same echo is identical to gen 2's content and marks it
    let control = case(&wrapped, &[(1, "zzz"), (2, "hello"), (3, "x")]).run();
    assert_eq!(control.diagnostics.replayed, None);
    assert_eq!(control.diagnostics.identical_bare.map(|i| i.gen), Some(2));
    assert_eq!(control.resolved_marks, vec![2]);
}

#[test]
fn an_ambiguity_that_comes_from_a_replay_still_names_full_or_bare() {
    // host.ts:10630-10663, 10626/10628: `replayedEntry !== undefined` makes either wrap-of-current ambiguous
    let (bare_text, full_text) = (bare("ab", "hello"), full("ab", "hello"));
    let echo = case(&bare_text, &[(1, bare_text.as_str()), (2, "hello")]);
    let d = echo.diag();
    assert_eq!(d.wrap_of_current_bare, Some(WrapOfCurrent { resolved_prior: Some((1, ResolvedVia::Replay)) }));
    assert_eq!(d.wrap_of_current_full, None);
    assert_eq!(echo.classified().0.ambiguous_identical_gen, Some(1));
    let echo = case(&full_text, &[(1, full_text.as_str()), (2, "hello")]);
    let d = echo.diag();
    assert_eq!(d.wrap_of_current_full, Some(WrapOfCurrent { resolved_prior: Some((1, ResolvedVia::Replay)) }));
    assert_eq!(d.wrap_of_current_bare, None);
    assert!(d.wrap_of_current_full.is_some_and(|w| w.ambiguous()));
    // the identical-entry route names its own kind
    let echo = case(&full_text, &[(1, "hello"), (2, "hello")]);
    assert_eq!(echo.diag().wrap_of_current_full, Some(WrapOfCurrent { resolved_prior: Some((1, ResolvedVia::WrappedReplay)) }));
}

#[test]
fn debug_of_a_verdict_never_carries_the_text() {
    // every content-bearing unit in a verdict is `Content` (redacting Debug); a `{:?}` of it must show no text and no code units
    const SENTINEL: &str = "SENTINEL-Zq7-secret-prompt";
    let mut texts = corpus::echo_texts();
    texts.push(SENTINEL.to_owned());
    texts.push(full("ab", SENTINEL));
    texts.push(bare("ab", SENTINEL));
    texts.push(format!("{TAG}{SENTINEL}"));
    texts.push(format!("{SENTINEL}{SENTINEL}"));
    // distinctive single units: their decimal forms (9731, 10084, 9786) appear in no length, generation or hash of these verdicts
    const MARKS: [(&str, &str); 3] = [("☃", "9731"), ("❤", "10084"), ("☺", "9786")];
    let mut cases: Vec<(String, Vec<(u64, String)>)> = Vec::new();
    // `reported` is never a ring entry here (a replay would hide the remainders), and each case fills the field it is named for
    cases.push((format!("☃☃☃☃☃{SENTINEL}❤❤❤❤❤"), vec![(1, SENTINEL.to_owned()), (2, "unrelated".to_owned())]));
    cases.push((full("ab", "he☃llo"), vec![(1, "q".to_owned()), (2, "hello".to_owned())]));
    cases.push((full("ab", "he☃❤llo"), vec![(1, "q".to_owned()), (2, "hello".to_owned())]));
    cases.push((full("ab", "h☃llo"), vec![(1, "q".to_owned()), (2, "hello".to_owned())]));
    cases.push((full("ab", "hello"), vec![(1, "q".to_owned()), (2, "h☺llo".to_owned())]));
    cases.push((full("ab", "hllo"), vec![(1, "q".to_owned()), (2, "h☃llo".to_owned())]));
    for reported in &texts {
        for intended in &texts {
            if reported != intended && reported.as_str() != SENTINEL && intended.as_str() != SENTINEL {
                cases.push((reported.clone(), vec![(1, SENTINEL.to_owned()), (2, intended.clone())]));
            }
        }
    }
    let mut shown = Vec::new();
    let (mut remainders, mut excess, mut divergence, mut deficit) = (0, 0, 0, 0);
    for (reported, ring) in &cases {
        let turns: Vec<(u64, &str)> = ring.iter().map(|(g, t)| (*g, t.as_str())).collect();
        for own in [false, true] {
            let mut echo = case(reported, &turns);
            echo.own = own;
            echo.prior = Some(PriorReported { gen: 1, len: 5, hash: text_signature(reported).hash });
            let verdict = echo.run();
            let d = &verdict.diagnostics;
            remainders +=
                d.unmatched_recognized.as_ref().is_some_and(|r| r.leading_remainder.len() >= 4 && r.trailing_remainder.len() >= 4) as usize;
            excess += matches!(d.near_misses.small_excess, Some(SmallExcess::Found { .. })) as usize;
            divergence += d.near_misses.content_divergence.is_some() as usize;
            deficit += d.near_misses.single_char_deficit.is_some() as usize;
            shown.push(format!("{verdict:?}"));
        }
    }
    // the field each case is named for really is populated, or the leak check below proves nothing about it
    assert!(remainders >= 2 && excess >= 4 && divergence >= 4 && deficit >= 2, "{remainders} {excess} {divergence} {deficit}");
    let rendered = |units: &[u16]| units.iter().map(u16::to_string).collect::<Vec<_>>().join(", ");
    assert!(shown.iter().any(|s| s.contains("Classified")) && shown.iter().any(|s| s.contains("Suppressed")));
    for debug in &shown {
        assert!(!debug.contains(SENTINEL), "{debug}");
        for (glyph, decimal) in MARKS {
            assert!(!debug.contains(glyph) && !debug.contains(decimal), "a single unit {glyph} leaked: {debug}");
        }
    }
    for text in &texts {
        let units: Vec<u16> = text.encode_utf16().collect();
        for debug in &shown {
            for window in units.windows(4) {
                assert!(!debug.contains(&rendered(window)), "units of {text:?} leaked: {debug}");
            }
        }
    }
    assert!(shown.iter().any(|s| s.contains("<redacted len=")));
}

#[test]
fn the_arm_names_and_the_record_only_list_are_fixed() {
    // host.ts:275, 11236 (decision d1ac9fed): the record-only list is positive
    let arms = [
        (Arm::ConfirmedFusion, "confirmed-fusion", false),
        (Arm::ConfirmedDivergedPrior, "confirmed-diverged-prior", false),
        (Arm::ConfirmedWrapperDeficit, "confirmed-wrapper-deficit", false),
        (Arm::ConfirmedAnsiStrip, "confirmed-ansi-strip", true),
        (Arm::ConfirmedWrapperAwareFusion, "confirmed-wrapper-aware-fusion", false),
        (Arm::ConfirmedPastedContentWrapReplay, "confirmed-pasted-content-wrap-replay", false),
        (Arm::FallbackUnrecognized, "fallback-unrecognized", false),
        (Arm::FallbackReplayAwaitingResolution, "fallback-replay-awaiting-resolution", false),
        (Arm::FallbackWrappedReplayAwaitingResolution, "fallback-wrapped-replay-awaiting-resolution", false),
        (Arm::FallbackFullWrappedReplayAwaitingResolution, "fallback-full-wrapped-replay-awaiting-resolution", false),
        (Arm::FallbackBenignOffsetInsertion, "fallback-benign-offset-insertion", true),
        (Arm::FallbackBenignOffsetOmission, "fallback-benign-offset-omission", true),
        (Arm::Unclassified, "unclassified", false),
    ];
    for (arm, name, record_only) in arms {
        assert_eq!((arm.as_str(), arm.is_record_only()), (name, record_only));
    }
    assert_eq!(arms.iter().filter(|(a, ..)| a.awaits_resolution()).count(), 3);
}
