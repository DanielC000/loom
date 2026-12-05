//! `validateReferenceRepos` (reference-repos.ts 27) and `validateDenyGlobs` (deny-globs.ts 19): each rejects the whole array on the
//! first bad entry, naming it.

use loom_contract::config::host::{expand_tilde, node_is_absolute};
use loom_contract::number::js_trim;
use serde_json::Value;

use super::{Host, PathProbe, WINDOWS};

fn strings(input: &Value) -> Option<Vec<&str>> {
    input.as_array()?.iter().map(Value::as_str).collect()
}

/// Every entry expanded (`~`), absolute and an existing git repository; the stored value is the expanded form.
pub fn validate_reference_repos(input: &Value, host: Host<'_>, probe: &dyn PathProbe) -> Result<Vec<String>, String> {
    let Some(entries) = strings(input) else { return Err("referenceRepos must be an array of strings".to_owned()) };
    let expanded: Vec<String> = entries.iter().map(|p| expand_tilde(p, host.home, WINDOWS)).collect();
    for p in &expanded {
        if !node_is_absolute(p, WINDOWS) {
            return Err(format!("referenceRepos entries must be absolute paths: {p}"));
        }
        if !probe.is_git_repo(p) {
            return Err(format!("referenceRepos entry is not an existing git repository: {p}"));
        }
    }
    Ok(expanded)
}

/// Every entry a non-blank string, stored exactly as given. An empty array is valid: it opts the project out of the default.
pub fn validate_deny_globs(input: &Value) -> Result<Vec<String>, String> {
    let Some(entries) = strings(input) else { return Err("denyGlobs must be an array of strings".to_owned()) };
    if entries.iter().any(|g| js_trim(g).is_empty()) {
        return Err("denyGlobs entries must be non-empty strings".to_owned());
    }
    Ok(entries.into_iter().map(str::to_owned).collect())
}

#[cfg(test)]
mod tests;
