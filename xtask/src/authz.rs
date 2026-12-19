//! Rule 9: each witness of `loom-authz` is minted only by the crate that performs the matching check. Two views of one claim: which crate enables a mint feature, and which crate calls `mint`.

use std::path::Path;

use crate::metadata::{Dep, Kind, Package};
use crate::source::{blank_comments_and_strings, is_ident_char, read, rust_files, words, Word};

pub const CRATE: &str = "loom-authz";

/// (witness type, the cargo feature that builds `mint` for it, the one crate that may enable the feature and call `mint`).
const WITNESSES: &[(&str, &str, &str)] =
    &[("Human", "mint-human", "loom-gateway"), ("Elevated", "mint-elevated", "loom-mcp"), ("Agent", "mint-agent", "loom-mcp")];

pub fn check(packages: &[Package]) -> Vec<String> {
    let mut found = Vec::new();
    match packages.iter().find(|p| p.name == CRATE) {
        None => found.push(format!("{CRATE} is missing from the workspace")),
        Some(authz) => found.extend(feature_table(authz)),
    }
    for p in packages.iter().filter(|p| p.name != CRATE) {
        for d in p.deps.iter().filter(|d| d.name == CRATE) {
            for f in &d.features {
                found.extend(refuse(p, f, d.kind == Kind::Dev, "enables"));
            }
        }
        let names: Vec<String> = p.deps.iter().filter(|d| d.name == CRATE).map(alias_of).collect();
        for (table, values) in &p.features {
            for value in values {
                if let Some((dep, feature)) = value.split_once('/') {
                    if names.iter().any(|n| n == dep.trim_end_matches('?')) {
                        found.extend(refuse(p, feature, false, &format!("enables, from its own [features] `{table}`,")));
                    }
                }
            }
        }
    }
    found.extend(store_test_hooks(packages));
    found
}

const STORE: &str = "loom-store";
const STORE_TEST_HOOKS: &str = "test-hooks";

/// `loom-store/test-hooks` builds seams on the database thread: only a dev-dependency may enable it, never a release dependency, a
/// dependent's own `[features]` table, or through any store feature (`default` included) whose list reaches it.
fn store_test_hooks(packages: &[Package]) -> Vec<String> {
    let mut found = Vec::new();
    // Every store feature that switches the hooks on: `test-hooks` itself and each feature whose list reaches it.
    let mut hooks = vec![STORE_TEST_HOOKS.to_owned()];
    for (name, values) in packages.iter().filter(|p| p.name == STORE).flat_map(|p| &p.features) {
        if name != STORE_TEST_HOOKS && values.iter().any(|v| v == STORE_TEST_HOOKS) {
            found.push(format!("{STORE}: feature {name} must not enable {STORE_TEST_HOOKS}"));
            hooks.push(name.clone());
        }
    }
    for p in packages.iter().filter(|p| p.name != STORE) {
        for d in p.deps.iter().filter(|d| d.name == STORE && d.kind != Kind::Dev) {
            for f in d.features.iter().filter(|f| hooks.contains(f)) {
                found.push(format!("{}: enables {STORE}/{f} outside dev-dependencies", p.name));
            }
        }
        let names: Vec<String> = p.deps.iter().filter(|d| d.name == STORE).map(alias_of).collect();
        for (table, values) in &p.features {
            for value in values {
                if let Some((dep, feature)) = value.split_once('/') {
                    if hooks.iter().any(|h| h == feature) && names.iter().any(|n| n == dep.trim_end_matches('?')) {
                        found.push(format!("{}: enables, from its own [features] `{table}`, {STORE}/{feature}", p.name));
                    }
                }
            }
        }
    }
    found
}

fn alias_of(d: &Dep) -> String {
    d.rename.clone().unwrap_or_else(|| d.name.clone())
}

/// `testing` only from a dev-dependency; a mint feature only from its owner.
fn refuse(p: &Package, feature: &str, dev_dependency: bool, verb: &str) -> Option<String> {
    match feature {
        "testing" if dev_dependency => None,
        "testing" => Some(format!("{}: {verb} {CRATE}/testing outside dev-dependencies", p.name)),
        other => match WITNESSES.iter().find(|(_, f, _)| *f == other) {
            Some((_, _, owner)) if *owner == p.name => None,
            Some((_, _, owner)) => Some(format!("{}: {verb} {CRATE}/{other}, which only {owner} may", p.name)),
            None => Some(format!("{}: {verb} unknown {CRATE} feature {other}", p.name)),
        },
    }
}

