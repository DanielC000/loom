//! The "Where things live" block a manager's startup prompt opens with, so a cold-booted manager never Globs for its own resume doc. TS:
//! `composeManagerStartupPrompt` (sessions/manager-prompt.ts, decision a067277d). Managers only; every other role's prompt is untouched.
//! @decision bba7a8ec — composing runs no git: the deploy-staleness note arrives already rendered (empty when there is nothing to say), read by
//! `crate::deploy_staleness` before the start.

use loom_contract::number::{js_number_text, js_trim};
use serde_json::Value;

use super::resume_doc::{resume_doc_path, size_warning};

/// What the block states about the project, as the start read it.
pub struct ManagerLoc<'a> {
    pub repo_path: &'a str,
    pub vault_path: &'a str,
    pub resume_doc_filename: &'a str,
    pub reference_repos: &'a [String],
    pub repos: &'a [Value],
    pub max_concurrent_workers: f64,
    pub gate_command_timeout_ms: f64,
    pub project_work_dir: &'a str,
}

/// Node's `path.isAbsolute` for this platform.
fn node_is_absolute(path: &str) -> bool {
    if !cfg!(windows) {
        return path.starts_with('/');
    }
    let bytes = path.as_bytes();
    matches!(bytes.first(), Some(b'/' | b'\\'))
        || (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'/' | b'\\'))
}

fn registry_line(repo: &Value) -> String {
    let text = |key: &str| repo.get(key).and_then(Value::as_str).unwrap_or_default();
    let gate = match repo.get("gateCommand").and_then(Value::as_str).filter(|gate| !gate.is_empty()) {
        Some(gate) => format!(" · gate: `{gate}`"),
        None => " · **no gate configured** — merges here report as unverified".to_owned(),
    };
    format!("- `{}` — `{}`{gate}", text("key"), text("path"))
}

/// The manager's startup prompt: the block (with its notes), the reference and registered repos, the orchestration snapshot, then the agent's own
/// prompt when it has one. `measured_at` is the ISO time the resume-doc size note stamps.
pub fn compose_manager_prompt(startup_prompt: Option<&str>, loc: &ManagerLoc<'_>, deploy_note: &str, measured_at: &str) -> String {
    let has_vault = !loc.vault_path.is_empty();
    let vault_invalid = has_vault && !node_is_absolute(loc.vault_path);
    let usable_vault = has_vault && !vault_invalid;
    let resume_doc = if usable_vault { resume_doc_path(loc.vault_path, Some(loc.resume_doc_filename)) } else { String::new() };
    let size_note = if resume_doc.is_empty() { String::new() } else { size_warning(&resume_doc, measured_at) };
    let invalid_note = if vault_invalid {
        format!(
            "[loom:vault-path-invalid] This project's vault path (`{}`) is not absolute, so Loom \
             cannot resolve a vault dir or resume-doc location (neither is shown below). A HUMAN must re-bind it \
             (project settings) to a real absolute path; do not derive or guess one yourself.",
            loc.vault_path
        )
    } else {
        String::new()
    };
    let work_dir = js_trim(loc.project_work_dir);
    let work_dir_line = if work_dir.is_empty() {
        String::new()
    } else {
        format!(
            "- **Project work dir (shared with workers/gates — survives any one session):** `{work_dir}` (also `$LOOM_PROJECT_WORK_DIR`)\n"
        )
    };
    let vault_lines = if usable_vault {
        format!("- **Project vault dir:** `{}`\n- **Resume doc:** `{resume_doc}`\n\n", loc.vault_path)
    } else {
        "\n".to_owned()
    };
    let closing = if usable_vault {
        " Read your resume doc from the exact absolute path above, verbatim — do not reconstruct it."
    } else if vault_invalid {
        " This project's vault path is misconfigured (see the note above) — keep any handoff/progress notes on the board task instead until it's fixed."
    } else {
        " This project has no vault bound — there is no resume doc; keep any handoff/progress notes on the board task instead."
    };
    let block = format!(
        "## Where things live (this project's absolute paths)\n- **Repo root (your cwd):** `{}`\n{work_dir_line}{vault_lines}\
         Read project files by ABSOLUTE path from these roots — never Glob from your home directory for them (a broad Glob hits the search timeout).{closing}",
        loc.repo_path
    );
    let head = [invalid_note.as_str(), size_note.as_str(), deploy_note, block.as_str()]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    let references: Vec<&String> = loc.reference_repos.iter().filter(|repo| !js_trim(repo).is_empty()).collect();
    let reference_block = if references.is_empty() {
        String::new()
    } else {
        let lines: Vec<String> = references.iter().map(|repo| format!("- `{repo}`")).collect();
        format!(
            "\n\n**Also referenced (read-only, not your cwd):**\n{}\n\nRead these freely, but never commit there (no worktree, branch or gate). If a task needs a change in one, surface it.",
            lines.join("\n")
        )
    };
    let registry_block = if loc.repos.is_empty() {
        String::new()
    } else {
        let lines: Vec<String> = loc.repos.iter().map(registry_line).collect();
        format!(
            "\n\n**Registered repos (this project is multi-repo):**\n- `primary` — `{}` (the default target, and your own cwd)\n{}\n\n\
             Route each card at CREATION time by setting its `repoKey` (`tasks_create`/`tasks_update`); a card with no `repoKey` targets `primary`. \
             This is YOUR dispatch decision — a worker cannot set or change its own card's repo, so a card routed at the wrong repo stays wrong until you fix it.\n\n\
             **One task = one repo.** There is no cross-repo atomic merge, so a change spanning two repos is TWO sibling cards you sequence — land the dependency first, \
             then the dependent — never one card. And a registered repo with no gate command does NOT inherit this project's gate: work merged there is reported unverified, \
             so decide before you dispatch whether that is acceptable for the card.",
            loc.repo_path,
            lines.join("\n")
        )
    };
    let orchestration_block = format!(
        "\n\n## Orchestration config (this project's RESOLVED values — may differ from Loom's documented defaults)\n\
         - **Max concurrent workers (per manager):** `{}`\n- **Gate command timeout:** `{}` ms\n\n\
         A snapshot taken at spawn: don't copy it into a resume doc or reason from Loom's documented defaults instead. \
         For LIVE free-slot capacity read the `{{cap, live, inFlight, free}}` that `worker_spawn`'s success response and `worker_list` carry. \
         **Max concurrent gates (daemon-global) is deliberately NOT printed** — the owner can change it live; read `gate_queue`'s `cap` instead.",
        js_number_text(loc.max_concurrent_workers),
        js_number_text(loc.gate_command_timeout_ms)
    );
    let full = format!("{head}{reference_block}{registry_block}{orchestration_block}");
    match startup_prompt.map(js_trim).filter(|own| !own.is_empty()) {
        Some(own) => format!("{full}\n\n{own}"),
        None => full,
    }
}

#[cfg(test)]
mod tests;
