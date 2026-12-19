//! The two-tier digest: pinned notes (a never-drop floor, then the rest) and related notes, each packed against a token budget. TS:
//! `composeProjectMemoryDigest` and its helpers (sessions/project-memory-recall.ts:51-714). Pure and database-free: the caller reads the notes, resolves
//! each note's linked-Request annotations, and bumps the retrieval stamp of exactly the returned `included_ids`.
//! @decision 15503722 — a never-drop note is packed first against the whole budget; its drop is a distinct alarm, never folded into routine overflow.
//! @decision 738568b6 — the related tier reserves only what it actually needs (probed), and only ever narrows the rest-of-pinned ceiling.
//! @decision fddd58ef — a related-tier drop is always named in the digest, however best-effort the tier is.
//! @decision 6def8bf4 — the pinned tier rotates least-recently-delivered first; never sort it by retrieval count alone.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use crate::current_plan::{neutralise_relayed, slice_by_code_points};
use crate::iso_date::parse_iso_ms;
use crate::memory::ProjectMemoryEntry;
use crate::number::{js_length, js_number_text};

use super::note::{is_never_drop, note_block, safe_key, NEVER_DROP_TAG};
use super::recall::is_key_cited_in_text;
use super::text::{collapse_whitespace, estimate_tokens, locale_compare};

const SECTION_SEP: &str = "\n\n";
const PINNED_HEADER: &str = "## Pinned project memory (always included)";
const RELATED_HEADER: &str = "## Related project memory (matched your kickoff)";
const DROPPED_TITLE_MAX_CHARS: usize = 60;
/// The most the related tier may wall off from the rest of pinned notes, probed against what it needs.
const RELATED_RESERVE_FRACTION: f64 = 0.3;
const CITED_REST_RESERVE_MAX_COUNT: usize = 3;
const CITED_REST_RESERVE_FRACTION: f64 = 0.5;
const MAX_LISTED_CITED_DROPPED_KEYS: usize = 15;

pub struct ComposeInput<'a> {
    pub pinned: &'a [ProjectMemoryEntry],
    /// Already in rank order (best full-text match first).
    pub related: &'a [ProjectMemoryEntry],
    pub budget_tokens: f64,
    /// A note's live annotation lines, by note id; a note with none is absent.
    pub annotations: &'a HashMap<String, Vec<String>>,
    pub kickoff_text: &'a str,
    pub now_ms: f64,
}

#[derive(Debug, Default, PartialEq)]
pub struct Composed {
    pub digest: Option<String>,
    /// The notes that actually went in; a note dropped for budget was never retrieved into context.
    pub included_ids: Vec<String>,
    pub dropped_floor_keys: Vec<String>,
    pub dropped_rest_keys: Vec<String>,
    pub dropped_related_keys: Vec<String>,
}

type Note<'a> = &'a ProjectMemoryEntry;

fn is_expired(note: &ProjectMemoryEntry, now_ms: f64) -> bool {
    note.expires_at.as_deref().and_then(parse_iso_ms).is_some_and(|at| at <= now_ms)
}

fn format_dropped_entry(note: &ProjectMemoryEntry) -> String {
    let title = collapse_whitespace(&note.title);
    if title.is_empty() {
        return safe_key(&note.key);
    }
    let shown = if js_length(&title) > DROPPED_TITLE_MAX_CHARS {
        format!("{}…", slice_by_code_points(&title, DROPPED_TITLE_MAX_CHARS))
    } else {
        title
    };
    match neutralise_relayed(&shown) {
        shown if shown.is_empty() => safe_key(&note.key),
        shown => format!("{} — {shown}", safe_key(&note.key)),
    }
}

fn summarize_dropped(notes: &[Note<'_>], never_delivered: &HashSet<String>) -> String {
    let line = |note: &Note<'_>| {
        let base = format_dropped_entry(note);
        if never_delivered.contains(&note.key) {
            format!("{base} (never delivered)")
        } else {
            base
        }
    };
    notes.iter().map(line).collect::<Vec<_>>().join(", ")
}

fn cited_dropped_line(keys: &[String]) -> String {
    let keys: Vec<String> = keys.iter().map(|key| safe_key(key)).collect();
    let listed = if keys.len() <= MAX_LISTED_CITED_DROPPED_KEYS {
        keys.join(", ")
    } else {
        format!(
            "{} (+{} more — full list above)",
            keys[..MAX_LISTED_CITED_DROPPED_KEYS].join(", "),
            keys.len() - MAX_LISTED_CITED_DROPPED_KEYS
        )
    };
    format!(
        "🔴 {} note(s) this kickoff cited by key were dropped for budget and did NOT reach you — run memory_read on each: {listed}",
        keys.len()
    )
}

