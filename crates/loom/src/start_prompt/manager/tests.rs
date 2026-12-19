use super::*;
use serde_json::json;

const ORCHESTRATION: &str = "## Orchestration config (this project's RESOLVED values — may differ from Loom's documented defaults)\n\
- **Max concurrent workers (per manager):** `3`\n- **Gate command timeout:** `600000` ms\n\n\
A snapshot taken at spawn: don't copy it into a resume doc or reason from Loom's documented defaults instead. For LIVE free-slot capacity read the `{cap, live, inFlight, free}` that `worker_spawn`'s success response and `worker_list` carry. **Max concurrent gates (daemon-global) is deliberately NOT printed** — the owner can change it live; read `gate_queue`'s `cap` instead.";

const DEPLOY_NOTE: &str = "[loom:deploy-stale] note";
const MEASURED_AT: &str = "2026-12-12T00:00:00.000Z";

fn loc<'a>(vault: &'a str, references: &'a [String], repos: &'a [Value]) -> ManagerLoc<'a> {
    ManagerLoc {
        repo_path: "/r/repo",
        vault_path: vault,
        resume_doc_filename: "Orchestrator Log.md",
        reference_repos: references,
        repos,
        max_concurrent_workers: 3.0,
        gate_command_timeout_ms: 600_000.0,
        project_work_dir: " /w/p1 ",
    }
}

// The three expected texts below were produced by running the reference's `composeManagerStartupPrompt` on the same inputs
// (deploy-staleness notice aside, which this build passes in already rendered).
#[test]
fn a_manager_with_a_vault_and_its_own_prompt_gets_the_block_the_snapshot_and_then_its_prompt() {
    let resume_doc = if cfg!(windows) { r"\r\vault\Orchestrator Log.md" } else { "/r/vault/Orchestrator Log.md" };
    let expected = format!(
        "## Where things live (this project's absolute paths)\n- **Repo root (your cwd):** `/r/repo`\n\
- **Project work dir (shared with workers/gates — survives any one session):** `/w/p1` (also `$LOOM_PROJECT_WORK_DIR`)\n\
- **Project vault dir:** `/r/vault`\n- **Resume doc:** `{resume_doc}`\n\n\
Read project files by ABSOLUTE path from these roots — never Glob from your home directory for them (a broad Glob hits the search timeout). Read your resume doc from the exact absolute path above, verbatim — do not reconstruct it.\n\n{ORCHESTRATION}\n\nAgent prompt"
    );
    assert_eq!(compose_manager_prompt(Some("Agent prompt  "), &loc("/r/vault", &[], &[]), "", MEASURED_AT), expected);
}

#[test]
fn a_manager_with_no_vault_lists_blank_references_out_and_the_registered_repos_with_their_gates() {
    let references = [" ".to_owned(), "/ref/one".to_owned()];
    let repos = [json!({"key": "web", "path": "/r/web", "gateCommand": "pnpm test"}), json!({"key": "docs", "path": "/r/docs"})];
    let manager =
        ManagerLoc { max_concurrent_workers: 2.5, gate_command_timeout_ms: 0.0, project_work_dir: "", ..loc("", &references, &repos) };
    let expected = "## Where things live (this project's absolute paths)\n- **Repo root (your cwd):** `/r/repo`\n\n\
Read project files by ABSOLUTE path from these roots — never Glob from your home directory for them (a broad Glob hits the search timeout). This project has no vault bound — there is no resume doc; keep any handoff/progress notes on the board task instead.\n\n\
**Also referenced (read-only, not your cwd):**\n- `/ref/one`\n\n\
Read these freely, but never commit there (no worktree, branch or gate). If a task needs a change in one, surface it.\n\n\
**Registered repos (this project is multi-repo):**\n- `primary` — `/r/repo` (the default target, and your own cwd)\n- `web` — `/r/web` · gate: `pnpm test`\n- `docs` — `/r/docs` · **no gate configured** — merges here report as unverified\n\n\
Route each card at CREATION time by setting its `repoKey` (`tasks_create`/`tasks_update`); a card with no `repoKey` targets `primary`. This is YOUR dispatch decision — a worker cannot set or change its own card's repo, so a card routed at the wrong repo stays wrong until you fix it.\n\n\
**One task = one repo.** There is no cross-repo atomic merge, so a change spanning two repos is TWO sibling cards you sequence — land the dependency first, then the dependent — never one card. And a registered repo with no gate command does NOT inherit this project's gate: work merged there is reported unverified, so decide before you dispatch whether that is acceptable for the card.\n\n\
## Orchestration config (this project's RESOLVED values — may differ from Loom's documented defaults)\n\
- **Max concurrent workers (per manager):** `2.5`\n- **Gate command timeout:** `0` ms\n\n"
        .to_owned()
        + ORCHESTRATION.split_once("\n\n").map_or("", |(_, rest)| rest);
    assert_eq!(compose_manager_prompt(None, &manager, "", MEASURED_AT), expected);
}

