//! Every scan reads a member's own directory. A cargo target (`[lib] path`, `[[bin]]`, `[[test]]`, `[[example]]`, `[[bench]]` or `build = ".."`) can name a root file outside it, so each target `cargo metadata` reports must resolve, symlinks and `..` included, to a path inside its member.

use std::fs;
use std::path::Path;

use crate::metadata::Package;
use crate::source::env_skipped_dirs;

pub fn check(root: &Path, packages: &[Package]) -> Vec<String> {
    let mut found = Vec::new();
    let canonical = |p: &Path| fs::canonicalize(p).map_err(|e| format!("{}: {e}", p.display()));
    let root_dir = match canonical(root) {
        Ok(r) => r,
        Err(e) => return vec![e],
    };
    let skipped: Vec<_> =
        env_skipped_dirs(&root_dir).into_iter().chain(env_skipped_dirs(root)).filter_map(|d| fs::canonicalize(d).ok()).collect();
    for p in packages {
        let member = match canonical(&p.dir) {
            Ok(m) if m.starts_with(&root_dir) => m,
            Ok(_) => {
                found.push(format!(
                    "{}: the member directory is outside the workspace root, so the scans do not reach its parents' configs",
                    p.name
                ));
                continue;
            }
            Err(e) => {
                found.push(format!("{}: {e}", p.name));
                continue;
            }
        };
        for target in &p.targets {
            match canonical(target) {
                Ok(t) if t.starts_with(&member) && skipped.iter().any(|d| t.starts_with(d)) => found.push(format!(
                    "{}: target {} lies under a directory the scans skip; it would never be read, so it is refused",
                    p.name,
                    target.display()
                )),
                Ok(t) if t.starts_with(&member) => {}
                Ok(_) => found.push(format!(
                    "{}: target {} resolves outside the member directory; the scans only read a crate's own files, so it is refused",
                    p.name,
                    target.display()
                )),
                Err(e) => found.push(format!("{}: {e}", p.name)),
            }
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::metadata::fixtures::package;

    fn scratch(tag: &str) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!("xtask-targets-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        assert!(fs::create_dir_all(root.join("crates").join("a").join("src")).is_ok() && fs::create_dir_all(root.join("docs")).is_ok());
        assert!(
            fs::write(root.join("crates").join("a").join("src").join("lib.rs"), "").is_ok()
                && fs::write(root.join("docs").join("lib.rs"), "").is_ok()
        );
        root
    }

    fn member(root: &Path, targets: &[&str]) -> Package {
        let dir = root.join("crates").join("a");
        Package { dir: dir.clone(), targets: targets.iter().map(|t| dir.join(t)).collect(), ..package("a", vec![]) }
    }

    #[test]
    fn a_target_inside_the_member_passes_and_one_outside_it_is_refused() {
        let root = scratch("t");
        let ok = check(&root, &[member(&root, &["src/lib.rs", "src/../src/lib.rs"])]);
        let up = check(&root, &[member(&root, &["../../docs/lib.rs"])]);
        let sibling_prefix = check(&root, &[member(&root, &["../a/src/lib.rs"])]);
        let _ = fs::remove_dir_all(&root);
        assert_eq!(ok, Vec::<String>::new());
        assert_eq!(sibling_prefix, Vec::<String>::new());
        assert!(up.len() == 1 && up[0].contains("outside the member"), "{up:?}");
    }

    #[test]
    fn a_missing_target_and_a_member_outside_the_root_are_refused() {
        let root = scratch("m");
        let missing = check(&root, &[member(&root, &["src/nope.rs"])]);
        let outside = Package { dir: root.join("docs"), ..package("d", vec![]) };
        let elsewhere = check(&root.join("crates"), &[outside]);
        let _ = fs::remove_dir_all(&root);
        assert_eq!(missing.len(), 1, "{missing:?}");
        assert!(elsewhere.iter().any(|f| f.contains("outside the workspace root")), "{elsewhere:?}");
    }

    #[test]
    fn a_target_under_a_skipped_directory_is_refused() {
        let root = scratch("k");
        let dir = root.join("crates").join("a").join("fixtures");
        assert!(fs::create_dir_all(&dir).is_ok() && fs::write(dir.join("evil.rs"), "").is_ok());
        let mut inside = member(&root, &["fixtures/evil.rs"]);
        inside.dir = root.join("crates").join("a");
        let found = check(&root, &[inside]);
        let _ = fs::remove_dir_all(&root);
        assert_eq!(found.len(), 0, "a member's own fixtures dir is not skipped: {found:?}");
        let root = scratch("k2");
        let skipped = root.join("xtask").join("fixtures");
        assert!(fs::create_dir_all(&skipped).is_ok() && fs::write(skipped.join("evil.rs"), "").is_ok());
        let xtask = Package { dir: root.join("xtask"), targets: vec![skipped.join("evil.rs")], ..package("xtask", vec![]) };
        let found = check(&root, &[xtask]);
        let _ = fs::remove_dir_all(&root);
        assert!(found.len() == 1 && found[0].contains("skip"), "{found:?}");
    }

    #[cfg(unix)]
    #[test]
    fn a_target_reached_through_a_symlink_that_leaves_the_member_is_refused() {
        let root = scratch("s");
        let link = root.join("crates").join("a").join("src").join("out.rs");
        assert!(std::os::unix::fs::symlink(root.join("docs").join("lib.rs"), &link).is_ok());
        let found = check(&root, &[member(&root, &["src/out.rs"])]);
        let _ = fs::remove_dir_all(&root);
        assert_eq!(found.len(), 1, "{found:?}");
    }
}
