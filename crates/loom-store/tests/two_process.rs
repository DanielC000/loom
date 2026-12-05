//! The home lock across real processes: a second daemon on a held home is refused, and the lock frees when the
//! holder exits. Drives the `boot` example, which is built alongside this test.

#![allow(clippy::disallowed_methods, reason = "a test process uses the OS temp dir and the path of its own executable")]

use std::process::Stdio;

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

#[tokio::test]
async fn a_second_process_on_a_held_home_is_refused_until_the_holder_exits() {
    let home = std::env::temp_dir().join(format!("loom-two-proc-{}", std::process::id()));
    let exe = std::env::current_exe().unwrap();
    let boot = exe.parent().unwrap().parent().unwrap().join("examples").join(format!("boot{}", std::env::consts::EXE_SUFFIX));

    let mut holder =
        Command::new(&boot).arg("--hold").arg(&home).stdin(Stdio::piped()).stdout(Stdio::piped()).kill_on_drop(true).spawn().unwrap();
    let mut ready = String::new();
    BufReader::new(holder.stdout.take().unwrap()).read_line(&mut ready).await.unwrap();
    assert_eq!(ready.trim(), "ready");

    let refused = Command::new(&boot).arg(&home).output().await.unwrap();
    assert!(!refused.status.success());
    assert!(String::from_utf8_lossy(&refused.stderr).contains("HomeLocked"), "{}", String::from_utf8_lossy(&refused.stderr));

    drop(holder.stdin.take());
    assert!(holder.wait().await.unwrap().success());

    let after = Command::new(&boot).arg(&home).output().await.unwrap();
    assert!(after.status.success(), "{}", String::from_utf8_lossy(&after.stderr));
    tokio::fs::remove_dir_all(&home).await.unwrap_or_default();
}
