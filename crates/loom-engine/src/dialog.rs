//! Naming the blocking dialogs an unattended `claude` can stall on before SessionStart, from `collapse_boot` text. Detect and name only: the
//! session never answers one for the user. The mid-session modal check is `modal`.

use crate::text16::{index_of, last_index_of, units};

/// The patterns are ASCII, and a JavaScript `/i` without the `u` flag never folds a non-ASCII character onto an ASCII one, so only ASCII
/// letters are lowered.
pub(crate) fn ci(flat_collapsed: &str) -> Vec<u16> {
    units(&flat_collapsed.to_ascii_lowercase())
}

fn has(flat: &[u16], needle: &str) -> bool {
    index_of(flat, &units(needle)).is_some()
}

fn last(flat: &[u16], needle: &str) -> Option<usize> {
    last_index_of(flat, &units(needle))
}

const EXTERNAL_IMPORTS: &str = "externalimports";
const MCP_SERVER: &str = "mcpserver";
const REJECT_ALL: &str = "rejectall";
const TRUST_OLD: &str = "isthisaprojectyoutrust";
const TRUST_NEW: &str = "isthisaprojectyoucreatedoroneyoutrust";

fn has_workspace_trust(flat: &[u16]) -> bool {
    has(flat, TRUST_OLD) || has(flat, TRUST_NEW)
}

fn has_enter_esc_footer(flat: &[u16]) -> bool {
    has(flat, "entertoconfirm") && has(flat, "esctocancel")
}

/// The resume-from-summary gate that appears before SessionStart on a large resumed session.
pub fn is_resume_summary_gate(flat_collapsed: &str) -> bool {
    let flat = ci(flat_collapsed);
    has(&flat, "resumefromsummary") && has(&flat, "resumefullsession")
}

/// The "N new MCP servers found" prompt: both of its sub-patterns, the one test every detector shares (decision e29923e3).
pub fn is_mcp_server_enable_signature(flat_collapsed: &str) -> bool {
    mcp_enable(&ci(flat_collapsed))
}

fn mcp_enable(flat: &[u16]) -> bool {
    has(flat, MCP_SERVER) && has(flat, REJECT_ALL)
}

/// The first matching known dialog, in priority order, the generic confirm/cancel footer last so an unnamed future dialog of that shape is
/// still caught.
pub fn detect_blocking_dialog_signature(flat_collapsed: &str) -> Option<&'static str> {
    let flat = ci(flat_collapsed);
    if has(&flat, EXTERNAL_IMPORTS) {
        Some("external-imports")
    } else if has_workspace_trust(&flat) {
        Some("workspace-trust")
    } else if mcp_enable(&flat) {
        Some("mcp-server-enable")
    } else if has_enter_esc_footer(&flat) {
        Some("enter-esc-footer")
    } else {
        None
    }
}

/// The specific dialog that appeared latest in the buffer, not the highest priority one. The MCP prompt is compound, so its position is the
/// later of its two sub-patterns. The generic footer is only a fallback and never ranks as a peer (decision 44fcf9ba).
pub fn detect_newest_blocking_dialog_signature(flat_collapsed: &str) -> Option<&'static str> {
    let flat = ci(flat_collapsed);
    let trust = [last(&flat, TRUST_OLD), last(&flat, TRUST_NEW)].into_iter().flatten().max();
    let mcp = if mcp_enable(&flat) { [last(&flat, MCP_SERVER), last(&flat, REJECT_ALL)].into_iter().flatten().max() } else { None };
    let candidates = [("external-imports", last(&flat, EXTERNAL_IMPORTS)), ("workspace-trust", trust), ("mcp-server-enable", mcp)];
    let mut best: Option<(&'static str, usize)> = None;
    for (name, pos) in candidates {
        if let Some(pos) = pos {
            if best.is_none_or(|(_, at)| pos > at) {
                best = Some((name, pos));
            }
        }
    }
    best.map(|(name, _)| name).or_else(|| has_enter_esc_footer(&flat).then_some("enter-esc-footer"))
}

/// Where the named dialog's question text ends: the later of its patterns' last matches (MCP is compound), in code units of `flat_collapsed`.
/// `None` for a name that is not one of the three specific dialogs, or when none of its patterns is present.
pub(crate) fn question_end(name: &str, flat_collapsed: &str) -> Option<usize> {
    let flat = ci(flat_collapsed);
    let end = |needle: &str| last(&flat, needle).map(|at| at + needle.len());
    let ends = match name {
        "workspace-trust" => [end(TRUST_OLD), end(TRUST_NEW)],
        "external-imports" => [end(EXTERNAL_IMPORTS), None],
        "mcp-server-enable" => [end(MCP_SERVER), end(REJECT_ALL)],
        _ => return None,
    };
    ends.into_iter().flatten().max()
}

/// Which option the resume gate's `❯` cursor sits on, `1` to `3`, or `None` when unreadable. The buffer is cumulative, so the last `❯N.` wins.
pub fn resume_gate_cursor_option(flat_collapsed: &str) -> Option<u8> {
    let u = units(flat_collapsed);
    let digit = (0..u.len().saturating_sub(2))
        .rev()
        .find(|&i| u[i] == 0x276f && (u16::from(b'0')..=u16::from(b'9')).contains(&u[i + 1]) && u[i + 2] == u16::from(b'.'))
        .map(|i| u[i + 1] - u16::from(b'0'));
    digit.filter(|d| (1..=3).contains(d)).map(|d| d as u8)
}

#[cfg(test)]
mod tests;
