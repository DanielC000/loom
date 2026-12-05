//! What the daemon learns from where its own binary sits: the umbrella package's version and the built web viewport.

use std::path::{Path, PathBuf};

use crate::env::Env;

/// How far up the walk looks for the umbrella `package.json`.
const WALK_LEVELS: usize = 12;

#[derive(Debug, PartialEq)]
pub struct Umbrella {
    pub version: String,
    pub dir: PathBuf,
}

/// The first `package.json` at or above `start` named `loom` (the repository) or `loomctl` (the published package) with a string version.
/// An unreadable or malformed file is skipped and the walk goes on.
pub async fn umbrella(start: &Path) -> Option<Umbrella> {
    let mut dir = start.to_path_buf();
    for _ in 0..WALK_LEVELS {
        if let Ok(text) = tokio::fs::read_to_string(dir.join("package.json")).await {
            if let Ok(pkg) = serde_json::from_str::<serde_json::Value>(&text) {
                let named = matches!(pkg["name"].as_str(), Some("loom" | "loomctl"));
                if let (true, Some(version)) = (named, pkg["version"].as_str()) {
                    return Some(Umbrella { version: version.to_owned(), dir });
                }
            }
        }
        if !dir.pop() {
            break;
        }
    }
    None
}

fn binary_dir() -> Option<PathBuf> {
    std::env::current_exe().ok()?.parent().map(Path::to_path_buf)
}

/// `LOOM_VERSION` when set, else the umbrella package's version, else `0.0.0`.
pub async fn version(env: &Env) -> String {
    if let Some(version) = &env.version {
        return version.clone();
    }
    match binary_dir() {
        Some(dir) => umbrella(&dir).await.map_or_else(|| "0.0.0".to_owned(), |u| u.version),
        None => "0.0.0".to_owned(),
    }
}

/// `LOOM_WEB_DIST` (resolved against the working directory) when set, else `web/` beside the binary when it holds an `index.html`, else the
/// repository's `packages/web/dist`.
pub async fn web_dist(env: &Env) -> PathBuf {
    if let Some(path) = &env.web_dist {
        return std::path::absolute(path).unwrap_or_else(|_| path.clone());
    }
    web_dist_beside(&binary_dir().unwrap_or_default()).await
}

/// `web/` in `dir` when it holds an `index.html`, else the umbrella package's `packages/web/dist`, else `web/` in `dir` anyway.
async fn web_dist_beside(dir: &Path) -> PathBuf {
    let bundled = dir.join("web");
    if tokio::fs::try_exists(bundled.join("index.html")).await.unwrap_or(false) {
        return bundled;
    }
    umbrella(dir).await.map_or(bundled, |u| u.dir.join("packages").join("web").join("dist"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("discover-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn the_walk_finds_the_nearest_umbrella_package_and_skips_others() {
        let root = scratch("walk");
        std::fs::write(root.join("package.json"), r#"{"name":"loomctl","version":"1.2.3"}"#).unwrap();
        let mid = root.join("a");
        std::fs::create_dir_all(mid.join("b")).unwrap();
        std::fs::write(mid.join("package.json"), r#"{"name":"other","version":"9.9.9"}"#).unwrap();
        std::fs::write(mid.join("b").join("package.json"), "{ not json").unwrap();
        let found = umbrella(&mid.join("b")).await.unwrap();
        assert_eq!((found.version.as_str(), found.dir), ("1.2.3", root.clone()));
        std::fs::write(root.join("package.json"), r#"{"name":"loom"}"#).unwrap();
        assert_eq!(
            umbrella(&mid).await.map(|u| u.version).filter(|v| v == "1.2.3"),
            None,
            "a package with no string version does not count"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn a_bundled_web_dir_beats_the_umbrella_checkout_and_the_checkout_beats_nothing() {
        let root = scratch("web");
        std::fs::write(root.join("package.json"), r#"{"name":"loom","version":"1.0.0"}"#).unwrap();
        let bin = root.join("target").join("debug");
        std::fs::create_dir_all(&bin).unwrap();
        assert_eq!(web_dist_beside(&bin).await, root.join("packages").join("web").join("dist"), "no bundled dir: the checkout's dist");
        std::fs::create_dir_all(bin.join("web")).unwrap();
        assert_eq!(
            web_dist_beside(&bin).await,
            root.join("packages").join("web").join("dist"),
            "a bundled web/ with no index.html does not count"
        );
        std::fs::write(bin.join("web").join("index.html"), "<html>").unwrap();
        assert_eq!(web_dist_beside(&bin).await, bin.join("web"), "a bundled web/ with an index.html wins");
        let lone = scratch("web-lone");
        assert_eq!(web_dist_beside(&lone).await, lone.join("web"), "no bundle and no checkout: the bundled path, which is then absent");
        std::fs::remove_dir_all(&root).unwrap();
        std::fs::remove_dir_all(&lone).unwrap();
    }
}
