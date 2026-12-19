//! The workflow-template catalogue and the pure plan for applying one to a project. TS: `setup/templates.ts` (onboarding C1), decisions 3de74275 and
//! ced4285e.
//!
//! A template binds an EXISTING bundled profile by name and never mints one. [`plan_apply`] reads nothing and writes nothing: the caller hands it the
//! facts it read, in ONE store job, and inserts what it returns, so the REST route and the `loom-setup` tool share one set of refusals.

use std::collections::HashMap;

use serde_json::{json, Value};

use crate::agent::{Agent, Profile};
use crate::agent_name::{resolve_agent_name, NewNameScope, Sibling};
use crate::config::{column_key_for_role, default_kanban_columns, resolve_kanban_columns};
use crate::enums::SessionRole;
use crate::number::{js_trim, JsNumber};
use crate::profile::agent_guard::{agent_assignable_profile_error, AssignOpts};
use crate::project::Project;
use crate::task::Task;

pub struct TemplateAgent {
    pub name: &'static str,
    pub profile_name: &'static str,
    pub startup_prompt: &'static str,
    pub position: i64,
}

pub struct TemplateCard {
    pub title: &'static str,
    pub body: &'static str,
}

pub struct WorkflowTemplate {
    pub name: &'static str,
    pub description: &'static str,
    pub agents: &'static [TemplateAgent],
    pub board_seed: &'static [TemplateCard],
}

const ORCHESTRATOR_PROMPT: &str = "Load your **/orchestrate** doctrine skill first — it is your operating manual (plan and decompose work into board tasks, spawn workers to implement them, review their work, and merge what's ready). This prompt adds only your identity on top of it.\n\nYou are this project's **Orchestrator** — the lead that turns incoming work into well-scoped board tasks, delegates each to a worker, reviews what comes back, and merges it. Read this project's own CLAUDE.md first for its conventions, its build/test gate, and any project-specific constraints before you plan or delegate anything.";

const DEV_PROMPT: &str = "Load your **/worker** doctrine skill first — it is your operating manual (stay in scope, escalate up via worker_report, verify before reporting). This prompt adds only your identity on top of it.\n\nYou are a **Dev** worker — you implement one assigned board task on your own isolated worktree branch: understand the surrounding code, make a focused change that matches the task's definition of done, verify it against the project's own gate, then report. Read this project's own CLAUDE.md first for its conventions and gate command.";

const BUGFIX_PROMPT: &str = "Load your **/worker** doctrine skill first — it is your operating manual (stay in scope, escalate up via worker_report, verify before reporting). This prompt adds only your identity on top of it.\n\nYou are a **Bugfix** worker — you reproduce an assigned bug, fix it on your own isolated worktree branch with the smallest change that addresses the root cause, add or update a regression check, verify against the project's own gate, then report. Read this project's own CLAUDE.md first for its conventions and gate command.";

const QA_TESTER_PROMPT: &str = "Load your **/worker** doctrine skill first — it is your operating manual (stay in scope, escalate up via worker_report, verify before reporting). This prompt adds only your identity on top of it.\n\nYou are a **QA Tester** worker — you drive your own isolated headless browser end-to-end against an assigned feature or change (navigate, click, fill, assert) to confirm it actually works, on your own isolated worktree branch, then report what you observed. Read this project's own CLAUDE.md first for its conventions, its gate command, and how to run the app locally.";

const WEB_DESIGNER_PROMPT: &str = "Load your **/worker** doctrine skill first — it is your operating manual (stay in scope, escalate up via worker_report, verify before reporting); also invoke the **web-design** skill by name for UI/frontend work. This prompt adds only your identity on top of it.\n\nYou are a **Web Designer** worker — you implement UI/frontend work on your own isolated worktree branch and drive your own isolated headless browser to see the running app and iterate on the design, then report. Read this project's own CLAUDE.md first for its conventions, its gate command, and how to run the app locally.";

const CODE_REVIEWER_PROMPT: &str = "Load your **/worker** doctrine skill first — it is your operating manual (stay in scope, escalate up via worker_report, verify before reporting). This prompt adds only your identity on top of it.\n\nYou are a **Code Reviewer** worker — you review an assigned change on its worktree branch and report findings WITHOUT committing; reporting done with no files changed is your correct contract, not a mistake. Read this project's own CLAUDE.md first for its conventions before you review.";