#[test]
fn a_relative_vault_path_is_flagged_for_a_human_and_no_vault_or_resume_doc_line_is_shown() {
    let expected = "[loom:vault-path-invalid] This project's vault path (`rel/vault`) is not absolute, so Loom cannot resolve a vault dir or resume-doc location (neither is shown below). A HUMAN must re-bind it (project settings) to a real absolute path; do not derive or guess one yourself.\n\n\
## Where things live (this project's absolute paths)\n- **Repo root (your cwd):** `/r/repo`\n\n\
Read project files by ABSOLUTE path from these roots — never Glob from your home directory for them (a broad Glob hits the search timeout). This project's vault path is misconfigured (see the note above) — keep any handoff/progress notes on the board task instead until it's fixed.\n\n"
        .to_owned()
        + ORCHESTRATION
        + "\n\nx";
    assert_eq!(
        compose_manager_prompt(Some("x"), &ManagerLoc { project_work_dir: "", ..loc("rel/vault", &[], &[]) }, "", MEASURED_AT),
        expected
    );
}

#[test]
fn the_deploy_note_sits_after_the_vault_note_and_before_the_block() {
    let prompt = compose_manager_prompt(None, &loc("rel/vault", &[], &[]), DEPLOY_NOTE, MEASURED_AT);
    let invalid = prompt.find("[loom:vault-path-invalid]").expect("invalid note");
    let deploy = prompt.find(DEPLOY_NOTE).expect("deploy note");
    let block = prompt.find("## Where things live").expect("block");
    assert!(invalid < deploy && deploy < block);
}

#[test]
fn node_decides_what_an_absolute_path_is_per_platform() {
    assert!(node_is_absolute("/a"));
    assert!(!node_is_absolute("a/b"));
    assert!(!node_is_absolute(""));
    assert_eq!(node_is_absolute("C:\\v"), cfg!(windows));
    assert_eq!(node_is_absolute("C:/v"), cfg!(windows));
    assert_eq!(node_is_absolute("\\\\host\\share"), cfg!(windows));
    assert!(!node_is_absolute("C:v"));
}

#[test]
fn an_oversized_resume_doc_is_flagged_ahead_of_the_block_and_a_small_one_is_not() {
    let vault = crate::canonical_git::tests::TempDir::new("manager-vault");
    let vault_text = vault.path().to_string_lossy().into_owned();
    let doc = vault.path().join("Orchestrator Log.md");
    std::fs::write(&doc, "small").expect("doc");
    let without = compose_manager_prompt(None, &loc(&vault_text, &[], &[]), "", MEASURED_AT);
    assert!(without.starts_with("## Where things live"), "{without}");
    std::fs::write(&doc, vec![b'x'; 45 * 1024]).expect("big doc");
    let with = compose_manager_prompt(None, &loc(&vault_text, &[], &[]), "", MEASURED_AT);
    let doc_text = doc.to_string_lossy();
    assert!(with.starts_with(&format!("[loom:resume-doc-size] Your resume doc (`{doc_text}`) was ~45KB as of {MEASURED_AT}")), "{with}");
    assert!(with.contains("\n\n## Where things live"), "{with}");
}
