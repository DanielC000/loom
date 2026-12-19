//! The mid-session unknown-modal check: raw output tail in, the signature name or `None` out, never screen text. It only detects; the hold, its
//! timers and every write that a modal blocks belong to the session actor.
//! @decision 20ff76de — detect and name only, never answer a modal; never read the cumulative boot scans; no sliding-window rule.

use crate::dialog::{ci, detect_newest_blocking_dialog_signature, question_end};
use crate::screen::collapse_boot;
use crate::text16::{index_of, last_index_of, lossy, units};

/// Raw code units of output the check reads; never the cumulative boot scans.
pub const MODAL_TAIL_MAX_CHARS: usize = 3000;
const ECHO_MIN_UNITS: usize = 16;
const ECHO_CONTEXT_UNITS: usize = 24;
const ESC_TO_CANCEL: &str = "esctocancel";
const GENERIC_NAME: &str = "enter-esc-footer";
const ENTER_TO: [&str; 5] = ["entertoconfirm", "entertoselect", "entertocontinue", "entertoaccept", "entertochoose"];
/// Collapsed text of the live frame's own chrome, drawn on every repaint of the idle or busy composer and never part of a modal's question.
const LIVE_CHROME: [&str; 9] = [
    "shift+tabtocycle",
    "shifttabtocycle",
    "accepteditson",
    "planmodeon",
    "automodeon",
    "manualmodeon",
    "bypasspermissionson",
    "/effort",
    "esctointerrupt",
];
/// The one specific dialog whose option rows were captured from a real session.
const TRUST_OPTION_ROWS: &str = "yes,itrustthisfolder";
const TRUST_NAME: &str = "workspace-trust";
const LIGHT_RULE: u16 = 0x2500;
const HEAVY_RULE: u16 = 0x2501;
const PROMPT_MARK: u16 = 0x276f;
const MIN_RULE_RUN: usize = 20;

/// The text after the last full-screen erase (`ESC[2J` or `ESC[3J`), or `None` when the output holds none. Cursor-home alone is not an erase,
/// and an erase is not dismissal evidence either: the TUI erases and redraws a modal that is still up.
pub fn after_last_frame_reset(raw: &str) -> Option<&str> {
    let at = raw.as_bytes().windows(4).rposition(|w| w[0] == 0x1b && w[1] == b'[' && matches!(w[2], b'2' | b'3') && w[3] == b'J')?;
    Some(&raw[at + 4..])
}

/// The start of the last composer box in `flat`: a run of at least twenty `─`/`━` directly followed by `❯`.
fn last_composer_box(flat: &[u16]) -> Option<usize> {
    let mut run_start = 0;
    let mut run = 0;
    let mut last = None;
    for (i, &c) in flat.iter().enumerate() {
        if c == LIGHT_RULE || c == HEAVY_RULE {
            if run == 0 {
                run_start = i;
            }
            run += 1;
            continue;
        }
        if c == PROMPT_MARK && run >= MIN_RULE_RUN {
            last = Some(run_start);
        }
        run = 0;
    }
    last
}

fn has_composer_box(flat: &[u16]) -> bool {
    last_composer_box(flat).is_some()
}

/// Positive dismissal evidence in the output since a snapshot: a composer box drawn after the last modal footer, or with no footer at all. A box
/// drawn before a footer (erase, box, modal) means the modal is still up.
pub fn modal_dismissed_by(after_collapsed: &str) -> bool {
    let flat = ci(after_collapsed);
    let Some(box_at) = last_composer_box(&flat) else { return false };
    last_index_of(&flat, &units(ESC_TO_CANCEL)).is_none_or(|esc| esc < box_at)
}

struct Footer {
    esc: usize,
    enter: usize,
    start: usize,
    end: usize,
}

/// The confirm/cancel footer: the last `esctocancel` and the last `enterto…` hint, both required.
fn footer(flat: &[u16]) -> Option<Footer> {
    let esc = last_index_of(flat, &units(ESC_TO_CANCEL))?;
    let (enter, enter_end) = ENTER_TO.iter().filter_map(|hint| last_index_of(flat, &units(hint)).map(|at| (at, at + hint.len()))).max()?;
    Some(Footer { esc, enter, start: esc.min(enter), end: (esc + ESC_TO_CANCEL.len()).max(enter_end) })
}

fn is_quote_char(unit: u16) -> bool {
    matches!(unit, 0x22 | 0x27 | 0x60 | 0x201c | 0x201d | 0x2018 | 0x2019)
}

/// A footer is quoted text, not a live dialog, when the character right after it is a quote. Only the closing quote counts: a real dialog's
/// last option row can end in a quote or backtick directly before its footer, and idle mode chrome is no evidence (it is repainted under a
/// live modal).
fn is_quoted_footer(flat: &[u16], footer: &Footer) -> bool {
    flat.get(footer.end).is_some_and(|&unit| is_quote_char(unit))
}

