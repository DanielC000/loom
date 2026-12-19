//! Test helper: writes the arguments after the first, one `{:?}` line each, to the file the first names. A `.cmd` launched under a pty runs it so
//! the test sees exactly what the child's argv was.
#![allow(clippy::disallowed_methods, clippy::unwrap_used, clippy::expect_used)]

fn main() {
    let mut args = std::env::args().skip(1);
    let out = args.next().expect("the output file");
    let lines: String = args.map(|arg| format!("{arg:?}\n")).collect();
    std::fs::write(out, lines).expect("write the argv");
}
