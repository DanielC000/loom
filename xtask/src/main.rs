//! `cargo xtask check` runs the rulebook's script checks over the workspace; `cargo xtask ci [-j N]` adds the cargo-driven checks: a locked workspace check, each loom-authz dependent compiled alone, the mint-absent fixture, clippy, and a check that no step of the run rewrote Cargo.lock.

mod authz;
mod cargo_runs;
mod clippy_conf;
mod includes;
mod layers;
mod lock_guard;
mod metadata;
mod paths;
mod source;
mod targets;
mod unsafe_code;

use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("check") if args.len() == 1 => check(),
        Some("ci") => jobs(&args[1..]).and_then(|jobs| ci(&jobs)),
        _ => Err("usage: cargo xtask <check | ci [-j N]>".to_string()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}

/// The job limit given to every cargo child. Without `-j`, cargo's own `CARGO_BUILD_JOBS` still applies.
fn jobs(args: &[String]) -> Result<Vec<String>, String> {
    match args {
        [] => Ok(Vec::new()),
        [flag, n] if (flag == "-j" || flag == "--jobs") && n.parse::<u32>().is_ok_and(|n| n > 0) => Ok(vec!["-j".to_string(), n.clone()]),
        _ => Err("usage: cargo xtask ci [-j N]".to_string()),
    }
}

fn check() -> Result<(), String> {
    check_workspace(&metadata::Workspace::load()?)
}

fn check_workspace(ws: &metadata::Workspace) -> Result<(), String> {
    let mut found = layers::check(&ws.packages);
    found.extend(authz::check(&ws.packages));
    found.extend(authz::scan_sources(&ws.root, &ws.packages)?);
    found.extend(targets::check(&ws.root, &ws.packages));
    found.extend(includes::check(&ws.root, &ws.packages)?);
    found.extend(unsafe_code::check(&ws.root, &ws.packages)?);
    found.extend(clippy_conf::check(&ws.root, &ws.packages)?);
    found.extend(paths::check(&ws.root)?);
    report("check", found)
}

fn ci(jobs: &[String]) -> Result<(), String> {
    let ws = metadata::Workspace::load()?;
    let lock = lock_guard::snapshot(&ws.root)?;
    check_workspace(&ws)?;
    cargo_runs::workspace_check(jobs)?;
    let mut found = cargo_runs::isolated_checks(&ws.packages, jobs);
    found.extend(cargo_runs::mint_absent_fixture(&ws.root, jobs));
    report("ci cargo steps", found)?;
    cargo_runs::clippy(jobs)?;
    lock_guard::unchanged(&ws.root, &lock)?;
    println!("xtask ci: ok");
    Ok(())
}

fn report(step: &str, found: Vec<String>) -> Result<(), String> {
    if found.is_empty() {
        println!("xtask {step}: ok");
        Ok(())
    } else {
        Err(format!("xtask {step}: {} violation(s)\n{}", found.len(), found.join("\n")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn the_job_limit_is_a_positive_number_after_j() {
        assert_eq!(jobs(&args(&["-j", "2"])), Ok(args(&["-j", "2"])));
        assert_eq!(jobs(&[]), Ok(Vec::new()));
        for bad in [&["-j"][..], &["-j", "0"], &["-j", "x"], &["--bogus"]] {
            assert!(jobs(&args(bad)).is_err(), "{bad:?}");
        }
    }
}
