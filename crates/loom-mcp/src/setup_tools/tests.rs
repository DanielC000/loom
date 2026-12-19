use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use loom_contract::agent::{Agent, CapabilityGrant, CodexProvider, Profile};
use loom_contract::config::schema::Env;
use loom_contract::enums::{Harness, SessionRole};
use loom_contract::project::Project;
use loom_setup_host::project_validate::probe::fake::FakeProbe;
use loom_store::{Store, Walks};
use serde_json::{json, Value};

use super::*;
use crate::output::STORE_FAULT;
use crate::registry::RegistryCtx;

mod agents;
mod configure;
mod profiles;
mod project_create;
mod project_init;
mod project_update;
mod skills;
mod templates;

struct Usage(DirUsage);

impl WorkDirUsage for Usage {
    fn usage(&self, _: &str) -> Pin<Box<dyn Future<Output = DirUsage> + Send + '_>> {
        let usage = self.0;
        Box::pin(async move { usage })
    }
}

/// The workspace home, as a test names it: a repo path that is exactly this string is the home or an ancestor of it.
struct Home(&'static str);

impl HomeGuard for Home {
    fn is_loom_home_or_ancestor(&self, repo_path: &str) -> bool {
        repo_path == self.0
    }
}

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../judge/fixtures/slice")
}

/// A git that answers from a script and remembers every call as `<dir leaf>: <args>`; no process is ever started.
struct ScriptedGit {
    init_exit: i32,
    init_stderr: &'static str,
    init_panics: bool,
    name: Option<&'static str>,
    email: Option<&'static str>,
    origin: Option<&'static str>,
    calls: std::sync::Mutex<Vec<String>>,
}

impl ScriptedGit {
    fn new() -> Self {
        Self {
            init_exit: 0,
            init_stderr: "",
            init_panics: false,
            name: Some("Ada"),
            email: Some("ada@example.com"),
            origin: None,
            calls: std::sync::Mutex::new(Vec::new()),
        }
    }

    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
}

impl Git for ScriptedGit {
    fn run(&self, dir: &std::path::Path, args: &[&str]) -> Result<loom_setup_host::GitOutput, String> {
        let leaf = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        self.calls.lock().unwrap().push(format!("{leaf}: {}", args.join(" ")));
        let answer = |value: Option<&'static str>| match value {
            Some(text) => (Some(0), format!("{text}\n"), String::new()),
            None => (Some(1), String::new(), String::new()),
        };
        let (code, stdout, stderr) = match args {
            ["init"] => {
                assert!(!self.init_panics, "git init faulted");
                (Some(self.init_exit), String::new(), self.init_stderr.to_owned())
            }
            ["config", "user.name"] => answer(self.name),
            ["config", "user.email"] => answer(self.email),
            ["remote", "get-url", "origin"] => answer(self.origin),
            _ => (Some(129), String::new(), String::new()),
        };
        Ok(loom_setup_host::GitOutput { code, stdout, stderr })
    }
}

/// A spawner that answers a fixed result and remembers every ask.
struct Spawns {
    answer: std::sync::Mutex<Result<loom_contract::session::Session, String>>,
    asked: std::sync::Mutex<Vec<(String, SpawnRole)>>,
}

impl SessionSpawner for Spawns {
    fn spawn(
        &self,
        agent_id: &str,
        role: SpawnRole,
    ) -> Pin<Box<dyn Future<Output = Result<loom_contract::session::Session, String>> + Send + '_>> {
        self.asked.lock().unwrap().push((agent_id.to_owned(), role));
        let answer = self.answer.lock().unwrap().clone();
        Box::pin(async move { answer })
    }
}

struct Fixture {
    spawns: Arc<Spawns>,
    tools: SetupTools,
    store: Store,
    alpha: String,
    beta: String,
    alpha_agent: String,
    skills: SkillStore,
    scratch_root: PathBuf,
    git: Arc<ScriptedGit>,
    workspaces: PathBuf,
}

/// One bundled skill (`worker`, shipped and present in the store) in a store of its own, under the fixture's directory.
fn skill_store(dir: &std::path::Path) -> SkillStore {
    let body = "---\nname: worker\ndescription: the bundled worker skill\n---\nbundled body\n";
    for root in [dir.join("assets").join("worker"), dir.join("home").join("skills").join("worker")] {
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("SKILL.md"), body).unwrap();
    }
    SkillStore::new(dir.join("home"), dir.join("assets"))
}

async fn fixture() -> Fixture {
    fixture_with(Arc::new(FakeProbe::default()), ScriptedGit::new()).await
}

async fn fixture_with(probe: Arc<dyn PathProbe>, git: ScriptedGit) -> Fixture {
    build(probe, git, true).await
}

/// A store with nothing in it: no projects, no profiles, no agents. `alpha`, `beta` and `alpha_agent` are empty.
async fn fixture_empty() -> Fixture {
    build(Arc::new(FakeProbe::default()), ScriptedGit::new(), false).await
}

