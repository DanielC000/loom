//! `gitignore::ensure` against real files: it appends, it never rewrites a user's bytes, and it is idempotent.

#![allow(clippy::disallowed_methods, reason = "a test makes and removes its own directory synchronously")]

use std::path::PathBuf;

use loom::gitignore::ensure;

/// A directory under the target dir, removed when dropped, on a failed test too.
struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> std::io::Result<Self> {
        let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("gitignore-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn a_missing_file_is_created_with_every_entry() -> std::io::Result<()> {
    let dir = TempDir::new("fresh")?;
    ensure(&dir.0).await?;
    assert_eq!(std::fs::read(dir.0.join(".gitignore"))?, b"secret.key\n*.key\n*.pem\n");
    Ok(())
}

#[tokio::test]
async fn a_file_that_is_not_utf8_keeps_its_bytes_and_gets_the_entries_appended() -> std::io::Result<()> {
    let dir = TempDir::new("latin1")?;
    std::fs::write(dir.0.join(".gitignore"), b"# caf\xe9\nnode_modules")?;
    ensure(&dir.0).await?;
    let after = std::fs::read(dir.0.join(".gitignore"))?;
    assert_eq!(after, b"# caf\xe9\nnode_modules\nsecret.key\n*.key\n*.pem\n");
    ensure(&dir.0).await?;
    assert_eq!(std::fs::read(dir.0.join(".gitignore"))?, after, "a second run changes nothing");
    Ok(())
}

#[tokio::test]
async fn a_gitignore_that_cannot_be_read_counts_as_empty_but_one_that_cannot_be_appended_to_fails() -> std::io::Result<()> {
    let dir = TempDir::new("dir")?;
    std::fs::create_dir(dir.0.join(".gitignore"))?;
    assert!(ensure(&dir.0).await.is_err());
    Ok(())
}
