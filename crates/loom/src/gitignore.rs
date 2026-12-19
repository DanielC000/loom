//! The default `.gitignore` of the Loom home, so a user who runs `git init` there never commits the master key or any key
//! or certificate file beside it. Idempotent: it appends only the entries that are missing and never rewrites a user's bytes.

#![allow(clippy::disallowed_methods, reason = "`ensure_blocking` runs on the blocking pool, never on the async runtime")]

use std::io::{self, Write};
use std::path::Path;

use loom_contract::number::js_trim;

const DEFAULT_ENTRIES: [&str; 3] = ["secret.key", "*.key", "*.pem"];

/// The text to append to `existing`, empty when every default entry is already a line of it. Membership is judged on a
/// lossy decode, as Node's `readFileSync(path, "utf8")` decodes: bytes that are not UTF-8 never stop the boot.
fn missing_entries(existing: &[u8]) -> String {
    let text = String::from_utf8_lossy(existing);
    let lines: Vec<&str> = text.lines().map(js_trim).collect();
    let missing: Vec<&str> = DEFAULT_ENTRIES.iter().copied().filter(|e| !lines.contains(e)).collect();
    if missing.is_empty() {
        return String::new();
    }
    let lead = if existing.is_empty() || existing.ends_with(b"\n") { "" } else { "\n" };
    format!("{lead}{}\n", missing.join("\n"))
}

/// Any failure to read the file counts as an empty file, as in TS; a failure to append is an error. Blocking: call it from a blocking job.
pub fn ensure_blocking(home: &Path) -> io::Result<()> {
    let path = home.join(".gitignore");
    let existing = std::fs::read(&path).unwrap_or_default();
    let append = missing_entries(&existing);
    if append.is_empty() {
        return Ok(());
    }
    let mut file = std::fs::OpenOptions::new().append(true).create(true).open(&path)?;
    file.write_all(append.as_bytes())?;
    file.flush()
}

/// `ensure_blocking` on the blocking pool.
pub async fn ensure(home: &Path) -> io::Result<()> {
    let home = home.to_path_buf();
    tokio::task::spawn_blocking(move || ensure_blocking(&home)).await.map_err(io::Error::other)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fresh_file_gets_every_entry() {
        assert_eq!(missing_entries(b""), "secret.key\n*.key\n*.pem\n");
    }

    #[test]
    fn only_missing_entries_are_added_and_a_missing_final_newline_is_supplied() {
        assert_eq!(missing_entries(b"node_modules\n*.key"), "\nsecret.key\n*.pem\n");
        assert_eq!(missing_entries(b"secret.key\n*.key\n*.pem\n"), "");
    }

    #[test]
    fn crlf_lines_and_padding_count_as_present() {
        assert_eq!(missing_entries(b"secret.key\r\n  *.key  \r\n*.pem\r\n"), "");
    }

    #[test]
    fn bytes_that_are_not_utf8_do_not_hide_an_entry_or_a_line_end() {
        assert_eq!(missing_entries(b"# caf\xe9\nsecret.key\n*.key\n*.pem\n"), "");
        assert_eq!(missing_entries(b"# caf\xe9\nnode_modules"), "\nsecret.key\n*.key\n*.pem\n");
    }
}
