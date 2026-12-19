use serde_json::json;

use super::*;

fn profile(name: &str, role: Option<SessionRole>) -> Profile {
    Profile {
        id: format!("id-{name}"),
        name: name.into(),
        role,
        description: String::new(),
        allow_delta: vec![],
        skills: None,
        model: None,
        icon: None,
        browser_testing: false,
        document_conversion: false,
        vault_write: false,
        restricted_tools: false,
        no_commit: false,
        harness: None,
        codex_provider: None,
    }
}

fn bundled() -> Vec<Profile> {
    ["Orchestrator", "Dev", "Bugfix", "QA Tester", "Web Designer", "Code Reviewer"]
        .iter()
        .map(|n| profile(n, Some(if *n == "Orchestrator" { SessionRole::Manager } else { SessionRole::Worker })))
        .collect()
}

fn project(config: serde_json::Value) -> Project {
    Project {
        id: "p".into(),
        name: "proj".into(),
        repo_path: "/r".into(),
        vault_path: String::new(),
        config,
        created_at: "t".into(),
        archived_at: None,
        reserved: false,
        reference_repos: vec![],
        no_gate_by_design: false,
        deny_globs: vec![],
        repos: vec![],
        vault_only: false,
    }
}

fn existing_agent(id: &str, name: &str, position: i64, profile_id: Option<&str>, prompt: &str) -> Agent {
    Agent {
        id: id.into(),
        project_id: "p".into(),
        name: name.into(),
        startup_prompt: prompt.into(),
        position,
        profile_id: profile_id.map(str::to_owned),
        endpoint: false,
        io_schema: serde_json::Value::Null,
        connections: vec![],
        capabilities: vec![],
    }
}

struct World {
    project: Project,
    profiles: Vec<Profile>,
    agents: Vec<Agent>,
    titles: Vec<(String, String)>,
    reserved: Vec<String>,
    home_or_ancestor: bool,
}

impl World {
    fn new() -> Self {
        Self { project: project(json!({})), profiles: bundled(), agents: vec![], titles: vec![], reserved: vec![], home_or_ancestor: false }
    }

    fn plan(&self, template: &str, opts: ApplyOpts) -> Result<ApplyPlan, String> {
        let siblings = self.agents.iter().map(|a| Sibling { id: a.id.clone(), name: a.name.clone() }).collect();
        let facts = ApplyFacts {
            project: &self.project,
            profiles: &self.profiles,
            agents: &self.agents,
            task_titles: &self.titles,
            scope: NewNameScope { siblings, reserved_names: self.reserved.clone() },
            repo_is_loom_home_or_ancestor: self.home_or_ancestor,
        };
        let mut n = 0;
        let mut new_id = || {
            n += 1;
            format!("new-{n}")
        };
        plan_apply(find_workflow_template(template).unwrap(), &facts, opts, &mut new_id, "2026-01-01T00:00:00.000Z")
    }
}

const HUMAN: ApplyOpts = ApplyOpts { human_authorized: true };
const AGENT_CALLER: ApplyOpts = ApplyOpts { human_authorized: false };

fn names(plan: &ApplyPlan) -> Vec<&str> {
    plan.agents.iter().map(|a| a.name.as_str()).collect()
}

#[test]
fn the_catalogue_lists_the_two_templates_with_their_agents_and_board_seed_and_no_prompts() {
    let c = catalogue_json();
    assert_eq!(c.as_array().unwrap().len(), 2);
    assert_eq!(c[0]["name"], "Software team (orchestrated)");
    assert_eq!(c[1]["name"], "Solo builder");
    assert_eq!(
        c[1]["agents"],
        json!([{"name":"Orchestrator","profileName":"Orchestrator"},{"name":"Dev","profileName":"Dev"},{"name":"Code Reviewer","profileName":"Code Reviewer"}])
    );
    assert_eq!(c[0]["boardSeed"], json!({ "count": 1, "titles": ["Get oriented in this project"] }));
    assert_eq!(c[0]["agents"].as_array().unwrap().len(), 6);
    assert!(!c.to_string().contains("doctrine skill"), "the prompts stay out of the review projection");
    assert_eq!(c[0].as_object().unwrap().keys().collect::<Vec<_>>(), ["name", "description", "agents", "boardSeed"]);
}

