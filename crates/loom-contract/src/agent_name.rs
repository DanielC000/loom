//! What an agent's name may be. TS: `agents/validate.ts` 113 to 175 (`resolveAgentRename`, `resolveAgentName`, `checkNameAgainstSiblings`) and
//! `shared/agentName.ts` (`slugifyAgentName`).
//!
//! A name is an identity: a worker spawned by name reads the case-insensitive name and then the slug, and the setup home finds its own agents by
//! exact name. Pure over the siblings and reserved names the caller read.

use crate::number::js_trim;

/// `toLowerCase`, every run of characters outside `a-z0-9` as one `-`, no leading or trailing `-`.
pub fn slugify_agent_name(name: &str) -> String {
    let mut slug = String::new();
    let mut pending_dash = false;
    for c in name.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if pending_dash && !slug.is_empty() {
                slug.push('-');
            }
            pending_dash = false;
            slug.push(c);
        } else {
            pending_dash = true;
        }
    }
    slug
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sibling {
    pub id: String,
    pub name: String,
}

/// What a brand-new name is checked against: the project's agents and the names Loom's own seeders find an agent by.
#[derive(Debug, Clone, Default)]
pub struct NewNameScope {
    pub siblings: Vec<Sibling>,
    pub reserved_names: Vec<String>,
}

/// What a rename is checked against.
#[derive(Debug, Clone)]
pub struct RenameScope {
    pub agent_id: String,
    pub current_name: String,
    pub scope: NewNameScope,
}

fn check_against_siblings(name: &str, reserved: &[String], others: &[&Sibling]) -> Result<String, String> {
    let lower = name.to_lowercase();
    if reserved.iter().any(|r| r.to_lowercase() == lower) {
        return Err(format!("\"{name}\" is reserved for a built-in agent of this project"));
    }
    if let Some(same) = others.iter().find(|a| a.name.to_lowercase() == lower) {
        return Err(format!("another agent in this project is already named \"{}\"", same.name));
    }
    let slug = slugify_agent_name(name);
    if !slug.is_empty() {
        if let Some(same) = others.iter().find(|a| slugify_agent_name(&a.name) == slug) {
            return Err(format!(
                "\"{name}\" is too close to the agent \"{}\": a worker spawned by name would read both as \"{slug}\"",
                same.name
            ));
        }
    }
    Ok(name.to_owned())
}

/// The create-side check: trimmed, non-empty, not reserved, no name or slug twin.
pub fn resolve_agent_name(raw: &str, scope: &NewNameScope) -> Result<String, String> {
    let name = js_trim(raw);
    if name.is_empty() {
        return Err("name must not be empty".into());
    }
    let others: Vec<&Sibling> = scope.siblings.iter().collect();
    check_against_siblings(name, &scope.reserved_names, &others)
}

/// Bound on the auto-suffix walk of [`unique_agent_name`]. TS: `AGENT_NAME_SUFFIX_LIMIT`.
pub const AGENT_NAME_SUFFIX_LIMIT: u32 = 100;

/// A free numbered name: `base start`, `base start+1`, ... until one clears [`resolve_agent_name`] (name and slug both free), at most
/// [`AGENT_NAME_SUFFIX_LIMIT`] tries. Always numbered. TS: `uniqueAgentName` (`agents/validate.ts` 175 to 182).
pub fn unique_agent_name(base: &str, scope: &NewNameScope, start: u32) -> Result<String, String> {
    let base = js_trim(base);
    if base.is_empty() {
        return Err("name must not be empty".into());
    }
    for n in start..start + AGENT_NAME_SUFFIX_LIMIT {
        if let Ok(name) = resolve_agent_name(&format!("{base} {n}"), scope) {
            return Ok(name);
        }
    }
    Err(format!("no free name found for \"{base}\" after {AGENT_NAME_SUFFIX_LIMIT} numbered attempts"))
}

/// The rename check. Re-saving the current name passes, and so does a case-only change of an ordinary agent's own name; a name-keyed built-in
/// agent can neither be renamed nor have its name taken.
pub fn resolve_agent_rename(raw: &str, rename: &RenameScope) -> Result<String, String> {
    let name = js_trim(raw);
    if name.is_empty() {
        return Err("name must not be empty".into());
    }
    if name == rename.current_name {
        return Ok(name.to_owned());
    }
    if rename.scope.reserved_names.contains(&rename.current_name) {
        return Err(format!(
            "\"{}\" is a built-in agent that Loom finds by this exact name when it starts, so it can't be renamed (a renamed copy would be seeded again beside it)",
            rename.current_name
        ));
    }
    let others: Vec<&Sibling> = rename.scope.siblings.iter().filter(|a| a.id != rename.agent_id).collect();
    check_against_siblings(name, &rename.scope.reserved_names, &others)
}

#[cfg(test)]
mod tests;
