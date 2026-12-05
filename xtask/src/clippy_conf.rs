//! Rule 14: the disallowed-methods list lives in the workspace's root `clippy.toml`. Clippy searches from a crate's directory upward and uses the first config it finds, so a config in any directory between a member and the root replaces the list for that member. Files below a member are refused too, although clippy never reads them: a stray config there is a mistake worth failing on.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::metadata::Package;
use crate::source::{dirs_up_to, files};

const NAMES: &[&str] = &["clippy.toml", ".clippy.toml"];

pub fn check(root: &Path, packages: &[Package]) -> Result<Vec<String>, String> {
    let allowed = [root.join("clippy.toml"), root.join("xtask").join("clippy.toml")];
    let mut candidates: BTreeSet<PathBuf> = BTreeSet::new();
    for p in packages {
        for dir in dirs_up_to(root, &p.dir) {
            let read = |e: std::io::Error| format!("{}: {e}", dir.display());
            for entry in fs::read_dir(&dir).map_err(read)? {
                candidates.insert(entry.map_err(read)?.path());
            }
        }
        candidates.extend(files(root, &p.dir)?);
    }
    let named = |path: &PathBuf| path.file_name().and_then(|n| n.to_str()).is_some_and(|n| NAMES.iter().any(|c| c.eq_ignore_ascii_case(n)));
    Ok(candidates
        .iter()
        .filter(|path| named(path) && !allowed.contains(path))
        .map(|path| {
            format!(
                "{}: a clippy config here replaces the workspace disallowed-methods list for every member beneath it; only <root>/clippy.toml and xtask/clippy.toml may exist",
                path.strip_prefix(root).unwrap_or(path).display()
            )
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::metadata::fixtures::package;

    fn scratch(tag: &str) -> (PathBuf, Vec<Package>) {
        let root = std::env::temp_dir().join(format!("xtask-clippy-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let dirs = [root.join("xtask"), root.join("crates").join("a"), root.join("crates").join("target").join("b")];
        assert!(dirs.iter().all(|d| fs::create_dir_all(d).is_ok()));
        assert!(fs::write(root.join("clippy.toml"), "").is_ok() && fs::write(root.join("xtask").join("clippy.toml"), "").is_ok());
        let members = dirs.into_iter().map(|dir| Package { dir, ..package("m", vec![]) }).collect();
        (root, members)
    }

    #[test]
    fn only_the_root_and_xtask_configs_pass() {
        let (root, members) = scratch("ok");
        let found = check(&root, &members);
        let _ = fs::remove_dir_all(&root);
        assert_eq!(found, Ok(Vec::new()));
    }

    #[test]
    fn a_config_in_any_directory_between_a_member_and_the_root_is_found() {
        for rel in [
            "crates/clippy.toml",
            "crates/a/clippy.toml",
            "crates/a/.clippy.toml",
            "crates/a/Clippy.toml",
            "crates/a/.CLIPPY.TOML",
            "crates/target/clippy.toml",
            "crates/target/b/.clippy.toml",
            "crates/a/src/deep/er/.clippy.toml",
            ".clippy.toml",
            "xtask/.clippy.toml",
        ] {
            let (root, members) = scratch("bad");
            let path = root.join(rel);
            assert!(path.parent().is_some_and(|d| fs::create_dir_all(d).is_ok()) && fs::write(&path, "").is_ok());
            let found = check(&root, &members);
            let _ = fs::remove_dir_all(&root);
            assert!(
                found.as_ref().is_ok_and(|f| f.len() == 1 && f[0].contains(&rel.replace('/', std::path::MAIN_SEPARATOR_STR))),
                "{rel}: {found:?}"
            );
        }
    }
}
