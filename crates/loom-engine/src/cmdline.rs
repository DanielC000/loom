//! The refusal that replaces Windows' opaque `Cannot create process, error code: 206` (decision abcf0eba). It measures the command line
//! `loom_pty::windows_command_line` builds, which is the line the spawn really hands `CreateProcessW`.

use crate::cmd_exe_scan::{find_cmd_exe_injection, is_cmd_exe_script, CmdExeHit};
use loom_contract::number::js_length;
use std::fmt;

/// `CreateProcess` accepts 32,767 UTF-16 units including the terminating NUL, so a line of 32,766 units spawns and 32,767 does not
/// (measured against a real spawn by TS card abcf0eba).
pub const WINDOWS_COMMAND_LINE_LIMIT: usize = 32766;

/// A command line over the Windows limit, measured in UTF-16 units.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommandLineTooLong {
    len: usize,
}

impl CommandLineTooLong {
    pub fn utf16_units(&self) -> usize {
        self.len
    }

    pub fn over(&self) -> usize {
        self.len.saturating_sub(WINDOWS_COMMAND_LINE_LIMIT)
    }
}

impl fmt::Display for CommandLineTooLong {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "Spawn refused: the assembled command line is {} characters, {} over the Windows CreateProcess limit of {} \
             (this is what produces the raw, unhelpful \"Cannot create process, error code: 206\" OS failure). \
             Shorten the MCP config / settings path / disallowed-tools list for this spawn — the whole spawn \
             is refused until the combined command line fits.",
            self.len,
            self.over(),
            WINDOWS_COMMAND_LINE_LIMIT
        )
    }
}

impl std::error::Error for CommandLineTooLong {}

/// Why a spawn's command line is refused before `CreateProcessW` sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandLineRefused {
    TooLong(CommandLineTooLong),
    /// `CreateProcessW` reads the line up to its first NUL, so everything after it (the flags that confine the session) would be dropped.
    NulInArgument {
        index: usize,
    },
    NulInProgram,
    /// A `.cmd`/`.bat` program, which `cmd.exe` re-parses, with text in the line it would execute (decision 725bd13b).
    CmdExe(CmdExeHit),
}

impl fmt::Display for CommandLineRefused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::CmdExe(hit) => {
                let CmdExeHit { index, flag, class } = hit;
                match flag {
                    Some(flag) => write!(f, "Spawn refused: argument #{index} (the value of {flag})")?,
                    None => write!(f, "Spawn refused: argument #{index}")?,
                }
                write!(
                    f,
                    " contains {class}, and the executable is a .cmd/.bat file that Windows runs through cmd.exe, which would re-parse it \
                     as shell syntax. Install claude as a native executable (claude.exe) or fix the value behind this argument."
                )
            }
            Self::TooLong(too_long) => too_long.fmt(f),
            Self::NulInProgram => f.write_str("Spawn refused: the program path contains a NUL character."),
            Self::NulInArgument { index } => write!(
                f,
                "Spawn refused: argument {index} contains a NUL character, which would cut the Windows command line short \
                 and drop every flag after it."
            ),
        }
    }
}

impl std::error::Error for CommandLineRefused {}

