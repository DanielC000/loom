//! Reading the TUI footer: the screen text with its escapes and whitespace collapsed, and the permission mode the footer's label names. The
//! timers, key presses and notices that act on a reading belong to the session actor.

use crate::modes::LandedMode;
use crate::text16::{drop_js_space, index_of, last_index_of, lossy, strip_csi, strip_other, units};

/// ANSI and whitespace stripped, so words the TUI laid out with cursor moves run together (`accept edits on` → `acceptediton`).
pub fn collapse_boot(s: &str) -> String {
    lossy(&drop_js_space(&strip_csi(&units(s))))
}

/// `collapse_boot` that also strips the charset and keypad escapes. The footer reader's own collapse.
pub fn collapse_footer(s: &str) -> String {
    lossy(&collapse_footer_units(s))
}

fn collapse_footer_units(s: &str) -> Vec<u16> {
    drop_js_space(&strip_other(&strip_csi(&units(s))))
}

/// Footer mode labels (collapsed, lowercase), in the order the TS tests them. The real `default` footer is the labelled `manualmodeon`
/// (claude 2.1.322), not an unlabelled hint (decision d0c1e76d). The spike corpus's own table has four tokens and no `manualmodeon`; this is
/// the five-token table of host.ts:1755, and the spike's is not the reference.
const MODE_TOKENS: [(LandedMode, &str); 5] = [
    (LandedMode::Plan, "planmodeon"),
    (LandedMode::AcceptEdits, "accepteditson"),
    (LandedMode::Auto, "automodeon"),
    (LandedMode::BypassPermissions, "bypasspermissionson"),
    (LandedMode::Default, "manualmodeon"),
];

const DEFAULT_FOOTER: &str = "(shift+tabtocycle)·←foragents";
const DEFAULT_FOOTER_LOOKBACK: usize = 24;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModeReading {
    pub mode: LandedMode,
    pub matched_token: Option<&'static str>,
}

const UNKNOWN: ModeReading = ModeReading { mode: LandedMode::Unknown, matched_token: None };

fn flat_lower(s: &str) -> Vec<u16> {
    units(&lossy(&collapse_footer_units(s)).to_lowercase())
}

/// The label token whose last occurrence is latest in `flat`, with that position. The footer is repainted continuously, so the last label is
/// the current mode.
fn last_label(flat: &[u16]) -> Option<(LandedMode, &'static str, usize)> {
    let mut best: Option<(LandedMode, &'static str, usize)> = None;
    for (mode, token) in MODE_TOKENS {
        if let Some(idx) = last_index_of(flat, &units(token)) {
            if best.is_none_or(|(_, _, at)| idx > at) {
                best = Some((mode, token, idx));
            }
        }
    }
    best
}

/// `shift\+tab[a-z]{0,3}cycle`: the cycle hint, tolerant of up to three characters dropped across a line wrap.
fn has_cycle_hint(flat: &[u16]) -> bool {
    let head = units("shift+tab");
    let tail = units("cycle");
    (0..flat.len()).any(|at| {
        flat[at..].starts_with(&head)
            && (0..=3).any(|k| {
                let rest = &flat[at + head.len()..];
                rest.len() >= k + tail.len()
                    && rest[..k].iter().all(|&c| (u16::from(b'a')..=u16::from(b'z')).contains(&c))
                    && rest[k..].starts_with(&tail)
            })
    })
}

/// The mode named by the last footer label in `recent_output`; with no label but the cycle hint, `Default`; with neither, `Unknown`.
pub fn detect_permission_mode(recent_output: &str) -> ModeReading {
    let flat = flat_lower(recent_output);
    if let Some((mode, token, _)) = last_label(&flat) {
        return ModeReading { mode, matched_token: Some(token) };
    }
    if has_cycle_hint(&flat) {
        return ModeReading { mode: LandedMode::Default, matched_token: None };
    }
    UNKNOWN
}

fn has_label_residue(before: &[u16]) -> bool {
    let text = lossy(before);
    text.contains(['⏵', '⏸']) || text.contains("mode") || text.contains("edits") || text.contains("permission") || text.ends_with("on")
}

/// The mode a Shift+Tab press produced, from ONLY the bytes written after it, failing toward `Unknown` (decision d0c1e76d). A `Default`
/// needs the narrow positive evidence of a complete unlabelled footer (the exact hint and its `·←foragents` tail) with some text before it
/// and no label residue in the 24 units before the hint; a bare hint fragment is `Unknown`.
pub fn detect_permission_mode_since(window_output: &str) -> ModeReading {
    let flat = flat_lower(window_output);
    let mut best = last_label(&flat).map(|(mode, token, at)| (mode, Some(token), at));
    let footer = units(DEFAULT_FOOTER);
    let mut from = 0;
    while let Some(rel) = index_of(&flat[from..], &footer) {
        let at = from + rel;
        let before = &flat[at.saturating_sub(DEFAULT_FOOTER_LOOKBACK)..at];
        if !before.is_empty() && !has_label_residue(before) && best.is_none_or(|(_, _, idx)| at > idx) {
            best = Some((LandedMode::Default, None, at));
        }
        from = at + footer.len();
    }
    best.map_or(UNKNOWN, |(mode, matched_token, _)| ModeReading { mode, matched_token })
}

fn permissiveness(mode: LandedMode) -> Option<u8> {
    match mode {
        LandedMode::Plan => Some(0),
        LandedMode::Default => Some(1),
        LandedMode::AcceptEdits => Some(2),
        LandedMode::Auto => Some(3),
        LandedMode::BypassPermissions => Some(4),
        LandedMode::Unknown => None,
    }
}

/// The `[loom:mode-unconfirmed]` notice body, direction-aware: a landing more permissive than the target says so.
pub fn mode_unconfirmed_notice(landed: LandedMode, target: LandedMode) -> String {
    let (l, t) = (landed.as_str(), target.as_str());
    let head = format!(
        "[loom:mode-unconfirmed] Your permission mode settled at \"{l}\" rather than the configured \"{t}\" after boot — the mode-cycle's confirmation may have been dropped under host load, not necessarily a choice you made."
    );
    match (permissiveness(landed), permissiveness(target)) {
        (Some(lp), Some(tp)) if lp > tp => format!(
            "{head} \"{l}\" is MORE permissive than \"{t}\": you may be running with fewer approval prompts than configured. Press Shift+Tab to cycle to \"{t}\" unless you chose this mode deliberately."
        ),
        _ => format!("{head} If you're unexpectedly blocked from writes/tools, press Shift+Tab (or call ExitPlanMode) to cycle to your working mode."),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CycleAction {
    Done,
    Press,
    GiveUp,
}

/// One step of the mode-convergence loop: at the target stop, out of presses give up, else press once.
pub fn next_cycle_action(current: LandedMode, target: LandedMode, presses: usize, max_presses: usize) -> CycleAction {
    if current == target {
        CycleAction::Done
    } else if presses >= max_presses {
        CycleAction::GiveUp
    } else {
        CycleAction::Press
    }
}

#[cfg(test)]
mod tests;
