//! The installed-version gate on the `-n <name>` flag. TS: `meetsMinVersion` / `MIN_SESSION_NAME_VERSION` (session-name.ts) and its one use at the
//! spawn chokepoint (host.ts:9869, card f9b47cd1).
//!
//! An older claude REJECTS the unknown flag and would break EVERY spawn, so the flag is emitted only against a version positively confirmed to
//! support it: a missing or unparseable version fails closed. The caller passes its cached version; this never probes.

use loom_contract::number::js_trim;

/// The Claude Code version that introduced session naming.
pub const MIN_SESSION_NAME_VERSION: &str = "2.1.196";

/// `/^(\d+)\.(\d+)\.(\d+)/` on the trimmed text, each part read as a JavaScript number (so an absurdly long run still compares).
fn version_tuple(text: &str) -> Option<[f64; 3]> {
    let mut rest = js_trim(text);
    let mut parts = [0.0; 3];
    for (i, part) in parts.iter_mut().enumerate() {
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 {
            return None;
        }
        *part = rest[..digits].parse().ok()?;
        rest = &rest[digits..];
        if i < 2 {
            rest = rest.strip_prefix('.')?;
        }
    }
    Some(parts)
}

/// `version >= min` by (major, minor, patch). A missing or unparseable `version`, or an unparseable `min`, is false.
pub fn meets_min_version(version: Option<&str>, min: &str) -> bool {
    let (Some(have), Some(need)) = (version.and_then(version_tuple), version_tuple(min)) else { return false };
    have >= need
}

/// The name to pass as `-n`: `name` when it is non-empty and the installed claude is at least [`MIN_SESSION_NAME_VERSION`], else none.
pub fn gated_session_name<'a>(name: Option<&'a str>, installed_version: Option<&str>) -> Option<&'a str> {
    name.filter(|n| !n.is_empty() && meets_min_version(installed_version, MIN_SESSION_NAME_VERSION))
}

#[cfg(test)]
mod tests;
