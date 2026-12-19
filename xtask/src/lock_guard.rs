//! `cargo xtask ci` must not rewrite Cargo.lock (card d73f0bd5): an unlocked step that does would repair a stale lock and let every later `--locked` check pass on the repaired file. The lock's bytes are read before the first cargo step and compared after the last. A rewrite before xtask starts is not seen here; the cargo alias carries `--locked` for that.

use std::fs;
use std::path::Path;

pub fn snapshot(root: &Path) -> Result<Vec<u8>, String> {
    fs::read(root.join("Cargo.lock")).map_err(|e| format!("Cargo.lock cannot be read: {e}"))
}

pub fn unchanged(root: &Path, before: &[u8]) -> Result<(), String> {
    verdict(before, fs::read(root.join("Cargo.lock")).ok().as_deref())
}

fn verdict(before: &[u8], after: Option<&[u8]>) -> Result<(), String> {
    let Some(after) = after else {
        return Err("Cargo.lock is missing at the end of `xtask ci`: a step removed it".to_string());
    };
    if before == after {
        return Ok(());
    }
    let first = before.iter().zip(after).position(|(a, b)| a != b).unwrap_or(before.len().min(after.len()));
    Err(format!(
        "a step of this run rewrote Cargo.lock: {} bytes before, {} after, first difference at byte {first}",
        before.len(),
        after.len()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_identical_bytes_pass() {
        assert!(verdict(b"a = 1\n", Some(b"a = 1\n")).is_ok());
        assert!(verdict(b"a = 1\n", Some(b"a = 2\n")).is_err_and(|e| e.contains("rewrote Cargo.lock") && e.contains("byte 4")));
        assert!(verdict(b"a", Some(b"ab")).is_err_and(|e| e.contains("byte 1")));
        assert!(verdict(b"a", None).is_err_and(|e| e.contains("missing")));
    }

    #[test]
    fn a_missing_lock_cannot_be_snapshotted() {
        let dir = std::env::temp_dir().join(format!("xtask-lock-guard-{}", std::process::id()));
        assert!(fs::create_dir_all(&dir).is_ok());
        assert!(snapshot(&dir).is_err());
        assert!(fs::write(dir.join("Cargo.lock"), b"x").is_ok());
        assert_eq!(snapshot(&dir), Ok(b"x".to_vec()));
        assert!(unchanged(&dir, b"x").is_ok() && unchanged(&dir, b"y").is_err());
        assert!(fs::remove_dir_all(&dir).is_ok());
    }
}
