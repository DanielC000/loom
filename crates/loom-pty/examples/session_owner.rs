//! Test helper that owns one live session, so a test can hard-kill the OWNER and count what survives.
//! `session_owner <marker> [forker flags]`: spawns the forker tree on a pty, prints `READY <pid>`, then holds the session until killed.

#![allow(clippy::disallowed_methods, reason = "a test helper binary forwards its own environment to the process it launches")]

use std::io::Write;

use loom_pty::{NativePty, PtyBackend, SpawnSpec};

fn main() {
    let Some(marker) = std::env::args().nth(1) else { return };
    let exe = std::env::current_exe().unwrap_or_default();
    let forker = exe.with_file_name(format!("forker{}", std::env::consts::EXE_SUFFIX));
    let mut spec = SpawnSpec::new(forker, std::env::current_dir().unwrap_or_default());
    spec.args = [marker, "3".into()].into_iter().chain(std::env::args().skip(2)).collect();
    spec.env = std::env::vars().collect();
    let mut child = match NativePty::default().spawn(spec) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("spawn failed: {e}");
            std::process::exit(2);
        }
    };
    println!("READY {}", child.tree.root_pid());
    let _ = std::io::stdout().flush();
    while child.output.blocking_recv().is_some() {}
}
