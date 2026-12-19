//! An absolute path as a Claude Code `permissions` glob, and the one union every deny list is built with. TS: `pty/permission-rules.ts`.
//!
//! The engine reads a single-slash absolute rule as relative to the settings file's directory, so it is inert on POSIX; the documented
//! universal-absolute form is `//<path>` and `//<drive>/<rest>` on Windows (decision 8d0ba38b). A rule is never built by hand around a path.

use crate::env::EnvPlatform;

/// The rule names the engine honours for a path: `Write(...)` entries are rejected outright, `Edit(...)` covers both.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuleTool {
    Read,
    Edit,
}

impl RuleTool {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Read => "Read",
            Self::Edit => "Edit",
        }
    }
}

fn forward_slashed(path: &str) -> String {
    path.replace('\\', "/")
}

/// `^([A-Za-z]):/(.*)$`: a drive letter and the rest. JavaScript's `.` does not match a line terminator, so a rest holding one is no match.
fn windows_drive(slashed: &str) -> Option<(char, &str)> {
    let drive = slashed.chars().next().filter(char::is_ascii_alphabetic)?;
    let rest = slashed.get(1..)?.strip_prefix(":/")?;
    (!rest.contains(['\n', '\r', '\u{2028}', '\u{2029}'])).then_some((drive, rest))
}

/// The universal-absolute form: `//<drive>/<rest>` (lowercase drive, no colon) for a Windows path, `/<path>` otherwise (a POSIX path already
/// starts with the other slash).
pub fn claude_absolute_glob(abs_path: &str) -> String {
    let slashed = forward_slashed(abs_path);
    match windows_drive(&slashed) {
        Some((drive, rest)) => format!("//{}/{rest}", drive.to_ascii_lowercase()),
        None => format!("/{slashed}"),
    }
}

/// Every absolute form to emit for `abs_path`. Windows adds the plain `C:/...` form: it is the one measured working there before the documented
/// form was adopted, and the two are not proven interchangeable.
pub fn claude_absolute_glob_forms(abs_path: &str, platform: EnvPlatform) -> Vec<String> {
    let universal = claude_absolute_glob(abs_path);
    match platform {
        EnvPlatform::Windows => vec![universal, forward_slashed(abs_path)],
        EnvPlatform::Posix => vec![universal],
    }
}

/// `Tool(<form><suffix>)` for every form of [`claude_absolute_glob_forms`]; `suffix` is e.g. `/**`.
pub fn claude_absolute_rules(tool: RuleTool, abs_path: &str, suffix: &str, platform: EnvPlatform) -> Vec<String> {
    claude_absolute_glob_forms(abs_path, platform).into_iter().map(|form| format!("{}({form}{suffix})", tool.as_str())).collect()
}

/// The human-only opt-out of [`assert_glob_safe_root`]: the literal `1`, read from the daemon's own env, never forwarded to a session.
pub const ALLOW_UNSAFE_DENY_ROOTS_ENV_VAR: &str = "LOOM_ALLOW_UNSAFE_DENY_ROOTS";

/// Why `abs_path` cannot be spliced into a deny rule as it is, or `None` when it can. The engine reads a rule path as a gitignore pattern, so
/// `[ ] * ? \` and a segment starting with `#` or `!` or ending in a space stop the rule matching the real directory (decision 4719181f).
/// Checked on the POSIX-normalised form: a Windows separator is no hit, a POSIX backslash is. `{ }` and `( )` are literal and not flagged.
pub fn unsafe_glob_root_reason(abs_path: &str, platform: EnvPlatform) -> Option<String> {
    let normalized = match platform {
        EnvPlatform::Windows => forward_slashed(abs_path),
        EnvPlatform::Posix => abs_path.to_owned(),
    };
    if let Some(bad) = normalized.chars().find(|c| matches!(c, '[' | ']' | '*' | '?' | '\\')) {
        return Some(format!("the character '{bad}'"));
    }
    normalized.split('/').find_map(|segment| {
        if segment.starts_with('#') {
            Some("a path segment starting with '#'".to_owned())
        } else if segment.starts_with('!') {
            Some("a path segment starting with '!'".to_owned())
        } else {
            segment.ends_with(' ').then(|| "a path segment ending with a space".to_owned())
        }
    })
}

