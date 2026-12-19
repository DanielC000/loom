//! Text helpers the skill store shares: the kebab-slug name rule, the line-ending-tolerant comparison, the frontmatter description
//! and the content hash. TS: `skills/store.ts` 22, 36, 289 and 796, with the JavaScript whitespace sets spelled out.

use loom_contract::number::{is_js_space, js_trim};
use sha2::{Digest, Sha256};

/// `NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/`: the skill's directory name, so also the traversal guard.
pub fn is_valid_skill_name(name: &str) -> bool {
    let b = name.as_bytes();
    let head = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    !b.is_empty() && b.len() <= 64 && head(b[0]) && b[1..].iter().all(|&c| head(c) || c == b'-')
}

/// `normalizeForCompare`: CRLF and lone CR become LF, trailing spaces and tabs go from every line, trailing newlines go from the end.
pub fn normalize_for_compare(s: &str) -> String {
    let lf = to_lf(s);
    let lines: Vec<&str> = lf.split('\n').map(|l| l.trim_end_matches([' ', '\t'])).collect();
    lines.join("\n").trim_end_matches('\n').to_owned()
}

/// `s.replace(/\r\n?/g, "\n")`.
pub fn to_lf(s: &str) -> String {
    s.replace("\r\n", "\n").replace('\r', "\n")
}

fn is_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `descriptionOf`: the `description:` value of the first `---` block, empty when absent. Not a YAML read: the value runs from the first
/// non-space character after the colon (the spaces may cross lines, as `\s*` does) to the end of that line.
pub fn description_of(content: &str) -> String {
    let Some(block) = frontmatter_block(content) else { return String::new() };
    let mut starts = vec![0];
    starts.extend(block.char_indices().filter(|(_, c)| is_line_terminator(*c)).map(|(i, c)| i + c.len_utf8()));
    for at in starts {
        let Some(rest) = block[at..].strip_prefix("description:") else { continue };
        let rest = rest.trim_start_matches(is_js_space);
        let end = rest.find(is_line_terminator).unwrap_or(rest.len());
        return js_trim(&rest[..end]).to_owned();
    }
    String::new()
}

/// `content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1]`.
fn frontmatter_block(content: &str) -> Option<&str> {
    frontmatter_range(content).map(|r| &content[r])
}

/// The byte range of that regex's group 1 in `content`.
pub(crate) fn frontmatter_range(content: &str) -> Option<std::ops::Range<usize>> {
    let rest = content.strip_prefix("---")?;
    let rest = rest.strip_prefix("\r\n").or_else(|| rest.strip_prefix('\n'))?;
    let start = content.len() - rest.len();
    (0..=rest.len()).filter(|&k| rest.is_char_boundary(k)).find_map(|k| {
        let tail = &rest[k..];
        let after = tail.strip_prefix("\r\n").or_else(|| tail.strip_prefix('\n'))?;
        after.starts_with("---").then_some(start..start + k)
    })
}

/// The first 16 hex characters of the SHA-256 of `s`'s bytes: the change detector the file-resolve guard compares.
pub fn content_hash(s: &str) -> String {
    hex(&Sha256::digest(s.as_bytes()))[..16].to_owned()
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The starter `SKILL.md` of a freshly created skill.
pub fn skill_template(name: &str) -> String {
    format!("---\nname: {name}\ndescription: \n---\n\n# {name}\n\nDescribe when this skill triggers and the steps to follow.\n")
}

#[cfg(test)]
mod tests;