fn feature_table(authz: &Package) -> Vec<String> {
    let mut found = Vec::new();
    for (name, enables) in &authz.features {
        let ok = match name.as_str() {
            "testing" => WITNESSES.iter().all(|(_, f, _)| enables.iter().any(|e| e == f)) && enables.len() == WITNESSES.len(),
            "default" => false,
            _ => enables.is_empty() && WITNESSES.iter().any(|(_, f, _)| f == name),
        };
        if !ok {
            found.push(format!("{CRATE}: feature {name} must be a bare mint feature, or testing = all three; default must not exist"));
        }
    }
    found
}

/// Members that name `loom-authz` directly: each is compiled alone by `cargo xtask ci`, because a workspace build unifies features.
pub fn dependents(packages: &[Package]) -> Vec<&str> {
    packages.iter().filter(|p| p.name != CRATE && p.deps.iter().any(|d| d.name == CRATE)).map(|p| p.name.as_str()).collect()
}

/// Every `mint` identifier token outside `loom-authz`: a witness's owner may write only `<OwnedWitness>::mint`, any other crate may not write `mint` at all (a macro argument, a local, a field, `r#mint` included). Cargo features are unified across a workspace build, so the feature check alone cannot see a crate that merely inherits a feature another crate enabled.
pub fn scan_sources(root: &Path, packages: &[Package]) -> Result<Vec<String>, String> {
    let mut found = Vec::new();
    for p in packages.iter().filter(|p| p.name != CRATE) {
        let tests = p.dir.join("tests");
        let testing_dev_dep = p.deps.iter().any(|d| d.name == CRATE && d.kind == Kind::Dev && d.features.iter().any(|f| f == "testing"));
        for file in rust_files(root, &p.dir)? {
            let label = file.strip_prefix(root).unwrap_or(&file).display().to_string();
            let code = blank_comments_and_strings(&read(&file)?);
            for (line, what) in witness_names(&code) {
                found.push(format!(
                    "{}: {label}:{line} {what}; outside loom-authz the witness names `Human`, `Elevated` and `Agent` may not be aliased",
                    p.name
                ));
            }
            if testing_dev_dep && file.starts_with(&tests) {
                continue;
            }
            for site in mint_sites(&code) {
                if !site.receiver.as_deref().is_some_and(|w| owns(&p.name, w)) {
                    found.push(format!("{}: {label}:{} names `mint` ({}); {}", p.name, site.line, site.how(), allowed_form(&p.name)));
                }
            }
        }
    }
    Ok(found)
}

/// `(line, what)` for each `as <Witness>` and each `type <Witness>`, with `r#` spellings counted: `use loom_authz::Agent as Human; Human::mint()` would otherwise pass the owner's `Human::mint` allowance with another witness's constructor. A `struct`, `enum`, `union` or `trait` with a witness name is allowed: it can reach `X::mint` only through a `fn mint`, which the mint-token scan refuses outside loom-authz anyway.
fn witness_names(code: &str) -> Vec<(usize, String)> {
    let c: Vec<char> = code.chars().collect();
    let all = words(&c);
    let raw = |w: &Word| w.end < c.len() && w.text == "r" && c[w.end] == '#';
    let mut out = Vec::new();
    let mut i = 0;
    while i + 1 < all.len() {
        let before = &all[i];
        let is_raw = raw(&all[i + 1]) && i + 2 < all.len();
        let name = if is_raw { &all[i + 2] } else { &all[i + 1] };
        let gap = if is_raw { all[i + 1].start } else { name.start };
        let adjacent = c[before.end..gap].iter().all(|x| x.is_whitespace());
        if adjacent && matches!(before.text.as_str(), "as" | "type") && WITNESSES.iter().any(|(w, _, _)| *w == name.text) {
            out.push((name.line, format!("writes `{} {}`", before.text, name.text)));
        }
        i += 1;
    }
    out
}

fn owns(package: &str, witness: &str) -> bool {
    WITNESSES.iter().any(|(w, _, owner)| *w == witness && *owner == package)
}

fn allowed_form(package: &str) -> String {
    let owned: Vec<&str> = WITNESSES.iter().filter(|(_, _, o)| *o == package).map(|(w, _, _)| *w).collect();
    if owned.is_empty() {
        "outside loom-authz no item, local or macro argument may be named `mint`; use `mint_*`".to_string()
    } else {
        format!("this crate may write only `{}::mint`", owned.join("::mint`, `"))
    }
}

