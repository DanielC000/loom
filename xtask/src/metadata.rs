//! The workspace as `cargo metadata --no-deps` describes it: members and their direct dependency declarations.

use std::path::PathBuf;
use std::process::Command;

use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Normal,
    Dev,
    Build,
}

#[derive(Debug, Clone)]
pub struct Dep {
    pub name: String,
    pub rename: Option<String>,
    pub kind: Kind,
    pub target: Option<String>,
    pub features: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct Package {
    pub name: String,
    pub dir: PathBuf,
    pub deps: Vec<Dep>,
    pub features: Vec<(String, Vec<String>)>,
    /// Each cargo target's root file, the build script included, as cargo resolved it.
    pub targets: Vec<PathBuf>,
}

pub struct Workspace {
    pub root: PathBuf,
    pub packages: Vec<Package>,
}

impl Workspace {
    pub fn load() -> Result<Self, String> {
        let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".to_string());
        let out = Command::new(cargo)
            .args(["metadata", "--locked", "--format-version", "1", "--no-deps"])
            .output()
            .map_err(|e| format!("cargo metadata did not start: {e}"))?;
        if !out.status.success() {
            return Err(format!("cargo metadata failed: {}", String::from_utf8_lossy(&out.stderr)));
        }
        let json = serde_json::from_slice(&out.stdout).map_err(|e| format!("cargo metadata is not JSON: {e}"))?;
        Self::parse(&json)
    }

    pub fn parse(json: &Value) -> Result<Self, String> {
        let root = json["workspace_root"].as_str().ok_or("metadata has no workspace_root")?;
        let packages = json["packages"].as_array().ok_or("metadata has no packages")?;
        Ok(Self { root: PathBuf::from(root), packages: packages.iter().map(package).collect::<Result<_, _>>()? })
    }
}

fn package(p: &Value) -> Result<Package, String> {
    let name = text(&p["name"])?;
    let manifest = text(&p["manifest_path"])?;
    let dir = PathBuf::from(&manifest).parent().map(PathBuf::from).ok_or_else(|| format!("{name}: manifest has no parent"))?;
    let deps = p["dependencies"].as_array().ok_or_else(|| format!("{name}: no dependencies array"))?;
    let features = p["features"].as_object().ok_or_else(|| format!("{name}: no features object"))?;
    let targets = p["targets"].as_array().ok_or_else(|| format!("{name}: no targets array"))?;
    Ok(Package {
        deps: deps.iter().map(dep).collect::<Result<_, _>>()?,
        features: features.iter().map(|(k, v)| (k.clone(), strings(v))).collect(),
        targets: targets.iter().map(|t| text(&t["src_path"]).map(PathBuf::from)).collect::<Result<_, _>>()?,
        name,
        dir,
    })
}

fn dep(d: &Value) -> Result<Dep, String> {
    let kind = match d["kind"].as_str() {
        None => Kind::Normal,
        Some("dev") => Kind::Dev,
        Some("build") => Kind::Build,
        Some(other) => return Err(format!("unknown dependency kind {other}")),
    };
    Ok(Dep {
        name: text(&d["name"])?,
        rename: d["rename"].as_str().map(str::to_string),
        kind,
        target: d["target"].as_str().map(str::to_string),
        features: strings(&d["features"]),
    })
}

fn text(v: &Value) -> Result<String, String> {
    v.as_str().map(str::to_string).ok_or_else(|| format!("expected a string, got {v}"))
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

#[cfg(test)]
pub mod fixtures {
    use super::*;

    pub fn dep(name: &str) -> Dep {
        Dep { name: name.to_string(), rename: None, kind: Kind::Normal, target: None, features: Vec::new() }
    }

    pub fn package(name: &str, deps: Vec<Dep>) -> Package {
        Package { name: name.to_string(), dir: PathBuf::from(name), deps, features: Vec::new(), targets: Vec::new() }
    }
}