/// Least recently delivered first (never delivered ahead of any timestamp), then most recently updated, then key.
fn sort_pinned_by_recency(mut notes: Vec<Note<'_>>) -> Vec<Note<'_>> {
    notes.sort_by(|a, b| match (&a.last_retrieved_at, &b.last_retrieved_at) {
        (x, y) if x == y => locale_compare(&b.updated_at, &a.updated_at).then_with(|| locale_compare(&a.key, &b.key)),
        (None, _) => Ordering::Less,
        (_, None) => Ordering::Greater,
        (Some(x), Some(y)) => locale_compare(x, y),
    });
    notes
}

struct Annotate<'a>(&'a HashMap<String, Vec<String>>);

impl Annotate<'_> {
    fn of(&self, note: &ProjectMemoryEntry) -> &[String] {
        self.0.get(&note.id).map_or(&[], Vec::as_slice)
    }
    fn block(&self, note: &ProjectMemoryEntry, full: bool) -> String {
        note_block(note, self.of(note), full)
    }
}

/// The size of the floor tier when rendered whole; zero when there is none.
fn floor_section_tokens(blocks: &[String]) -> f64 {
    if blocks.is_empty() {
        return 0.0;
    }
    estimate_tokens(&std::iter::once(PINNED_HEADER).chain(blocks.iter().map(String::as_str)).collect::<Vec<_>>().join(SECTION_SEP))
}

struct RelatedPack {
    section: Option<String>,
    included_ids: Vec<String>,
    dropped_from: usize,
}