const ORIENT_CARD: TemplateCard = TemplateCard {
    title: "Get oriented in this project",
    body: "Read this project's own CLAUDE.md (or README, if there is no CLAUDE.md yet) to learn its conventions, its build/test gate, and how the codebase is laid out. Then plan the first round of work and delegate it.",
};

const fn agent(name: &'static str, startup_prompt: &'static str, position: i64) -> TemplateAgent {
    TemplateAgent { name, profile_name: name, startup_prompt, position }
}

static TEMPLATES: [WorkflowTemplate; 2] = [
    WorkflowTemplate {
        name: "Software team (orchestrated)",
        description: "A full orchestrated team: an Orchestrator plans and delegates to four specialist workers (Dev, Bugfix, QA Tester, Web Designer) and a no-commit Code Reviewer.",
        agents: &[
            agent("Orchestrator", ORCHESTRATOR_PROMPT, 0),
            agent("Dev", DEV_PROMPT, 1),
            agent("Bugfix", BUGFIX_PROMPT, 2),
            agent("QA Tester", QA_TESTER_PROMPT, 3),
            agent("Web Designer", WEB_DESIGNER_PROMPT, 4),
            agent("Code Reviewer", CODE_REVIEWER_PROMPT, 5),
        ],
        board_seed: &[ORIENT_CARD],
    },
    WorkflowTemplate {
        name: "Solo builder",
        description: "A minimal team for a solo project: an Orchestrator plans and delegates to a single Dev worker, with a no-commit Code Reviewer to check its work.",
        agents: &[
            agent("Orchestrator", ORCHESTRATOR_PROMPT, 0),
            agent("Dev", DEV_PROMPT, 1),
            agent("Code Reviewer", CODE_REVIEWER_PROMPT, 2),
        ],
        board_seed: &[ORIENT_CARD],
    },
];

pub fn workflow_templates() -> &'static [WorkflowTemplate] {
    &TEMPLATES
}

pub fn find_workflow_template(name: &str) -> Option<&'static WorkflowTemplate> {
    TEMPLATES.iter().find(|t| t.name == name)
}

/// `GET /api/setup/templates`: the pre-apply review, without the prompts.
pub fn catalogue_json() -> Value {
    Value::Array(
        TEMPLATES
            .iter()
            .map(|t| {
                json!({
                    "name": t.name,
                    "description": t.description,
                    "agents": t.agents.iter().map(|a| json!({ "name": a.name, "profileName": a.profile_name })).collect::<Vec<_>>(),
                    "boardSeed": { "count": t.board_seed.len(), "titles": t.board_seed.iter().map(|c| c.title).collect::<Vec<_>>() },
                })
            })
            .collect(),
    )
}

/// What a non-human caller is refused when a template would bind a manager-role profile in a project no manager session can start in
/// (`reservedProjectManagerProfileError`, decision ced4285e).
pub const BARRED_MANAGER_PROFILE_ERROR: &str = "cannot bind a manager-role profile to an agent in a project a manager session can never start in (a reserved/system project, or one whose repoPath is the workspace home or an ancestor of it) — only a human may do this.";

/// Everything [`plan_apply`] reads, taken in one snapshot.
pub struct ApplyFacts<'a> {
    pub project: &'a Project,
    pub profiles: &'a [Profile],
    /// The project's agents in position order.
    pub agents: &'a [Agent],
    /// `(id, title)` of every card of the project, board order.
    pub task_titles: &'a [(String, String)],
    pub scope: NewNameScope,
    /// `isLoomHomeOrAncestor(project.repoPath)`: the one input of the barred-manager rule that needs the filesystem, so the caller supplies it. It is
    /// required, with no default, so no caller can leave the rule open by omission; [`plan_apply`] combines it with `project.reserved`.
    pub repo_is_loom_home_or_ancestor: bool,
}