#[test]
fn the_prompts_and_the_starter_card_are_the_references_bytes() {
    let t = find_workflow_template("Solo builder").unwrap();
    assert!(t.agents[0]
        .startup_prompt
        .starts_with("Load your **/orchestrate** doctrine skill first — it is your operating manual (plan and decompose work"));
    assert!(t.agents[0]
        .startup_prompt
        .contains("ready). This prompt adds only your identity on top of it.\n\nYou are this project's **Orchestrator** — "));
    assert!(t.agents[0].startup_prompt.ends_with("before you plan or delegate anything."));
    assert!(t.agents[1].startup_prompt.ends_with("Read this project's own CLAUDE.md first for its conventions and gate command."));
    assert!(t.agents[2].startup_prompt.contains("reporting done with no files changed is your correct contract, not a mistake."));
    assert_eq!(t.board_seed[0].body, "Read this project's own CLAUDE.md (or README, if there is no CLAUDE.md yet) to learn its conventions, its build/test gate, and how the codebase is laid out. Then plan the first round of work and delegate it.");
    assert_eq!(find_workflow_template("Software team (orchestrated)").unwrap().agents[4].name, "Web Designer");
    assert!(find_workflow_template("software team (orchestrated)").is_none(), "the lookup is by exact name");
}

#[test]
fn an_empty_project_gets_every_agent_in_order_from_position_zero_and_the_starter_card_in_the_landing_column() {
    let plan = World::new().plan("Solo builder", HUMAN).unwrap();
    assert_eq!(names(&plan), ["Orchestrator", "Dev", "Code Reviewer"]);
    assert_eq!(plan.agents.iter().map(|a| a.position).collect::<Vec<_>>(), [0, 1, 2]);
    assert_eq!(plan.agents[1].profile_id.as_deref(), Some("id-Dev"));
    assert!(plan.agents.iter().all(|a| !a.endpoint && a.io_schema.is_null() && a.project_id == "p"));
    assert_eq!(plan.tasks.len(), 1);
    assert_eq!(
        (plan.tasks[0].title.as_str(), plan.tasks[0].column_key.as_str(), plan.tasks[0].priority.as_str()),
        ("Get oriented in this project", "backlog", "p2")
    );
    assert!(plan.skipped.is_empty() && plan.skipped_cards.is_empty());
}

#[test]
fn new_agents_continue_the_projects_own_ordering() {
    let mut w = World::new();
    w.agents = vec![existing_agent("a1", "Mine", 7, None, ""), existing_agent("a2", "Other", 3, None, "")];
    let plan = w.plan("Solo builder", HUMAN).unwrap();
    assert_eq!(plan.agents.iter().map(|a| a.position).collect::<Vec<_>>(), [8, 9, 10]);
}

#[test]
fn the_starter_card_lands_in_the_projects_own_default_landing_column() {
    let mut w = World::new();
    w.project = project(json!({ "kanbanColumns": [
        { "key": "ideas", "label": "Ideas" },
        { "key": "todo", "label": "Todo", "role": "defaultLanding" },
        { "key": "shipped", "label": "Shipped", "role": "terminal" },
    ] }));
    assert_eq!(w.plan("Solo builder", HUMAN).unwrap().tasks[0].column_key, "todo");
    w.project = project(json!({ "kanbanColumns": [{ "key": "ideas", "label": "Ideas" }, { "key": "shipped", "label": "Shipped" }] }));
    assert_eq!(w.plan("Solo builder", HUMAN).unwrap().tasks[0].column_key, "ideas", "no landing role: the first column");
}

#[test]
fn a_card_whose_trimmed_title_exists_in_any_column_is_not_seeded_again() {
    let mut w = World::new();
    w.titles = vec![("t1".into(), "  GET ORIENTED in this project ".into())];
    let plan = w.plan("Solo builder", HUMAN).unwrap();
    assert!(plan.tasks.is_empty());
    assert_eq!(plan.skipped_cards, [SkippedCard { title: "Get oriented in this project".into(), existing_task_id: "t1".into() }]);
}