/// Refuses a spawn whose command line would not fit or would be truncated. The caller runs it on Windows only; POSIX has no such ceiling
/// and `std` already refuses a NUL there.
pub fn preflight_windows_command_line(bin: &str, args: &[String]) -> Result<(), CommandLineRefused> {
    if !loom_pty::is_representable_arg(bin) {
        return Err(CommandLineRefused::NulInProgram);
    }
    if let Some(index) = args.iter().position(|arg| !loom_pty::is_representable_arg(arg)) {
        return Err(CommandLineRefused::NulInArgument { index });
    }
    if is_cmd_exe_script(bin) {
        if let Some(hit) = find_cmd_exe_injection(bin, args) {
            return Err(CommandLineRefused::CmdExe(hit));
        }
    }
    let len = js_length(&loom_pty::windows_command_line(bin, args));
    if len > WINDOWS_COMMAND_LINE_LIMIT {
        return Err(CommandLineRefused::TooLong(CommandLineTooLong { len }));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const BIN: &str = "claude";

    fn units(args: &[String]) -> usize {
        loom_pty::windows_command_line(BIN, args).encode_utf16().count()
    }

    /// One bare argument of `a`s that makes the whole line exactly `len` UTF-16 units: the program, a space, then the argument.
    fn args_for(len: usize) -> Vec<String> {
        let program_and_space = units(&[]) + 1;
        vec!["a".repeat(len - program_and_space)]
    }

    #[test]
    fn the_limit_is_the_measured_32766() {
        // spawn-command-line-preflight.mjs 77
        assert_eq!(WINDOWS_COMMAND_LINE_LIMIT, 32766);
    }

    #[test]
    fn a_line_of_exactly_the_limit_is_accepted_and_one_unit_more_is_refused() {
        // spawn-command-line-preflight.mjs 126-129
        let at = args_for(WINDOWS_COMMAND_LINE_LIMIT);
        let over = args_for(WINDOWS_COMMAND_LINE_LIMIT + 1);
        assert_eq!(units(&at), WINDOWS_COMMAND_LINE_LIMIT);
        assert_eq!(preflight_windows_command_line(BIN, &at), Ok(()));
        assert_eq!(too_long(preflight_windows_command_line(BIN, &over)), WINDOWS_COMMAND_LINE_LIMIT + 1);
    }

    fn too_long(result: Result<(), CommandLineRefused>) -> usize {
        match result {
            Err(CommandLineRefused::TooLong(refused)) => refused.utf16_units(),
            other => panic!("expected TooLong, got {other:?}"),
        }
    }

    #[test]
    fn the_overshoot_never_underflows() {
        assert_eq!(CommandLineTooLong { len: 0 }.over(), 0);
        assert_eq!(CommandLineTooLong { len: WINDOWS_COMMAND_LINE_LIMIT + 3 }.over(), 3);
    }

    #[test]
    fn an_argument_with_a_nul_is_refused_with_its_index_and_a_later_clean_one_is_not() {
        let args: Vec<String> = ["--model", "opus\u{0}", "--strict-mcp-config"].map(String::from).to_vec();
        assert_eq!(preflight_windows_command_line(BIN, &args), Err(CommandLineRefused::NulInArgument { index: 1 }));
        assert_eq!(preflight_windows_command_line(BIN, &args[..1]), Ok(()));
        assert!(CommandLineRefused::NulInArgument { index: 1 }.to_string().contains("NUL"));
    }

    #[test]
    fn a_nul_in_the_program_path_is_refused() {
        assert_eq!(preflight_windows_command_line("cla\u{0}ude", &[]), Err(CommandLineRefused::NulInProgram));
        assert!(CommandLineRefused::NulInProgram.to_string().contains("NUL"));
    }

    #[test]
    fn the_length_counts_utf16_units_not_bytes_or_chars() {
        // U+1F600 is 2 UTF-16 units, 4 UTF-8 bytes and 1 char. 16,000 of them: 32,009 units (fits), 64,009 bytes (would not), 16,009 chars.
        let fits = vec!["\u{1F600}".repeat(16_000)];
        assert!(units(&fits) < WINDOWS_COMMAND_LINE_LIMIT);
        assert!(loom_pty::windows_command_line(BIN, &fits).len() > WINDOWS_COMMAND_LINE_LIMIT);
        assert_eq!(preflight_windows_command_line(BIN, &fits), Ok(()));
        // 16,500 of them: 33,009 units (refused) but only 16,509 chars (a char count would accept it)
        let too_long = vec!["\u{1F600}".repeat(16_500)];
        assert!(loom_pty::windows_command_line(BIN, &too_long).chars().count() < WINDOWS_COMMAND_LINE_LIMIT);
        assert_eq!(self::too_long(preflight_windows_command_line(BIN, &too_long)), units(&too_long));
    }

    #[test]
    fn a_non_bmp_argument_straddling_the_limit_is_accepted_at_it_and_refused_one_unit_over() {
        let pairs = "\u{1F600}".repeat((WINDOWS_COMMAND_LINE_LIMIT - (units(&[]) + 2)) / 2);
        let at = vec![format!("{pairs}a")];
        assert_eq!(units(&at), WINDOWS_COMMAND_LINE_LIMIT);
        assert_eq!(preflight_windows_command_line(BIN, &at), Ok(()));
        let over = vec![format!("{pairs}aa")];
        assert_eq!(too_long(preflight_windows_command_line(BIN, &over)), WINDOWS_COMMAND_LINE_LIMIT + 1);
    }

    #[test]
    fn the_message_names_the_length_the_limit_the_overshoot_and_the_os_symptom() {
        // spawn-command-line-preflight.mjs 140-146
        let message = CommandLineTooLong { len: 32770 }.to_string();
        assert!(message.contains("is 32770 characters"));
        assert!(message.contains("4 over the Windows CreateProcess limit of 32766"));
        assert!(message.contains("error code: 206"));
        assert!(message.contains("MCP config / settings path / disallowed-tools"));
        assert!(!message.to_lowercase().contains("startup prompt"));
    }

    #[test]
    fn an_oversized_argument_other_than_a_prompt_is_still_refused() {
        // spawn-command-line-preflight.mjs 220
        let settings = vec!["--settings".to_string(), "p".repeat(WINDOWS_COMMAND_LINE_LIMIT)];
        assert!(preflight_windows_command_line(BIN, &settings).is_err());
    }

    #[test]
    fn the_rust_line_leaves_a_program_without_a_space_bare_as_the_ts_line_does() {
        let line = loom_pty::windows_command_line(r"C:\bin\claude.exe", &["--print".to_string()]);
        assert_eq!(line, r"C:\bin\claude.exe --print");
        assert_eq!(line.encode_utf16().count(), r"C:\bin\claude.exe --print".len());
    }
}
