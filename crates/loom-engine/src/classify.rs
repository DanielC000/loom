//! The arm decision for a prompt echo that differs from what Loom wrote: every detector run in the TS order over one snapshot of the
//! session's rings, returning the arm and every fact the notice, the logs and the follow-up timer read. The notice prose, the rate escalation,
//! the timers and the writes to the session's rings belong to the session actor; this returns what to write and does not write it.
//!
//! ORDER. host.ts runs these checks in one tick and marks generations resolved as it goes. The reads of the resolved set for the wrap of a
//! prior write (host.ts:10547, 10549) come before the first mark (10573). The two identical-entry reads (10605, 10608) come after that first
//! mark, but are gated on `replayedEntry === undefined`, so the one mark that precedes them can never feed them. This reads one snapshot
//! (`resolved_gens`) and returns the marks in `resolved_marks` for the actor to apply afterwards.
//!
//! DIAGNOSTICS. host.ts logs its diagnostic lines before the suppression gate (10786, 10806), so a suppressed echo still logs them. Every fact
//! those lines read is in `Verdict::diagnostics`, present on both outcomes.

use crate::mismatch::{
    common_prefix_len, compute_unaccounted_intended, detect_ansi_escape_strip_deficit, detect_composer_accumulation,
    detect_composer_accumulation_over_diverged_prior, detect_possible_duplicate_wrapper_deficit,
    detect_recognized_fusion_with_wrapper_stripped_current, detect_wrap_content_divergence, detect_wrap_single_char_deficit,
    detect_wrap_small_excess, find_most_recent_unresolved_prior_entry_accepted, find_recognized_substring,
    find_recognized_wrap_of_prior_write, is_engine_task_notification_report, Accumulation, DivergedPrior, PriorReported,
    RecognizedSubstring, SmallExcess, WrapReplay, WrapperAwareFusion, WrittenTurn, OFFSET_OMISSION_MAX_TAIL_CHARS,
};
use crate::signature::{signature_of_units, Content, TextSignature};
use crate::text16::units;
use crate::wrap::{is_recognized_wrap, parse_wrap, WrapKind};

/// A first sizing, not a tuned bound (decision d1ac9fed).
pub const UNRECOGNIZED_UNACCOUNTED_MAX_CHARS: usize = 64;
pub const UNRECOGNIZED_EXTRA_MAX_CHARS: usize = 96;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Arm {
    ConfirmedFusion,
    ConfirmedDivergedPrior,
    ConfirmedWrapperDeficit,
    ConfirmedAnsiStrip,
    ConfirmedWrapperAwareFusion,
    ConfirmedPastedContentWrapReplay,
    FallbackUnrecognized,
    FallbackReplayAwaitingResolution,
    FallbackWrappedReplayAwaitingResolution,
    FallbackFullWrappedReplayAwaitingResolution,
    FallbackBenignOffsetInsertion,
    FallbackBenignOffsetOmission,
    Unclassified,
}