#[test]
fn an_agent_with_the_same_name_in_any_case_is_kept_and_reported_with_what_differs() {
    let mut w = World::new();
    w.agents = vec![existing_agent("a1", "dev", 0, Some("id-Dev"), DEV_PROMPT)];
    let plan = w.plan("Solo builder", HUMAN).unwrap();
    assert_eq!(names(&plan), ["Orchestrator", "Code Reviewer"]);
    assert_eq!(
        plan.skipped,
        [SkippedAgent { name: "dev".into(), existing_agent_id: "a1".into(), prompt_differs: false, profile_differs: false }]
    );

    w.agents = vec![existing_agent("a1", "Dev", 0, Some("other-profile"), "my own prompt")];
    let plan = w.plan("Solo builder", HUMAN).unwrap();
    assert_eq!((plan.skipped[0].prompt_differs, plan.skipped[0].profile_differs), (true, true));
    w.agents = vec![existing_agent("a1", "Dev", 0, None, "x")];
    assert!(w.plan("Solo builder", HUMAN).unwrap().skipped[0].profile_differs, "no profile at all differs");
}

#[test]
fn a_roster_that_is_entirely_present_is_refused_naming_each_agent() {
    let mut w = World::new();
    w.agents = vec![
        existing_agent("a1", "Orchestrator", 0, None, ""),
        existing_agent("a2", "Dev", 1, None, ""),
        existing_agent("a3", "Code Reviewer", 2, None, ""),
    ];
    assert_eq!(
        w.plan("Solo builder", HUMAN).unwrap_err(),
        "applyWorkflowTemplate: every agent in this template already exists in this project (\"Orchestrator\", \"Dev\", \"Code Reviewer\") — nothing to add"
    );
}

#[test]
fn a_reserved_name_is_refused_not_skipped_and_a_slug_twin_is_refused() {
    let mut w = World::new();
    w.reserved = vec!["dev".into()];
    w.agents = vec![existing_agent("a1", "Dev", 0, None, "")];
    assert_eq!(
        w.plan("Solo builder", HUMAN).unwrap_err(),
        "applyWorkflowTemplate: agent \"Dev\" — \"Dev\" is reserved for a built-in agent of this project"
    );
    let mut w = World::new();
    w.agents = vec![existing_agent("a1", "code-reviewer", 0, None, "")];
    let err = w.plan("Solo builder", HUMAN).unwrap_err();
    assert_eq!(
        err,
        "applyWorkflowTemplate: agent \"Code Reviewer\" — \"Code Reviewer\" is too close to the agent \"code-reviewer\": a worker spawned by name would read both as \"code-reviewer\""
    );
}

#[test]
fn a_profile_the_catalogue_names_but_the_store_lacks_is_refused_before_anything_is_planned() {
    let mut w = World::new();
    w.profiles.retain(|p| p.name != "Code Reviewer");
    assert_eq!(
        w.plan("Solo builder", HUMAN).unwrap_err(),
        "applyWorkflowTemplate: unknown bundled profile \"Code Reviewer\" for agent \"Code Reviewer\""
    );
}

#[test]
fn the_last_profile_of_a_name_wins() {
    let mut w = World::new();
    let mut late = profile("Dev", Some(SessionRole::Worker));
    late.id = "late-dev".into();
    w.profiles.push(late);
    let plan = w.plan("Solo builder", HUMAN).unwrap();
    assert_eq!(plan.agents[1].profile_id.as_deref(), Some("late-dev"));
}

