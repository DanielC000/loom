//! Putting a value into a hook command line. The engine runs the command through a shell nobody here can name for certain (the repo
//! records no evidence of which shell Claude Code uses for hooks on either OS), so a value is accepted only when it means the same thing
//! quoted for `sh`, for `bash` and for `cmd.exe`; any other value is refused, never written.
//!
//! TS wraps every value in double quotes and escapes nothing (`claude-settings.ts` 247, 279, 291, 297, 307), so a path holding `"`, `$`
//! or a backtick breaks the quoting or expands. For every value the TS quoting handles correctly the output here is byte-identical.

use std::fmt;

/// A value that cannot be put into a hook command line without changing what it means.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unquotable {
    what: &'static str,
    reason: &'static str,
}

impl Unquotable {
    pub fn reason(&self) -> &'static str {
        self.reason
    }
}

impl fmt::Display for Unquotable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} cannot go into a hook command: {}", self.what, self.reason)
    }
}

impl std::error::Error for Unquotable {}

/// `"<value>"` when the double-quoted form is safe in `sh`, `bash` and `cmd.exe` alike.
///
/// Refused: `"` and the typographic quotes U+2018 to U+201E (PowerShell reads them as quote characters, and the hook shell is unknown),
/// `$` and a backtick (expansion in `sh`), `%` (expansion in `cmd.exe`), a control character (a newline ends the command), a doubled
/// backslash (`sh` collapses it, which also rules out a leading `\\` UNC prefix) and a trailing backslash (it would escape the closing
/// quote). A single backslash before an ordinary character, as in `C:\Users\me\hook.mjs`, passes unchanged. `!` passes: inside double
/// quotes it is literal in `sh`, in `cmd.exe` without delayed expansion (the default) and in PowerShell; only an interactive `bash`
/// expands it as history, and a hook command is not read interactively.
pub fn quote_arg(what: &'static str, value: &str) -> Result<String, Unquotable> {
    let refuse = |reason| Err(Unquotable { what, reason });
    if value.is_empty() {
        return refuse("it is empty");
    }
    if let Some(c) = value.chars().find(|c| c.is_control() || matches!(c, '"' | '$' | '`' | '%' | '\u{2018}'..='\u{201E}')) {
        return refuse(if c.is_control() {
            "it holds a control character"
        } else {
            "it holds one of the characters \" $ ` % or a typographic quote"
        });
    }
    if value.contains("\\\\") {
        return refuse("it holds a doubled backslash (a UNC prefix included)");
    }
    if value.ends_with('\\') {
        return refuse("it ends in a backslash");
    }
    Ok(format!("\"{value}\""))
}

/// A bare argument: a session id, a hook token or a port is written unquoted, so it must be a plain token of letters, digits, `.`, `_`, `-`.
pub fn bare_arg(what: &'static str, value: &str) -> Result<String, Unquotable> {
    if value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')) {
        Ok(value.to_owned())
    } else {
        Err(Unquotable { what, reason: "it holds a character outside letters, digits and . _ -" })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_ordinary_path_is_wrapped_in_double_quotes_exactly_as_ts_wraps_it() {
        for path in [
            "/home/me/.loom/assets/hook-relay.mjs",
            "/home/my user/a b/hook relay.mjs",
            "/srv/a&b/c(1)/it's/d",
            "/home/ünï/日本語/hook-relay.mjs",
            r"C:\Users\me\loom\packages\daemon\assets\hook-relay.mjs",
            r"C:\Program Files (x86)\Loom & Co\hook-relay.mjs",
        ] {
            assert_eq!(quote_arg("path", path).unwrap(), format!("\"{path}\""), "{path}");
        }
    }

    #[test]
    fn a_value_that_would_expand_or_end_the_quote_is_refused() {
        for bad in ["a\"b", "a$b", "a$(id)b", "a`id`b", "a%PATH%b", "a\nb", "a\rb", "a\0b", "a\tb", "", r"a\\b", r"\\server\share\x", "a\\"]
        {
            assert!(quote_arg("path", bad).is_err(), "{bad:?} must be refused");
        }
    }

    #[test]
    fn every_typographic_quote_powershell_reads_as_a_quote_is_refused() {
        for c in '\u{2018}'..='\u{201E}' {
            assert!(quote_arg("path", &format!("/a{c}b")).is_err(), "U+{:04X} must be refused", u32::from(c));
        }
        for ok in ['\u{2017}', '\u{201F}'] {
            assert!(quote_arg("path", &format!("/a{ok}b")).is_ok(), "U+{:04X} is outside the range", u32::from(ok));
        }
    }

    #[test]
    fn an_exclamation_mark_is_literal_in_every_candidate_shell_and_passes() {
        assert_eq!(quote_arg("path", "/home/me/loom!/hook.mjs").unwrap(), "\"/home/me/loom!/hook.mjs\"");
    }

    #[test]
    fn a_refusal_names_what_was_refused_and_never_the_value() {
        let text = quote_arg("the vault path", "/secret$name").unwrap_err().to_string();
        assert!(text.contains("the vault path") && !text.contains("secret"), "{text}");
    }

    #[test]
    fn a_bare_argument_is_a_plain_token_only() {
        for ok in ["abc-123_x.y", "0123456789abcdef", "4317"] {
            assert_eq!(bare_arg("id", ok).unwrap(), ok);
        }
        for bad in ["a b", "a;b", "a$b", "a\"b", "a'b", "a/b", "a\\b", "é", "a\n"] {
            assert!(bare_arg("id", bad).is_err(), "{bad:?}");
        }
    }
}