impl Arm {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ConfirmedFusion => "confirmed-fusion",
            Self::ConfirmedDivergedPrior => "confirmed-diverged-prior",
            Self::ConfirmedWrapperDeficit => "confirmed-wrapper-deficit",
            Self::ConfirmedAnsiStrip => "confirmed-ansi-strip",
            Self::ConfirmedWrapperAwareFusion => "confirmed-wrapper-aware-fusion",
            Self::ConfirmedPastedContentWrapReplay => "confirmed-pasted-content-wrap-replay",
            Self::FallbackUnrecognized => "fallback-unrecognized",
            Self::FallbackReplayAwaitingResolution => "fallback-replay-awaiting-resolution",
            Self::FallbackWrappedReplayAwaitingResolution => "fallback-wrapped-replay-awaiting-resolution",
            Self::FallbackFullWrappedReplayAwaitingResolution => "fallback-full-wrapped-replay-awaiting-resolution",
            Self::FallbackBenignOffsetInsertion => "fallback-benign-offset-insertion",
            Self::FallbackBenignOffsetOmission => "fallback-benign-offset-omission",
            Self::Unclassified => "unclassified",
        }
    }

    /// The arms that never fire a session turn. A positive list, so a new arm defaults to loud (decision d1ac9fed): never add an arm that
    /// awaits resolution, one that asks for a duplicate check, or `FallbackUnrecognized`.
    pub fn is_record_only(self) -> bool {
        matches!(self, Self::ConfirmedAnsiStrip | Self::FallbackBenignOffsetInsertion | Self::FallbackBenignOffsetOmission)
    }

    /// The arms that arm the follow-up timer for an unresolved replay.
    pub fn awaits_resolution(self) -> bool {
        matches!(
            self,
            Self::FallbackReplayAwaitingResolution
                | Self::FallbackWrappedReplayAwaitingResolution
                | Self::FallbackFullWrappedReplayAwaitingResolution
        )
    }
}

pub struct MismatchInput<'a> {
    pub reported: &'a str,
    pub intended: &'a str,
    pub current_gen: u64,
    /// The written ring, newest last, with this generation's own entry as the last.
    pub recent_written: &'a [WrittenTurn],
    /// The reported signature recorded for the previous echo, before this one's own push.
    pub prior_reported: Option<&'a PriorReported>,
    pub resolved_gens: &'a [u64],
    pub echo_confirmed_gens: &'a [u64],
    pub intended_is_own_notice: bool,
    pub chunk_units: usize,
}

/// Why no arm applies: the echo is explained, or is one of Loom's own notices.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Suppression {
    OwnNotice,
    BenignWhitespaceRerender,
    StalePlaceholderPrefix,
    ChunkSeamFormFeed,
    ConfirmedFullWrapOfCurrent,
    ConfirmedBareWrapOfCurrent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExplainedBenign {
    WrapperDeficit,
    AnsiStrip,
    WrapperAwareFusion,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Replayed {
    pub gen: u64,
    pub is_immediate_prior: bool,
}

/// A prior entry whose text, wrapped, is the echo.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdenticalWrapped {
    pub gen: u64,
    pub text_len: usize,
    pub is_immediate_prior: bool,
    /// The length of the wrap's id; `None` when the recognizer accepted the echo but the wrap parser did not.
    pub wrap_id_len: Option<usize>,
}

/// How an echo that is the wrap of the current text already resolved an earlier generation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResolvedVia {
    /// A prior entry the wrap recognizer accepts as the echo (`a full-wrapped` or `a wrapped` replay match in the TS line).
    WrappedReplay,
    /// A prior entry that is the echo verbatim (`a bare` replay match in the TS line).
    Replay,
}

/// The echo's text is the current write inside the engine's own wrap, full or bare (`...-wrap-of-current` lines). Ambiguous when a competing ring
/// match exists: one echo resolves one lineage, so the generation it resolved is named instead.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WrapOfCurrent {
    pub resolved_prior: Option<(u64, ResolvedVia)>,
}