#[test]
fn the_role_check_holds_for_a_human_and_the_field_check_only_for_everyone_else() {
    let mut w = World::new();
    w.profiles.iter_mut().find(|p| p.name == "Dev").unwrap().role = Some(SessionRole::Platform);
    let err = w.plan("Solo builder", HUMAN).unwrap_err();
    assert!(err.starts_with("applyWorkflowTemplate: agent \"Dev\" — cannot assign profile: role \"platform\" is elevated/locked"), "{err}");

    let mut w = World::new();
    w.profiles.iter_mut().find(|p| p.name == "Dev").unwrap().vault_write = true;
    assert!(w.plan("Solo builder", HUMAN).is_ok(), "a human route lifts the field check");
    let err = w.plan("Solo builder", AGENT_CALLER).unwrap_err();
    assert!(err.starts_with("applyWorkflowTemplate: agent \"Dev\" — cannot assign profile: it carries vaultWrite"), "{err}");
}

#[test]
fn a_manager_profile_in_a_barred_project_is_refused_to_everyone_but_a_human() {
    let refused = format!("applyWorkflowTemplate: agent \"Orchestrator\" — {BARRED_MANAGER_PROFILE_ERROR}");
    let mut reserved = World::new();
    reserved.project.reserved = true;
    assert_eq!(reserved.plan("Solo builder", AGENT_CALLER).unwrap_err(), refused, "the reserved home bars the manager rig from an agent");
    assert!(reserved.plan("Solo builder", HUMAN).is_ok(), "a human may bind it");
    let mut ancestor = World::new();
    ancestor.home_or_ancestor = true;
    assert_eq!(ancestor.plan("Solo builder", AGENT_CALLER).unwrap_err(), refused, "a project at or above the daemon home bars it too");
    assert!(ancestor.plan("Solo builder", HUMAN).is_ok());
    assert!(World::new().plan("Solo builder", AGENT_CALLER).is_ok(), "a project that is not barred takes the manager rig");
}

#[test]
fn the_apply_answer_carries_the_members_the_reference_built_and_no_more() {
    let json = World::new().plan("Solo builder", HUMAN).unwrap().to_json();
    assert_eq!(json.as_object().unwrap().keys().collect::<Vec<_>>(), ["agents", "tasks", "skipped", "skippedCards"]);
    assert_eq!(
        json["agents"][0].as_object().unwrap().keys().collect::<Vec<_>>(),
        ["id", "projectId", "name", "startupPrompt", "position", "profileId", "endpoint", "ioSchema"]
    );
    assert_eq!(
        json["tasks"][0].as_object().unwrap().keys().collect::<Vec<_>>(),
        ["id", "projectId", "title", "body", "columnKey", "position", "priority", "createdAt", "updatedAt", "version"]
    );
    assert_eq!((json["tasks"][0]["position"].clone(), json["tasks"][0]["version"].clone()), (json!(0), json!(1)));
    assert_eq!(json["agents"][2]["position"], 2);
}

#[test]
fn the_assignable_pre_check_names_the_first_offending_agent_without_the_apply_prefix_and_leaves_an_unknown_profile_to_the_plan() {
    let solo = find_workflow_template("Solo builder").unwrap();
    let profiles = vec![profile("Dev", Some(SessionRole::Platform)), profile("Code Reviewer", Some(SessionRole::Worker))];
    assert_eq!(
        template_assignable_profile_error(solo, &profiles).as_deref(),
        Some("agent \"Dev\" — cannot assign profile: role \"platform\" is elevated/locked — it may not be bound via this tool (human-only, via the Profiles UI / REST)"),
        "the Orchestrator profile is unknown and skipped; the first resolvable offender is named"
    );
    assert_eq!(template_assignable_profile_error(solo, &bundled()), None);
    assert_eq!(template_assignable_profile_error(solo, &[]), None, "no profile resolves, so nothing is judged here");
    let mut later_wins = bundled();
    later_wins.push(profile("Dev", Some(SessionRole::Platform)));
    assert!(template_assignable_profile_error(solo, &later_wins).is_some(), "the last profile of a name is the one judged");
    let mut widened = bundled();
    widened.push(Profile { allow_delta: vec!["Bash(*)".into()], ..profile("Code Reviewer", Some(SessionRole::Worker)) });
    let field_error = template_assignable_profile_error(solo, &widened).unwrap_or_default();
    assert!(field_error.starts_with("agent \"Code Reviewer\" — "), "a human-only field is refused at the strict default: {field_error}");
}
