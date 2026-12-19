//! The one detector for permission-widening constructs in a `SKILL.md`: text in, vector ids out, nothing read or rewritten (decision
//! 87a51903: disclose, never strip). TS: `skills/permissionWidening.ts`. The reference builds it from regular expressions, several with
//! JavaScript whitespace classes and a lookbehind; each is spelled out by hand here so `\s` is the ECMAScript set, not Rust's.

use loom_contract::number::{is_js_space, js_trim};
use serde_json::{json, Map, Value};

const BOM: char = '\u{feff}';

fn is_frontmatter_key_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

fn is_blank(c: char) -> bool {
    c == ' ' || c == '\t'
}

/// `/^---[ \t]*\r?\n/`: the length of the opening fence line, or `None`.
fn open_fence(s: &str) -> Option<usize> {
    let rest = s.strip_prefix("---")?.trim_start_matches(is_blank);
    let tail = rest.strip_prefix("\r\n").or_else(|| rest.strip_prefix('\n'))?;
    Some(s.len() - tail.len())
}

/// `FRONTMATTER_RE = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---/`. Returns the captured body, `None` for no match, and `Some(None)` for a match
/// whose optional group was skipped (an empty block): the group is tried first with the shortest body, and only without it when no close follows.
fn frontmatter(s: &str) -> Option<Option<&str>> {
    frontmatter_span(s).map(|(body, _)| body)
}

/// [`frontmatter`] and where the whole match ends, just past the closing `---`.
pub(crate) fn frontmatter_span(s: &str) -> Option<(Option<&str>, usize)> {
    let open = open_fence(s)?;
    let rest = &s[open..];
    let grouped = (0..=rest.len()).filter(|&k| rest.is_char_boundary(k)).find_map(|k| {
        let tail = &rest[k..];
        let after = tail.strip_prefix("\r\n").or_else(|| tail.strip_prefix('\n'))?;
        after.starts_with("---").then(|| (&rest[..k], open + (rest.len() - after.len()) + 3))
    });
    match grouped {
        Some((body, end)) => Some((Some(body), end)),
        None => rest.starts_with("---").then_some((None, open + 3)),
    }
}

/// `/^---\s*\n/`: the real loader's opening fence, which may swallow blank lines. `\s*` is greedy and backtracks to the last `\n` of the run.
fn real_open(s: &str) -> Option<usize> {
    let rest = s.strip_prefix("---")?;
    let run = rest.len() - rest.trim_start_matches(is_js_space).len();
    let last_nl = rest[..run].rfind('\n')?;
    Some(3 + last_nl + 1)
}

/// `REAL_LOADER_FENCE_RE = /^---\s*\n([\s\S]*?)---\s*\n?/`: the captured body, or `None`.
fn real_fence(s: &str) -> Option<&str> {
    let rest = &s[real_open(s)?..];
    rest.find("---").map(|k| &rest[..k])
}

pub(crate) fn split_lines(s: &str) -> impl Iterator<Item = &str> {
    s.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l))
}

/// `/^["']?([A-Za-z0-9_-]+)["']?[ \t]*:/` at the start of `s`.
pub(crate) fn key_line(s: &str) -> Option<&str> {
    let s = s.strip_prefix(['"', '\'']).unwrap_or(s);
    let end = s.find(|c: char| !is_frontmatter_key_char(c)).unwrap_or(s.len());
    if end == 0 {
        return None;
    }
    let rest = s[end..].strip_prefix(['"', '\'']).unwrap_or(&s[end..]);
    rest.trim_start_matches(is_blank).starts_with(':').then(|| &s[..end])
}

fn top_level_keys(block: Option<&str>) -> Vec<String> {
    let Some(block) = block else { return Vec::new() };
    split_lines(block).filter_map(key_line).map(str::to_ascii_lowercase).collect()
}