/// A root the spawn would splice into a deny rule that the engine would not read back as that directory. Its text is the reference's.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error(
    "Refusing to spawn: the configured {label} \"{path}\" contains {reason}. Claude Code reads permission-rule paths as gitignore patterns, so a deny rule built from this path would silently stop matching the real directory and FAIL OPEN. Move or rename it to a path without [ ] * ? \\ , segments starting with # or !, or segments ending in a space. To spawn anyway, start the daemon with LOOM_ALLOW_UNSAFE_DENY_ROOTS=1: the deny rule for \"{path}\" may then not match, and agents may be able to write there."
)]
pub struct UnsafeDenyRoot {
    pub label: String,
    pub path: String,
    pub reason: String,
}

/// Refuses when any of `paths` (the raw and canonical forms of ONE configured root) is unsafe to splice, unless `allow_unsafe` (the human-only
/// opt-out) is set: then it says loudly, every time, what that costs. Call it only for a root that feeds a rule in this spawn.
pub fn assert_glob_safe_root(label: &str, paths: &[&str], platform: EnvPlatform, allow_unsafe: bool) -> Result<(), UnsafeDenyRoot> {
    for path in paths.iter().filter(|p| !p.is_empty()) {
        let Some(reason) = unsafe_glob_root_reason(path, platform) else { continue };
        if allow_unsafe {
            tracing::warn!(
                "[pty] {ALLOW_UNSAFE_DENY_ROOTS_ENV_VAR}=1 — the configured {label} \"{path}\" contains {reason}; the deny rule for it may not match, so agents may be able to read or write there (the deny may fail open)"
            );
            continue;
        }
        return Err(UnsafeDenyRoot { label: label.to_owned(), path: (*path).to_owned(), reason });
    }
    Ok(())
}

/// The one `[boot]` line when `LOOM_HOME` (the first of its raw and unfolded real forms that is unsafe) cannot be spliced into a deny rule, else
/// `None`. `allow_unsafe` is the human-only opt-out: it changes the wording, never whether the line is emitted. TS `loomHomeUnsafeDenyRootBootLine`.
pub fn loom_home_unsafe_deny_root_boot_line(paths: &[&str], platform: EnvPlatform, allow_unsafe: bool) -> Option<String> {
    let env_var = ALLOW_UNSAFE_DENY_ROOTS_ENV_VAR;
    paths.iter().find_map(|path| {
        let reason = unsafe_glob_root_reason(path, platform)?;
        Some(if allow_unsafe {
            format!("[boot] LOOM_HOME \"{path}\" contains {reason}; {env_var}=1 is set, so sessions will spawn but the LOOM_HOME deny rules may not match (the deny may fail open)")
        } else {
            format!("[boot] LOOM_HOME \"{path}\" contains {reason}; every agent session spawn will be REFUSED, because its LOOM_HOME deny rules would silently fail to match. Move LOOM_HOME to a path without glob characters, or start the daemon with {env_var}=1 to spawn anyway (the deny may then fail open)")
        })
    })
}

/// The `CLAUDE_CONFIG_DIR` twin of [`loom_home_unsafe_deny_root_boot_line`]: `None` when it is unset or empty or its raw value is fine. Only the raw
/// value is checked, as in TS; the spawn refusal also checks the projects root under it. TS `claudeConfigDirUnsafeDenyRootBootLine`.
pub fn claude_config_dir_unsafe_deny_root_boot_line(config_dir: Option<&str>, platform: EnvPlatform, allow_unsafe: bool) -> Option<String> {
    let env_var = ALLOW_UNSAFE_DENY_ROOTS_ENV_VAR;
    let dir = config_dir.filter(|dir| !dir.is_empty())?;
    let reason = unsafe_glob_root_reason(dir, platform)?;
    Some(if allow_unsafe {
        format!("[boot] CLAUDE_CONFIG_DIR \"{dir}\" contains {reason}; {env_var}=1 is set, so sessions will spawn but the transcript deny rules may not match (the deny may fail open)")
    } else {
        format!("[boot] CLAUDE_CONFIG_DIR \"{dir}\" contains {reason}; every spawn of a transcript-deny role (the Platform Lead included) will be REFUSED, because its transcript deny rules would silently fail to match. Move it to a path without glob characters, or start the daemon with {env_var}=1 to spawn anyway (the deny may then fail open)")
    })
}

/// Appends the rules `deny` does not hold, in order. The batch is judged against the list as it stood BEFORE the batch, so a rule the batch
/// names twice is added twice, as each `with*DenyForSpawn` step of the reference does (host.ts:4923-4927). A deny list only ever grows:
/// nothing here replaces or reorders what is there.
pub fn union_deny(deny: &mut Vec<String>, rules: impl IntoIterator<Item = String>) {
    let missing: Vec<String> = rules.into_iter().filter(|rule| !deny.contains(rule)).collect();
    deny.extend(missing);
}

#[cfg(test)]
mod tests;
