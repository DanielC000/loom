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

/// `LOOM_WEB_DIST` (`path.resolve`d, a trailing dot or space kept; the caller refuses one Windows would strip) when set, else `web/` beside the
/// binary when it holds an `index.html`, else the repository's `packages/web/dist`.
pub async fn web_dist(env: &Env) -> PathBuf {
    if let Some(path) = &env.web_dist {
        return loom_fspath::resolve(path);
    }
    web_dist_beside(&binary_dir().unwrap_or_default()).await
}

/// The viewport is served only when its shell was there at boot. A root Windows would strip a trailing dot or space from has no shell: Node's
/// `existsSync` is literal (@decision 0227fdcc).
pub async fn web_serves(root: &Path) -> bool {
    !loom_fspath::aliases_on_windows(root) && tokio::fs::try_exists(root.join("index.html")).await.unwrap_or(false)
}

/// `LOOM_ASSET_SKILLS` as given (TS `skills/seed.ts` does not resolve it; the skill store refuses one Windows would strip) when set, else the
/// checkout's `packages/daemon/assets/skills`, else `skills/` beside the binary (absent until a packaged layout is defined).
pub async fn asset_skills(env: &Env) -> PathBuf {
    if let Some(path) = &env.asset_skills {
        return path.clone();
    }
    let dir = binary_dir().unwrap_or_default();
    umbrella(&dir).await.map_or_else(|| dir.join("skills"), |u| u.dir.join("packages").join("daemon").join("assets").join("skills"))
}

/// The directory holding the shipped hook scripts (`hook-relay.mjs` and the lint scripts a session's settings file names), or `None` when the
/// binary's own directory is unknown or no candidate exists: never a guess, because a settings file names these scripts by absolute path.
/// TS has no override for it (`RELAY_SCRIPT` in `paths.ts` is package-relative only), so there is no env knob either.
pub async fn hook_assets() -> Option<PathBuf> {
    hook_assets_beside(&binary_dir()?).await
}

/// The first existing directory of: the umbrella package's `assets` (the npm layout), its `packages/daemon/assets` (a checkout), or, with
/// no umbrella above `dir`, `assets/` beside it.
async fn hook_assets_beside(dir: &Path) -> Option<PathBuf> {
    let candidates = match umbrella(dir).await {
        Some(u) => vec![u.dir.join("assets"), u.dir.join("packages").join("daemon").join("assets")],
        None => vec![dir.join("assets")],
    };
    for candidate in candidates {
        if tokio::fs::metadata(&candidate).await.is_ok_and(|m| m.is_dir()) {
            return Some(candidate);
        }
    }
    None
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
    async fn the_hook_assets_are_the_checkouts_daemon_assets_else_assets_beside_the_binary() {
        let root = scratch("assets");
        std::fs::write(root.join("package.json"), r#"{"name":"loom","version":"1.0.0"}"#).unwrap();
        let bin = root.join("target").join("debug");
        std::fs::create_dir_all(&bin).unwrap();
        assert_eq!(hook_assets_beside(&bin).await, None, "no candidate exists yet");
        let checkout = root.join("packages").join("daemon").join("assets");
        std::fs::create_dir_all(&checkout).unwrap();
        assert_eq!(hook_assets_beside(&bin).await, Some(checkout), "the checkout layout");
        let npm = root.join("assets");
        std::fs::create_dir_all(&npm).unwrap();
        assert_eq!(hook_assets_beside(&bin).await, Some(npm), "the npm layout comes first");
        let lone = scratch("assets-lone");
        assert_eq!(hook_assets_beside(&lone).await, None, "no umbrella and no assets/ beside the binary");
        std::fs::create_dir_all(lone.join("assets")).unwrap();
        assert_eq!(hook_assets_beside(&lone).await, Some(lone.join("assets")), "no umbrella: assets/ beside the binary");
        std::fs::remove_dir_all(&root).unwrap();
        std::fs::remove_dir_all(&lone).unwrap();
    }

    #[tokio::test]
    async fn a_bundled_web_dir_beats_the_umbrella_checkout_and_the_checkout_beats_nothing() {
        let root = scratch("web");
        std::fs::write(root.join("package.json"), r#"{"name":"loom","version":"1.0.0"}"#).unwrap();
        let bin = root.join("target").join("debug");
        std::fs::create_dir_all(&bin).unwrap();
        let checkout_dist = root.join("packages").join("web").join("dist");
        assert!(web_dist_beside(&bin).await == checkout_dist, "no bundled dir: the checkout's dist");
        std::fs::create_dir_all(bin.join("web")).unwrap();
        assert!(web_dist_beside(&bin).await == checkout_dist, "a bundled web/ with no index.html does not count");
        std::fs::write(bin.join("web").join("index.html"), "<html>").unwrap();
        assert!(web_dist_beside(&bin).await == bin.join("web"), "a bundled web/ with an index.html wins");
        let lone = scratch("web-lone");
        assert!(web_dist_beside(&lone).await == lone.join("web"), "no bundle and no checkout: the bundled path, which is then absent");
        std::fs::remove_dir_all(&root).unwrap();
        std::fs::remove_dir_all(&lone).unwrap();
    }

    fn env_with(web: Option<&Path>, assets: Option<&Path>) -> Env {
        let mut vars = vec![("LOOM_HOME".into(), "/h".into())];
        vars.extend(web.map(|p| ("LOOM_WEB_DIST".into(), p.as_os_str().to_owned())));
        vars.extend(assets.map(|p| ("LOOM_ASSET_SKILLS".into(), p.as_os_str().to_owned())));
        Env::from_vars(vars, None).expect("env")
    }

    #[tokio::test]
    async fn the_web_override_is_resolved_and_the_asset_override_is_kept_as_given() {
        let env = env_with(Some(Path::new("w/./x/../y")), Some(Path::new("a/./s")));
        let want = std::env::current_dir().unwrap().join("w").join("y");
        assert!(web_dist(&env).await == want, "the web override is resolved against the working directory");
        assert_eq!(asset_skills(&env).await.as_os_str(), std::ffi::OsStr::new("a/./s"), "TS seed.ts takes the variable as it is");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_web_root_ending_in_a_dot_or_space_has_no_shell_though_win32_would_open_the_stripped_one() {
        let root = scratch("web-dot");
        std::fs::write(root.join("index.html"), "<html>").unwrap();
        let dotted = PathBuf::from(format!("{}.", root.display()));
        assert!(std::fs::metadata(dotted.join("index.html")).is_ok(), "premise: std opens `<root>./index.html` as `<root>/index.html`");
        assert!(web_serves(&root).await, "the plain spelling serves");
        let env = env_with(Some(&dotted), None);
        assert!(web_dist(&env).await == dotted, "the resolved path keeps its dot, as path.resolve does");
        assert!(!web_serves(&dotted).await, "refused: a root ending in a dot has no shell");
        let spaced = PathBuf::from(format!("{} ", root.display()));
        assert!(std::fs::metadata(spaced.join("index.html")).is_err(), "premise: an intermediate trailing space is not stripped");
        assert!(!web_serves(&spaced).await, "parity with Node: a root ending in a space has no shell");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_web_root_ending_in_a_dot_is_an_ordinary_name_off_windows() {
        let root = scratch("web-dot-unix").join("web.");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("index.html"), "<html>").unwrap();
        assert!(web_serves(&root).await);
        std::fs::remove_dir_all(root.parent().unwrap()).unwrap();
    }
}
