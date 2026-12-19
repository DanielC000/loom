//! The strip half of the permission guard: the text delivered for a skill that is not human-vouched-for, with every permission-widening
//! construct the detector flags removed, or the whole file withheld when that cannot be proven clean. TS: `skills/permissionGuard.ts` 72 to
//! 208. The refusal half (a write-time check on `skill_write`) is the MCP card's. Decision 51a2462a; allowlist-first order 712148f1.

use crate::permission_widening::{
    detect_permission_widening, frontmatter_fence_unrecognized, frontmatter_span, frontmatter_unrecognized_syntax, key_line,
    split_leading_bom, split_lines, vector_text,
};

const BOM: char = '\u{feff}';
const STRIPPED_FRONTMATTER_KEYS: [&str; 2] = ["allowed-tools", "hooks"];
/// A defence in depth: one pass already strips a whole stacked trigger run, and a result still carrying a vector after this many is withheld.
const STRIP_FIXPOINT_MAX_PASSES: usize = 16;

/// What `stripPermissionWidening` made of a skill.
#[derive(Debug, PartialEq, Eq)]
pub enum Stripped {
    /// Nothing to strip: deliver the file untouched.
    Clean,
    Rewritten(String),
    /// A vector that cannot be removed to a verified-clean result: deliver nothing.
    Withheld,
}

/// Drop `allowed-tools` and `hooks` from the frontmatter block with each key's continuation lines, keeping every other line byte for byte.
fn strip_frontmatter_keys(content: &str) -> String {
    let Some((Some(block), end)) = frontmatter_span(content) else { return content.to_owned() };
    let eol = if content[..end].contains("\r\n") { "\r\n" } else { "\n" };
    let mut kept = Vec::new();
    let mut skipping = false;
    for line in split_lines(block) {
        if let Some(key) = key_line(line) {
            skipping = STRIPPED_FRONTMATTER_KEYS.contains(&key.to_ascii_lowercase().as_str());
        }
        if !skipping {
            kept.push(line);
        }
    }
    format!("---{eol}{}{eol}---{}", kept.join(eol), &content[end..])
}

/// `` !+`cmd` `` becomes `` `cmd` `` and a ` ```!+ ` fence becomes ` ``` `: the whole run of trigger characters goes in one pass.
fn strip_shell_triggers(content: &str) -> String {
    strip_fenced_triggers(&strip_inline_triggers(content))
}

/// Every `/(?<!`)!+`[^`\n]+`/g` match loses its leading `!` run. A `!` run that follows a backtick fails the lookbehind at its first
/// character only, so its second `!` can still start the match, as in the pattern.
fn strip_inline_triggers(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let (mut i, mut copied) = (0, 0);
    while i < b.len() {
        if b[i] == b'!' && (i == 0 || b[i - 1] != b'`') {
            let mut j = i;
            while j < b.len() && b[j] == b'!' {
                j += 1;
            }
            if b.get(j) == Some(&b'`') {
                let mut k = j + 1;
                while k < b.len() && b[k] != b'`' && b[k] != b'\n' {
                    k += 1;
                }
                if k > j + 1 && b.get(k) == Some(&b'`') {
                    out.push_str(&s[copied..i]);
                    out.push_str(&s[j..=k]);
                    i = k + 1;
                    copied = i;
                    continue;
                }
            }
        }
        i += 1;
    }
    out.push_str(&s[copied..]);
    out
}

fn strip_fenced_triggers(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let (mut i, mut copied) = (0, 0);
    while i < b.len() {
        if b[i..].starts_with(b"```!") {
            let mut j = i + 3;
            while b.get(j) == Some(&b'!') {
                j += 1;
            }
            out.push_str(&s[copied..i + 3]);
            i = j;
            copied = j;
        } else {
            i += 1;
        }
    }
    out.push_str(&s[copied..]);
    out
}

/// The content delivered for an agent-stamped or unstamped store skill. A leading BOM is held aside and put back, and the two syntax checks
/// run on the original content (each splits one BOM itself, so a second caller-side split would read an inert double BOM as live).
pub fn strip_permission_widening(content: &str) -> Stripped {
    let (body, has_bom) = split_leading_bom(content);
    if detect_permission_widening(content).is_empty() {
        return Stripped::Clean;
    }
    if frontmatter_unrecognized_syntax(content) || frontmatter_fence_unrecognized(content) {
        return Stripped::Withheld;
    }
    let mut current = body.to_owned();
    for _ in 0..STRIP_FIXPOINT_MAX_PASSES {
        let next = strip_shell_triggers(&strip_frontmatter_keys(&current));
        if next == current {
            break;
        }
        current = next;
    }
    if !detect_permission_widening(&current).is_empty() {
        return Stripped::Withheld;
    }
    Stripped::Rewritten(if has_bom { format!("{BOM}{current}") } else { current })
}

/// The plain-words label of each vector id, as the refusal names it.
fn vector_label(id: &str) -> &str {
    vector_text(id).map_or(id, |text| text.verbose)
}

/// `permissionWideningRefusalError`: `None` for clean content, else the refusal an agent-driven `skill_write` returns before it writes anything,
/// naming every detected vector in plain words and by id. Both agent write paths (the setup surface and the Platform Lead) use this one text.
pub fn permission_widening_refusal_error(content: &str) -> Option<String> {
    let vectors = detect_permission_widening(content);
    if vectors.is_empty() {
        return None;
    }
    let named = vectors.iter().map(|v| vector_label(v)).collect::<Vec<_>>().join(", ");
    Some(format!(
        "skill_write/skill_edit refused: this content carries {named} ({}) — an agent-written skill may not grant tools, register hooks, or run shell commands outside the normal permission classifier. Remove it and resubmit, or ask a human to add it through the Skills UI.",
        vectors.join(", ")
    ))
}

#[cfg(test)]
mod tests;
