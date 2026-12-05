//! The vault-path rules (projects/vault-path.ts 50-503, vault/shared-roots.ts, projects/foreign-repos.ts): an absolute path, never an
//! alias of or inside a code repo (the auto-committer would commit into it), never a repo another project owns.

use loom_contract::config::host::{expand_tilde, node_is_absolute};
use loom_contract::number::js_trim;
use loom_contract::project::Project;

use super::paths::{
    canonicalize_existing_path, canonicalize_for_containment, canonically_paired, comparison_key, is_properly_under,
    is_unsafe_to_canonicalize, paths_canonically_equal,
};
use super::{Host, PathProbe, WINDOWS};

fn is_win32_drive_less_rooted(p: &str) -> bool {
    if !WINDOWS || !node_is_absolute(p, WINDOWS) {
        return false;
    }
    let b = p.as_bytes();
    let drive_qualified = b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/');
    !(drive_qualified || p.starts_with("\\\\") || p.starts_with("//") || is_unsafe_to_canonicalize(p))
}

/// `validateVaultPath`: expanded, absolute, and on Windows carrying a drive or UNC prefix.
pub fn validate_vault_path(raw: &str, host: Host<'_>) -> Result<String, String> {
    let expanded = expand_tilde(raw, host.home, WINDOWS);
    if !node_is_absolute(&expanded, WINDOWS) {
        return Err(format!("vaultPath must be an absolute path: {expanded}"));
    }
    if is_win32_drive_less_rooted(&expanded) {
        return Err(format!(
            "vaultPath is a drive-less rooted path on Windows (no drive letter or UNC prefix) and would resolve unpredictably against whatever drive this process happens to be on: {expanded}"
        ));
    }
    Ok(expanded)
}