/// Who is applying. There is no `Default`: every caller says whether it is the human route.
#[derive(Debug, Clone, Copy)]
pub struct ApplyOpts {
    /// The one REST route that applies a template for a human: it lifts the profile FIELD check and the barred-manager check, never the role check.
    pub human_authorized: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SkippedAgent {
    pub name: String,
    pub existing_agent_id: String,
    pub prompt_differs: bool,
    pub profile_differs: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SkippedCard {
    pub title: String,
    pub existing_task_id: String,
}

#[derive(Debug, Clone)]
pub struct ApplyPlan {
    pub agents: Vec<Agent>,
    pub tasks: Vec<Task>,
    pub skipped: Vec<SkippedAgent>,
    pub skipped_cards: Vec<SkippedCard>,
}

impl ApplyPlan {
    /// The apply answer. An agent and a card carry exactly the members the reference built them with, not the stored row's extras.
    pub fn to_json(&self) -> Value {
        let agents: Vec<Value> = self
            .agents
            .iter()
            .map(|a| {
                json!({
                    "id": a.id, "projectId": a.project_id, "name": a.name, "startupPrompt": a.startup_prompt,
                    "position": a.position, "profileId": a.profile_id, "endpoint": a.endpoint, "ioSchema": a.io_schema,
                })
            })
            .collect();
        let tasks: Vec<Value> = self
            .tasks
            .iter()
            .map(|t| {
                json!({
                    "id": t.id, "projectId": t.project_id, "title": t.title, "body": t.body, "columnKey": t.column_key,
                    "position": t.position, "priority": t.priority, "createdAt": t.created_at, "updatedAt": t.updated_at, "version": t.version,
                })
            })
            .collect();
        let skipped: Vec<Value> = self
            .skipped
            .iter()
            .map(|s| json!({ "name": s.name, "existingAgentId": s.existing_agent_id, "promptDiffers": s.prompt_differs, "profileDiffers": s.profile_differs }))
            .collect();
        let skipped_cards: Vec<Value> =
            self.skipped_cards.iter().map(|c| json!({ "title": c.title, "existingTaskId": c.existing_task_id })).collect();
        json!({ "agents": agents, "tasks": tasks, "skipped": skipped, "skippedCards": skipped_cards })
    }
}

fn refusal(agent: &str, why: &str) -> String {
    format!("applyWorkflowTemplate: agent \"{agent}\" — {why}")
}

fn is_manager(profile: &Profile) -> bool {
    profile.role.as_ref().map(SessionRole::as_str) == Some("manager")
}

/// `templateAssignableProfileError` (setup/templates.ts 138): the first agent of `template` whose bundled profile an agent-facing tool may not bind,
/// judged at the strict default over EVERY agent before [`plan_apply`] plans any. A profile name that resolves to no profile is left to
/// `plan_apply`'s own "unknown bundled profile" refusal. The text carries no `applyWorkflowTemplate:` prefix.
pub fn template_assignable_profile_error(template: &WorkflowTemplate, profiles: &[Profile]) -> Option<String> {
    template.agents.iter().find_map(|spec| {
        let profile = profiles.iter().rev().find(|p| p.name == spec.profile_name)?;
        agent_assignable_profile_error(profile, AssignOpts::default()).map(|error| format!("agent \"{}\" — {error}", spec.name))
    })
}

/// `applyWorkflowTemplate` without its writes: every agent is resolved and checked BEFORE anything is planned, so a refusal leaves nothing to write.
/// The messages are the reference's, byte for byte, prefix included. `new_id` makes an id; `now` stamps the cards.
pub fn plan_apply(
    template: &WorkflowTemplate,
    facts: &ApplyFacts<'_>,
    opts: ApplyOpts,
    new_id: &mut dyn FnMut() -> String,
    now: &str,
) -> Result<ApplyPlan, String> {
    let profiles: HashMap<&str, &Profile> = facts.profiles.iter().map(|p| (p.name.as_str(), p)).collect();
    let manager_barred = facts.project.reserved || facts.repo_is_loom_home_or_ancestor;

    let mut in_template: Vec<Sibling> = Vec::new();
    for spec in template.agents {
        let scope = NewNameScope { siblings: in_template.clone(), reserved_names: Vec::new() };
        let name = resolve_agent_name(spec.name, &scope).map_err(|e| refusal(spec.name, &e))?;
        in_template.push(Sibling { id: format!("spec:{}", in_template.len()), name });
    }

    let mut siblings = facts.scope.siblings.clone();
    let mut skipped = Vec::new();
    let mut resolved: Vec<(&TemplateAgent, &Profile, String)> = Vec::new();
    for spec in template.agents {
        let profile = profiles.get(spec.profile_name).copied().ok_or_else(|| {
            format!("applyWorkflowTemplate: unknown bundled profile \"{}\" for agent \"{}\"", spec.profile_name, spec.name)
        })?;
        let assign = AssignOpts { human_authorized: opts.human_authorized, ..AssignOpts::default() };
        if let Some(error) = agent_assignable_profile_error(profile, assign) {
            return Err(refusal(spec.name, &error));
        }
        if !opts.human_authorized && manager_barred && is_manager(profile) {
            return Err(refusal(spec.name, BARRED_MANAGER_PROFILE_ERROR));
        }
        let lower = js_trim(spec.name).to_lowercase();
        let reserved = facts.scope.reserved_names.iter().any(|r| r.to_lowercase() == lower);
        let existing = if reserved { None } else { facts.agents.iter().find(|a| a.name.to_lowercase() == lower) };
        if let Some(existing) = existing {
            skipped.push(SkippedAgent {
                name: existing.name.clone(),
                existing_agent_id: existing.id.clone(),
                prompt_differs: existing.startup_prompt != spec.startup_prompt,
                profile_differs: existing.profile_id.as_deref() != Some(profile.id.as_str()),
            });
            continue;
        }
        let scope = NewNameScope { siblings: siblings.clone(), reserved_names: facts.scope.reserved_names.clone() };
        let name = resolve_agent_name(spec.name, &scope).map_err(|e| refusal(spec.name, &e))?;
        siblings.push(Sibling { id: format!("template:{}", siblings.len()), name: name.clone() });
        resolved.push((spec, profile, name));
    }
    if resolved.is_empty() && !skipped.is_empty() {
        let names: Vec<String> = skipped.iter().map(|s| format!("\"{}\"", s.name)).collect();
        return Err(format!(
            "applyWorkflowTemplate: every agent in this template already exists in this project ({}) — nothing to add",
            names.join(", ")
        ));
    }

    let columns = resolve_kanban_columns(facts.project.config.get("kanbanColumns")).unwrap_or_else(|_| default_kanban_columns());
    let first = columns.first().and_then(|c| c.get("key")).and_then(Value::as_str);
    let landing = column_key_for_role(&columns, "defaultLanding").or(first).unwrap_or("backlog").to_owned();

    let base_position = facts.agents.iter().fold(-1, |m, a| m.max(a.position)) + 1;
    let mut existing_by_title: HashMap<String, &str> = HashMap::new();
    for (id, title) in facts.task_titles {
        existing_by_title.entry(js_trim(title).to_lowercase()).or_insert(id.as_str());
    }
    let mut skipped_cards = Vec::new();
    let mut seeded = Vec::new();
    for card in template.board_seed {
        match existing_by_title.get(&js_trim(card.title).to_lowercase()) {
            Some(id) => skipped_cards.push(SkippedCard { title: card.title.to_owned(), existing_task_id: (*id).to_owned() }),
            None => seeded.push(card),
        }
    }

    let project_id = &facts.project.id;
    let agents = resolved
        .into_iter()
        .zip(base_position..)
        .map(|((spec, profile, name), position)| Agent {
            id: new_id(),
            project_id: project_id.clone(),
            name,
            startup_prompt: spec.startup_prompt.to_owned(),
            position,
            profile_id: Some(profile.id.clone()),
            endpoint: false,
            io_schema: Value::Null,
            connections: Vec::new(),
            capabilities: Vec::new(),
        })
        .collect();
    let tasks = seeded
        .into_iter()
        .enumerate()
        .map(|(i, card)| Task {
            id: new_id(),
            project_id: project_id.clone(),
            title: card.title.to_owned(),
            body: card.body.to_owned(),
            column_key: landing.clone(),
            position: JsNumber(i as f64),
            priority: "p2".to_owned(),
            held: false,
            deferred: false,
            deferred_until_task_id: None,
            parent_id: None,
            deferred_stuck: false,
            deferred_at: None,
            deferred_reason: None,
            deferred_items: Vec::new(),
            deferred_until_event: None,
            held_by: None,
            held_request_id: None,
            repo_key: None,
            merged_sha: None,
            merged_repo_key: None,
            merged_date: None,
            merged_verification: None,
            merged_stamp_source: None,
            created_at: now.to_owned(),
            updated_at: now.to_owned(),
            version: 1,
        })
        .collect();
    Ok(ApplyPlan { agents, tasks, skipped, skipped_cards })
}

#[cfg(test)]
mod tests;
