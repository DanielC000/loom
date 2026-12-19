//! What every crate's tests share about a case that cannot run on the host.
#![allow(
    clippy::disallowed_methods,
    reason = "compiled for tests only (feature `test-support`); the opt-in is read where the skip happens"
)]

/// A `SealedProbe` with a fixed answer, for a test that is not about the sealed-row check (`NoSealedRows`) or that needs one verdict.
pub struct FixedProbe(pub Result<bool, crate::secret::ProbeFailed>);

impl crate::secret::SealedProbe for FixedProbe {
    fn has_sealed_secret_rows(&self) -> Result<bool, crate::secret::ProbeFailed> {
        self.0
    }
}

pub const NO_SEALED_ROWS: FixedProbe = FixedProbe(Ok(false));

/// A test that cannot run its case here says so and passes; with `LOOM_TEST_NO_SKIP=1` (the Windows CI job) it fails instead, so a skip never reads as `ok`.
pub fn skip(reason: &str) {
    skip_with(std::env::var("LOOM_TEST_NO_SKIP").is_ok_and(|v| v == "1"), reason);
}

fn skip_with(no_skip: bool, reason: &str) {
    assert!(!no_skip, "LOOM_TEST_NO_SKIP=1: this case must run on this host, but it would skip: {reason}");
    eprintln!("SKIP: {reason}");
}

/// A directory link at `link` to `target`: a junction on Windows (no privilege needed), a symlink elsewhere. When the host refuses it the
/// case is skipped (false), and under `LOOM_TEST_NO_SKIP=1` the test fails instead.
pub fn link_dir(target: &std::path::Path, link: &std::path::Path) -> bool {
    #[cfg(windows)]
    let made =
        std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(link).arg(target).output().is_ok_and(|o| o.status.success());
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink(target, link).is_ok();
    if !made {
        skip(&format!("no directory link from {} to {}", link.display(), target.display()));
    }
    made
}

/// A file symlink at `link` to `target`. When the host refuses it the case is skipped (false), and under `LOOM_TEST_NO_SKIP=1` the test fails.
pub fn link_file(target: &std::path::Path, link: &std::path::Path) -> bool {
    #[cfg(windows)]
    let made = std::os::windows::fs::symlink_file(target, link).is_ok();
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink(target, link).is_ok();
    if !made {
        skip(&format!("no file symlink from {} to {}", link.display(), target.display()));
    }
    made
}

/// Remove the link itself, never what it points at.
pub fn unlink_dir(link: &std::path::Path) {
    let _ = std::fs::remove_file(link).or_else(|_| std::fs::remove_dir(link));
}

#[cfg(test)]
mod tests {
    use super::skip_with;

    #[test]
    fn a_skip_passes_by_default_and_fails_when_skips_are_forbidden() {
        skip_with(false, "forced skip");
        let err = std::panic::catch_unwind(|| skip_with(true, "forced skip")).unwrap_err();
        let msg = err.downcast_ref::<String>().cloned().unwrap_or_default();
        assert!(msg.contains("LOOM_TEST_NO_SKIP=1") && msg.contains("forced skip"), "{msg}");
    }
}
