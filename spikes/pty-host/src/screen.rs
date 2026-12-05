//! Pure screen/echo logic ported from the TS PTY host; each function mirrors its TS counterpart's output.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    AcceptEdits,
    Plan,
    Auto,
    BypassPermissions,
    Default,
    Unknown,
}

impl Mode {
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::AcceptEdits => "acceptEdits",
            Mode::Plan => "plan",
            Mode::Auto => "auto",
            Mode::BypassPermissions => "bypassPermissions",
            Mode::Default => "default",
            Mode::Unknown => "unknown",
        }
    }
}

// JS `\s`: differs from `char::is_whitespace` (JS has U+FEFF, lacks U+0085).
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

// /\x1b\[[0-9;?]*[ -/]*[@-~]/g
fn strip_csi(s: &str) -> String {
    let c: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < c.len() {
        if c[i] == '\x1b' && c.get(i + 1) == Some(&'[') {
            let mut j = i + 2;
            while j < c.len() && (c[j].is_ascii_digit() || c[j] == ';' || c[j] == '?') {
                j += 1;
            }
            while j < c.len() && ('\u{20}'..='\u{2f}').contains(&c[j]) {
                j += 1;
            }
            if j < c.len() && ('\u{40}'..='\u{7e}').contains(&c[j]) {
                i = j + 1;
                continue;
            }
        }
        out.push(c[i]);
        i += 1;
    }
    out
}

// /\x1b[()][0-9A-Za-z]|\x1b[=>]/g
fn strip_other(s: &str) -> String {
    let c: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < c.len() {
        if c[i] == '\x1b' {
            match c.get(i + 1) {
                Some('(') | Some(')')
                    if c.get(i + 2).is_some_and(|x| x.is_ascii_alphanumeric()) =>
                {
                    i += 3;
                    continue;
                }
                Some('=') | Some('>') => {
                    i += 2;
                    continue;
                }
                _ => {}
            }
        }
        out.push(c[i]);
        i += 1;
    }
    out
}

fn drop_spaces(s: &str) -> String {
    s.chars().filter(|c| !is_js_space(*c)).collect()
}

pub fn collapse_boot(s: &str) -> String {
    drop_spaces(&strip_csi(s))
}

pub fn collapse_footer(s: &str) -> String {
    drop_spaces(&strip_other(&strip_csi(s)))
}

const MODE_TOKENS: [(Mode, &str); 4] = [
    (Mode::Plan, "planmodeon"),
    (Mode::AcceptEdits, "accepteditson"),
    (Mode::Auto, "automodeon"),
    (Mode::BypassPermissions, "bypasspermissionson"),
];

fn has_cycle_hint(flat: &str) -> bool {
    let b = flat.as_bytes();
    flat.match_indices("shift+tab").any(|(i, _)| {
        let rest = &b[i + 9..];
        (0..=3).any(|k| {
            rest.len() >= k + 5
                && rest[..k].iter().all(u8::is_ascii_lowercase)
                && &rest[k..k + 5] == b"cycle"
        })
    })
}

/// Mode from the LAST footer label in `recent_output`.
pub fn detect_permission_mode(recent_output: &str) -> Mode {
    let flat = collapse_footer(recent_output).to_lowercase();
    let mut best: Option<(Mode, usize)> = None;
    for (mode, token) in MODE_TOKENS {
        if let Some(idx) = flat.rfind(token) {
            if best.is_none_or(|(_, b)| idx > b) {
                best = Some((mode, idx));
            }
        }
    }
    match best {
        Some((mode, _)) => mode,
        None if has_cycle_hint(&flat) => Mode::Default,
        None => Mode::Unknown,
    }
}

/// Input is `collapse_boot` output.
pub fn detect_blocking_dialog(flat: &str) -> Option<&'static str> {
    let f = flat.to_lowercase();
    if f.contains("externalimports") {
        Some("external-imports")
    } else if f.contains("isthisaprojectyoutrust") {
        Some("workspace-trust")
    } else if f.contains("mcpserver") && f.contains("rejectall") {
        Some("mcp-server-enable")
    } else if f.contains("entertoconfirm") && f.contains("esctocancel") {
        Some("enter-esc-footer")
    } else {
        None
    }
}

/// Workspace-trust dialog in the 2.1.323 wording ("Is this a project you created or one you trust?"),
/// which the TS signature `isthisaprojectyoutrust` no longer matches. Input is `collapse_boot` output.
pub fn is_workspace_trust_dialog(flat: &str) -> bool {
    flat.to_lowercase().contains("isthisaprojectyou")
}

/// FNV-1a over UTF-16 code units, as the TS `fnv1a32`.
pub fn fnv1a32(s: &str) -> String {
    let mut h: u32 = 0x811c9dc5;
    for u in s.encode_utf16() {
        h ^= u as u32;
        h = h.wrapping_mul(0x01000193);
    }
    format!("{h:08x}")
}

/// `redactedExcerpt` with message-content logging off.
pub fn redacted_excerpt(s: &str) -> String {
    let len = s.encode_utf16().count();
    if len < 8 {
        format!("<redacted len={len}>")
    } else {
        format!("<redacted len={len} hash={}>", fnv1a32(s))
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct PromptEcho {
    pub byte_identical: bool,
    pub written: String,
    pub reported: String,
}

/// The `[prompt-echo]` check: the UserPromptSubmit-reported prompt against the text written.
pub fn prompt_echo(written: &str, reported: &str) -> PromptEcho {
    PromptEcho {
        byte_identical: written == reported,
        written: redacted_excerpt(written),
        reported: redacted_excerpt(reported),
    }
}