async fn build(probe: Arc<dyn PathProbe>, git: ScriptedGit, with_slice: bool) -> Fixture {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!("loom-mcp-setup-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(&dir).unwrap();
    let ids: Value = if with_slice {
        std::fs::copy(fixture_dir().join("loom.db"), dir.join("loom.db")).unwrap();
        serde_json::from_str(&std::fs::read_to_string(fixture_dir().join("ids.json")).unwrap()).unwrap()
    } else {
        json!({})
    };
    let store = Store::boot(&dir).await.unwrap();
    let skills = skill_store(&dir);
    let scratch_root = crate::scratch_root(&dir.join("home"));
    let git = Arc::new(git);
    let workspaces = dir.join("workspaces");
    let spawns = Arc::new(Spawns { answer: std::sync::Mutex::new(Err("no answer set".into())), asked: std::sync::Mutex::new(Vec::new()) });
    let tools = SetupTools {
        spawner: spawns.clone(),
        store: store.clone(),
        work_dirs: Box::new(Usage(DirUsage { bytes: 4096, truncated: false })),
        home: Arc::new(Home("/loom-home")),
        host: ProjectHost { probe, git: git.clone(), workspaces: workspaces.clone() },
        validator_env: Env { daemon_port: 4317, home: abs("/home/u"), windows: false },
        skills: skills.clone(),
        scratch_root: scratch_root.clone(),
        registry: setup_registry().unwrap(),
    };
    let id = |k: &str| ids[k].as_str().unwrap_or_default().to_owned();
    Fixture {
        spawns,
        tools,
        store,
        alpha: id("alphaProjectId"),
        beta: id("betaProjectId"),
        alpha_agent: id("alphaAgentId"),
        skills,
        scratch_root,
        git,
        workspaces,
    }
}

/// A probe that answers from a `FakeProbe` and calls a hook at chosen walks: how a test changes the world between a check and the write it
/// guards. Every trusted-toplevel walk of a path resolves to the path itself, as for a plain repository.
type WalkHook = Box<dyn Fn(usize, &str) + Send + Sync>;

struct HookProbe {
    inner: FakeProbe,
    toplevel_walks: std::sync::atomic::AtomicUsize,
    on_toplevel: WalkHook,
    on_git_repo: Box<dyn Fn(&str) + Send + Sync>,
}

impl HookProbe {
    fn new(inner: FakeProbe) -> Self {
        Self { inner, toplevel_walks: Default::default(), on_toplevel: Box::new(|_, _| {}), on_git_repo: Box::new(|_| {}) }
    }

    fn on_toplevel(mut self, hook: impl Fn(usize, &str) + Send + Sync + 'static) -> Self {
        self.on_toplevel = Box::new(hook);
        self
    }

    fn on_git_repo(mut self, hook: impl Fn(&str) + Send + Sync + 'static) -> Self {
        self.on_git_repo = Box::new(hook);
        self
    }
}

impl PathProbe for HookProbe {
    fn trusted_toplevel(&self, path: &str) -> Result<String, String> {
        (self.on_toplevel)(self.toplevel_walks.fetch_add(1, Ordering::SeqCst), path);
        Ok(path.to_owned())
    }
    fn is_dir(&self, path: &str) -> bool {
        self.inner.is_dir(path)
    }
    fn is_git_repo(&self, path: &str) -> bool {
        (self.on_git_repo)(path);
        self.inner.is_git_repo(path)
    }
    fn git_toplevel(&self, path: &str) -> Option<String> {
        self.inner.git_toplevel(path)
    }
    fn realpath(&self, path: &str) -> Option<String> {
        self.inner.realpath(path)
    }
}

/// A new empty directory of this test's own, under the OS temp directory.
fn unique_dir(tag: &str) -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!("loom-mcp-{tag}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn text(path: &std::path::Path) -> String {
    path.to_string_lossy().into_owned()
}

/// A project another project's pin must not be shared with: bound to `repo_path` and pinned to `toplevel` through a successful walk.
async fn add_pinned_project(store: &Store, id: &str, repo_path: &str, toplevel: &str) {
    let owner = Project { repo_path: repo_path.into(), ..project(id, false) };
    store.project_insert(owner, Walks::from([(repo_path.to_owned(), Ok(toplevel.to_owned()))])).await.unwrap();
}

/// A path as the host spells it: a drive-qualified one on Windows, so a test names one place on both platforms.
fn abs(p: &str) -> String {
    if cfg!(windows) {
        format!("C:{}", p.replace('/', "\\"))
    } else {
        p.to_owned()
    }
}

fn project(id: &str, reserved: bool) -> Project {
    Project {
        id: id.into(),
        name: format!("project {id}"),
        repo_path: String::new(),
        vault_path: String::new(),
        config: json!({}),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        archived_at: None,
        reserved,
        reference_repos: vec![],
        no_gate_by_design: false,
        deny_globs: vec![],
        repos: vec![],
        vault_only: false,
    }
}

fn profile(id: &str, role: Option<&str>) -> Profile {
    Profile {
        id: id.into(),
        name: format!("rig {id}"),
        role: role.map(SessionRole::from),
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

fn agent(id: &str, project_id: &str, profile_id: Option<&str>) -> Agent {
    Agent {
        id: id.into(),
        project_id: project_id.into(),
        name: format!("agent {id}"),
        startup_prompt: "brief".into(),
        position: 0,
        profile_id: profile_id.map(str::to_owned),
        endpoint: false,
        io_schema: Value::Null,
        connections: vec![],
        capabilities: vec![],
    }
}

impl Fixture {
    async fn add_project(&self, p: Project) {
        self.store.project_insert(p, Walks::new()).await.unwrap();
    }

    /// Makes every later `event` (`INSERT` or `UPDATE`) on `table` fail with a SQLite message no answer may repeat.
    async fn fail_writes(&self, event: &str, table: &str) {
        let sql = format!("CREATE TRIGGER fault BEFORE {event} ON {table} BEGIN SELECT RAISE(ABORT, 'sqlite-secret-text'); END");
        self.store
            .call(move |conn| {
                conn.execute_batch(&sql)?;
                Ok(())
            })
            .await
            .unwrap();
    }

    async fn add_profile(&self, id: &str, role: Option<&str>) {
        self.store.profile_insert(profile(id, role)).await.unwrap();
    }

    async fn add_agent(&self, id: &str, project_id: &str, profile_id: Option<&str>) {
        self.store.agent_insert(agent(id, project_id, profile_id)).await.unwrap();
    }

    async fn call(&self, name: &str, args: Value) -> Result<ToolOutput, McpError> {
        let who = McpCaller::checked("s", &self.alpha, Some(SessionRole::Setup));
        let raw = match args {
            Value::Object(m) => Some(m),
            _ => None,
        };
        self.tools.call(&who, name, raw).await
    }

    /// The answer of a tool that returns JSON data.
    async fn data(&self, name: &str, args: Value) -> Value {
        match self.call(name, args).await {
            Ok(ToolOutput::Text(t)) => serde_json::from_str(&t).unwrap(),
            other => panic!("{name} did not answer data: {other:?}"),
        }
    }

    async fn error_text(&self, name: &str, args: Value) -> String {
        self.data(name, args).await["error"].as_str().unwrap_or_default().to_owned()
    }

    async fn is_unsupported(&self, name: &str, args: Value) -> bool {
        matches!(self.call(name, args).await, Ok(ToolOutput::Error(t)) if t.starts_with("not supported by this build yet: "))
    }
}

fn setup_tool_names() -> Vec<String> {
    let tsv = std::fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../judge/traceability/tools.tsv")).unwrap();
    tsv.lines()
        .filter_map(|l| l.split('\t').collect::<Vec<_>>().get(..2).filter(|c| c[0] == "loom-setup").map(|c| c[1].to_owned()))
        .collect()
}

#[test]
fn the_setup_tools_list_is_exactly_the_reference_inventory_in_registration_order() {
    let registry = setup_registry().unwrap();
    let listed: Vec<String> =
        registry.list(Some(&SessionRole::Setup), &RegistryCtx::default()).iter().map(|t| t.name.to_string()).collect();
    let inventory = setup_tool_names();
    assert_eq!(inventory.len(), 22, "the inventory holds the reference's 22 setup tools");
    assert_eq!(listed, inventory);
}

#[test]
fn every_setup_input_schema_keeps_the_reference_key_sequence() {
    let tools = setup_registry().unwrap().list(Some(&SessionRole::Setup), &RegistryCtx::default());
    for t in &tools {
        assert_eq!(t.input_schema.keys().next().map(String::as_str), Some("$schema"), "{}", t.name);
    }
    let create = tools.iter().find(|t| t.name == "project_create").unwrap();
    let keys: Vec<&str> = create.input_schema.keys().map(String::as_str).collect();
    assert_eq!(keys, ["$schema", "type", "properties", "required", "additionalProperties"]);
}

#[tokio::test]
async fn only_a_setup_session_mounts_the_setup_surface() {
    let t = fixture().await.tools;
    for role in [
        SessionRole::Manager,
        SessionRole::Worker,
        SessionRole::Platform,
        SessionRole::Auditor,
        SessionRole::WorkspaceAuditor,
        SessionRole::Assistant,
        SessionRole::Run,
    ] {
        let who = McpCaller::checked("s", "p", Some(role.clone()));
        assert!(!t.mounts(&who), "{role:?}");
        assert!(t.registry().list(Some(&role), &RegistryCtx::default()).is_empty(), "{role:?}");
    }
    assert!(!t.mounts(&McpCaller::checked("s", "p", None)), "a plain session");
    assert!(!t.mounts(&McpCaller::checked("s", "p", Some(SessionRole::Other("operator".into())))));
    assert!(t.mounts(&McpCaller::checked("s", "p", Some(SessionRole::Setup))));
}

#[tokio::test]
async fn every_registered_setup_tool_has_a_dispatch_arm_and_an_unknown_one_is_refused() {
    let f = fixture().await;
    for name in setup_tool_names() {
        if let Err(e) = f.call(&name, json!({})).await {
            assert_ne!(e.message, format!("tool '{name}' not found"), "{name} has no dispatch arm");
        }
    }
    let unknown = f.call("session_stop", json!({})).await.unwrap_err();
    assert_eq!(unknown.message, "tool 'session_stop' not found");
}

#[tokio::test]
async fn an_unknown_argument_is_rejected_by_every_tool_that_takes_arguments() {
    let f = fixture().await;
    for name in setup_tool_names() {
        assert!(f.call(&name, json!({"notAParam": 1})).await.is_err(), "{name} accepted an unknown key");
    }
}

#[tokio::test]
async fn end_me_takes_no_target_and_ends_nothing_yet() {
    let f = fixture().await;
    assert!(f.call("end_me", json!({"sessionId": "someone-else"})).await.is_err());
    assert!(f.call("end_me", json!({"targetSessionId": "someone-else"})).await.is_err());
    assert!(f.is_unsupported("end_me", json!({})).await);
}

#[tokio::test]
async fn list_all_projects_lists_the_live_projects_with_their_session_env_masked() {
    let f = fixture().await;
    let mut p = project("masked-project", false);
    p.config = json!({"sessionEnv": {"API_KEY": "hunter2-secret"}});
    f.add_project(p).await;
    let rows = f.data("list_all_projects", json!({})).await;
    let rows = rows.as_array().unwrap();
    let masked = rows.iter().find(|r| r["id"] == "masked-project").unwrap();
    let text = masked.to_string();
    assert!(!text.contains("hunter2-secret"), "{text}");
    assert_eq!(
        masked["config"]["sessionEnv"]["API_KEY"].as_str().map(|s| s.chars().count()),
        Some("hunter2-secret".chars().count()),
        "a same-length filler stays"
    );
    assert!(rows.iter().any(|r| r["id"] == f.alpha.as_str()) && rows.iter().any(|r| r["id"] == f.beta.as_str()));
    assert_eq!(masked.as_object().unwrap().keys().next().map(String::as_str), Some("id"));
}

#[tokio::test]
async fn an_archived_project_is_not_listed_but_an_exact_id_still_reads_it() {
    let f = fixture().await;
    f.store.project_archive(f.beta.clone()).await.unwrap();
    let rows = f.data("list_all_projects", json!({})).await;
    assert!(rows.as_array().unwrap().iter().all(|r| r["id"] != f.beta.as_str()));
    assert_eq!(f.data("project_get", json!({"projectId": f.beta})).await["id"], f.beta.as_str());
    assert_eq!(
        f.error_text("project_get", json!({"projectId": &f.beta[..8]})).await,
        "project not found",
        "a prefix looks only among the live projects"
    );
}

#[tokio::test]
async fn the_single_record_reads_resolve_a_prefix_and_name_an_ambiguous_one() {
    let f = fixture().await;
    f.add_project(project("aaaaaaaa-0001", false)).await;
    f.add_project(project("aaaaaaaa-0002", false)).await;
    assert_eq!(f.data("project_get", json!({"projectId": &f.alpha[..8]})).await["id"], f.alpha.as_str());
    assert_eq!(
        f.error_text("project_get", json!({"projectId": "aaaaaaaa"})).await,
        "ambiguous project id-prefix 'aaaaaaaa' — it matches aaaaaaaa-0001, aaaaaaaa-0002; pass more characters or the full id"
    );
    assert_eq!(f.error_text("project_get", json!({"projectId": "nope"})).await, "project not found");
    assert_eq!(f.data("agent_get", json!({"agentId": &f.alpha_agent[..8]})).await["id"], f.alpha_agent.as_str());
    assert_eq!(f.error_text("agent_get", json!({"agentId": "nope"})).await, "agent not found");
    f.add_profile("pppppppp-0001", None).await;
    let got = f.data("profile_get", json!({"profileId": "pppppppp"})).await;
    assert_eq!((got["id"].as_str(), got["harness"].clone()), (Some("pppppppp-0001"), Value::Null), "an unset harness reads null");
    assert_eq!(f.error_text("profile_get", json!({"profileId": "nope"})).await, "profile not found");
}

#[tokio::test]
async fn project_archive_archives_a_project_and_reports_its_kept_work_directory() {
    let f = fixture().await;
    let out = f.data("project_archive", json!({"projectId": f.beta})).await;
    assert_eq!(out, json!({"archived": true, "projectId": f.beta, "workDir": {"bytes": 4096, "truncated": false}}));
    assert!(f.store.project_get(f.beta.clone()).await.unwrap().is_some_and(|p| p.archived_at.is_some()));
    assert_eq!(f.error_text("project_archive", json!({"projectId": "unknown-project"})).await, "project not found");
    assert_eq!(
        f.error_text("project_archive", json!({"projectId": &f.alpha[..8]})).await,
        "project not found",
        "archive takes an exact id only"
    );
}

#[tokio::test]
async fn project_archive_refuses_a_reserved_project_and_leaves_it_live() {
    let f = fixture().await;
    f.add_project(project("reserved-home", true)).await;
    let refused = f.error_text("project_archive", json!({"projectId": "reserved-home"})).await;
    assert!(refused.starts_with("the setup surface cannot touch a reserved/system project (the workspace home"), "{refused}");
    assert!(f.store.project_get("reserved-home".into()).await.unwrap().is_some_and(|p| p.archived_at.is_none()));
}

#[tokio::test]
async fn every_project_writer_refuses_a_reserved_project_and_an_unknown_one_before_anything_else() {
    let f = fixture().await;
    f.add_project(project("reserved-home", true)).await;
    let calls = [
        ("project_configure", json!({"projectId": "reserved-home", "config": {}})),
        ("project_update", json!({"projectId": "reserved-home", "name": "x"})),
        ("agent_create", json!({"projectId": "reserved-home", "name": "Companion"})),
        ("template_apply", json!({"projectId": "reserved-home", "templateName": "t"})),
    ];
    for (name, args) in calls {
        let refused = f.error_text(name, args).await;
        assert!(refused.starts_with("the setup surface cannot touch a reserved/system project"), "{name}: {refused}");
    }
    let unknown = [
        ("project_configure", json!({"projectId": "ghost", "config": {}})),
        ("project_update", json!({"projectId": "ghost"})),
        ("agent_create", json!({"projectId": "ghost", "name": "x"})),
        ("template_apply", json!({"projectId": "ghost", "templateName": "t"})),
    ];
    for (name, args) in unknown {
        assert_eq!(f.error_text(name, args).await, "project not found", "{name}");
    }
}

#[tokio::test]
async fn profile_create_refuses_every_role_but_manager_worker_and_none_and_creates_nothing() {
    let f = fixture().await;
    let before = f.store.profiles_list().await.unwrap().len();
    for role in ["platform", "assistant", "setup"] {
        let refused = f.error_text("profile_create", json!({"profile": {"name": "Elevated", "role": role, "restrictedTools": true}})).await;
        assert!(
            refused.starts_with(&format!(
                "the setup surface cannot create or edit a profile with role \"{role}\" — only manager, worker, or no role are allowed ("
            )),
            "{role}: {refused}"
        );
    }
    for role in ["auditor", "workspace-auditor"] {
        let refused = f.error_text("profile_create", json!({"profile": {"name": "Elevated", "role": role}})).await;
        assert!(refused.starts_with(&format!("invalid profile: role \"{role}\" may not be set here")), "{role}: {refused}");
    }
    assert_eq!(f.store.profiles_list().await.unwrap().len(), before);
    for profile in [
        json!({"name": "M", "role": "manager"}),
        json!({"name": "W", "role": "worker"}),
        json!({"name": "None"}),
        json!({"name": "Null", "role": null}),
    ] {
        let created = f.data("profile_create", json!({"profile": profile.clone()})).await;
        assert_eq!(created["name"], profile["name"], "{profile}");
        assert!(created["id"].as_str().is_some_and(|id| !id.is_empty()), "{created}");
    }
    assert_eq!(f.store.profiles_list().await.unwrap().len(), before + 4);
}

#[tokio::test]
async fn profile_update_refuses_a_locked_profile_and_an_unknown_one() {
    let f = fixture().await;
    for role in ["platform", "setup", "assistant", "auditor", "workspace-auditor"] {
        let id = format!("locked-{role}");
        f.add_profile(&id, Some(role)).await;
        let refused = f.error_text("profile_update", json!({"profileId": id, "patch": {"role": null}})).await;
        assert!(refused.starts_with(&format!("the setup surface cannot edit a profile — its role is \"{role}\"")), "{role}: {refused}");
    }
    f.add_profile("rig-manager", Some("manager")).await;
    f.add_profile("rig-plain", None).await;
    assert_eq!(f.data("profile_update", json!({"profileId": "rig-manager", "patch": {}})).await["role"], "manager");
    assert_eq!(f.data("profile_update", json!({"profileId": "rig-plain", "patch": {"name": "Renamed"}})).await["name"], "Renamed");
    assert_eq!(f.error_text("profile_update", json!({"profileId": "ghost", "patch": {}})).await, "profile not found");
}

#[tokio::test]
async fn an_agent_write_refuses_a_standing_agent_a_reserved_home_and_unknown_ids() {
    let f = fixture().await;
    f.add_project(project("reserved-home", true)).await;
    f.add_profile("rig-assistant", Some("assistant")).await;
    f.add_profile("rig-manager", Some("manager")).await;
    f.add_agent("companion-agent", &f.alpha, Some("rig-assistant")).await;
    f.add_agent("home-agent", "reserved-home", None).await;
    f.add_agent("ordinary-agent", &f.alpha, Some("rig-manager")).await;
    for call in ["agent_update", "profile_assign"] {
        for agent in ["companion-agent", "home-agent"] {
            let args = if call == "agent_update" {
                json!({"agentId": agent, "name": "Renamed"})
            } else {
                json!({"agentId": agent, "profileId": "rig-manager"})
            };
            let refused = f.error_text(call, args).await;
            assert!(refused.starts_with("the setup surface cannot "), "{call} {agent}: {refused}");
        }
    }
    assert_eq!(f.data("agent_update", json!({"agentId": "ordinary-agent", "name": "Renamed"})).await["name"], "Renamed");
    assert_eq!(f.data("agent_update", json!({"agentId": "ordinary-agent", "profileId": null})).await["profileId"], Value::Null);
    assert_eq!(
        f.data("profile_assign", json!({"agentId": "ordinary-agent", "profileId": "rig-manager"})).await["profileId"],
        "rig-manager"
    );
    assert_eq!(f.error_text("profile_assign", json!({"agentId": "ordinary-agent", "profileId": "ghost"})).await, "profile not found");
    assert_eq!(f.error_text("agent_update", json!({"agentId": "ghost"})).await, "agent not found");
    assert_eq!(
        f.store.agent_get("companion-agent".into()).await.unwrap().and_then(|a| a.profile_id).as_deref(),
        Some("rig-assistant"),
        "nothing was rebound"
    );
}

#[tokio::test]
async fn session_spawn_refuses_every_role_but_manager_and_plain() {
    let f = fixture().await;
    for role in ["platform", "auditor", "worker", "setup", "assistant", "workspace-auditor", "run", ""] {
        let refused = f.error_text("session_spawn", json!({"projectId": f.alpha, "agentId": f.alpha_agent, "role": role})).await;
        assert!(
            refused.starts_with(&format!("session_spawn refuses role \"{role}\" — only \"manager\" or \"plain\" may be spawned here. ")),
            "{role}: {refused}"
        );
    }
    assert!(f.spawns.asked.lock().unwrap().is_empty(), "a refused role never reaches the spawner");
}

impl Fixture {
    async fn spawn_answers_with_a_session(&self) -> loom_contract::session::Session {
        let session = self.store.list_sessions().await.unwrap().remove(0).session;
        *self.spawns.answer.lock().unwrap() = Ok(session.clone());
        session
    }

    fn asked(&self) -> Vec<(String, SpawnRole)> {
        self.spawns.asked.lock().unwrap().clone()
    }
}

#[tokio::test]
async fn session_spawn_asks_the_spawner_for_the_resolved_agent_and_answers_the_session_row() {
    let f = fixture().await;
    let session = f.spawn_answers_with_a_session().await;
    let manager = f.data("session_spawn", json!({"projectId": f.alpha, "agentId": f.alpha_agent, "role": "manager"})).await;
    assert_eq!(manager["id"], session.id);
    assert_eq!(manager["agentId"], session.agent_id);
    f.data("session_spawn", json!({"projectId": f.alpha, "agentId": f.alpha_agent, "role": "plain"})).await;
    assert_eq!(f.asked(), [(f.alpha_agent.clone(), SpawnRole::Manager), (f.alpha_agent.clone(), SpawnRole::Plain)]);
}

const REFERENCE_SPAWNED_SESSION_KEYS: [&str; 20] = [
    "id",
    "projectId",
    "agentId",
    "engineSessionId",
    "title",
    "cwd",
    "processState",
    "resumability",
    "busy",
    "createdAt",
    "lastActivity",
    "lastError",
    "browserTesting",
    "documentConversion",
    "capabilities",
    "restrictedTools",
    "noCommit",
    "skills",
    "connections",
    "vaultWrite",
];

fn sorted_keys(value: &Value) -> Vec<String> {
    let mut keys: Vec<String> = value.as_object().expect("an object").keys().cloned().collect();
    keys.sort();
    keys
}

fn sorted(common: &[&str], extra: &[&str]) -> Vec<String> {
    let mut keys: Vec<String> = common.iter().chain(extra).map(|k| (*k).to_owned()).collect();
    keys.sort();
    keys
}

/// The reference answers `ok(Session)` — the object `startNew` / `startManager` return (`sessions/service.ts`, the `const session: Session = {…}` literals at
/// 4545-4570 and 4705-4729, returned as `{ ...session, processState: "live" }` at 4680 and 4798) — never the ~45-column row.
#[tokio::test]
async fn session_spawn_answers_the_reference_session_key_set_not_the_full_row() {
    let f = fixture().await;
    let mut session = f.spawn_answers_with_a_session().await;

    session.role = Some("manager".into());
    session.harness = Some("codex".into());
    session.forced_plain = None;
    session.scheduled_spawn = false;
    session.task_id = Some("a-task".into());
    session.worktree_path = Some("/never/disclosed".into());
    session.parent_session_id = Some("a-parent".into());
    *f.spawns.answer.lock().unwrap() = Ok(session.clone());
    let manager = f.data("session_spawn", json!({"projectId": f.alpha, "agentId": f.alpha_agent, "role": "manager"})).await;
    assert_eq!(sorted_keys(&manager), sorted(&REFERENCE_SPAWNED_SESSION_KEYS, &["role", "harness", "scheduledSpawn"]), "{manager}");

    session.role = None;
    session.harness = None;
    session.forced_plain = Some(true);
    *f.spawns.answer.lock().unwrap() = Ok(session);
    let plain = f.data("session_spawn", json!({"projectId": f.alpha, "agentId": f.alpha_agent, "role": "plain"})).await;
    assert_eq!(sorted_keys(&plain), sorted(&REFERENCE_SPAWNED_SESSION_KEYS, &["forcedPlain"]), "{plain}");
}

#[tokio::test]
async fn session_spawn_resolves_a_project_and_an_agent_given_as_id_prefixes() {
    let f = fixture().await;
    f.spawn_answers_with_a_session().await;
    f.add_agent("prefixed-agent-one", &f.alpha, None).await;
    f.data("session_spawn", json!({"projectId": &f.alpha[..8], "agentId": "prefixed", "role": "plain"})).await;
    assert_eq!(f.asked(), [("prefixed-agent-one".to_owned(), SpawnRole::Plain)], "the spawner is given the FULL id");
    f.add_agent("dupe-agent-a", &f.alpha, None).await;
    f.add_agent("dupe-agent-b", &f.alpha, None).await;
    let ambiguous = f.error_text("session_spawn", json!({"projectId": f.alpha, "agentId": "dupe-age", "role": "plain"})).await;
    assert!(ambiguous.starts_with("ambiguous agent id-prefix 'dupe-age'"), "{ambiguous}");
    assert!(ambiguous.contains("dupe-agent-a") && ambiguous.contains("dupe-agent-b"), "{ambiguous}");
    assert_eq!(
        f.error_text("session_spawn", json!({"projectId": "ghost", "agentId": f.alpha_agent, "role": "plain"})).await,
        "project not found"
    );
    assert_eq!(f.error_text("session_spawn", json!({"projectId": f.alpha, "agentId": "ghost", "role": "plain"})).await, "agent not found");
    assert_eq!(f.asked().len(), 1, "no refusal reached the spawner");
}

/// The exact-id path finds an agent of any project, so the project check is its own refusal (decision e6a756ea).
#[tokio::test]
async fn session_spawn_refuses_an_agent_of_another_project_and_never_asks_the_spawner() {
    let f = fixture().await;
    f.spawn_answers_with_a_session().await;
    f.add_agent("beta-only-agent", &f.beta, None).await;
    assert_eq!(
        f.error_text("session_spawn", json!({"projectId": f.alpha, "agentId": "beta-only-agent", "role": "manager"})).await,
        "agent does not belong to the given project"
    );
    assert!(f.asked().is_empty());
    assert_eq!(
        f.error_text("session_spawn", json!({"projectId": f.alpha, "agentId": "beta-only", "role": "manager"})).await,
        "agent not found"
    );
}

#[tokio::test]
async fn session_spawn_answers_a_spawner_failure_as_an_error_result() {
    let f = fixture().await;
    *f.spawns.answer.lock().unwrap() =
        Err("a live or starting manager session already exists for this agent (s9) — stop it, or recycle it, before starting another"
            .into());
    let refused = f.error_text("session_spawn", json!({"projectId": f.alpha, "agentId": f.alpha_agent, "role": "manager"})).await;
    assert!(refused.starts_with("a live or starting manager session already exists"), "{refused}");
    assert_eq!(f.asked().len(), 1);
}

#[tokio::test]
async fn list_all_agents_answers_a_summary_by_default_and_the_whole_row_when_asked() {
    let f = fixture().await;
    f.add_agent("second-agent", &f.alpha, None).await;
    let summary = f.data("list_all_agents", json!({"projectId": f.alpha})).await;
    let first = &summary.as_array().unwrap()[0];
    assert_eq!(first.as_object().unwrap().keys().collect::<Vec<_>>(), ["id", "projectId", "name", "position", "profileId", "endpoint"]);
    let full = f.data("list_all_agents", json!({"full": true})).await;
    assert!(full.as_array().unwrap().iter().all(|a| a.get("startupPrompt").is_some() && a.get("ioSchema").is_some()));
    let paged = f.data("list_all_agents", json!({"projectId": f.alpha, "limit": 1})).await;
    assert_eq!((paged["total"].as_u64(), paged["returned"].as_u64(), paged["nextOffset"].as_u64()), (Some(2), Some(1), Some(1)));
    let last = f.data("list_all_agents", json!({"projectId": f.alpha, "offset": 1})).await;
    assert_eq!(last["nextOffset"], Value::Null);
    assert!(f.call("list_all_agents", json!({"limit": 0})).await.is_err(), "a limit is positive");
    assert_eq!(f.error_text("list_all_agents", json!({"projectId": "ghost"})).await, "project not found");
}

async fn add_codex_pinned_session(f: &Fixture) -> String {
    let mut pinned = f.store.list_sessions().await.unwrap().remove(0).session;
    pinned.id = "codex-pinned-session".into();
    pinned.codex_provider = Some(CodexProvider {
        id: "provider-1".into(),
        base_url: Some("https://example.invalid".into()),
        connection_id: Some("conn-1".into()),
    });
    pinned.process_state = "exited".into();
    f.store.session_insert(pinned).await.unwrap();
    "codex-pinned-session".into()
}

#[tokio::test]
async fn a_session_row_never_carries_the_codex_provider_in_a_summary_or_in_full() {
    let f = fixture().await;
    let id = add_codex_pinned_session(&f).await;
    let stored = f.store.list_sessions().await.unwrap();
    let pinned = stored.iter().find(|s| s.session.id == id).unwrap();
    assert!(
        serde_json::to_value(pinned).unwrap().get("codexProvider").is_some(),
        "control: the stored row does carry it, so its absence below is the projection's doing"
    );
    for full in [false, true] {
        let rows = f.data("list_all_sessions", json!({"state": "all", "full": full})).await;
        let row = rows.as_array().unwrap().iter().find(|r| r["id"] == id.as_str()).unwrap();
        assert!(row.get("codexProvider").is_none(), "full={full}: {row}");
        assert!(!row.to_string().contains("provider-1") && !row.to_string().contains("conn-1"), "full={full}: {row}");
    }
}

#[tokio::test]
async fn a_full_session_row_holds_only_the_named_fields_and_never_the_internal_plumbing() {
    let f = fixture().await;
    add_codex_pinned_session(&f).await;
    let rows = f.data("list_all_sessions", json!({"state": "all", "full": true})).await;
    let row = rows.as_array().unwrap()[0].as_object().unwrap();
    for internal in ["codexProvider", "cutBaseSha", "reviewOfTaskId", "reachedReadyAt", "forcedPlain", "modalHold", "drainBlock"] {
        assert!(!row.contains_key(internal), "{internal}");
    }
    assert_eq!(row.keys().next().map(String::as_str), Some("id"));
    assert_eq!(row.keys().next_back().map(String::as_str), Some("agentName"));
    assert!(row.contains_key("harness"), "an unset harness reads null in full, never absent");
}

#[tokio::test]
async fn list_all_sessions_filters_by_process_state_and_project() {
    let f = fixture().await;
    let exited = add_codex_pinned_session(&f).await;
    let ids = |v: &Value| v.as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    let live = ids(&f.data("list_all_sessions", json!({})).await);
    let ended = ids(&f.data("list_all_sessions", json!({"state": "exited"})).await);
    let all = ids(&f.data("list_all_sessions", json!({"state": "all"})).await);
    assert!(!live.contains(&exited) && ended.contains(&exited) && all.contains(&exited));
    assert!(ended.iter().all(|id| !live.contains(id)));
    assert_eq!(all.len(), live.len() + ended.len());
    let home = f.store.list_sessions().await.unwrap().into_iter().find(|s| s.session.id == exited).unwrap().session.project_id;
    let elsewhere = if home == f.alpha { &f.beta } else { &f.alpha };
    assert!(ids(&f.data("list_all_sessions", json!({"state": "all", "projectId": home})).await).contains(&exited));
    assert!(
        !ids(&f.data("list_all_sessions", json!({"state": "all", "projectId": elsewhere})).await).contains(&exited),
        "a project filter keeps only its own sessions"
    );
    let summary = f.data("list_all_sessions", json!({"state": "all"})).await;
    assert_eq!(summary.as_array().unwrap()[0].as_object().unwrap().keys().count(), 15);
}

const RESERVED_REFUSAL: &str = "the setup surface cannot touch a reserved/system project";

#[tokio::test]
async fn the_reads_include_reserved_homes_and_their_agents_unlike_the_picker() {
    let f = fixture().await;
    f.add_project(project("reservedhome-0001", true)).await;
    f.add_agent("homeagent-0001", "reservedhome-0001", None).await;
    let projects = f.data("list_all_projects", json!({})).await;
    assert!(projects.as_array().unwrap().iter().any(|r| r["id"] == "reservedhome-0001"), "a reserved home is listed");
    let agents = f.data("list_all_agents", json!({"full": true})).await;
    assert!(agents.as_array().unwrap().iter().any(|r| r["id"] == "homeagent-0001"), "an unfiltered agent list holds its agents");
    let scoped = f.data("list_all_agents", json!({"projectId": "reservedho", "full": true})).await;
    assert_eq!(scoped.as_array().map(Vec::len), Some(1), "a reserved project resolves by prefix as a filter");
    let sessions = f.data("list_all_sessions", json!({"projectId": "reservedho", "state": "all"})).await;
    assert_eq!(sessions.as_array().map(Vec::len), Some(0), "and so does it for sessions, rather than 'project not found'");
}

#[tokio::test]
async fn a_reserved_project_and_its_agent_resolve_by_prefix_and_then_get_the_reserved_refusal() {
    let f = fixture().await;
    f.add_project(project("reservedhome-0001", true)).await;
    f.add_profile("rig-manager", Some("manager")).await;
    f.add_agent("homeagent-0001", "reservedhome-0001", None).await;
    assert_eq!(f.data("project_get", json!({"projectId": "reservedho"})).await["id"], "reservedhome-0001");
    assert_eq!(f.data("agent_get", json!({"agentId": "homeagent"})).await["id"], "homeagent-0001");
    for (name, args) in [
        ("project_configure", json!({"projectId": "reservedho", "config": {}})),
        ("project_update", json!({"projectId": "reservedho", "name": "x"})),
        ("agent_update", json!({"agentId": "homeagent", "name": "x"})),
        ("profile_assign", json!({"agentId": "homeagent", "profileId": "rig-manager"})),
    ] {
        let refused = f.error_text(name, args).await;
        assert!(refused.starts_with(RESERVED_REFUSAL), "{name}: {refused}");
    }
}

async fn add_profile_with(f: &Fixture, id: &str, edit: impl FnOnce(&mut Profile)) {
    let mut p = profile(id, None);
    edit(&mut p);
    f.store.profile_insert(p).await.unwrap();
}

#[tokio::test]
async fn a_profile_carrying_a_locked_role_or_a_human_only_field_is_never_assignable() {
    let f = fixture().await;
    f.add_profile("rig-assistant", Some("assistant")).await;
    add_profile_with(&f, "rig-vault", |p| p.vault_write = true).await;
    add_profile_with(&f, "rig-docs", |p| p.document_conversion = true).await;
    add_profile_with(&f, "rig-codex", |p| p.harness = Some(Harness::Codex)).await;
    add_profile_with(&f, "rig-provider", |p| {
        p.codex_provider = Some(CodexProvider { id: "provider-1".into(), base_url: None, connection_id: None })
    })
    .await;
    add_profile_with(&f, "rig-delta", |p| p.allow_delta = vec!["Bash".into()]).await;
    add_profile_with(&f, "rig-claude", |p| p.harness = Some(Harness::Claude)).await;
    f.add_profile("rig-manager", Some("manager")).await;
    f.add_agent("ordinary-agent", &f.alpha, Some("rig-manager")).await;
    let expected = [
        ("rig-assistant", "cannot assign profile: role \"assistant\" is elevated/locked — it may not be bound via this tool (human-only, via the Profiles UI / REST)"),
        ("rig-vault", "cannot assign profile: it carries vaultWrite (write access into a human-reviewed vault corpus) — human-only, via the Profiles UI / REST"),
        ("rig-docs", "cannot assign profile: it carries documentConversion (launches a host markitdown subprocess) — human-only, via the Profiles UI / REST"),
        ("rig-codex", "cannot assign profile: it carries harness \"codex\" (selects a different vendor CLI binary — the same trust class as gateCommand) — human-only, via the Profiles UI / REST"),
        ("rig-provider", "cannot assign profile: it carries a codexProvider (a model endpoint billed to a stored connection's key) — human-only, via the Profiles UI / REST"),
        ("rig-delta", "cannot assign profile: it carries a non-empty allowDelta (widens the rig's spawn permission allowlist — the same trust class as gateCommand) — human-only, via the Profiles UI / REST"),
    ];
    for (profile_id, text) in expected {
        let assign = f.error_text("profile_assign", json!({"agentId": "ordinary-agent", "profileId": profile_id})).await;
        let create = f.error_text("agent_create", json!({"projectId": f.alpha, "name": "N", "profileId": profile_id})).await;
        assert_eq!((assign.as_str(), create.as_str()), (text, text), "{profile_id}");
    }
    for ok in ["rig-claude", "rig-manager"] {
        assert_eq!(f.data("profile_assign", json!({"agentId": "ordinary-agent", "profileId": ok})).await["profileId"], ok);
        assert_eq!(
            f.data("agent_create", json!({"projectId": f.alpha, "name": format!("N-{ok}"), "profileId": ok})).await["profileId"],
            ok
        );
    }
    assert_eq!(f.error_text("agent_create", json!({"projectId": f.alpha, "name": "N", "profileId": "ghost"})).await, "profile not found");
    f.add_project(project("reserved-home", true)).await;
    let reserved = f.error_text("agent_create", json!({"projectId": "reserved-home", "name": "N", "profileId": "rig-assistant"})).await;
    assert!(reserved.starts_with(RESERVED_REFUSAL), "the reserved refusal comes before the profile checks: {reserved}");
}

#[tokio::test]
async fn profile_get_projects_the_codex_provider_deliberately() {
    let f = fixture().await;
    add_profile_with(&f, "rig-provider", |p| {
        p.harness = Some(Harness::Codex);
        p.codex_provider = Some(CodexProvider {
            id: "provider-1".into(),
            base_url: Some("https://example.invalid".into()),
            connection_id: Some("conn-1".into()),
        });
    })
    .await;
    let got = f.data("profile_get", json!({"profileId": "rig-provider"})).await;
    assert_eq!(got["codexProvider"]["id"], "provider-1");
    assert_eq!(got["codexProvider"]["connectionId"], "conn-1");
}
