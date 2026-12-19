#![cfg(windows)]
#![allow(clippy::disallowed_methods, clippy::unwrap_used, clippy::expect_used)]

mod support;

use loom_pty::{ConPty, PtyBackend, SpawnSpec};
use support::*;

/// A `.cmd` program runs under the pseudoconsole through `cmd.exe`, as under node-pty, and the child it starts sees the exact argv.
/// @decision 66761a5b — the application name of `CreateProcessW` is NULL; naming the `.cmd` there left the engine's child silent.
#[test]
fn a_cmd_program_runs_and_its_child_sees_the_exact_argv() {
    // The shim sits under a directory with a space, so its program token is quoted: only a NULL application name starts it (a non-NULL one
    // fails there), while the quoting alone would also fix a path without a space.
    let dir = std::env::temp_dir().join(unique_marker("cmdprog")).join("a b");
    std::fs::create_dir_all(&dir).unwrap();
    let out = dir.join("argv.txt");
    let script = dir.join("shim.cmd");
    std::fs::write(&script, format!("@echo off\r\n\"{}\" \"{}\" %*\r\n", example("argv_dump").display(), out.display())).unwrap();

    let args = ["a b", r#"say "hi" there"#, "100%", "x & y", "tab\tx", "plain", ""];
    let mut spec = SpawnSpec::new(&script, &dir);
    spec.args = args.iter().map(|a| a.to_string()).collect();
    spec.env = hermetic_env();
    let mut child = ConPty::new().spawn(spec).unwrap();
    assert_eq!(exit_code(&mut child), 0, "the shim ran to its end");

    let seen = std::fs::read_to_string(&out).expect("the child wrote its argv");
    let expected: String = args.iter().map(|a| format!("{a:?}\n")).collect();
    assert_eq!(seen, expected);
    drop(child);
    let _ = std::fs::remove_dir_all(dir.parent().unwrap());
}