/// The footer plus the text just before it is a partial echo of the session's own submitted prompt: the footer chunk can land mid-render, when
/// the whole-echo removal cannot match yet. `slice` clamps like a JavaScript `slice`.
fn footer_is_own_echo_fragment(flat: &[u16], footer: &Footer, echo: &[u16]) -> bool {
    if echo.len() < ECHO_MIN_UNITS {
        return false;
    }
    let from = footer.start.saturating_sub(ECHO_CONTEXT_UNITS);
    if footer.start - from < ECHO_MIN_UNITS {
        return false;
    }
    let to = footer.end.min(flat.len());
    let needle = &flat[from.min(to)..to];
    needle.is_empty() || index_of(echo, needle).is_some()
}

#[derive(Debug, PartialEq, Eq)]
enum Verdict {
    Live,
    Stale,
    Quoted,
}

/// Structure check for a specific signature. `Live`: the question is followed by the dialog's footer or option rows with no composer box after
/// them. `Stale`: that structure is followed by the box. `Quoted`: bare question text with the live frame's chrome after it, only for a dialog
/// whose option rows are known; any other bare text keeps `Live` so a missed real dialog fails toward visible.
fn classify_specific(name: &str, flat: &str, low: &[u16], footer: Option<&Footer>) -> Verdict {
    let Some(q) = question_end(name, flat) else { return Verdict::Live };
    let footer_after = footer.filter(|f| f.esc.min(f.enter) >= q);
    let has_rows = name == TRUST_NAME;
    let rows_end = if has_rows { last_index_of(low, &units(TRUST_OPTION_ROWS)).map(|at| at + TRUST_OPTION_ROWS.len()) } else { None };
    let rows_after = rows_end.filter(|&end| end >= q);
    if footer_after.is_some() || rows_after.is_some() {
        let structure_end = footer_after.map(|f| f.end).into_iter().chain(rows_after).max().unwrap_or(q);
        return if has_composer_box(&low[structure_end..]) { Verdict::Stale } else { Verdict::Live };
    }
    if !has_rows {
        return Verdict::Live;
    }
    if LIVE_CHROME.iter().any(|chrome| index_of(&low[q..], &units(chrome)).is_some()) {
        Verdict::Quoted
    } else {
        Verdict::Live
    }
}

fn remove_all(hay: &[u16], needle: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(hay.len());
    let mut rest = hay;
    while let Some(at) = index_of(rest, needle) {
        out.extend_from_slice(&rest[..at]);
        rest = &rest[at + needle.len()..];
    }
    out.extend_from_slice(rest);
    out
}

/// The CURRENT frame of the output, collapsed, with the session's own last prompt taken out so text Loom itself typed is never matched; and
/// that collapsed prompt.
fn current_frame(raw_tail: &str, echo_text: Option<&str>) -> (String, Vec<u16>) {
    let tail = units(raw_tail);
    let raw = lossy(&tail[tail.len().saturating_sub(MODAL_TAIL_MAX_CHARS)..]);
    let flat = collapse_boot(after_last_frame_reset(&raw).unwrap_or(&raw));
    let echo = units(&collapse_boot(echo_text.unwrap_or_default()));
    if echo.len() < ECHO_MIN_UNITS {
        return (flat, echo);
    }
    (lossy(&remove_all(&units(&flat), &echo)), echo)
}

/// The name of the modal on screen in `raw_tail`: a specific dialog's own name, `unknown-modal` for any other confirm/cancel footer, or `None`.
/// A footer followed by the redrawn composer box is stale, and a quoted one (a closing quote after it, or while `echo_turn_open` a fragment of
/// the session's own prompt) is text, not a live modal.
pub fn detect_mid_session_modal(raw_tail: &str, echo_text: Option<&str>, echo_turn_open: bool) -> Option<&'static str> {
    let (flat, echo) = current_frame(raw_tail, echo_text);
    let low = ci(&flat);
    let known = detect_newest_blocking_dialog_signature(&flat);
    let footer = footer(&low);
    if footer.as_ref().is_some_and(|f| has_composer_box(&low[f.end..])) {
        return None;
    }
    let flat_units = units(&flat);
    let quoted = |f: &Footer| is_quoted_footer(&flat_units, f) || (echo_turn_open && footer_is_own_echo_fragment(&flat_units, f, &echo));
    let live_footer = footer.as_ref().filter(|f| !quoted(f));
    if let Some(name) = known.filter(|&name| name != GENERIC_NAME) {
        match classify_specific(name, &flat, &low, live_footer) {
            Verdict::Live => return Some(name),
            Verdict::Stale => return None,
            Verdict::Quoted => {}
        }
    }
    live_footer.map(|_| "unknown-modal")
}

#[cfg(test)]
mod tests;
