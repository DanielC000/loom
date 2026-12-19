//! Rule 5: every member inherits the workspace lints, `unsafe_code` is `deny` there, and only `loom-pty`, `loom-git` and `loom-sqlite-handle` may relax it.

use std::collections::BTreeSet;
use std::path::Path;

use crate::metadata::Package;
use crate::source::{attributes, blank_comments_and_strings, dirs_up_to, is_ident_char, parse_toml, read, rust_files, strings_in};

const MAY_RELAX: &[&str] = &["loom-pty", "loom-git", "loom-sqlite-handle"];
const LINT: &str = "unsafe_code";
/// `[build]` keys that replace the compiler or wrap it, which can drop any lint flag.
const REPLACED_COMPILER_KEYS: &[&str] = &["rustc", "rustc-wrapper", "rustc-workspace-wrapper"];

pub fn check(root: &Path, packages: &[Package]) -> Result<Vec<String>, String> {
    let mut found = workspace_level(&parse_toml(&read(&root.join("Cargo.toml"))?, "Cargo.toml")?);
    let config_dirs: BTreeSet<_> =
        std::iter::once(root.to_path_buf()).chain(packages.iter().flat_map(|p| dirs_up_to(root, &p.dir))).collect();
    for dir in config_dirs {
        found.extend(cargo_config_dir(root, &dir.join(".cargo"))?);
    }
    for p in packages {
        let manifest_path = p.dir.join("Cargo.toml");
        let manifest = parse_toml(&read(&manifest_path)?, &manifest_path.display().to_string())?;
        if !inherits_workspace_lints(&manifest) {
            found.push(format!("{}: Cargo.toml must have [lints] workspace = true", p.name));
        }
        if MAY_RELAX.contains(&p.name.as_str()) {
            continue;
        }
        found.extend(manifest_relaxations(&p.name, &manifest));
        for file in rust_files(root, &p.dir)? {
            let label = file.strip_prefix(root).unwrap_or(&file).display().to_string();
            found.extend(source_relaxations(&p.name, &label, &read(&file)?));
        }
    }
    Ok(found)
}

fn workspace_level(root_manifest: &toml::Table) -> Vec<String> {
    let level = root_manifest.get("workspace").and_then(|v| v.get("lints")).and_then(|v| v.get("rust")).and_then(|v| v.get(LINT));
    if level.and_then(toml::Value::as_str) == Some("deny") {
        Vec::new()
    } else {
        vec!["Cargo.toml: [workspace.lints.rust] must set unsafe_code = \"deny\"".to_string()]
    }
}

fn inherits_workspace_lints(manifest: &toml::Table) -> bool {
    manifest.get("lints").and_then(|v| v.get("workspace")).and_then(toml::Value::as_bool) == Some(true)
}

/// Any `unsafe_code` key, wherever it nests in the manifest, whose level is not `deny` or `forbid`.
fn manifest_relaxations(package: &str, manifest: &toml::Table) -> Vec<String> {
    let mut found = Vec::new();
    relaxed_keys(&toml::Value::Table(manifest.clone()), &mut found);
    found
        .into_iter()
        .map(|l| format!("{package}: Cargo.toml relaxes {LINT} (`{l}`); only loom-pty, loom-git and loom-sqlite-handle may"))
        .collect()
}

fn relaxed_keys(value: &toml::Value, out: &mut Vec<String>) {
    match value {
        toml::Value::Table(t) => {
            for (key, v) in t {
                if key.replace('-', "_") == LINT {
                    let level = v.as_str().or_else(|| v.get("level").and_then(toml::Value::as_str));
                    if !matches!(level, Some("deny" | "forbid")) {
                        out.push(format!("{key} = {}", level.unwrap_or("<not a level>")));
                    }
                } else {
                    relaxed_keys(v, out);
                }
            }
        }
        toml::Value::Array(items) => items.iter().for_each(|v| relaxed_keys(v, out)),
        _ => {}
    }
}

/// A lint level other than `deny`/`forbid` applied to `unsafe_code` inside an attribute, wherever it nests (`cfg_attr(.., allow(..))` included).
fn source_relaxations(package: &str, label: &str, text: &str) -> Vec<String> {
    let code: Vec<char> = blank_comments_and_strings(text).chars().collect();
    let mut found = Vec::new();
    for (line, body) in attributes(&code) {
        for level in levels_of(body, LINT) {
            if level != "deny" && level != "forbid" {
                found.push(format!(
                    "{package}: {label}:{line} relaxes {LINT} with `{level}`; only loom-pty, loom-git and loom-sqlite-handle may"
                ));
            }
        }
    }
    found
}

