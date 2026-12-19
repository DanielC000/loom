//! The steps of `cargo xtask ci` that run cargo itself: per-crate isolated checks, the mint-absent fixture and clippy.

use std::path::Path;
use std::process::{Command, Output, Stdio};

use crate::authz;
use crate::metadata::Package;

/// The text of clippy's own diagnostics about its config: an entry naming no function, and any trouble reading the file.
const CLIPPY_CONFIG_WARNINGS: &[&str] = &["does not refer to a reachable function", "Clippy's configuration file"];

fn cargo() -> Command {
    Command::new(std::env::var("CARGO").unwrap_or_else(|_| "cargo".to_string()))
}

fn capture(mut cmd: Command) -> Result<Output, String> {
    cmd.stdin(Stdio::null()).output().map_err(|e| format!("cargo did not start: {e}"))
}

fn with_jobs(head: &[&str], jobs: &[String]) -> Vec<String> {
    head.iter().map(|s| s.to_string()).chain(jobs.iter().cloned()).collect()
}

fn workspace_args(jobs: &[String]) -> Vec<String> {
    with_jobs(&["check", "--locked", "--workspace", "--quiet"], jobs)
}

fn isolated_args(name: &str, jobs: &[String]) -> Vec<String> {
    with_jobs(&["check", "--locked", "--quiet", "-p", name], jobs)
}

fn fixture_args(manifest: &Path, target: &Path, features: &[&str], jobs: &[String]) -> Vec<String> {
    let mut args = with_jobs(&["check", "--locked", "--manifest-path"], &[]);
    args.push(manifest.display().to_string());
    args.push("--target-dir".to_string());
    args.push(target.display().to_string());
    args.extend(features.iter().map(|s| s.to_string()));
    args.extend(jobs.iter().cloned());
    args
}

fn clippy_args(jobs: &[String]) -> Vec<String> {
    let mut args = with_jobs(&["clippy", "--locked", "--workspace", "--all-targets"], jobs);
    args.extend(["--", "-D", "warnings"].map(str::to_string));
    args
}

/// `cargo check --locked --workspace`, the first cargo step: a Cargo.lock that does not match the manifests fails here, before any step could rewrite it.
pub fn workspace_check(jobs: &[String]) -> Result<(), String> {
    let mut cmd = cargo();
    cmd.args(workspace_args(jobs));
    let out = capture(cmd)?;
    if out.status.success() {
        println!("xtask ci: cargo check --locked --workspace: ok");
        Ok(())
    } else {
        Err(format!("cargo check --locked --workspace failed (a stale Cargo.lock fails here)\n{}", String::from_utf8_lossy(&out.stderr)))
    }
}

/// `cargo check -p <crate>` for each member naming `loom-authz`. A workspace build unifies features, so a crate that inherits a mint feature from a sibling compiles there and fails here.
pub fn isolated_checks(packages: &[Package], jobs: &[String]) -> Vec<String> {
    let mut found = Vec::new();
    for name in authz::dependents(packages) {
        let mut cmd = cargo();
        cmd.args(isolated_args(name, jobs));
        match capture(cmd) {
            Ok(out) if out.status.success() => println!("xtask ci: cargo check -p {name} alone: ok"),
            Ok(out) => found.push(format!("{name}: does not compile on its own features\n{}", String::from_utf8_lossy(&out.stderr))),
            Err(e) => found.push(format!("{name}: {e}")),
        }
    }
    found
}

/// The fixture crate calls every `mint` without enabling a mint feature: it must fail with E0599 naming `mint` for each witness. With the fixture's own `mint` feature it must compile, so the failure is the missing feature and nothing else.
pub fn mint_absent_fixture(root: &Path, jobs: &[String]) -> Vec<String> {
    let manifest = root.join("xtask").join("fixtures").join("mint-absent").join("Cargo.toml");
    let target = root.join("target").join("mint-absent");
    let run = |features: &[&str]| {
        let mut cmd = cargo();
        cmd.args(fixture_args(&manifest, &target, features, jobs));
        capture(cmd)
    };
    let mut found = Vec::new();
    match run(&[]) {
        Err(e) => found.push(e),
        Ok(out) if out.status.success() => {
            found.push("loom-authz: `mint` exists without any mint feature (fixture mint-absent compiled)".to_string())
        }
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            for witness in ["Human", "Elevated", "Agent"] {
                let named = stderr.lines().any(|l| {
                    l.contains("E0599")
                        && l.contains("`mint`")
                        && (l.contains(&format!("`{witness}`")) || l.contains(&format!("::{witness}`")))
                });
                if !named {
                    found.push(format!("loom-authz: fixture mint-absent did not fail with E0599 for `{witness}::mint`\n{stderr}"));
                }
            }
        }
    }
    match run(&["--features", "mint"]) {
        Err(e) => found.push(e),
        Ok(out) if !out.status.success() => {
            found.push(format!("fixture mint-absent does not compile with its mint feature\n{}", String::from_utf8_lossy(&out.stderr)))
        }
        Ok(_) => {}
    }
    found
}

/// `cargo clippy` over the workspace. A clippy.toml entry that names no function is a warning, not an error, so its text is checked as well as the exit code.
pub fn clippy(jobs: &[String]) -> Result<(), String> {
    let mut cmd = cargo();
    cmd.env_remove("CLIPPY_CONF_DIR").args(clippy_args(jobs));
    let out = capture(cmd)?;
    let stderr = String::from_utf8_lossy(&out.stderr);
    eprint!("{stderr}");
    let warnings = config_warnings(&stderr);
    if !out.status.success() {
        Err("cargo clippy failed".to_string())
    } else if !warnings.is_empty() {
        Err(format!("clippy.toml is not clean; clippy exits 0 on these:\n{}", warnings.join("\n")))
    } else {
        Ok(())
    }
}

fn config_warnings(stderr: &str) -> Vec<String> {
    stderr.lines().filter(|l| CLIPPY_CONFIG_WARNINGS.iter().any(|w| l.contains(w))).map(str::to_string).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_cargo_call_of_ci_is_locked() {
        let jobs = vec!["-j".to_string(), "2".to_string()];
        let fixture = fixture_args(Path::new("m/Cargo.toml"), Path::new("t"), &["--features", "mint"], &jobs);
        for args in [workspace_args(&jobs), isolated_args("a", &jobs), fixture, clippy_args(&jobs)] {
            assert!(args.iter().any(|a| a == "--locked"), "{args:?}");
            assert!(args.windows(2).any(|w| w == ["-j", "2"]), "{args:?}");
        }
    }

    #[test]
    fn locked_comes_before_the_clippy_separator() {
        let args = clippy_args(&[]);
        let sep = args.iter().position(|a| a == "--");
        let locked = args.iter().position(|a| a == "--locked");
        assert!(locked.is_some() && locked < sep, "{args:?}");
    }

    #[test]
    fn a_clippy_config_warning_is_found_and_an_ordinary_line_is_not() {
        let bad = "warning: error reading Clippy's configuration file: `std::fs::read_to_strin` does not refer to a reachable function\n --> clippy.toml:5:5";
        assert_eq!(config_warnings(bad).len(), 1);
        assert_eq!(config_warnings("warning: error reading Clippy's configuration file: bad").len(), 1);
        assert!(config_warnings(
            "warning: unused variable `clippy_toml` in src/clippy.toml.rs
 --> clippy.toml:5:5"
        )
        .is_empty());
        assert!(config_warnings("    Checking loom-mcp v0.0.0\n    Finished `dev` profile").is_empty());
    }
}
