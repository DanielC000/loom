//! Test child standing in for `claude --version` on Windows (POSIX tests write a shell script of the same behaviour); its behaviour is chosen by
//! its own file name, so a test copies it as `claude-<kind>`.
//! - `claude-ok`: prints a line holding two versions, and exits 0.
//! - `claude-silent`: prints text with no version, and exits 0.
//! - `claude-fail`: exits 3.
//! - `claude-hang`: writes its pid to `pid` beside itself, then sleeps far past any probe bound.
//! - `claude-flood`: the same, after printing 200000 bytes.
// A test child: a blocking write and sleep are the point, and it never runs inside the daemon's async runtime.
#![allow(clippy::disallowed_methods)]

use std::time::Duration;

const HANG: Duration = Duration::from_secs(60);

fn main() {
    if !std::env::args().skip(1).any(|arg| arg == "--version") {
        return;
    }
    let exe = std::env::current_exe().unwrap_or_default();
    let name = exe.file_stem().and_then(|stem| stem.to_str()).unwrap_or_default().to_owned();
    if name.contains("hang") || name.contains("flood") {
        if let Some(dir) = exe.parent() {
            let _ = std::fs::write(dir.join("pid"), std::process::id().to_string());
        }
        if name.contains("flood") {
            print!("{}", "x".repeat(200_000));
        }
        std::thread::sleep(HANG);
    } else if name.contains("fail") {
        std::process::exit(3);
    } else if name.contains("silent") {
        println!("no version here");
    } else {
        println!("claude-fixture 2.1.7 (Claude Code) 9.9.9");
    }
}