/// For each occurrence of `lint` in an attribute body, the identifier that opens the innermost parenthesis around it (`allow`, `deny`, `cfg_attr`...).
fn levels_of(body: &[char], lint: &str) -> Vec<String> {
    let mut owners: Vec<String> = Vec::new();
    let mut last = String::new();
    let mut out = Vec::new();
    let mut i = 0;
    while i < body.len() {
        let c = body[i];
        if is_ident_char(c) {
            let start = i;
            while i < body.len() && is_ident_char(body[i]) {
                i += 1;
            }
            last = body[start..i].iter().collect();
            if last == lint {
                out.push(owners.last().cloned().unwrap_or_default());
            }
            continue;
        }
        match c {
            '(' => owners.push(std::mem::take(&mut last)),
            ')' => {
                owners.pop();
                last.clear();
            }
            c if c.is_whitespace() => {}
            _ => last.clear(),
        }
        i += 1;
    }
    out
}

/// A `.cargo/config*` that lowers a lint level, caps lints, swaps the compiler or sets `[env]` (which can redirect clippy's config, `CLIPPY_CONF_DIR`, or inject `RUSTFLAGS`-class variables) can switch rules off from outside every manifest. Cargo merges every config from the working directory up, so each directory from a member up to the root is read.
fn cargo_config_dir(root: &Path, dir: &Path) -> Result<Vec<String>, String> {
    let mut found = Vec::new();
    for name in ["config.toml", "config"] {
        let path = dir.join(name);
        if path.is_file() {
            let shown = path.strip_prefix(root).unwrap_or(&path).display().to_string();
            for flag in lowering_flags(&parse_toml(&read(&path)?, &shown)?) {
                found.push(format!("{shown} uses `{flag}`; no config may lower lints, replace the compiler or set [env]"));
            }
        }
    }
    Ok(found)
}

