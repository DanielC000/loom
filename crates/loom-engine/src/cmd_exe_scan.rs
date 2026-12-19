//! Finds the text `cmd.exe` would execute in the command line a `.cmd`/`.bat` claude spawn hands `CreateProcessW`.
//! @decision e438e468 — scan the composed line statefully, never each argument against a character set: a spaced Windows profile path such
//! as `C:\Users\R & D\x.json` is quoted by the composer, so its operators are inert and must stay usable.

/// The value-taking flags Loom itself emits; the only argument texts a refusal may name. Boolean flags (`--fork-session`,
/// `--strict-mcp-config`) are absent on purpose: they take no value.
const VALUE_FLAGS: [&str; 9] = [
    "--resume",
    "--session-id",
    "--settings",
    "--permission-mode",
    "--append-system-prompt",
    "--model",
    "--disallowedTools",
    "-n",
    "--mcp-config",
];

/// `cmd.exe` operators that run or redirect when they sit outside quotes. `( )` are in: a pnpm block-form shim expands `%*` inside
/// `IF ... ( ... ) ELSE ( ... %* )`, where an unquoted `)` closes the block.
const OPERATORS: &str = "&|<>^()";

pub const OPERATOR_CLASS: &str = "a cmd.exe operator (one of & | < > ^ ( )) outside quotes";
pub const QUOTE_CLASS: &str = "a double-quote character";
pub const PERCENT_CLASS: &str = "a percent sign";
pub const LINE_BREAK_CLASS: &str = "a line break";

/// Where `cmd.exe` would execute part of the line. Carries no argument text, so a refusal can never echo a value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CmdExeHit {
    /// 1-based position among the arguments, the program excluded.
    pub index: usize,
    /// The value-taking flag directly before the argument, when there is one.
    pub flag: Option<&'static str>,
    pub class: &'static str,
}

/// Whether `bin` is run by `cmd.exe`: a `.cmd` or `.bat` file, in any case.
pub fn is_cmd_exe_script(bin: &str) -> bool {
    let lower = bin.to_ascii_lowercase();
    lower.ends_with(".cmd") || lower.ends_with(".bat")
}

/// `bin` itself is never scanned: it comes from the daemon's env or PATH, never agent text, and `cmd.exe` would already have run it.
pub fn find_cmd_exe_injection(bin: &str, args: &[String]) -> Option<CmdExeHit> {
    let hit = |index: usize, class| {
        let flag = index.checked_sub(1).and_then(|prev| args.get(prev)).and_then(|prev| VALUE_FLAGS.iter().find(|f| **f == prev));
        CmdExeHit { index: index + 1, flag: flag.copied(), class }
    };
    for (index, arg) in args.iter().enumerate() {
        if arg.contains('"') {
            return Some(hit(index, QUOTE_CLASS));
        }
        if arg.contains('%') {
            return Some(hit(index, PERCENT_CLASS));
        }
        if arg.contains(['\r', '\n']) {
            return Some(hit(index, LINE_BREAK_CLASS));
        }
    }
    let last = args.len().checked_sub(1)?;
    let line = loom_pty::windows_command_line(bin, args);
    let ends: Vec<usize> = (0..args.len()).map(|i| loom_pty::windows_command_line(bin, &args[..=i]).chars().count()).collect();
    let bin_end = loom_pty::windows_command_line(bin, &[]).chars().count();
    let mut in_quote = false;
    let mut region = 0;
    for (offset, c) in line.chars().enumerate() {
        if c == '"' {
            in_quote = !in_quote;
            continue;
        }
        if in_quote || !OPERATORS.contains(c) || offset < bin_end {
            continue;
        }
        while region < last && offset >= ends[region] {
            region += 1;
        }
        return Some(hit(region, OPERATOR_CLASS));
    }
    None
}

#[cfg(test)]
mod tests;
