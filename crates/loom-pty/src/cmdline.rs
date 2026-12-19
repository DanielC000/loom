//! The `CreateProcessW` command line and environment block. Pure, so both run on every OS.
//! @decision 66761a5b — the line is node-pty's `argsToCommandLine` byte for byte and `CreateProcessW` gets a NULL application name, as node-pty does: a `.cmd`/`.bat` program then runs through `cmd.exe` as under the reference. Do not quote the program, or any argument, more than node-pty does.

/// The command line node-pty's `argsToCommandLine` (lib/windowsPtyAgent.js, MSDN's `CommandLineToArgvW` convention) builds for `program` and `args`, the program being the first token. An
/// argument is wrapped in quotes only when it is empty, or holds a space or tab and does not already start and end with one; a `"` inside is always escaped.
pub fn windows_command_line(program: &str, args: &[String]) -> String {
    let mut line = String::new();
    for (index, arg) in std::iter::once(program).chain(args.iter().map(String::as_str)).enumerate() {
        if index > 0 {
            line.push(' ');
        }
        push_arg(&mut line, arg);
    }
    line
}

fn push_arg(line: &mut String, arg: &str) {
    let (first, last) = (arg.chars().next(), arg.chars().last());
    let lopsided = (first != Some('"')) != (last != Some('"'));
    let no_enclosing_quotes = first != Some('"') && last != Some('"');
    let spaced = arg.contains([' ', '\t']);
    let quote = arg.is_empty() || (spaced && arg.chars().count() > 1 && (lopsided || no_enclosing_quotes));
    if quote {
        line.push('"');
    }
    let mut backslashes = 0;
    for c in arg.chars() {
        match c {
            '\\' => backslashes += 1,
            '"' => {
                line.extend(std::iter::repeat_n('\\', backslashes * 2 + 1));
                line.push('"');
                backslashes = 0;
            }
            _ => {
                line.extend(std::iter::repeat_n('\\', backslashes));
                backslashes = 0;
                line.push(c);
            }
        }
    }
    if quote {
        line.extend(std::iter::repeat_n('\\', backslashes * 2));
        line.push('"');
    } else {
        line.extend(std::iter::repeat_n('\\', backslashes));
    }
}

/// `K=V\0` entries sorted by upper-cased name, then a final `\0`, as UTF-16.
pub fn windows_env_block(env: &[(String, String)]) -> Vec<u16> {
    let mut sorted: Vec<_> = env.iter().collect();
    sorted.sort_by_key(|(k, _)| k.to_uppercase());
    let mut block: Vec<u16> = Vec::new();
    for (k, v) in sorted {
        block.extend(format!("{k}={v}").encode_utf16());
        block.push(0);
    }
    block.push(0);
    if env.is_empty() {
        block.push(0);
    }
    block
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(a: &[&str]) -> Vec<String> {
        a.iter().map(|x| x.to_string()).collect()
    }

    // Every expected line below was produced by node-pty@1.1.0's own argsToCommandLine for the same input.
    #[test]
    fn a_program_is_quoted_only_when_it_holds_a_space() {
        assert_eq!(windows_command_line(r"C:\a b\x.exe", &s(&["--flag", "v"])), r#""C:\a b\x.exe" --flag v"#);
        assert_eq!(windows_command_line(r"C:\n\claude.cmd", &s(&["--flag"])), r"C:\n\claude.cmd --flag");
        assert_eq!(windows_command_line(r"C:\Program Files\n\c.cmd", &s(&["--x"])), r#""C:\Program Files\n\c.cmd" --x"#);
    }

    #[test]
    fn spaces_empty_and_quotes_follow_node_pty() {
        assert_eq!(windows_command_line("p", &s(&["a b", "", r#"q"x"#])), r#"p "a b" "" q\"x"#);
        assert_eq!(windows_command_line("p", &s(&[" "])), "p  ");
        assert_eq!(windows_command_line("p", &s(&[r#""a b"#])), r#"p "\"a b""#);
    }

    #[test]
    fn backslashes_double_only_before_a_quote_or_the_closing_quote() {
        assert_eq!(windows_command_line("p", &s(&[r"a\b c"])), r#"p "a\b c""#);
        assert_eq!(windows_command_line("p", &s(&[r"a b\"])), r#"p "a b\\""#);
        assert_eq!(windows_command_line("p", &s(&[r#"a\"b"#])), r#"p a\\\"b"#);
        assert_eq!(windows_command_line("p", &s(&[r"a\\"])), r"p a\\");
    }

    #[test]
    fn the_line_for_a_cmd_shim_keeps_cmd_metacharacters_inside_quotes_only_when_a_space_quotes_them() {
        let args = s(&["x & y", "100%", r#"say "hi" there"#, r#""quoted arg""#, r#""half"#, r#"a b""#, "tab\tx"]);
        assert_eq!(
            windows_command_line(r"C:\n\claude.cmd", &args),
            "C:\\n\\claude.cmd \"x & y\" 100% \"say \\\"hi\\\" there\" \\\"quoted arg\\\" \\\"half \"a b\\\"\" \"tab\tx\""
        );
    }

    #[test]
    fn the_environment_block_is_sorted_case_insensitively_and_double_terminated() {
        let block = windows_env_block(&[("b".into(), "2".into()), ("A".into(), "1".into())]);
        let text: String = String::from_utf16(&block).unwrap();
        assert_eq!(text, "A=1\0b=2\0\0");
    }

    #[test]
    fn an_empty_environment_is_still_a_valid_block() {
        assert_eq!(windows_env_block(&[]), vec![0, 0]);
    }
}
