//! `foreignRepoContext` (projects/foreign-repos.ts 17) and `listForeignRepoPaths`/`listForeignVaultPaths` (db.ts 4248, 4263): what every
//! OTHER project owns, so a write cannot make one project's vault auto-committer commit into another project's repo.
//!
//! @decision c24dfd28 — every create and update surface passes this to the triple check; never re-derive "foreign repo paths" or the
//! shared-root exemption at a call site.

use loom_contract::project::Project;
use serde_json::Value;

use super::vault_path::ForeignRepoContext;

fn push_unique(into: &mut Vec<String>, path: &str) {
    if !path.is_empty() && !into.iter().any(|p| p == path) {
        into.push(path.to_owned());
    }
}

fn repo_paths(p: &Project) -> impl Iterator<Item = &str> {
    std::iter::once(p.repo_path.as_str()).chain(p.repos.iter().filter_map(|r| r.get("path").and_then(Value::as_str)))
}

/// `all` is every project, archived and reserved included. `exclude` is the project being written (`None` on a create: it is not stored
/// yet); its own paths are never foreign, and an unchanged stored vault or repo path is exempt from being re-judged.
pub fn foreign_repo_context(all: &[Project], exclude: Option<&str>, shared_vault_roots: Vec<String>) -> ForeignRepoContext {
    let mut context = ForeignRepoContext { shared_vault_roots, ..ForeignRepoContext::default() };
    for p in all.iter().filter(|p| !p.reserved && Some(p.id.as_str()) != exclude) {
        for path in repo_paths(p) {
            push_unique(&mut context.paths, path);
        }
        push_unique(&mut context.vault_paths, &p.vault_path);
    }
    if let Some(own) = exclude.and_then(|id| all.iter().find(|p| p.id == id)) {
        context.stored_repo_paths = repo_paths(own).filter(|p| !p.is_empty()).map(str::to_owned).collect();
        context.stored_vault_path = (!own.vault_path.is_empty()).then(|| own.vault_path.clone());
    }
    context
}

#[cfg(test)]
mod tests;
