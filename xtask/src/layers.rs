//! Rule 7: a crate depends only on lower layers or the same-layer edges `docs/architecture.md` section 2 lists, and the heavy external crates live in one crate each.

use crate::metadata::Package;

const LAYERS: &[(&str, u8)] = &[
    ("loom-authz", 0),
    ("loom-contract", 0),
    ("loom-fspath", 0),
    ("loom-sqlite-handle", 0),
    ("loom-store", 1),
    ("loom-pty", 1),
    ("loom-git", 1),
    ("loom-keys", 1),
    ("loom-setup-host", 1),
    ("loom-engine", 2),
    ("loom-session", 2),
    ("loom-orchestration", 2),
    ("loom-vault", 2),
    ("loom-skills", 2),
    ("loom-companion", 2),
    ("loom-mcp", 3),
    ("loom-gateway", 3),
    ("loom", 4),
];

/// The edges between two crates of one layer that `docs/architecture.md` section 2 lists.
const SAME_LAYER_EDGES: &[(&str, &str)] = &[
    ("loom-session", "loom-engine"),
    ("loom-orchestration", "loom-session"),
    ("loom-companion", "loom-session"),
    ("loom-gateway", "loom-mcp"),
    ("loom-git", "loom-store"),
    ("loom-keys", "loom-store"),
    ("loom-contract", "loom-fspath"),
];

/// Developer tooling: outside the layers, and nothing may depend on it.
const TOOLS: &[&str] = &["xtask"];

/// External crate -> the only workspace crates that may declare it.
const RESTRICTED: &[(&str, &[&str])] = &[
    ("rmcp", &["loom-mcp"]),
    ("axum", &["loom-gateway"]),
    ("rusqlite", &["loom-store", "loom-sqlite-handle"]),
    ("portable-pty", &["loom-pty"]),
    ("windows-sys", &["loom-pty", "loom-git"]),
];

fn layer(name: &str) -> Option<u8> {
    LAYERS.iter().find(|(n, _)| *n == name).map(|(_, l)| *l)
}

pub fn check(packages: &[Package]) -> Vec<String> {
    let mut found = Vec::new();
    for p in packages.iter().filter(|p| !TOOLS.contains(&p.name.as_str())) {
        let Some(mine) = layer(&p.name) else {
            found.push(format!("{}: not in the layer table (xtask/src/layers.rs)", p.name));
            continue;
        };
        for d in p.deps.iter().filter(|d| packages.iter().any(|q| q.name == d.name)) {
            if TOOLS.contains(&d.name.as_str()) {
                found.push(format!("{}: depends on the tool crate {}", p.name, d.name));
            } else if let Some(theirs) = layer(&d.name) {
                let allowed = theirs < mine || SAME_LAYER_EDGES.contains(&(p.name.as_str(), d.name.as_str()));
                if !allowed {
                    found.push(format!(
                        "{} (L{mine}) depends on {} (L{theirs}): only lower layers, or a listed same-layer edge",
                        p.name, d.name
                    ));
                }
            }
        }
    }
    for p in packages {
        for d in &p.deps {
            if let Some((_, owners)) = RESTRICTED.iter().find(|(n, _)| *n == d.name) {
                if !owners.contains(&p.name.as_str()) {
                    found.push(format!("{}: declares {}, which only {} may", p.name, d.name, owners.join(" and ")));
                }
            }
            if d.name == "windows-sys" && !d.target.as_deref().is_some_and(windows_only) {
                found.push(format!("{}: windows-sys ({:?}) must sit under a target table that is true only on Windows, such as [target.'cfg(windows)'.dependencies]", p.name, d.kind));
            }
        }
    }
    found
}

/// Whether a `cfg(...)` target expression can be true only on Windows. Conservative: anything not understood is false.
fn windows_only(target: &str) -> bool {
    let t: String = target.split_whitespace().collect();
    t.strip_prefix("cfg(").and_then(|r| r.strip_suffix(')')).is_some_and(predicate_is_windows_only)
}

fn predicate_is_windows_only(p: &str) -> bool {
    if p == "windows" || p == "target_os=\"windows\"" {
        return true;
    }
    let inner = |name: &str| p.strip_prefix(name).and_then(|r| r.strip_prefix('(')).and_then(|r| r.strip_suffix(')')).map(split_top_level);
    if let Some(args) = inner("all") {
        return args.iter().any(|a| predicate_is_windows_only(a));
    }
    if let Some(args) = inner("any") {
        return !args.is_empty() && args.iter().all(|a| predicate_is_windows_only(a));
    }
    false
}

