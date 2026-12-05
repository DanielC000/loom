use serde_json::json;

use super::*;

fn project(id: &str, repo: &str, vault: &str, repos: &[&str], reserved: bool) -> Project {
    Project {
        id: id.into(),
        name: id.into(),
        repo_path: repo.into(),
        vault_path: vault.into(),
        config: json!({}),
        created_at: String::new(),
        archived_at: None,
        reserved,
        reference_repos: vec![],
        no_gate_by_design: false,
        deny_globs: vec![],
        repos: repos.iter().enumerate().map(|(i, p)| json!({"key": format!("k{i}"), "path": p})).collect(),
        vault_only: false,
    }
}

fn all() -> Vec<Project> {
    vec![
        project("a", "/a/repo", "/a/vault", &["/a/extra"], false),
        project("b", "/b/repo", "", &[], false),
        project("home", "/home/loom", "/home/loom/vault", &[], true),
        project("dup", "/a/repo", "/a/vault", &[], false),
    ]
}

#[test]
fn every_other_projects_repos_and_vaults_are_foreign_deduped_and_reserved_homes_are_not() {
    let context = foreign_repo_context(&all(), None, vec!["/shared".into()]);
    assert_eq!(context.paths, vec!["/a/repo", "/a/extra", "/b/repo"]);
    assert_eq!(context.vault_paths, vec!["/a/vault"]);
    assert_eq!(context.shared_vault_roots, vec!["/shared"]);
    assert!(context.stored_repo_paths.is_empty() && context.stored_vault_path.is_none(), "a create has no stored paths");
}

#[test]
fn the_project_being_written_is_excluded_and_its_own_stored_paths_ride_along() {
    let context = foreign_repo_context(&all(), Some("a"), vec![]);
    assert_eq!(context.paths, vec!["/b/repo", "/a/repo"], "`dup` still owns /a/repo, so it stays foreign");
    assert_eq!(context.stored_repo_paths, vec!["/a/repo", "/a/extra"]);
    assert_eq!(context.stored_vault_path.as_deref(), Some("/a/vault"));
    let b = foreign_repo_context(&all(), Some("b"), vec![]);
    assert_eq!(b.stored_vault_path, None, "an empty stored vault is none");
    assert_eq!(b.stored_repo_paths, vec!["/b/repo"]);
}

#[test]
fn an_unknown_excluded_id_leaves_everything_foreign_and_nothing_stored() {
    let context = foreign_repo_context(&all(), Some("zzz"), vec![]);
    assert_eq!(context.paths.len(), 3);
    assert!(context.stored_repo_paths.is_empty());
}