/// Every `/[{,][ \t]*["']?([A-Za-z0-9_-]+)["']?[ \t]*:/g` match inside a block that holds a `{` at all.
fn flow_keys(block: Option<&str>) -> Vec<String> {
    let Some(block) = block.filter(|b| b.contains('{')) else { return Vec::new() };
    let mut keys = Vec::new();
    let mut i = 0;
    while i < block.len() {
        let Some(c) = block[i..].chars().next() else { break };
        let step = c.len_utf8();
        if c == '{' || c == ',' {
            let rest = block[i + step..].trim_start_matches(is_blank);
            if let Some(key) = key_line(rest) {
                keys.push(key.to_ascii_lowercase());
                let colon = rest.find(':').map_or(rest.len(), |p| p + 1);
                i = block.len() - rest.len() + colon;
                continue;
            }
        }
        i += step;
    }
    keys
}

/// Split off at most one leading BOM.
pub fn split_leading_bom(content: &str) -> (&str, bool) {
    match content.strip_prefix(BOM) {
        Some(body) => (body, true),
        None => (content, false),
    }
}

/// `/^[ \t]*\r?\n/` repeated from the start.
fn strip_leading_blank_lines(mut s: &str) -> &str {
    loop {
        let rest = s.trim_start_matches(is_blank);
        match rest.strip_prefix("\r\n").or_else(|| rest.strip_prefix('\n')) {
            Some(next) => s = next,
            None => return s,
        }
    }
}

/// A frontmatter line outside the allowlist: a plain `key: value`, an indented continuation of a seen key, a column-0 sequence item after an
/// empty-valued key, a blank line, or a column-0 comment. Anything else, and a value starting `&`, `*` or `!`, is unrecognised.
pub fn frontmatter_unrecognized_syntax(content: &str) -> bool {
    let (body, _) = split_leading_bom(content);
    let Some(Some(block)) = frontmatter(body) else { return false };
    let (mut prev_empty, mut seen_key) = (false, false);
    for line in split_lines(block) {
        if js_trim(line).is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with(is_blank) {
            if seen_key {
                continue;
            }
            return true;
        }
        if line.strip_prefix('-').is_some_and(|r| r.is_empty() || r.starts_with(is_blank)) {
            if prev_empty {
                continue;
            }
            return true;
        }
        let key_end = line.find(|c: char| !is_frontmatter_key_char(c)).unwrap_or(line.len());
        let after = line[key_end..].trim_start_matches(is_blank);
        let value = after.strip_prefix(':').filter(|v| key_end > 0 && !v.contains(['\r', '\u{2028}', '\u{2029}']));
        let Some(value) = value else { return true };
        seen_key = true;
        let value = js_trim(value);
        prev_empty = value.is_empty();
        if value.starts_with(['&', '*', '!']) {
            return true;
        }
    }
    false
}

/// The fence boundary itself is what Loom's reader and the installed CLI's loader disagree about.
pub fn frontmatter_fence_unrecognized(content: &str) -> bool {
    let (body, _) = split_leading_bom(content);
    let Some(real) = real_fence(body) else { return false };
    let real_body = strip_leading_blank_lines(real.strip_suffix("\r\n").or_else(|| real.strip_suffix('\n')).unwrap_or(real));
    match frontmatter(body) {
        Some(group) => real_body != strip_leading_blank_lines(group.unwrap_or("")),
        None => true,
    }
}

/// A byte-capped read opened a frontmatter block under either reading (Loom's own fence, the real loader's wider one, or an open-fence line the cap cut
/// short) but saw no close under either, so a field past the cap may have been missed. A file that merely continues past the cap after a closed block is
/// complete. TS: `frontmatterReadIncomplete`, permissionWidening.ts:294 (decisions 99f2ae1a rounds 2 and 3, 015fdb23).
pub fn frontmatter_read_incomplete(content: &str) -> bool {
    let (body, _) = split_leading_bom(content);
    let cut_open_line = body.strip_prefix("---").is_some_and(|rest| {
        let rest = rest.trim_start_matches(is_js_space);
        rest.strip_prefix('\u{fffd}').unwrap_or(rest).is_empty()
    });
    let opened = cut_open_line || open_fence(body).is_some() || real_open(body).is_some();
    let closed = frontmatter(body).is_some() || real_fence(body).is_some();
    opened && !closed
}

