//! The detectors that explain why the prompt an engine reports it submitted differs from the one Loom wrote: accumulation, replay, framing and
//! escape artefacts, and the near-miss shapes. Each is a pure test over UTF-16 code units; `classify` composes them in the TS order.

use crate::signature::{fnv1a32_continue_units, signature_of_units, Content, TextSignature};
use crate::text16::{index_of, strip_csi, trim, trim_end, units};
use crate::wrap::{is_recognized_wrap, parse_wrap, strip_possible_duplicate_frame_units, WrapKind};

/// Written text kept for the last submissions, newest last: what a reported prompt is compared against.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrittenTurn {
    pub gen: u64,
    pub text: Content,
}

impl WrittenTurn {
    pub fn new(gen: u64, text: &str) -> Self {
        Self { gen, text: Content::from(text) }
    }
}

/// The signature of a prior generation's REPORTED text (never its written text), kept instead of the text (decision d005f55b). `hash` is the
/// u32 value of the signature (`TextSignature::hash`); a caller holding the 8-hex display parses it once with `parse_hash_hex`.
#[derive(Clone, PartialEq, Eq)]
pub struct PriorReported {
    pub gen: u64,
    pub len: usize,
    pub hash: u32,
}

impl std::fmt::Debug for PriorReported {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PriorReported")
            .field("gen", &self.gen)
            .field("signature", &TextSignature { len: self.len, hash: self.hash })
            .finish()
    }
}

/// A bound on the tail a reported prefix may be missing before it stops reading as a benign offset omission (decision 00b5066e).
pub const OFFSET_OMISSION_MAX_TAIL_CHARS: usize = 2;

pub(crate) fn common_prefix_len(a: &[u16], b: &[u16]) -> usize {
    a.iter().zip(b).take_while(|(x, y)| x == y).count()
}