fn split_top_level(args: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let (mut depth, mut from) = (0usize, 0);
    for (i, ch) in args.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                parts.push(&args[from..i]);
                from = i + 1;
            }
            _ => {}
        }
    }
    if from < args.len() {
        parts.push(&args[from..]);
    }
    parts
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::metadata::fixtures::{dep, package};
    use crate::metadata::Kind;

    fn clean() -> Vec<Package> {
        vec![
            package("loom-contract", vec![]),
            package("loom-store", vec![dep("loom-contract"), dep("rusqlite")]),
            package("loom-mcp", vec![dep("loom-store"), dep("rmcp")]),
            package("loom-gateway", vec![dep("loom-mcp"), dep("loom-store"), dep("axum")]),
            package("xtask", vec![]),
        ]
    }

    #[test]
    fn the_clean_workspace_passes() {
        assert_eq!(check(&clean()), Vec::<String>::new());
    }

    #[test]
    fn an_upward_dependency_is_refused() {
        let mut ws = clean();
        ws[1].deps.push(dep("loom-gateway"));
        let found = check(&ws);
        assert!(found.iter().any(|f| f.starts_with("loom-store (L1) depends on loom-gateway (L3)")), "{found:?}");
    }

    #[test]
    fn an_unlisted_same_layer_edge_is_refused_and_a_listed_one_is_not() {
        let mut ws = clean();
        ws[2].deps.push(dep("loom-gateway"));
        assert!(check(&ws).iter().any(|f| f.starts_with("loom-mcp (L3) depends on loom-gateway (L3)")));
    }

    #[test]
    fn a_restricted_crate_outside_its_owner_is_refused() {
        let mut ws = clean();
        ws[2].deps.push(dep("axum"));
        assert!(check(&ws).iter().any(|f| f.starts_with("loom-mcp: declares axum")));
    }

    #[test]
    fn windows_sys_is_allowed_in_pty_and_git_only() {
        let mut win = dep("windows-sys");
        win.target = Some("cfg(windows)".to_string());
        let mut ws = clean();
        ws.push(package("loom-pty", vec![win.clone()]));
        assert_eq!(check(&ws), Vec::<String>::new());
        ws[1].deps.push(win);
        assert!(check(&ws).iter().any(|f| f.starts_with("loom-store: declares windows-sys")));
    }

    #[test]
    fn windows_sys_needs_a_target_that_only_windows_satisfies_for_every_dependency_kind() {
        for (target, ok) in [
            (None, false),
            (Some("cfg(unix)"), false),
            (Some("cfg(all())"), false),
            (Some("cfg(any(windows, unix))"), false),
            (Some("cfg(not(windows))"), false),
            (Some("cfg(target_os = \"linux\")"), false),
            (Some("cfg(windows)"), true),
            (Some("cfg( target_os = \"windows\" )"), true),
            (Some("cfg(all(windows, target_pointer_width = \"64\"))"), true),
            (Some("cfg(any(windows, target_os = \"windows\"))"), true),
        ] {
            for kind in [Kind::Normal, Kind::Dev, Kind::Build] {
                let mut d = dep("windows-sys");
                d.kind = kind;
                d.target = target.map(str::to_string);
                let found = check(&[package("loom-pty", vec![d])]);
                assert_eq!(found.iter().any(|f| f.contains("true only on Windows")), !ok, "{target:?} {kind:?}");
            }
        }
    }

    #[test]
    fn the_listed_same_layer_edges_of_the_store_consumers_pass() {
        let ws = vec![
            package("loom-store", vec![]),
            package("loom-git", vec![dep("loom-store")]),
            package("loom-keys", vec![dep("loom-store")]),
        ];
        assert_eq!(check(&ws), Vec::<String>::new());
    }

    #[test]
    fn contract_may_depend_on_fspath_but_fspath_may_not_depend_on_contract() {
        let ws = vec![package("loom-contract", vec![dep("loom-fspath")]), package("loom-fspath", vec![])];
        assert_eq!(check(&ws), Vec::<String>::new());
        let ws = vec![package("loom-contract", vec![]), package("loom-fspath", vec![dep("loom-contract")])];
        assert!(check(&ws).iter().any(|f| f.starts_with("loom-fspath (L0) depends on loom-contract (L0)")));
    }

    #[test]
    fn an_unknown_crate_and_a_dependency_on_the_tool_are_refused() {
        let mut ws = clean();
        ws.push(package("loom-surprise", vec![]));
        ws[0].deps.push(dep("xtask"));
        let found = check(&ws);
        assert!(found.iter().any(|f| f.starts_with("loom-surprise: not in the layer table")));
        assert!(found.iter().any(|f| f.contains("depends on the tool crate xtask")));
    }
}