/// `canonicalSharedRootKey`: the real path without a verbatim prefix or trailing separators, lower-cased on Windows.
fn shared_root_key(probe: &dyn PathProbe, p: &str) -> String {
    let resolved = canonicalize_existing_path(probe, p);
    let no_verbatim = match resolved.strip_prefix(r"\\?\") {
        Some(rest) if !rest.get(..4).is_some_and(|h| h.eq_ignore_ascii_case(r"UNC\")) => rest.to_owned(),
        _ => resolved,
    };
    let trimmed = no_verbatim.trim_end_matches(['/', '\\']);
    let key = if trimmed.is_empty() { std::path::MAIN_SEPARATOR.to_string() } else { trimmed.to_owned() };
    if WINDOWS {
        key.to_lowercase()
    } else {
        key
    }
}

/// `isSharedVaultRoot`: the governing root equals one of the configured absolute roots.
pub fn is_shared_vault_root(probe: &dyn PathProbe, governing_root: &str, roots: &[String]) -> bool {
    if governing_root.is_empty() || roots.is_empty() {
        return false;
    }
    let key = shared_root_key(probe, governing_root);
    roots.iter().any(|e| !js_trim(e).is_empty() && node_is_absolute(e, WINDOWS) && shared_root_key(probe, e) == key)
}

/// `checkVaultPathRepoContainment`: the vault is none of equal to, inside, or around any of `repo_paths`.
pub fn check_vault_path_repo_containment(probe: &dyn PathProbe, candidate: &str, repo_paths: &[String]) -> Result<(), String> {
    let candidate_key = comparison_key(&canonicalize_for_containment(probe, candidate)?);
    for repo_path in repo_paths {
        let repo_key = comparison_key(&canonicalize_for_containment(probe, repo_path)?);
        if candidate_key == repo_key {
            return Err(format!(
                "vaultPath equals/aliases the code repo at {repo_path} — the vault auto-committer would commit into the code repo"
            ));
        }
        if is_properly_under(&candidate_key, &repo_key) {
            return Err(format!(
                "vaultPath is inside the code repo at {repo_path} — the vault auto-committer would commit into the code repo"
            ));
        }
        if is_properly_under(&repo_key, &candidate_key) {
            return Err(format!(
                "vaultPath would contain the code repo at {repo_path} — the vault auto-committer would embed the code repo as a gitlink"
            ));
        }
    }
    Ok(())
}

/// What the other projects own, read once from the store (`foreignRepoContext`, foreign-repos.ts 17).
#[derive(Debug, Default, Clone)]
pub struct ForeignRepoContext {
    pub paths: Vec<String>,
    pub vault_paths: Vec<String>,
    pub stored_repo_paths: Vec<String>,
    pub shared_vault_roots: Vec<String>,
    pub stored_vault_path: Option<String>,
}

const SHARED_HINT: &str = "(if it is a shared notes vault, add its git root under Settings → Platform → Shared vault roots)";

/// Whether `repo_key`'s git toplevel is a shared vault root that governs it (the exemption both foreign checks share).
fn exempt_by_shared_root(probe: &dyn PathProbe, repo_path: &str, repo_key: &str, foreign: &ForeignRepoContext) -> (bool, Option<String>) {
    let top = probe.git_toplevel(repo_path);
    if let Some(t) = &top {
        if is_shared_vault_root(probe, t, &foreign.shared_vault_roots) {
            if let Ok(top_canonical) = canonicalize_for_containment(probe, t) {
                let top_key = comparison_key(&top_canonical);
                if repo_key == top_key || is_properly_under(repo_key, &top_key) {
                    return (true, top);
                }
            }
        }
    }
    (false, top)
}

/// `checkRepoForeignVaultContainment`: no repo path of this project equals or contains another project's vault.
pub fn check_repo_foreign_vault_containment(
    probe: &dyn PathProbe,
    repo_paths: &[String],
    foreign: &ForeignRepoContext,
) -> Result<(), String> {
    if foreign.vault_paths.is_empty() || repo_paths.is_empty() {
        return Ok(());
    }
    for repo_path in repo_paths {
        if repo_path.is_empty() || foreign.stored_repo_paths.iter().any(|s| canonically_paired(probe, repo_path, s)) {
            continue;
        }
        let repo_key = comparison_key(&canonicalize_for_containment(probe, repo_path)?);
        for vault_path in &foreign.vault_paths {
            let Ok(vault_canonical) = canonicalize_for_containment(probe, vault_path) else { continue };
            let vault_key = comparison_key(&vault_canonical);
            let equal = repo_key == vault_key;
            if !equal && !is_properly_under(&vault_key, &repo_key) {
                continue;
            }
            if exempt_by_shared_root(probe, repo_path, &repo_key, foreign).0 {
                break;
            }
            return Err(if equal {
                format!("repo path {repo_path} equals another project's vault at {vault_path} — that project's vault auto-committer would be governed by this repo {SHARED_HINT}")
            } else {
                format!("repo path {repo_path} would contain another project's vault at {vault_path} — that project's vault auto-committer would be governed by this repo {SHARED_HINT}")
            });
        }
    }
    Ok(())
}

/// `checkVaultForeignRepoContainment`: the vault is neither another project's repo nor inside one.
pub fn check_vault_foreign_repo_containment(probe: &dyn PathProbe, candidate: &str, foreign: &ForeignRepoContext) -> Result<(), String> {
    if foreign.paths.is_empty() {
        return Ok(());
    }
    if foreign.stored_vault_path.as_deref().is_some_and(|s| canonically_paired(probe, candidate, s)) {
        return Ok(());
    }
    let candidate_key = comparison_key(&canonicalize_for_containment(probe, candidate)?);
    for repo_path in &foreign.paths {
        let Ok(repo_canonical) = canonicalize_for_containment(probe, repo_path) else { continue };
        let repo_key = comparison_key(&repo_canonical);
        let equal = candidate_key == repo_key;
        if !equal && !is_properly_under(&candidate_key, &repo_key) {
            continue;
        }
        let (exempt, top) = exempt_by_shared_root(probe, repo_path, &repo_key, foreign);
        if exempt {
            continue;
        }
        let named = top.as_deref().unwrap_or(repo_path);
        return Err(if equal {
            format!("vaultPath equals another project's repo at {named} — the vault auto-committer would commit into that project's repo {SHARED_HINT}")
        } else {
            format!("vaultPath is inside another project's repo at {named} — the vault auto-committer would commit into that project's repo {SHARED_HINT}")
        });
    }
    Ok(())
}

/// The effective paths of a project after a write.
pub struct Triple<'a> {
    pub repo_path: &'a str,
    pub vault_path: &'a str,
    pub repos: &'a [String],
}

/// `checkVaultRepoTripleContainment`: runs on the full effective {repoPath, vaultPath, repos} whichever of them a write touches.
/// `pairing_intentional` exempts a vault that equals the primary repoPath (a vault-only project).
pub fn check_vault_repo_triple_containment(
    probe: &dyn PathProbe,
    triple: &Triple<'_>,
    pairing_intentional: bool,
    foreign: Option<&ForeignRepoContext>,
) -> Result<(), String> {
    let all_repos = || std::iter::once(triple.repo_path.to_owned()).chain(triple.repos.iter().cloned()).collect::<Vec<_>>();
    if triple.vault_path.is_empty() {
        return foreign.map_or(Ok(()), |f| check_repo_foreign_vault_containment(probe, &all_repos(), f));
    }
    let paired = paths_canonically_equal(probe, triple.vault_path, triple.repo_path)?;
    let mut repo_paths: Vec<String> = Vec::new();
    if !(pairing_intentional && paired) && probe.is_git_repo(triple.repo_path) {
        repo_paths.push(triple.repo_path.to_owned());
    }
    repo_paths.extend(triple.repos.iter().cloned());
    if !repo_paths.is_empty() {
        check_vault_path_repo_containment(probe, triple.vault_path, &repo_paths)?;
    }
    let Some(foreign) = foreign else { return Ok(()) };
    check_vault_foreign_repo_containment(probe, triple.vault_path, foreign)?;
    check_repo_foreign_vault_containment(probe, &all_repos(), foreign)
}

/// `checkVaultPathUpdate`: `None` leaves the vault alone; a blank value unbinds it (refused for a vault-only project).
pub fn check_vault_path_update(project: &Project, raw: Option<&str>, host: Host<'_>) -> Result<Option<String>, String> {
    let Some(raw) = raw else { return Ok(None) };
    let trimmed = js_trim(raw);
    if trimmed.is_empty() {
        if project.vault_only {
            return Err("cannot unbind the vault of a vault-only project (it has no separate repoPath) — archive it instead".to_owned());
        }
        return Ok(Some(String::new()));
    }
    validate_vault_path(&expand_tilde(trimmed, host.home, WINDOWS), host).map(Some)
}

/// What a PATCH changes of the pair; `None` leaves the field alone.
#[derive(Debug, Default)]
pub struct PairPatch<'a> {
    pub repo_path: Option<&'a str>,
    pub vault_path: Option<&'a str>,
}

/// `checkVaultOnlyOnUpdate`: the vault-only fact is cleared by a rebind that unpairs the two, left alone by a move that keeps them
/// paired, and a vault-only move that would unpair it is refused. `Ok(Some(false))` is "clear the fact".
pub fn check_vault_only_on_update(probe: &dyn PathProbe, project: &Project, patch: &PairPatch<'_>) -> Result<Option<bool>, String> {
    if !project.vault_only || (patch.repo_path.is_none() && patch.vault_path.is_none()) {
        return Ok(None);
    }
    let repo = patch.repo_path.unwrap_or(&project.repo_path);
    let vault = patch.vault_path.unwrap_or(&project.vault_path);
    if canonically_paired(probe, repo, vault) {
        return Ok(None);
    }
    if patch.repo_path.is_some() {
        return Ok(Some(false));
    }
    Err("moving a vault-only project's vaultPath away from its repoPath would unpair it (it has no separate repoPath) — move repoPath and vaultPath together to relocate it, or archive the project instead".to_owned())
}

#[cfg(test)]
mod tests;
