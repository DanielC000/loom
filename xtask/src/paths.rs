//! No tracked path is longer than 200 characters (card 30858f4f). A hosted GitHub Windows runner checks out with the 260-character MAX_PATH limit, and a longer path fails the whole checkout before any job runs; this host sets `core.longpaths`, so nothing local would show it.

use std::path::Path;
use std::process::Command;

const MAX_PATH_CHARS: usize = 200;

pub fn check(root: &Path) -> Result<Vec<String>, String> {
    let out = Command::new("git").args(["ls-files", "-z"]).current_dir(root).output().map_err(|e| format!("git ls-files: {e}"))?;
    if !out.status.success() {
        return Err(format!("git ls-files failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    too_long(&String::from_utf8_lossy(&out.stdout))
}

fn too_long(listing: &str) -> Result<Vec<String>, String> {
    if listing.is_empty() {
        return Err("no tracked files: run xtask from a git checkout with the tree added (`git add -A`)".to_string());
    }
    Ok(listing
        .split('\0')
        .filter(|path| path.chars().count() > MAX_PATH_CHARS)
        .map(|path| format!("{path}: {} characters; a tracked path may not exceed {MAX_PATH_CHARS}", path.chars().count()))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_of_exactly_the_limit_passes_and_one_character_more_is_named() {
        let at_limit = "a".repeat(MAX_PATH_CHARS);
        let over = "b".repeat(MAX_PATH_CHARS + 1);
        let listing = format!("short.txt\0{at_limit}\0{over}\0");
        let found = too_long(&listing).unwrap();
        assert_eq!(found.len(), 1);
        assert!(found[0].starts_with(&over) && found[0].contains("201 characters"), "{found:?}");
    }

    #[test]
    fn length_counts_characters_not_bytes() {
        let wide = "é".repeat(MAX_PATH_CHARS);
        assert!(too_long(&wide).unwrap().is_empty());
    }

    #[test]
    fn an_empty_listing_is_refused_not_passed() {
        let err = too_long("").unwrap_err();
        assert!(err.contains("no tracked files"), "{err}");
    }
}
