//! The `CreateProcessW` command line and environment block. Pure, so both run on every OS.

/// A command line `CommandLineToArgvW` and the MSVC runtime split back into exactly `program` and `args`.
pub fn windows_command_line(program: &str, args: &[String]) -> String {
    let mut line = quote(program, true);
    for a in args {
        line.push(' ');
        line.push_str(&quote(a, false));
    }
    line
}

fn quote(arg: &str, always: bool) -> String {
    if !always && !arg.is_empty() && !arg.contains([' ', '\t', '\n', '\x0b', '"']) {
        return arg.to_string();
    }
    let mut out = String::from("\"");
    let mut backslashes = 0;
    for c in arg.chars() {
        match c {
            '\\' => backslashes += 1,
            '"' => {
                out.extend(std::iter::repeat_n('\\', backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            }
            _ => {
                out.extend(std::iter::repeat_n('\\', backslashes));
                out.push(c);
                backslashes = 0;
            }
        }
    }
    out.extend(std::iter::repeat_n('\\', backslashes * 2));
    out.push('"');
    out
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

    #[test]
    fn plain_arguments_stay_bare_and_the_program_is_always_quoted() {
        assert_eq!(windows_command_line(r"C:\a b\x.exe", &s(&["--flag", "v"])), r#""C:\a b\x.exe" --flag v"#);
    }

    #[test]
    fn spaces_empty_and_quotes_are_quoted() {
        assert_eq!(windows_command_line("p", &s(&["a b", "", r#"q"x"#])), r#""p" "a b" "" "q\"x""#);
    }

    #[test]
    fn backslashes_double_only_before_a_quote_or_the_closing_quote() {
        assert_eq!(windows_command_line("p", &s(&[r"a\b c"])), r#""p" "a\b c""#);
        assert_eq!(windows_command_line("p", &s(&[r"a b\"])), r#""p" "a b\\""#);
        assert_eq!(windows_command_line("p", &s(&[r#"a\"b"#])), r#""p" "a\\\"b""#);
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