/// Greedy prefix of the related tier against `cap`: stops at the first note that does not fit, so the best matches survive.
fn pack_related_prefix(related: &[Note<'_>], cap: f64, annotate: &Annotate<'_>, kickoff_text: &str) -> RelatedPack {
    let mut blocks: Vec<String> = Vec::new();
    let mut pack = RelatedPack { section: None, included_ids: Vec::new(), dropped_from: related.len() };
    for (at, note) in related.iter().enumerate() {
        blocks.push(annotate.block(note, is_key_cited_in_text(kickoff_text, &note.key)));
        let candidate = std::iter::once(RELATED_HEADER).chain(blocks.iter().map(String::as_str)).collect::<Vec<_>>().join(SECTION_SEP);
        if estimate_tokens(&candidate) > cap {
            pack.dropped_from = at;
            return pack;
        }
        pack.section = Some(candidate);
        pack.included_ids.push(note.id.clone());
    }
    pack
}

/// How many of the notes this kickoff cited by key fit the citation-priority reserve: at most three, and their whole renderings within `cap`.
fn pack_cited_rest_prefix(cited: &[Note<'_>], cap: f64, annotate: &Annotate<'_>) -> HashSet<String> {
    let mut blocks: Vec<String> = Vec::new();
    let mut included = HashSet::new();
    for note in cited.iter().take(CITED_REST_RESERVE_MAX_COUNT) {
        blocks.push(annotate.block(note, true));
        if estimate_tokens(&blocks.join(SECTION_SEP)) > cap {
            break;
        }
        included.insert(note.id.clone());
    }
    included
}

fn join_section(section: Option<String>, header: &str, line: String) -> String {
    match section {
        Some(section) => [section, line].join(SECTION_SEP),
        None => [header.to_owned(), line].join(SECTION_SEP),
    }
}

fn live(notes: &[ProjectMemoryEntry], now_ms: f64) -> Vec<Note<'_>> {
    notes.iter().filter(|note| !is_expired(note, now_ms)).collect()
}

pub fn compose_project_memory_digest(input: &ComposeInput<'_>) -> Composed {
    let (pinned, related) = (live(input.pinned, input.now_ms), live(input.related, input.now_ms));
    if pinned.is_empty() && related.is_empty() {
        return Composed::default();
    }
    let annotate = Annotate(input.annotations);
    let budget = input.budget_tokens;
    let kickoff = input.kickoff_text;
    let cited = |note: &ProjectMemoryEntry| is_key_cited_in_text(kickoff, &note.key);

    let floor_sorted = sort_pinned_by_recency(pinned.iter().copied().filter(|note| is_never_drop(note)).collect());
    let rest_sorted = sort_pinned_by_recency(pinned.iter().copied().filter(|note| !is_never_drop(note)).collect());

    let related_need = pack_related_prefix(&related, (budget * RELATED_RESERVE_FRACTION).floor(), &annotate, kickoff)
        .section
        .map_or(0.0, |section| estimate_tokens(&section));
    let rest_cap = (budget - related_need).max(0.0);

    let cited_rest: Vec<Note<'_>> = rest_sorted.iter().copied().filter(|note| cited(note)).collect();
    let prioritized = pack_cited_rest_prefix(&cited_rest, (rest_cap * CITED_REST_RESERVE_FRACTION).floor(), &annotate);
    let rest_ordered = rest_sorted
        .iter()
        .copied()
        .filter(|note| prioritized.contains(&note.id))
        .chain(rest_sorted.iter().copied().filter(|note| !prioritized.contains(&note.id)));

    let mut included_ids: Vec<String> = Vec::new();
    let mut blocks: Vec<String> = Vec::new();
    let mut floor_blocks: Vec<String> = Vec::new();
    let mut pinned_section: Option<String> = None;
    let (mut dropped_floor, mut dropped_rest): (Vec<Note<'_>>, Vec<Note<'_>>) = (Vec::new(), Vec::new());
    let mut never_delivered: HashSet<String> = HashSet::new();
    for note in floor_sorted.iter().copied().chain(rest_ordered) {
        let block = annotate.block(note, cited(note));
        let floor = is_never_drop(note);
        if floor {
            floor_blocks.push(block.clone());
        }
        let candidate = std::iter::once(PINNED_HEADER)
            .chain(blocks.iter().map(String::as_str))
            .chain(std::iter::once(block.as_str()))
            .collect::<Vec<_>>()
            .join(SECTION_SEP);
        if estimate_tokens(&candidate) > if floor { budget } else { rest_cap } {
            if floor {
                dropped_floor.push(note);
            } else {
                dropped_rest.push(note);
                if note.last_retrieved_at.is_none() {
                    never_delivered.insert(note.key.clone());
                }
            }
            continue;
        }
        blocks.push(block);
        pinned_section = Some(candidate);
        included_ids.push(note.id.clone());
    }
    let keys = |notes: &[Note<'_>]| notes.iter().map(|note| note.key.clone()).collect::<Vec<_>>();
    let cited_keys = |keys: &[String]| keys.iter().filter(|key| is_key_cited_in_text(kickoff, key)).cloned().collect::<Vec<_>>();
    let (dropped_floor_keys, dropped_rest_keys) = (keys(&dropped_floor), keys(&dropped_rest));
    if !dropped_floor.is_empty() {
        let fit = floor_sorted.len() - dropped_floor.len();
        let alarm = format!(
            "🚨 ALARM: {} note(s) tagged \"{NEVER_DROP_TAG}\" were STILL DROPPED — floor tier ≈ {} tok vs budget {} tok; {fit} of {} fit — this is a BROKEN GUARANTEE, not routine overflow: {}",
            dropped_floor.len(),
            js_number_text(floor_section_tokens(&floor_blocks)),
            js_number_text(budget),
            floor_sorted.len(),
            summarize_dropped(&dropped_floor, &HashSet::new()),
        );
        let mut section = join_section(pinned_section.take(), PINNED_HEADER, alarm);
        let cited_floor = cited_keys(&dropped_floor_keys);
        if !cited_floor.is_empty() {
            section = [section, cited_dropped_line(&cited_floor)].join(SECTION_SEP);
        }
        pinned_section = Some(section);
    }
    if !dropped_rest.is_empty() {
        let overflow =
            format!("⚠️ {} pinned note(s) dropped for budget: {}", dropped_rest.len(), summarize_dropped(&dropped_rest, &never_delivered));
        let mut section = join_section(pinned_section.take(), PINNED_HEADER, overflow);
        let cited_rest_keys = cited_keys(&dropped_rest_keys);
        if !cited_rest_keys.is_empty() {
            section = [section, cited_dropped_line(&cited_rest_keys)].join(SECTION_SEP);
        }
        pinned_section = Some(section);
    }
    let used_tokens = pinned_section.as_deref().map_or(0.0, estimate_tokens);

    let remaining = budget - used_tokens - if pinned_section.is_some() { estimate_tokens(SECTION_SEP) } else { 0.0 };
    let final_pack = pack_related_prefix(&related, remaining, &annotate, kickoff);
    included_ids.extend(final_pack.included_ids);
    let dropped_related = &related[final_pack.dropped_from..];
    let dropped_related_keys = keys(dropped_related);
    let mut related_section = final_pack.section;
    if !dropped_related.is_empty() {
        let overflow = format!(
            "⚠️ {} of {} related note(s) dropped for budget: {}",
            dropped_related.len(),
            related.len(),
            summarize_dropped(dropped_related, &HashSet::new())
        );
        let mut section = join_section(related_section.take(), RELATED_HEADER, overflow);
        let cited_related = cited_keys(&dropped_related_keys);
        if !cited_related.is_empty() {
            section = [section, cited_dropped_line(&cited_related)].join(SECTION_SEP);
        }
        related_section = Some(section);
    }

    let sections: Vec<String> = [pinned_section, related_section].into_iter().flatten().collect();
    Composed {
        digest: (!sections.is_empty()).then(|| sections.join(SECTION_SEP)),
        included_ids,
        dropped_floor_keys,
        dropped_rest_keys,
        dropped_related_keys,
    }
}