fn lowering_flags(config: &toml::Table) -> Vec<String> {
    let mut found = Vec::new();
    if let Some(build) = config.get("build").and_then(toml::Value::as_table) {
        found.extend(REPLACED_COMPILER_KEYS.iter().filter(|k| build.contains_key(**k)).map(|k| format!("build.{k}")));
    }
    if config.contains_key("env") {
        found.push("[env]".to_string());
    }
    let mut all = Vec::new();
    strings_in(&toml::Value::Table(config.clone()), &mut all);
    for line in all {
        for token in line.split(|c: char| c.is_whitespace() || matches!(c, ',' | '=')).filter(|t| !t.is_empty()) {
            let lowers = token.starts_with("-A")
                || token.starts_with("-W")
                || token.starts_with("--allow")
                || token.starts_with("--warn")
                || token.starts_with("--cap-lints")
                || token.replace('-', "_").contains(LINT);
            if lowers && !found.iter().any(|f| f == token) {
                found.push(token.to_string());
            }
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn src(text: &str) -> Vec<String> {
        source_relaxations("loom-mcp", "x.rs", text)
    }

    #[test]
    fn every_spelling_of_a_relaxation_is_flagged() {
        for line in [
            "#![allow(unsafe_code)]",
            "#[allow(unsafe_code)]",
            "#[expect(unsafe_code)]",
            "#[warn(unsafe_code)]",
            "#![cfg_attr(test, allow(unused, unsafe_code))]",
            "#![cfg_attr(all(), deny(unused_unsafe), allow(unsafe_code))]",
            "#![cfg_attr(all(), deny(unsafe_code), allow(unsafe_code))]",
            "#[allow(\n    unsafe_code\n)]",
        ] {
            assert!(!src(line).is_empty(), "{line}");
        }
    }

    #[test]
    fn deny_forbid_comments_strings_and_unrelated_attributes_pass() {
        assert!(src("#![deny(unsafe_code)]\n#![forbid(unsafe_code)]\nfn f() {}").is_empty());
        assert!(src("// #![allow(unsafe_code)]\nlet s = \"#![allow(unsafe_code)]\";\n#[derive(Debug)] struct S;").is_empty());
        assert!(src("#[cfg_attr(all(), deny(unused_unsafe), deny(unsafe_code))]").is_empty());
    }

    #[test]
    fn a_relaxation_names_its_line() {
        let found = src("fn a() {}\n\n#![allow(unsafe_code)]\n");
        assert!(found.iter().any(|f| f.contains("x.rs:3")), "{found:?}");
    }

    fn t(text: &str) -> toml::Table {
        parse_toml(text, "t").unwrap_or_default()
    }

    #[test]
    fn the_manifest_must_inherit_the_workspace_lints() {
        assert!(inherits_workspace_lints(&t("[package]
name = \"a\"
[lints]
workspace = true # yes
")));
        assert!(!inherits_workspace_lints(&t("[package]
name = \"a\"
")));
        assert!(!inherits_workspace_lints(&t("[lints]
workspace = false
")));
        assert!(!inherits_workspace_lints(&t("[package]
description = \"\"\"
[lints]
workspace = true
\"\"\"
")));
        assert!(!manifest_relaxations(
            "a",
            &t("[lints.rust]
unsafe_code = \"allow\"
")
        )
        .is_empty());
        assert!(!manifest_relaxations(
            "a",
            &t("[lints.rust]
unsafe-code = { level = \"warn\" }
")
        )
        .is_empty());
        assert!(manifest_relaxations(
            "a",
            &t("# unsafe_code = \"allow\"
[lints]
workspace = true
")
        )
        .is_empty());
        assert!(manifest_relaxations(
            "a",
            &t("[package]
description = \"\"\"
unsafe_code = allow
\"\"\"
")
        )
        .is_empty());
    }

    #[test]
    fn the_workspace_must_say_deny_under_workspace_lints_rust() {
        assert!(workspace_level(&t("[workspace.lints.rust]
unsafe_code = \"deny\"
"))
        .is_empty());
        assert!(!workspace_level(&t("unsafe_code = \"forbid\"")).is_empty());
        assert!(!workspace_level(&t("[workspace.lints.rust]
unsafe_code = \"allow\"
"))
        .is_empty());
        assert!(!workspace_level(&t("[package.metadata.x]
unsafe_code = \"deny\"
"))
        .is_empty());
        assert!(!workspace_level(&t("[package]
description = \"\"\"
[workspace.lints.rust]
unsafe_code = \"deny\"
\"\"\"
"))
        .is_empty());
    }

    #[test]
    fn cargo_config_flags_that_lower_lints_are_found() {
        for flags in [
            "rustflags = [\"-A\", \"unsafe_code\"]",
            "rustflags = [\"-Aunsafe_code\"]",
            "rustflags = [\"--cap-lints\", \"allow\"]",
            "rustflags = [\"--cap-lints=allow\"]",
            "rustflags = [\"--allow=unsafe_code\"]",
            "rustflags = [\"-Wunsafe_code\"]",
            "rustflags = [\"--force-warn\", \"unsafe-code\"]",
            "rustflags = [\"--force-warn=unsafe-code\"]",
            "[target.x86_64-unknown-linux-gnu]
rustflags = \"--force-warn unsafe-code\"",
            "[build]
rustc-wrapper = \"wrap\"",
            "[build]
rustc-workspace-wrapper = \"wrap\"",
            "[build]
rustc = \"other\"",
            "build.rustc-wrapper = \"wrap\"",
            "[env]
CLIPPY_CONF_DIR = \"/\"",
            "env.CLIPPY_CONF_DIR = \"/\"",
            "[env.CLIPPY_CONF_DIR]
value = \"/\"",
        ] {
            assert!(!lowering_flags(&t(flags)).is_empty(), "{flags}");
        }
        assert!(lowering_flags(&t("[alias]
xtask = \"run --quiet --package xtask --\"
rustflags = [\"-D\", \"warnings\"] # -A
[build]
jobs = 2
"))
        .is_empty());
    }

    #[test]
    fn a_seeded_scratch_workspace_is_scanned_end_to_end() {
        let dir = std::env::temp_dir().join(format!("xtask-unsafe-{}", std::process::id()));
        let pkg_dir = dir.join("crates").join("loom-mcp");
        assert!(fs::create_dir_all(pkg_dir.join("src")).is_ok());
        assert!(fs::write(pkg_dir.join("src").join("lib.rs"), "#![allow(unsafe_code)]\n").is_ok());
        assert!(fs::write(pkg_dir.join("Cargo.toml"), "[package]\n").is_ok());
        assert!(fs::write(dir.join("Cargo.toml"), "[workspace.lints.rust]\nunsafe_code = \"deny\"\n").is_ok());
        let pkg = Package { dir: pkg_dir, ..crate::metadata::fixtures::package("loom-mcp", vec![]) };
        let found = check(&dir, &[pkg]);
        let _ = fs::remove_dir_all(&dir);
        let found = found.unwrap_or_default();
        assert!(found.iter().any(|f| f.contains("lib.rs:1")), "{found:?}");
        assert!(found.iter().any(|f| f.contains("must have [lints] workspace = true")), "{found:?}");
    }

    #[test]
    fn an_env_table_in_an_intermediate_cargo_config_is_found() {
        let dir = std::env::temp_dir().join(format!("xtask-unsafe-env-{}", std::process::id()));
        let pkg_dir = dir.join("crates").join("loom-mcp");
        assert!(fs::create_dir_all(pkg_dir.join("src")).is_ok() && fs::create_dir_all(dir.join("crates").join(".cargo")).is_ok());
        assert!(fs::write(
            dir.join("crates").join(".cargo").join("config.toml"),
            "[env]
CLIPPY_CONF_DIR = \"/\"
"
        )
        .is_ok());
        assert!(fs::write(
            pkg_dir.join("Cargo.toml"),
            "[lints]
workspace = true
"
        )
        .is_ok());
        assert!(fs::write(
            dir.join("Cargo.toml"),
            "[workspace.lints.rust]
unsafe_code = \"deny\"
"
        )
        .is_ok());
        let pkg = Package { dir: pkg_dir, ..crate::metadata::fixtures::package("loom-mcp", vec![]) };
        let found = check(&dir, &[pkg]).unwrap_or_default();
        let _ = fs::remove_dir_all(&dir);
        assert!(found.iter().any(|f| f.contains(".cargo") && f.contains("[env]")), "{found:?}");
    }
}