#[derive(Debug, PartialEq)]
struct MintSite {
    line: usize,
    /// The identifier before `::`, when the token is a path segment and that is a plain identifier.
    receiver: Option<String>,
    path_segment: bool,
}

impl MintSite {
    fn how(&self) -> &'static str {
        if self.path_segment {
            "through a receiver that is not an owned witness"
        } else {
            "outside a `<Witness>::mint` path"
        }
    }
}

fn mint_sites(code: &str) -> Vec<MintSite> {
    let c: Vec<char> = code.chars().collect();
    words(&c)
        .into_iter()
        .filter(|w| w.text == "mint")
        .map(|w| {
            let before: Vec<char> = c[..w.start].iter().rev().skip_while(|x| x.is_whitespace()).copied().collect();
            let path_segment = before.starts_with(&[':', ':']);
            let receiver = path_segment
                .then(|| {
                    let name: String = before[2..].iter().skip_while(|x| x.is_whitespace()).take_while(|&&x| is_ident_char(x)).collect();
                    name.chars().rev().collect::<String>()
                })
                .filter(|n| !n.is_empty());
            MintSite { line: w.line, receiver, path_segment }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::metadata::fixtures::{dep, package};
    use std::fs;

    fn with(features: &[&str], kind: Kind) -> Dep {
        let mut d = dep(CRATE);
        d.kind = kind;
        d.features = features.iter().map(|f| f.to_string()).collect();
        d
    }

    fn authz() -> Package {
        let mut p = package(CRATE, vec![]);
        p.features = vec![
            ("mint-human".into(), vec![]),
            ("mint-elevated".into(), vec![]),
            ("mint-agent".into(), vec![]),
            ("testing".into(), vec!["mint-human".into(), "mint-elevated".into(), "mint-agent".into()]),
        ];
        p
    }

    fn ws(gateway: Dep, mcp: Dep) -> Vec<Package> {
        vec![authz(), package("loom-gateway", vec![gateway]), package("loom-mcp", vec![mcp])]
    }

    #[test]
    fn the_owners_and_dev_testing_pass() {
        let ok = ws(with(&["mint-human"], Kind::Normal), with(&["mint-elevated", "mint-agent"], Kind::Normal));
        assert_eq!(check(&ok), Vec::<String>::new());
        let tests = ws(with(&["testing"], Kind::Dev), with(&[], Kind::Normal));
        assert_eq!(check(&tests), Vec::<String>::new());
    }

    fn store_dep(features: &[&str], kind: Kind) -> Dep {
        let mut d = dep(STORE);
        d.kind = kind;
        d.features = features.iter().map(|f| f.to_string()).collect();
        d
    }

    #[test]
    fn store_test_hooks_pass_only_from_a_dev_dependency() {
        let mut ws = ws(with(&[], Kind::Normal), with(&[], Kind::Normal));
        ws.push(package("loom-store", vec![]));
        ws[1].deps.push(store_dep(&["test-hooks"], Kind::Dev));
        assert_eq!(check(&ws), Vec::<String>::new());
        ws[2].deps.push(store_dep(&["test-hooks"], Kind::Normal));
        assert!(check(&ws).iter().any(|f| f == "loom-mcp: enables loom-store/test-hooks outside dev-dependencies"));
        ws[2].deps.pop();
        ws[2].deps.push(store_dep(&[], Kind::Normal));
        ws[2].features.push(("t".into(), vec!["loom-store/test-hooks".into()]));
        assert!(check(&ws).iter().any(|f| f.starts_with("loom-mcp: enables, from its own [features] `t`, loom-store/test-hooks")));
        ws[3].features.push(("default".into(), vec!["test-hooks".into()]));
        assert!(check(&ws).iter().any(|f| f == "loom-store: feature default must not enable test-hooks"));
    }

    #[test]
    fn an_optional_marker_and_a_renamed_dependency_do_not_hide_a_table_enable() {
        let mut ws = ws(with(&[], Kind::Normal), with(&[], Kind::Normal));
        ws.push(package("loom-store", vec![]));
        ws[2].deps.push(store_dep(&[], Kind::Normal));
        ws[2].features.push(("opt".into(), vec!["loom-store?/test-hooks".into()]));
        assert!(check(&ws).iter().any(|f| f.starts_with("loom-mcp: enables, from its own [features] `opt`, loom-store/test-hooks")));
        let mut renamed = store_dep(&[], Kind::Normal);
        renamed.rename = Some("st".into());
        ws[2].deps.pop();
        ws[2].deps.push(renamed);
        ws[2].features.clear();
        ws[2].features.push(("ren".into(), vec!["st/test-hooks".into()]));
        assert!(check(&ws).iter().any(|f| f.starts_with("loom-mcp: enables, from its own [features] `ren`, loom-store/test-hooks")));
    }

    #[test]
    fn a_store_feature_that_reaches_test_hooks_is_refused_and_so_is_enabling_it() {
        let mut ws = ws(with(&[], Kind::Normal), with(&[], Kind::Normal));
        let mut store = package("loom-store", vec![]);
        store.features.push(("hooks".into(), vec!["test-hooks".into()]));
        ws.push(store);
        assert!(check(&ws).iter().any(|f| f == "loom-store: feature hooks must not enable test-hooks"));
        ws[2].deps.push(store_dep(&["hooks"], Kind::Normal));
        assert!(check(&ws).iter().any(|f| f == "loom-mcp: enables loom-store/hooks outside dev-dependencies"));
        ws[2].deps.pop();
        ws[2].features.push(("t".into(), vec!["loom-store/hooks".into()]));
        ws[2].deps.push(store_dep(&[], Kind::Normal));
        assert!(check(&ws).iter().any(|f| f.starts_with("loom-mcp: enables, from its own [features] `t`, loom-store/hooks")));
    }

    #[test]
    fn loom_mcp_minting_a_human_is_refused() {
        let bad = ws(with(&[], Kind::Normal), with(&["mint-human"], Kind::Normal));
        assert!(check(&bad).iter().any(|f| f == "loom-mcp: enables loom-authz/mint-human, which only loom-gateway may"));
    }

    #[test]
    fn the_gateway_minting_an_agent_is_refused() {
        let bad = ws(with(&["mint-agent"], Kind::Normal), with(&[], Kind::Normal));
        assert!(check(&bad).iter().any(|f| f.starts_with("loom-gateway: enables loom-authz/mint-agent")));
    }

    #[test]
    fn testing_in_a_release_dependency_is_refused() {
        let bad = ws(with(&["testing"], Kind::Normal), with(&[], Kind::Normal));
        assert!(check(&bad).iter().any(|f| f.contains("testing outside dev-dependencies")));
    }

    #[test]
    fn a_default_feature_that_mints_is_refused() {
        let mut ws = ws(with(&[], Kind::Normal), with(&[], Kind::Normal));
        ws[0].features.push(("default".into(), vec!["mint-human".into()]));
        assert!(check(&ws).iter().any(|f| f.contains("feature default must be")));
    }

    #[test]
    fn a_dependents_own_feature_table_cannot_enable_a_mint_feature() {
        for value in ["loom-authz/mint-human", "loom-authz?/mint-human"] {
            let mut bad = ws(with(&[], Kind::Normal), with(&[], Kind::Normal));
            bad[2].features.push(("default".into(), vec![value.to_string()]));
            assert!(
                check(&bad).iter().any(|f| f.starts_with("loom-mcp: enables, from its own [features] `default`, loom-authz/mint-human")),
                "{value}"
            );
        }
        let mut owner = ws(with(&[], Kind::Normal), with(&[], Kind::Normal));
        owner[1].features.push(("x".into(), vec!["loom-authz/mint-human".into()]));
        assert_eq!(check(&owner), Vec::<String>::new());
    }

    #[test]
    fn a_renamed_dependency_is_caught_through_its_alias() {
        let mut renamed = with(&[], Kind::Normal);
        renamed.rename = Some("auth".to_string());
        let mut bad = ws(with(&[], Kind::Normal), renamed);
        bad[2].features.push(("x".into(), vec!["auth/mint-human".into()]));
        assert!(check(&bad).iter().any(|f| f.contains("loom-mcp: enables, from its own [features] `x`, loom-authz/mint-human")));
    }

    #[test]
    fn testing_through_a_feature_table_is_refused() {
        let mut bad = ws(with(&[], Kind::Normal), with(&[], Kind::Normal));
        bad[2].features.push(("t".into(), vec!["loom-authz/testing".into()]));
        assert!(check(&bad).iter().any(|f| f.contains("loom-authz/testing outside dev-dependencies")));
    }

    fn sites(src: &str) -> Vec<Option<String>> {
        mint_sites(&blank_comments_and_strings(src)).into_iter().map(|s| s.receiver).collect()
    }

    fn some(w: &str) -> Option<String> {
        Some(w.to_string())
    }

    #[test]
    fn every_spelling_of_a_mint_token_is_found_with_its_receiver() {
        assert_eq!(sites("let h = loom_authz::Human::mint();"), [some("Human")]);
        assert_eq!(sites("let h = Human :: mint ( );"), [some("Human")]);
        assert_eq!(sites("let h = H::mint();"), [some("H")]);
        assert_eq!(sites("let h = <Human>::mint();"), [None]);
        assert_eq!(sites("let h = $w::mint();"), [some("w")]);
        assert_eq!(sites("let h = mint();"), [None]);
        assert_eq!(sites("use loom_authz::mint;"), [some("loom_authz")]);
        assert_eq!(sites("pub use some::{mint, other};"), [None]);
        assert_eq!(sites("let mint = 1;"), [None]);
        assert_eq!(sites("fn r#mint() {}"), [None]);
        assert_eq!(sites("let h = Human::r#mint();"), [None]);
        assert_eq!(sites("macro_rules! call { ($t:ident, $f:ident) => { $t::$f() } } call!(Agent, mint);"), [None]);
    }

    #[test]
    fn comments_strings_and_longer_identifiers_are_not_mint_tokens() {
        assert!(sites(
            "// Human::mint()
let s = \"Human::mint()\"; fn mint_token() {} let x = remint(); let y = minted;"
        )
        .is_empty());
    }

    fn names(src: &str) -> usize {
        witness_names(&blank_comments_and_strings(src)).len()
    }

    #[test]
    fn aliasing_or_redefining_a_witness_name_is_found_and_ordinary_uses_pass() {
        for bad in [
            "use loom_authz::Agent as Human;",
            "use loom_authz::{Agent as Human, Tier};",
            "use loom_authz::Human as H; use x::Agent  as\n Elevated;",
            "type Elevated = u8;",
            "use loom_authz::Agent as r#Human;",
            "type r#Human = loom_authz::Agent;",
        ] {
            assert!(names(bad) >= 1, "{bad}");
        }
        for ok in [
            "use loom_authz::{Agent, Human}; fn f(_: &Human, _: &impl Authorizes<Agent>) {}",
            "enum Role { Human, Agent }",
            "pub struct Agent { pub id: String } trait Human {} union Elevated { a: u8 }",
            "// struct Agent;\nlet s = \"type Human\"; let x = y as u8; struct AgentRow; type Humans = u8;",
        ] {
            assert_eq!(names(ok), 0, "{ok}");
        }
    }

    #[test]
    fn a_receiver_is_allowed_only_in_the_witnesss_owner() {
        assert!(
            owns("loom-gateway", "Human") && !owns("loom-mcp", "Human") && owns("loom-mcp", "Agent") && !owns("loom-gateway", "Elevated")
        );
        assert!(!owns("loom-gateway", "H") && !owns("loom-gateway", "mint"));
    }

    #[test]
    fn the_scan_refuses_every_mint_token_outside_an_owned_witness_path() {
        let root = std::env::temp_dir().join(format!("xtask-authz-{}", std::process::id()));
        let mut packages = Vec::new();
        for (name, src) in [
            (
                "loom-gateway",
                "fn a() { Human::mint(); }
fn b() { Agent::mint(); }
fn c() { call!(Human, mint); }",
            ),
            (
                "loom-contract",
                "fn a() { call!(Agent, mint); }
fn b() { let r#mint = 1; }
fn c() { Human::mint(); }",
            ),
        ] {
            let dir = root.join(name);
            assert!(fs::create_dir_all(dir.join("src")).is_ok() && fs::write(dir.join("src").join("lib.rs"), src).is_ok());
            packages.push(Package { dir, ..package(name, vec![]) });
        }
        let found = scan_sources(&root, &packages);
        let _ = fs::remove_dir_all(&root);
        let found = found.unwrap_or_default();
        let gateway: Vec<_> = found.iter().filter(|f| f.starts_with("loom-gateway")).collect();
        assert!(gateway.len() == 2 && gateway[0].contains("lib.rs:2") && gateway[1].contains("lib.rs:3"), "{found:?}");
        let contract: Vec<_> = found.iter().filter(|f| f.starts_with("loom-contract")).collect();
        assert!(contract.len() == 3 && contract.iter().all(|f| f.contains("use `mint_*`")), "{found:?}");
    }

    #[test]
    fn dependents_are_the_members_that_name_loom_authz() {
        let w = ws(with(&["mint-human"], Kind::Normal), with(&[], Kind::Normal));
        assert_eq!(dependents(&w), ["loom-gateway", "loom-mcp"]);
    }
}