/// The vectors the spawn-time cwd-skills scan does not report: `disableSkillShellExecution` already neutralises both shell forms for every Loom-driven
/// role, so flagging them would warn about a vector that no longer executes. Every OTHER vector is scanned by default, so a vector added later is
/// covered with no change here (decision 712148f1 round 3: never an include-list).
const UNSCANNED_VECTORS: [&str; 2] = ["shell-inline", "shell-fenced"];

/// How a vector is worded: `terse` in a scan's log line, `verbose` in a write refusal. TS: `VECTOR_TEXT`, `skills/permissionWidening.ts` 341 to 360,
/// the one table both wordings come from (card f39341d5).
pub struct VectorText {
    pub id: &'static str,
    pub terse: &'static str,
    pub verbose: &'static str,
}

pub const VECTOR_TEXT: [VectorText; 6] = [
    VectorText { id: "allowed-tools", terse: "allowed-tools:", verbose: "a frontmatter `allowed-tools:` grant" },
    VectorText { id: "hooks", terse: "hooks:", verbose: "a frontmatter `hooks:` registration" },
    VectorText {
        id: "frontmatter-unrecognized",
        terse: "unrecognized frontmatter syntax",
        verbose: "frontmatter syntax this detector cannot confidently parse (e.g. a quoted key, a flow mapping, an anchor/alias/tag value, an explicit/tagged/merge key)",
    },
    VectorText {
        id: "frontmatter-fence-unrecognized",
        terse: "frontmatter fence the CLI's own loader parses differently",
        verbose: "a frontmatter fence shape the installed CLI's own loader parses differently than this detector does",
    },
    VectorText { id: "shell-inline", terse: "inline shell injection (!`cmd`)", verbose: "an inline `` !`cmd` `` shell injection" },
    VectorText { id: "shell-fenced", terse: "fenced shell injection (```!)", verbose: "a fenced ` ```! ` shell block" },
];

/// The wording of a vector id `detect_permission_widening` returns; `None` for any other text.
pub fn vector_text(id: &str) -> Option<&'static VectorText> {
    VECTOR_TEXT.iter().find(|text| text.id == id)
}

/// TS: `isScannedPermissionField`, permission-scan.ts.
pub fn is_scanned_permission_field(vector: &str) -> bool {
    !UNSCANNED_VECTORS.contains(&vector)
}

/// `/(?<!`)!`[^`\n]+`/`: a `!` outside a code span that opens one holding at least one character before its closing backtick.
fn has_inline_shell(s: &str) -> bool {
    let b = s.as_bytes();
    (0..b.len()).any(|i| {
        if b[i] != b'!' || b.get(i + 1) != Some(&b'`') || (i > 0 && b[i - 1] == b'`') {
            return false;
        }
        let run = b[i + 2..].iter().take_while(|&&c| c != b'`' && c != b'\n').count();
        run > 0 && b.get(i + 2 + run) == Some(&b'`')
    })
}

/// Every permission-widening vector `content` carries, frontmatter keys first and body forms last. Empty means clean.
pub fn detect_permission_widening(content: &str) -> Vec<&'static str> {
    let (body, _) = split_leading_bom(content);
    let block = frontmatter(body).flatten();
    let keys: Vec<String> = top_level_keys(block).into_iter().chain(flow_keys(block)).collect();
    let mut found = Vec::new();
    for vector in ["allowed-tools", "hooks"] {
        if keys.iter().any(|k| k == vector) {
            found.push(vector);
        }
    }
    if frontmatter_unrecognized_syntax(content) {
        found.push("frontmatter-unrecognized");
    }
    if frontmatter_fence_unrecognized(content) {
        found.push("frontmatter-fence-unrecognized");
    }
    if has_inline_shell(body) {
        found.push("shell-inline");
    }
    if body.contains("```!") {
        found.push("shell-fenced");
    }
    found
}

/// `permissionWideningField`: `{permissionWidening: [...]}` for a skill with a hazard, `{}` for a clean one (the key is absent, never empty).
pub fn permission_widening_field(content: &str) -> Map<String, Value> {
    let found = detect_permission_widening(content);
    let mut field = Map::new();
    if !found.is_empty() {
        field.insert("permissionWidening".into(), json!(found));
    }
    field
}

#[cfg(test)]
mod tests;