/// The `intended` units neither the common prefix nor the common suffix account for, and the suffix length (decision d1ac9fed).
pub(crate) fn compute_unaccounted_intended(reported: &[u16], intended: &[u16], common_prefix: usize) -> (usize, usize) {
    let max_suffix = reported.len().min(intended.len()).saturating_sub(common_prefix);
    let suffix = reported.iter().rev().zip(intended.iter().rev()).take(max_suffix).take_while(|(x, y)| x == y).count();
    (intended.len() - common_prefix - suffix, suffix)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Accumulation {
    pub confirmed: bool,
    pub span_gens: Vec<u64>,
    /// The sum of the span's written lengths and the hash of what they concatenate to.
    pub concatenated: TextSignature,
}

/// Whether the reported text is the concatenation of the last k written turns: the length sum finds a candidate, the hash confirms it. The
/// smallest confirmed span wins; else the smallest sum-matching span as an unconfirmed candidate (decision c2c750a9).
pub(crate) fn detect_composer_accumulation(reported_len: usize, reported_hash: u32, window: &[WrittenTurn]) -> Option<Accumulation> {
    let mut best_unconfirmed = None;
    for k in 2..=window.len() {
        let span = &window[window.len() - k..];
        let sum: usize = span.iter().map(|e| e.text.len()).sum();
        if sum != reported_len {
            continue;
        }
        let concatenated = signature_of_units(&span.iter().flat_map(|e| e.text.iter().copied()).collect::<Vec<_>>());
        let found =
            Accumulation { confirmed: concatenated.hash == reported_hash, span_gens: span.iter().map(|e| e.gen).collect(), concatenated };
        if found.confirmed {
            return Some(found);
        }
        best_unconfirmed.get_or_insert(found);
    }
    best_unconfirmed
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DivergedPrior {
    pub prior_gen: u64,
    pub sum_of_lens: usize,
}

/// The prior generation's reported text plus this generation's written text: one two-entry span, hash-confirmed (decision d005f55b).
pub(crate) fn detect_composer_accumulation_over_diverged_prior(
    reported_len: usize,
    reported_hash: u32,
    current_written: &[u16],
    prior: Option<&PriorReported>,
) -> Option<DivergedPrior> {
    let prior = prior?;
    let sum = prior.len + current_written.len();
    (sum == reported_len && fnv1a32_continue_units(prior.hash, current_written) == reported_hash)
        .then_some(DivergedPrior { prior_gen: prior.gen, sum_of_lens: sum })
}

/// Whether `reported` is `entry` in a wrap, allowing outer trailing whitespace only (decision fce93534).
fn is_pure_wrap_framing_of_entry(reported: &[u16], entry: &[u16]) -> bool {
    if is_recognized_wrap(reported, entry, WrapKind::Bare) || is_recognized_wrap(reported, entry, WrapKind::Full) {
        return true;
    }
    let trimmed = trim_end(reported);
    if is_recognized_wrap(trimmed, entry, WrapKind::Bare) {
        return true;
    }
    let mut full = trimmed.to_vec();
    full.push(u16::from(b'\n'));
    is_recognized_wrap(&full, entry, WrapKind::Full)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecognizedSubstring {
    pub gen: u64,
    pub matched_len: usize,
    pub leading_remainder: Content,
    pub trailing_remainder: Content,
}

/// The newest written turn that is a proper substring of `reported`, a framing-explained one winning over a newer plain one (decision
/// fce93534). Names what was recognized and confirms nothing (decision d005f55b).
pub(crate) fn find_recognized_substring(reported: &[u16], window: &[WrittenTurn]) -> Option<RecognizedSubstring> {
    let mut fallback = None;
    for entry in window.iter().rev() {
        if entry.text.is_empty() || entry.text.len() >= reported.len() {
            continue;
        }
        let Some(at) = index_of(reported, &entry.text) else { continue };
        let candidate = RecognizedSubstring {
            gen: entry.gen,
            matched_len: entry.text.len(),
            leading_remainder: Content::from_units(reported[..at].to_vec()),
            trailing_remainder: Content::from_units(reported[at + entry.text.len()..].to_vec()),
        };
        if is_pure_wrap_framing_of_entry(reported, &entry.text) {
            return Some(candidate);
        }
        fallback.get_or_insert(candidate);
    }
    fallback
}

/// The length of the possible-duplicate tag that `intended` carries and `reported` lacks, when stripping it gives exactly `reported`: a
/// stale-echo artefact, not a loss (decision d005f55b).
pub(crate) fn detect_possible_duplicate_wrapper_deficit(reported: &[u16], intended: &[u16]) -> Option<usize> {
    let stripped = strip_possible_duplicate_frame_units(intended);
    (stripped.len() != intended.len() && stripped == reported).then(|| intended.len() - stripped.len())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrapperAwareFusion {
    pub recognized_gen: u64,
    pub matched_len: usize,
    pub leading_remainder_len: usize,
    pub trailing_remainder_len: usize,
}

/// `reported` is a written turn joined to the current text with its tag stripped, in either order. A bare tag with no body never matches, or the
/// loop degenerates to a whole-string match (decision c23e2869).
pub(crate) fn detect_recognized_fusion_with_wrapper_stripped_current(
    reported: &[u16],
    current_intended: &[u16],
    window: &[WrittenTurn],
) -> Option<WrapperAwareFusion> {
    let stripped = strip_possible_duplicate_frame_units(current_intended);
    if stripped.len() == current_intended.len() || stripped.is_empty() {
        return None;
    }
    window.iter().rev().filter(|e| !e.text.is_empty() && e.text.len() + stripped.len() == reported.len()).find_map(|e| {
        let after = [e.text.units(), stripped].concat() == reported;
        let before = [stripped, e.text.units()].concat() == reported;
        (after || before).then_some(WrapperAwareFusion {
            recognized_gen: e.gen,
            matched_len: e.text.len(),
            leading_remainder_len: if after { 0 } else { stripped.len() },
            trailing_remainder_len: if after { stripped.len() } else { 0 },
        })
    })
}

/// The number of CSI-escape units the engine stripped from `intended` to give `reported` (decision a640c110).
pub(crate) fn detect_ansi_escape_strip_deficit(reported: &[u16], intended: &[u16]) -> Option<usize> {
    let stripped = strip_csi(intended);
    (stripped.len() != intended.len() && stripped == reported).then(|| intended.len() - stripped.len())
}

/// The engine's own CLI-generated `<task-notification>` block (decision 41950a38).
pub(crate) fn is_engine_task_notification_report(reported: &[u16]) -> bool {
    let trimmed = trim(reported);
    trimmed.starts_with(&units("<task-notification>")) && trimmed.ends_with(&units("</task-notification>"))
}

/// The wrap framing matches but the body lacks exactly one unit of `intended`: where, and which.
pub(crate) fn detect_wrap_single_char_deficit(reported: &[u16], intended: &[u16]) -> Option<(usize, u16)> {
    let wrap = parse_wrap(reported, WrapKind::Full)?;
    if wrap.inner.len() + 1 != intended.len() {
        return None;
    }
    let i = common_prefix_len(wrap.inner, intended);
    (intended[i + 1..] == wrap.inner[i..]).then(|| (i, intended[i]))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SmallExcessDecline {
    RegexNoMatch,
    ExcessLenOutOfRange { wrap_id_len: usize, inner_len: usize, excess_len: isize },
    NonContiguousPlacement { wrap_id_len: usize, inner_len: usize, excess_len: isize, common_prefix_len: usize, common_suffix_len: usize },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SmallExcess {
    Found { excess_index: usize, excess_chars: Content },
    Declined(SmallExcessDecline),
}

/// The wrap framing matches and the body is one or two units longer than `intended`, inserted contiguously. The decline carries its reason and
/// lengths, never content (decision 79999395).
pub(crate) fn detect_wrap_small_excess(reported: &[u16], intended: &[u16]) -> SmallExcess {
    let Some(wrap) = parse_wrap(reported, WrapKind::Full) else { return SmallExcess::Declined(SmallExcessDecline::RegexNoMatch) };
    let inner = wrap.inner;
    let excess_len = inner.len() as isize - intended.len() as isize;
    if excess_len != 1 && excess_len != 2 {
        return SmallExcess::Declined(SmallExcessDecline::ExcessLenOutOfRange {
            wrap_id_len: wrap.id_len,
            inner_len: inner.len(),
            excess_len,
        });
    }
    let n = excess_len as usize;
    let i = common_prefix_len(intended, inner);
    if inner[(i + n).min(inner.len())..] != intended[i..] {
        let max_suffix = intended.len() - i;
        let j = inner.iter().rev().zip(intended.iter().rev()).take(max_suffix).take_while(|(x, y)| x == y).count();
        return SmallExcess::Declined(SmallExcessDecline::NonContiguousPlacement {
            wrap_id_len: wrap.id_len,
            inner_len: inner.len(),
            excess_len,
            common_prefix_len: i,
            common_suffix_len: j,
        });
    }
    SmallExcess::Found { excess_index: i, excess_chars: Content::from_units(inner[i..i + n].to_vec()) }
}

/// The wrap framing matches and the body has `intended`'s length but differs: the first position, and the unit found against the unit wanted.
pub(crate) fn detect_wrap_content_divergence(reported: &[u16], intended: &[u16]) -> Option<(usize, u16, u16)> {
    let wrap = parse_wrap(reported, WrapKind::Full)?;
    if wrap.inner.len() != intended.len() || wrap.inner == intended {
        return None;
    }
    let i = common_prefix_len(wrap.inner, intended);
    Some((i, wrap.inner[i], intended[i]))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrapReplay {
    pub gen: u64,
    pub matched_len: usize,
}

/// A wrapped echo of a PRIOR written turn: both the wrap's inner and this generation's tag-stripped text are exactly that entry, newest first,
/// an unresolved entry beating a resolved one however old (decisions dc92f4b6 and 1c7a5e12).
pub(crate) fn find_recognized_wrap_of_prior_write(
    reported: &[u16],
    current_intended: &[u16],
    window: &[WrittenTurn],
    kind: WrapKind,
    resolved: &[u64],
    echo_confirmed: &[u64],
) -> Option<WrapReplay> {
    let stripped = strip_possible_duplicate_frame_units(current_intended);
    if stripped.len() == current_intended.len() {
        return None;
    }
    let wrap = parse_wrap(reported, kind)?;
    let mut resolved_fallback = None;
    for entry in window.iter().rev().filter(|e| !e.text.is_empty()) {
        let matches = |s: &[u16]| s == entry.text.units() || s == trim_end(&entry.text);
        if !matches(wrap.inner) || !matches(stripped) {
            continue;
        }
        let candidate = WrapReplay { gen: entry.gen, matched_len: entry.text.len() };
        if resolved.contains(&entry.gen) || echo_confirmed.contains(&entry.gen) {
            resolved_fallback.get_or_insert(candidate);
            continue;
        }
        return Some(candidate);
    }
    resolved_fallback
}

/// The newest unresolved prior entry the wrap recognizer accepts as `reported` (decision 437daade).
pub(crate) fn find_most_recent_unresolved_prior_entry_accepted<'a>(
    reported: &[u16],
    window: &'a [WrittenTurn],
    kind: WrapKind,
    resolved: &[u64],
    echo_confirmed: &[u64],
) -> Option<&'a WrittenTurn> {
    window
        .iter()
        .rev()
        .filter(|e| !e.text.is_empty() && !resolved.contains(&e.gen) && !echo_confirmed.contains(&e.gen))
        .find(|e| is_recognized_wrap(reported, &e.text, kind))
}

/// A coarse, content-free class of one UTF-16 unit, so a dropped character can be reported without disclosing it. A surrogate half is its own
/// class: it names a split astral character.
pub fn classify_dropped_char(unit: u16) -> &'static str {
    match unit {
        0xd800..=0xdfff => "surrogate-half",
        0x20 | 0x09 => "whitespace",
        0x0a | 0x0d => "newline",
        0..=0x1f | 0x7f => "control",
        0x80.. => "non-ascii",
        _ => "ascii-printable",
    }
}

fn slice(u: &[u16], from: usize, to: usize) -> &[u16] {
    &u[from.min(u.len())..to.min(u.len())]
}

/// The class of one or two extra units: an exact repeat of the text just before or after the insertion first, else the per-character class
/// when they agree, else `mixed`. A character is a code point, and a pair classifies by its first unit.
pub fn classify_excess_chars(excess: &[u16], intended: &[u16], excess_index: usize) -> &'static str {
    let len = excess.len();
    if excess == slice(intended, excess_index.saturating_sub(len), excess_index) {
        return "local-duplicate-preceding";
    }
    if excess == slice(intended, excess_index, excess_index + len) {
        return "local-duplicate-following";
    }
    let mut classes = Vec::new();
    let mut i = 0;
    while i < excess.len() {
        classes.push(classify_dropped_char(excess[i]));
        let pair = (0xd800..0xdc00).contains(&excess[i]) && excess.get(i + 1).is_some_and(|low| (0xdc00..0xe000).contains(low));
        i += if pair { 2 } else { 1 };
    }
    match classes.split_first() {
        Some((first, rest)) if rest.iter().all(|c| c == first) => first,
        _ => "mixed",
    }
}

#[cfg(test)]
mod tests;