impl WrapOfCurrent {
    pub fn ambiguous(&self) -> bool {
        self.resolved_prior.is_some()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NearMisses {
    /// The index and the one unit of `intended` the wrap's body lacks. A character of session text, so a `Content`: its class label is
    /// `classify_dropped_char(c[0])`, its display `Content::display`.
    pub single_char_deficit: Option<(usize, Content)>,
    pub small_excess: Option<SmallExcess>,
    /// The index, the unit found and the unit wanted, each a one-unit `Content` (classes via `classify_dropped_char`).
    pub content_divergence: Option<(usize, Content, Content)>,
}

/// Every fact the always-logged diagnostic lines of host.ts read, whether or not the echo is then suppressed. None is gated on the suppression
/// decision, the confirmed-arm precedence or the record-only rules: each is the detector's own result.
///
/// Line map (`host.ts` lines, TS tag -> field):
/// `[composer-accumulation]` and `-candidate` 10490, 10493 -> `accumulation` (`confirmed` says which);
/// `[composer-accumulation-diverged-prior]` 10507 -> `diverged_prior` (the raw candidate, logged even for a replay);
/// `[prompt-mismatch-wrapper-deficit]` 10515 -> `wrapper_deficit_tag_len`; `-ansi-strip` 10523 -> `ansi_strip_len`;
/// `-task-notification` 10530 -> `task_notification`; `-wrapper-aware-fusion` 10538 -> `wrapper_aware_fusion`;
/// `-pasted-content-wrap-replay` 10555 -> `wrap_replay`; `-unmatched-remainder` 10586 -> `unmatched_recognized`;
/// `-full-pasted-content-wrap-remainder-replay` 10618 and `-pasted-content-wrap-remainder-replay` 10622 -> `identical_full`, `identical_bare`
/// (with `wrap_id_len`); `-full-...-wrap-of-current` 10655 and `-bare-...-wrap-of-current` 10639 -> `wrap_of_current_full`, `..._bare`;
/// `-near-miss` 10737, `-near-miss-excess` 10750, `-excess-declined` 10761, `-near-miss-divergence` 10775 -> `near_misses`;
/// the `replayedEntry` facts the lines above name -> `replayed`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Diagnostics {
    pub accumulation: Option<Accumulation>,
    pub diverged_prior: Option<DivergedPrior>,
    pub wrapper_deficit_tag_len: Option<usize>,
    pub ansi_strip_len: Option<usize>,
    pub task_notification: bool,
    pub wrapper_aware_fusion: Option<WrapperAwareFusion>,
    pub wrap_replay: Option<(WrapReplay, WrapKind)>,
    pub replayed: Option<Replayed>,
    pub unmatched_recognized: Option<RecognizedSubstring>,
    pub identical_full: Option<IdenticalWrapped>,
    pub identical_bare: Option<IdenticalWrapped>,
    pub wrap_of_current_full: Option<WrapOfCurrent>,
    pub wrap_of_current_bare: Option<WrapOfCurrent>,
    pub near_misses: NearMisses,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Classified {
    pub arm: Arm,
    pub confirmed_fusion: Option<Accumulation>,
    pub confirmed_diverged_prior: Option<DivergedPrior>,
    pub confirmed_wrapper_deficit_tag_len: Option<usize>,
    pub confirmed_ansi_strip_len: Option<usize>,
    pub confirmed_wrapper_aware_fusion: Option<WrapperAwareFusion>,
    pub confirmed_wrap_replay: Option<(WrapReplay, WrapKind)>,
    pub explained_benign: Option<ExplainedBenign>,
    /// The generation whose content this echo is identical to, when it cannot be told apart from the current one.
    pub ambiguous_identical_gen: Option<u64>,
    pub offset_insertion: bool,
    pub offset_omission: bool,
    /// True when `intended` has to be kept for the unmatched-population capture (`live.lastMismatchUnmatched`).
    pub unmatchable: bool,
    /// The `[prompt-mismatch-unmatched-longer]` condition (host.ts:10817): longer than intended, no replay, no accumulation or diverged prior.
    pub unmatched_longer: bool,
    pub has_prior_entry: bool,
    pub unaccounted_intended: Option<usize>,
    pub has_disqualifying_control_char: bool,
    pub small_unrecognized: bool,
    /// Whether the arm records without a session turn. The actor still suppresses an exact repeat of the previous notice itself.
    pub record_only_eligible: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Suppressed(Suppression),
    Classified(Box<Classified>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verdict {
    /// The first unit at which the two differ, `i`.
    pub diverges_at: usize,
    pub reported_len: usize,
    pub intended_len: usize,
    pub len_delta: isize,
    pub reported_signature: TextSignature,
    pub written_signature: TextSignature,
    pub diagnostics: Diagnostics,
    pub outcome: Outcome,
    /// Generations to add to the session's resolved set, applied after this returns.
    pub resolved_marks: Vec<u64>,
}

fn normalize_for_notice(u: &[u16]) -> Vec<u16> {
    let (cr, lf, tab, space) = (0x0d, 0x0a, 0x09, 0x20);
    let mut out: Vec<u16> = Vec::with_capacity(u.len());
    let mut i = 0;
    while i < u.len() {
        let c = if u[i] == cr && u.get(i + 1) == Some(&lf) {
            i += 1;
            lf
        } else if u[i] == tab {
            space
        } else {
            u[i]
        };
        if !(c == space && out.last() == Some(&space)) {
            out.push(c);
        }
        i += 1;
    }
    out
}

/// The length of a leading run of `[Pasted text #N]` or `[Pasted text #N +M lines]` placeholders, 0 when there is none.
fn stale_placeholder_prefix_len(u: &[u16]) -> usize {
    let digits = |from: usize| u[from.min(u.len())..].iter().take_while(|c| (0x30..=0x39).contains(*c)).count();
    let head = units("[Pasted text #");
    let lines = units(" lines");
    let mut at = 0;
    loop {
        if !u[at..].starts_with(&head) {
            return at;
        }
        let mut p = at + head.len();
        let n = digits(p);
        if n == 0 {
            return at;
        }
        p += n;
        if u.get(p) == Some(&0x20) && u.get(p + 1) == Some(&u16::from(b'+')) {
            let m = digits(p + 2);
            if m > 0 && u[p + 2 + m..].starts_with(&lines) {
                p += 2 + m + lines.len();
            }
        }
        if u.get(p) != Some(&u16::from(b']')) {
            return at;
        }
        at = p + 1;
    }
}

fn is_disqualifying_control(c: u16) -> bool {
    matches!(c, 0x00..=0x08 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f)
}

fn suppression(input: &MismatchInput<'_>, reported: &[u16], intended: &[u16], i: usize) -> Option<Suppression> {
    if normalize_for_notice(reported) == normalize_for_notice(intended) {
        return Some(Suppression::BenignWhitespaceRerender);
    }
    let prefix = stale_placeholder_prefix_len(reported);
    if prefix > 0 && reported[prefix..] == *intended {
        return Some(Suppression::StalePlaceholderPrefix);
    }
    let seam = i > 0 && i.is_multiple_of(input.chunk_units) && reported.get(i) == Some(&0x0c);
    if seam && [&reported[..i], &reported[i + 1..]].concat() == intended {
        return Some(Suppression::ChunkSeamFormFeed);
    }
    None
}

fn wrap_of_current(is_wrap: bool, identical: Option<&IdenticalWrapped>, replayed: Option<&Replayed>) -> Option<WrapOfCurrent> {
    is_wrap.then(|| WrapOfCurrent {
        resolved_prior: identical.map(|e| (e.gen, ResolvedVia::WrappedReplay)).or_else(|| replayed.map(|r| (r.gen, ResolvedVia::Replay))),
    })
}

/// Classifies an echo that differs from what was written. `reported` and `intended` must differ; for equal text the echo is clean and there is
/// nothing to classify.
pub fn classify_prompt_mismatch(input: &MismatchInput<'_>) -> Verdict {
    let reported = units(input.reported);
    let intended = units(input.intended);
    let ring = input.recent_written;
    let prior_window = &ring[..ring.len().saturating_sub(1)];
    let (resolved, echoed) = (input.resolved_gens, input.echo_confirmed_gens);
    let reported_signature = signature_of_units(&reported);
    let i = common_prefix_len(&reported, &intended);

    let accumulation = detect_composer_accumulation(reported.len(), reported_signature.hash, ring);
    let accumulation_confirmed = accumulation.as_ref().is_some_and(|a| a.confirmed);
    let diverged_prior = if accumulation_confirmed {
        None
    } else {
        detect_composer_accumulation_over_diverged_prior(reported.len(), reported_signature.hash, &intended, input.prior_reported)
    };
    let wrap_replay = find_recognized_wrap_of_prior_write(&reported, &intended, prior_window, WrapKind::Full, resolved, echoed)
        .map(|r| (r, WrapKind::Full))
        .or_else(|| {
            find_recognized_wrap_of_prior_write(&reported, &intended, prior_window, WrapKind::Bare, resolved, echoed)
                .map(|r| (r, WrapKind::Bare))
        });
    let wrapper_aware_fusion = detect_recognized_fusion_with_wrapper_stripped_current(&reported, &intended, prior_window);

    let prior_entry = (ring.len() >= 2).then(|| &ring[ring.len() - 2]);
    let replayed = ring
        .iter()
        .rev()
        .find(|e| e.text.units() == reported.as_slice())
        .map(|e| Replayed { gen: e.gen, is_immediate_prior: prior_entry.is_some_and(|p| p.gen == e.gen) });
    let no_competing = replayed.is_none()
        && !accumulation_confirmed
        && diverged_prior.is_none()
        && wrapper_aware_fusion.is_none()
        && wrap_replay.is_none();
    let unmatched_recognized = if no_competing { find_recognized_substring(&reported, prior_window) } else { None };

    let is_full_wrap = is_recognized_wrap(&reported, &intended, WrapKind::Full);
    let is_bare_wrap = is_recognized_wrap(&reported, &intended, WrapKind::Bare);
    let identical = |kind| {
        no_competing
            .then(|| find_most_recent_unresolved_prior_entry_accepted(&reported, prior_window, kind, resolved, echoed))
            .flatten()
            .map(|e| IdenticalWrapped {
                gen: e.gen,
                text_len: e.text.len(),
                is_immediate_prior: prior_entry.is_some_and(|p| p.gen == e.gen),
                wrap_id_len: parse_wrap(&reported, kind).map(|w| w.id_len),
            })
    };
    let identical_full = identical(WrapKind::Full);
    let identical_bare = identical(WrapKind::Bare);
    let wrap_of_current_full = wrap_of_current(is_full_wrap, identical_full.as_ref(), replayed.as_ref());
    let wrap_of_current_bare = wrap_of_current(is_bare_wrap, identical_bare.as_ref(), replayed.as_ref());

    let diagnostics = Diagnostics {
        accumulation,
        diverged_prior,
        wrapper_deficit_tag_len: detect_possible_duplicate_wrapper_deficit(&reported, &intended),
        ansi_strip_len: detect_ansi_escape_strip_deficit(&reported, &intended),
        task_notification: is_engine_task_notification_report(&reported),
        wrapper_aware_fusion,
        wrap_replay,
        replayed,
        unmatched_recognized,
        identical_full,
        identical_bare,
        wrap_of_current_full,
        wrap_of_current_bare,
        near_misses: NearMisses {
            single_char_deficit: if is_full_wrap {
                None
            } else {
                detect_wrap_single_char_deficit(&reported, &intended).map(|(at, unit)| (at, Content::from_units(vec![unit])))
            },
            small_excess: if is_full_wrap { None } else { Some(detect_wrap_small_excess(&reported, &intended)) },
            content_divergence: if is_full_wrap {
                None
            } else {
                detect_wrap_content_divergence(&reported, &intended)
                    .map(|(at, found, wanted)| (at, Content::from_units(vec![found]), Content::from_units(vec![wanted])))
            },
        },
    };
    let d = &diagnostics;

    let mut resolved_marks = Vec::new();
    resolved_marks.extend(d.replayed.as_ref().map(|r| r.gen));
    resolved_marks.extend(d.identical_full.as_ref().map(|r| r.gen));
    resolved_marks.extend(d.identical_bare.as_ref().map(|r| r.gen));
    let confirmed_wrap_of_current = |w: &Option<WrapOfCurrent>| w.is_some_and(|w| !w.ambiguous());
    if confirmed_wrap_of_current(&d.wrap_of_current_bare) || confirmed_wrap_of_current(&d.wrap_of_current_full) {
        resolved_marks.push(input.current_gen);
    }
    let ambiguous_identical_gen = [&d.wrap_of_current_bare, &d.wrap_of_current_full]
        .into_iter()
        .find_map(|w| w.as_ref().and_then(|w| w.resolved_prior))
        .map(|(gen, _)| gen);

    let written_signature = signature_of_units(&intended);
    let skipped = if input.intended_is_own_notice {
        Some(Suppression::OwnNotice)
    } else {
        suppression(input, &reported, &intended, i)
            .or(confirmed_wrap_of_current(&d.wrap_of_current_full).then_some(Suppression::ConfirmedFullWrapOfCurrent))
            .or(confirmed_wrap_of_current(&d.wrap_of_current_bare).then_some(Suppression::ConfirmedBareWrapOfCurrent))
    };
    let verdict = |outcome, resolved_marks, diagnostics| Verdict {
        diverges_at: i,
        reported_len: reported.len(),
        intended_len: intended.len(),
        len_delta: reported.len() as isize - intended.len() as isize,
        reported_signature: reported_signature.clone(),
        written_signature: written_signature.clone(),
        diagnostics,
        outcome,
        resolved_marks,
    };
    if let Some(why) = skipped {
        return verdict(Outcome::Suppressed(why), resolved_marks, diagnostics);
    }

    let confirmed_fusion = if d.replayed.is_none() && accumulation_confirmed { d.accumulation.clone() } else { None };
    let confirmed_diverged_prior = if d.replayed.is_none() && confirmed_fusion.is_none() { d.diverged_prior.clone() } else { None };
    let free_of_fusion = confirmed_fusion.is_none() && confirmed_diverged_prior.is_none();
    let confirmed_wrapper_deficit = if free_of_fusion { d.wrapper_deficit_tag_len } else { None };
    let confirmed_ansi = if free_of_fusion && confirmed_wrapper_deficit.is_none() { d.ansi_strip_len } else { None };
    let confirmed_aware = if free_of_fusion && confirmed_wrapper_deficit.is_none() && confirmed_ansi.is_none() {
        d.wrapper_aware_fusion.clone()
    } else {
        None
    };
    let confirmed_wrap_replay =
        if free_of_fusion && confirmed_wrapper_deficit.is_none() && confirmed_ansi.is_none() && confirmed_aware.is_none() {
            d.wrap_replay.clone()
        } else {
            None
        };
    if let Some(fusion) = &confirmed_fusion {
        resolved_marks.extend(&fusion.span_gens);
    }
    if let Some(aware) = &confirmed_aware {
        resolved_marks.extend([aware.recognized_gen, input.current_gen]);
    }
    if let Some((replay, _)) = &confirmed_wrap_replay {
        resolved_marks.extend([replay.gen, input.current_gen]);
    }

    let any_confirmed = confirmed_fusion.is_some()
        || confirmed_diverged_prior.is_some()
        || confirmed_wrapper_deficit.is_some()
        || confirmed_ansi.is_some()
        || confirmed_aware.is_some()
        || confirmed_wrap_replay.is_some();
    let offset_insertion = reported.len() > intended.len() && reported.ends_with(&intended);
    let offset_omission = !offset_insertion
        && reported.len() < intended.len()
        && intended.len() - reported.len() <= OFFSET_OMISSION_MAX_TAIL_CHARS
        && intended.starts_with(&reported);
    let unmatchable = d.replayed.is_none() && !any_confirmed && d.identical_bare.is_none() && d.identical_full.is_none();
    let benign_insertion = offset_insertion && d.unmatched_recognized.is_none();
    let benign_omission = offset_omission && d.unmatched_recognized.is_none();
    let truly_unrecognized = unmatchable && !benign_insertion && !benign_omission;

    let arm = if confirmed_fusion.is_some() {
        Arm::ConfirmedFusion
    } else if confirmed_diverged_prior.is_some() {
        Arm::ConfirmedDivergedPrior
    } else if confirmed_wrapper_deficit.is_some() {
        Arm::ConfirmedWrapperDeficit
    } else if confirmed_ansi.is_some() {
        Arm::ConfirmedAnsiStrip
    } else if confirmed_aware.is_some() {
        Arm::ConfirmedWrapperAwareFusion
    } else if confirmed_wrap_replay.is_some() {
        Arm::ConfirmedPastedContentWrapReplay
    } else if truly_unrecognized {
        Arm::FallbackUnrecognized
    } else if d.replayed.is_some() {
        Arm::FallbackReplayAwaitingResolution
    } else if d.identical_bare.is_some() {
        Arm::FallbackWrappedReplayAwaitingResolution
    } else if d.identical_full.is_some() {
        Arm::FallbackFullWrappedReplayAwaitingResolution
    } else if benign_insertion {
        Arm::FallbackBenignOffsetInsertion
    } else if benign_omission {
        Arm::FallbackBenignOffsetOmission
    } else {
        Arm::Unclassified
    };

    let len_delta = reported.len() as isize - intended.len() as isize;
    let unaccounted = (arm == Arm::FallbackUnrecognized).then(|| compute_unaccounted_intended(&reported, &intended, i));
    let has_disqualifying_control_char =
        unaccounted.is_some_and(|(_, suffix)| reported[i..reported.len() - suffix].iter().any(|&c| is_disqualifying_control(c)));
    let unaccounted_intended = unaccounted.map(|(n, _)| n);
    let small_unrecognized = unaccounted_intended.is_some_and(|n| n <= UNRECOGNIZED_UNACCOUNTED_MAX_CHARS)
        && (1..=UNRECOGNIZED_EXTRA_MAX_CHARS as isize).contains(&len_delta)
        && !has_disqualifying_control_char
        && d.unmatched_recognized.is_none()
        && !reported.is_empty();
    let empty_offset_omission = arm == Arm::FallbackBenignOffsetOmission && reported.is_empty();
    let record_only_eligible = (arm.is_record_only() && !empty_offset_omission) || small_unrecognized;

    let explained_benign = if d.replayed.is_some() || d.identical_bare.is_some() || d.identical_full.is_some() {
        if confirmed_wrapper_deficit.is_some() {
            Some(ExplainedBenign::WrapperDeficit)
        } else if confirmed_ansi.is_some() {
            Some(ExplainedBenign::AnsiStrip)
        } else if confirmed_aware.is_some() {
            Some(ExplainedBenign::WrapperAwareFusion)
        } else {
            None
        }
    } else {
        None
    };
    let unmatched_longer = d.replayed.is_none() && len_delta > 0 && !accumulation_confirmed && d.diverged_prior.is_none();

    let classified = Classified {
        arm,
        confirmed_fusion,
        confirmed_diverged_prior,
        confirmed_wrapper_deficit_tag_len: confirmed_wrapper_deficit,
        confirmed_ansi_strip_len: confirmed_ansi,
        confirmed_wrapper_aware_fusion: confirmed_aware,
        confirmed_wrap_replay,
        explained_benign,
        ambiguous_identical_gen,
        offset_insertion,
        offset_omission,
        unmatchable,
        unmatched_longer,
        has_prior_entry: prior_entry.is_some(),
        unaccounted_intended,
        has_disqualifying_control_char,
        small_unrecognized,
        record_only_eligible,
    };
    verdict(Outcome::Classified(Box::new(classified)), resolved_marks, diagnostics)
}

#[cfg(test)]
mod tests;
