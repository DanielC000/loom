//! The `loom-setup` surface: the ungated onboarding assistant's curated, fail-closed tool set. Registered here are exactly the tools the reference registers;
//! only a session whose role is `setup` mounts it. The reads, `project_archive`, the project and template tools and the profile, agent and skill writers
//! are served, and so is `session_spawn` (over the [`SessionSpawner`] the daemon supplies). `end_me` has nothing to refuse and fails closed with
//! "not supported by this build yet" (cutover note 76b538da names the card that owns it).

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;

use loom_contract::agent::{Agent, Profile};
use loom_contract::config::schema::Env;
use loom_contract::enums::SessionRole;
use loom_contract::project::Project;
use loom_contract::session::Session;
use loom_setup_host::project_validate::PathProbe;
use loom_setup_host::Git;
use loom_skills::SkillStore;
use loom_store::Store;
use rmcp::transport::streamable_http_server::session::never::NeverSessionManager;
use rmcp::transport::streamable_http_server::StreamableHttpService;
use rmcp::ErrorData as McpError;
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::auth::McpCaller;
use crate::handler::{args, not_null, service_of, store_error, Served, Surface};
use crate::output::{data, refusal, units, unsupported, ToolOutput, INLINE_BUDGET_UNITS};
use crate::registry::{Group, Registry, RoleSet};
use crate::setup::setup_may_touch_project_error;
use crate::views::{
    agent_fields, agent_summary, list_answer, page, profile_fields, project_fields, resolve_id_prefix, session_full, session_summary,
};

const SETUP_TOOL_DEFS: &str = include_str!("../assets/tools-setup.json");
const DEFAULT_SESSION_SUMMARY_CAP: u64 = 50;
const DEFAULT_AGENT_SUMMARY_CAP: u64 = 100;

/// How much a project's kept work directory holds, measured by whoever owns the directory layout.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DirUsage {
    pub bytes: u64,
    pub truncated: bool,
}

pub trait WorkDirUsage: Send + Sync + 'static {
    fn usage(&self, project_id: &str) -> Pin<Box<dyn Future<Output = DirUsage> + Send + '_>>;
}

/// Whether a project's repository path is the workspace home or an ancestor of it, a place no manager session can start (`isLoomHomeOrAncestor`).
/// Only the daemon knows where its home is, so the surface asks.
pub trait HomeGuard: Send + Sync + 'static {
    fn is_loom_home_or_ancestor(&self, repo_path: &str) -> bool;
}

/// The only two roles `session_spawn` may mint (`spawnable_role_error` refuses every other before a spawner is asked).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpawnRole {
    Manager,
    Plain,
}

/// Starts a fresh session of an agent on behalf of an AGENT caller (`spawnSessionAsPlatform`'s `startManager` / forced-plain `startNew`).
/// An implementation must start it as an agent-driven spawn, never with the human-REST authority: the role-grant carryover check has to run
/// (decision acd3c688). The error is the text the reference's throw carries.
pub trait SessionSpawner: Send + Sync + 'static {
    fn spawn(&self, agent_id: &str, role: SpawnRole) -> Pin<Box<dyn Future<Output = Result<Session, String>> + Send + '_>>;
}

/// What the project tools need from the host: the walks the validators ask, the git runner behind `git init` and the identity read, and the
/// workspace base `project_init` creates directories under.
pub struct ProjectHost {
    pub probe: Arc<dyn PathProbe>,
    pub git: Arc<dyn Git>,
    pub workspaces: PathBuf,
}

pub struct SetupTools {
    store: Store,
    work_dirs: Box<dyn WorkDirUsage>,
    home: Arc<dyn HomeGuard>,
    host: ProjectHost,
    validator_env: Env,
    skills: SkillStore,
    scratch_root: PathBuf,
    spawner: Arc<dyn SessionSpawner>,
    registry: Registry,
}

fn setup_registry() -> Result<Registry, String> {
    Registry::new(vec![Group::recorded(RoleSet::only([SessionRole::Setup]), SETUP_TOOL_DEFS)?])
}

/// The service the gateway mounts at `/mcp-setup/:sessionId` (`loom-gateway`, `setup_mount`), behind its role gate. A session that is not a setup session gets nothing from it.
///
/// `skills` must be a clone of the daemon's ONE skill store (`SkillsContext::store`, loom-gateway): clones share one store lock, which is what makes
/// each skill tool call one whole store call. `scratch_root` is the parent of every per-session scratch directory: pass `scratch_root(<LOOM_HOME>)`
/// (`<LOOM_HOME>/tmp/scratch`, TS `SCRATCH_ROOT_DIR`); `skill_list` spills an oversized answer to `<scratch_root>/<session id>/skill-list-spills/skills`.
pub fn setup_service(parts: SetupParts) -> Result<StreamableHttpService<Served<SetupTools>, NeverSessionManager>, String> {
    Ok(service_of(SetupTools {
        store: parts.store,
        work_dirs: parts.work_dirs,
        home: Arc::from(parts.home),
        host: parts.host,
        validator_env: parts.validator_env,
        skills: parts.skills,
        scratch_root: parts.scratch_root,
        spawner: parts.spawner,
        registry: setup_registry()?,
    }))
}

/// What the gateway hands the setup surface (see [`setup_service`] for `skills` and `scratch_root`).
pub struct SetupParts {
    pub store: Store,
    pub work_dirs: Box<dyn WorkDirUsage>,
    pub home: Box<dyn HomeGuard>,
    pub host: ProjectHost,
    pub validator_env: Env,
    pub skills: SkillStore,
    pub scratch_root: PathBuf,
    pub spawner: Arc<dyn SessionSpawner>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Empty {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProjectRef {
    project_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AgentRef {
    agent_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProfileRef {
    profile_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProjectCreate {
    name: String,
    #[serde(default, deserialize_with = "not_null")]
    repo_path: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    vault_path: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    config: Option<Map<String, Value>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProjectInit {
    name: String,
    #[serde(default, deserialize_with = "not_null")]
    kind: Option<ProjectKind>,
    #[serde(default, deserialize_with = "not_null")]
    dir_name: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    config: Option<Map<String, Value>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum ProjectKind {
    Git,
    Vault,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProjectConfigure {
    project_id: String,
    config: Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProjectUpdate {
    project_id: String,
    #[serde(default, deserialize_with = "not_null")]
    name: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    vault_path: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    config: Option<Map<String, Value>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AgentCreate {
    project_id: String,
    name: String,
    #[serde(default, deserialize_with = "not_null")]
    startup_prompt: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    profile_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReplaceInPrompt {
    old: String,
    new: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AgentUpdate {
    agent_id: String,
    #[serde(default, deserialize_with = "not_null")]
    name: Option<String>,
    #[serde(default, deserialize_with = "not_null")]
    startup_prompt: Option<String>,
    #[serde(default, deserialize_with = "not_null", rename = "appendToStartupPrompt")]
    append: Option<String>,
    #[serde(default, deserialize_with = "not_null", rename = "replaceInStartupPrompt")]
    replace: Option<ReplaceInPrompt>,
    /// Present as `null` clears the assignment, so absent and null stay apart.
    #[serde(default, deserialize_with = "present")]
    profile_id: Option<Option<String>>,
}

fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct TemplateApply {
    project_id: String,
    template_name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProfileCreate {
    profile: Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProfileUpdate {
    profile_id: String,
    patch: Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProfileAssign {
    agent_id: String,
    profile_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ListAgents {
    project_id: Option<String>,
    full: Option<bool>,
    limit: Option<u64>,
    offset: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum StateFilter {
    Live,
    Exited,
    All,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ListSessions {
    project_id: Option<String>,
    state: Option<StateFilter>,
    full: Option<bool>,
    limit: Option<u64>,
    offset: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SessionSpawn {
    project_id: String,
    agent_id: String,
    role: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SkillWrite {
    name: String,
    content: String,
    #[serde(default, deserialize_with = "not_null")]
    confirm: Option<bool>,
}

fn invalid(message: &str) -> McpError {
    McpError::invalid_params(message.to_owned(), None)
}

fn positive(limit: Option<u64>) -> Result<(), McpError> {
    if limit == Some(0) {
        return Err(invalid("limit must be a positive integer"));
    }
    Ok(())
}

impl SetupTools {
    /// Every live project, reserved homes included, as the reference's `listAllProjects` at every setup call site.
    async fn projects(&self) -> Result<Vec<Project>, McpError> {
        self.store.projects_list_all().await.map_err(|e| store_error(&e))
    }

    /// A project by full id or unambiguous id prefix. An exact id also finds an archived project; a prefix is looked for among the live ones.
    async fn project_by_ref(&self, reference: &str) -> Result<Result<Project, String>, McpError> {
        if let Some(exact) = self.store.project_get(reference.to_owned()).await.map_err(|e| store_error(&e))? {
            return Ok(Ok(exact));
        }
        Ok(resolve_id_prefix(&self.projects().await?, |p| p.id.as_str(), reference, "project"))
    }

    async fn live_agents(&self) -> Result<Vec<Agent>, McpError> {
        let mut all = Vec::new();
        for project in self.projects().await? {
            all.extend(self.store.agents_list(project.id).await.map_err(|e| store_error(&e))?);
        }
        Ok(all)
    }

    async fn agent_by_ref(&self, reference: &str) -> Result<Result<Agent, String>, McpError> {
        if let Some(exact) = self.store.agent_get(reference.to_owned()).await.map_err(|e| store_error(&e))? {
            return Ok(Ok(exact));
        }
        Ok(resolve_id_prefix(&self.live_agents().await?, |a| a.id.as_str(), reference, "agent"))
    }

    async fn profile_by_ref(&self, reference: &str) -> Result<Result<Profile, String>, McpError> {
        if let Some(exact) = self.store.profile_get(reference.to_owned()).await.map_err(|e| store_error(&e))? {
            return Ok(Ok(exact));
        }
        let all = self.store.profiles_list().await.map_err(|e| store_error(&e))?;
        Ok(resolve_id_prefix(&all, |p| p.id.as_str(), reference, "profile"))
    }

    /// The project a writer targets, or the reference's refusal when it is unknown or reserved.
    async fn writable_project(&self, reference: &str, by_prefix: bool) -> Result<Result<Project, ToolOutput>, McpError> {
        let found = if by_prefix {
            self.project_by_ref(reference).await?.map_err(refusal)
        } else {
            self.store.project_get(reference.to_owned()).await.map_err(|e| store_error(&e))?.ok_or_else(|| refusal("project not found"))
        };
        Ok(found.and_then(|project| match setup_may_touch_project_error(&project) {
            Some(refused) => Err(refusal(refused)),
            None => Ok(project),
        }))
    }

    async fn list_all_projects(&self) -> Result<ToolOutput, McpError> {
        let rows: Vec<Value> = self.projects().await?.iter().map(project_fields).collect();
        let ndjson = rows.iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
        if units(&ndjson) > INLINE_BUDGET_UNITS {
            return Ok(unsupported("a result too large to inline"));
        }
        Ok(data(&Value::Array(rows)))
    }

    async fn list_all_agents(&self, a: ListAgents) -> Result<ToolOutput, McpError> {
        positive(a.limit)?;
        let all = match a.project_id {
            Some(reference) => match self.project_by_ref(&reference).await? {
                Ok(project) => self.store.agents_list(project.id).await.map_err(|e| store_error(&e))?,
                Err(error) => return Ok(refusal(error)),
            },
            None => self.live_agents().await?,
        };
        let full = a.full.unwrap_or(false);
        let effective = a.limit.or(if full { None } else { Some(DEFAULT_AGENT_SUMMARY_CAP) });
        let total = all.len();
        let rows =
            page(all, a.offset, effective).iter().map(|agent| if full { agent_fields(agent) } else { agent_summary(agent) }).collect();
        Ok(data(&list_answer("agents", rows, total, a.offset, a.limit, effective)))
    }

    async fn list_all_sessions(&self, a: ListSessions) -> Result<ToolOutput, McpError> {
        positive(a.limit)?;
        let project_id = match a.project_id {
            Some(reference) => match self.project_by_ref(&reference).await? {
                Ok(project) => Some(project.id),
                Err(error) => return Ok(refusal(error)),
            },
            None => None,
        };
        let wants_exited = matches!(a.state, Some(StateFilter::Exited));
        let every_state = matches!(a.state, Some(StateFilter::All));
        let matching: Vec<_> = self
            .store
            .list_sessions()
            .await
            .map_err(|e| store_error(&e))?
            .into_iter()
            .filter(|s| every_state || (s.session.process_state == "exited") == wants_exited)
            .filter(|s| project_id.as_deref().is_none_or(|id| s.session.project_id == id))
            .collect();
        let full = a.full.unwrap_or(false);
        let effective = a.limit.or(if full { None } else { Some(DEFAULT_SESSION_SUMMARY_CAP) });
        let total = matching.len();
        let rows = page(matching, a.offset, effective).iter().map(|s| if full { session_full(s) } else { session_summary(s) }).collect();
        Ok(data(&list_answer("sessions", rows, total, a.offset, a.limit, effective)))
    }

    async fn agent_get(&self, reference: &str) -> Result<ToolOutput, McpError> {
        Ok(match self.agent_by_ref(reference).await? {
            Ok(agent) if units(&agent.startup_prompt) > INLINE_BUDGET_UNITS => {
                unsupported("an agent whose startup prompt is too large to inline")
            }
            Ok(agent) => data(&agent_fields(&agent)),
            Err(error) => refusal(error),
        })
    }

    async fn profile_get(&self, reference: &str) -> Result<ToolOutput, McpError> {
        Ok(match self.profile_by_ref(reference).await? {
            Ok(profile) => data(&profile_fields(&profile)),
            Err(error) => refusal(error),
        })
    }

    async fn project_get(&self, reference: &str) -> Result<ToolOutput, McpError> {
        Ok(match self.project_by_ref(reference).await? {
            Ok(project) => data(&project_fields(&project)),
            Err(error) => refusal(error),
        })
    }

    async fn project_archive(&self, project_id: &str) -> Result<ToolOutput, McpError> {
        let project = match self.writable_project(project_id, false).await? {
            Ok(project) => project,
            Err(refused) => return Ok(refused),
        };
        self.store.project_archive(project.id.clone()).await.map_err(|e| store_error(&e))?;
        let usage = self.work_dirs.usage(&project.id).await;
        Ok(data(&json!({ "archived": true, "projectId": project.id, "workDir": { "bytes": usage.bytes, "truncated": usage.truncated } })))
    }
}

impl Surface for SetupTools {
    const SERVER: &'static str = "loom-setup";

    fn registry(&self) -> &Registry {
        &self.registry
    }

    fn mounts(&self, caller: &McpCaller) -> bool {
        caller.role() == Some(&SessionRole::Setup)
    }

    async fn call(&self, caller: &McpCaller, name: &str, raw: Option<Map<String, Value>>) -> Result<ToolOutput, McpError> {
        match name {
            "list_all_projects" => {
                args::<Empty>(raw)?;
                self.list_all_projects().await
            }
            "list_all_agents" => self.list_all_agents(args(raw)?).await,
            "list_all_sessions" => self.list_all_sessions(args(raw)?).await,
            "agent_get" => self.agent_get(&args::<AgentRef>(raw)?.agent_id).await,
            "profile_get" => self.profile_get(&args::<ProfileRef>(raw)?.profile_id).await,
            "project_get" => self.project_get(&args::<ProjectRef>(raw)?.project_id).await,
            "project_archive" => self.project_archive(&args::<ProjectRef>(raw)?.project_id).await,
            "project_configure" => self.project_configure(args(raw)?, caller.session_id()).await,
            "project_update" => self.project_update(args(raw)?, caller.session_id()).await,
            "agent_create" => self.agent_create(args(raw)?).await,
            "template_apply" => self.template_apply(args(raw)?).await,
            "agent_update" => self.agent_update(args(raw)?).await,
            "profile_assign" => self.profile_assign(args(raw)?).await,
            "profile_create" => self.profile_create(args(raw)?).await,
            "profile_update" => self.profile_update(args(raw)?).await,
            "session_spawn" => self.session_spawn(args(raw)?).await,
            "project_create" => self.project_create(args(raw)?).await,
            "project_init" => self.project_init(args(raw)?).await,
            "template_list" => {
                args::<Empty>(raw)?;
                Ok(template_list())
            }
            "end_me" => {
                args::<Empty>(raw)?;
                Ok(unsupported("ending a session"))
            }
            "skill_list" => {
                args::<Empty>(raw)?;
                self.skill_list(caller.session_id()).await
            }
            "skill_write" => self.skill_write(args(raw)?).await,
            other => Err(McpError::invalid_params(format!("tool '{other}' not found"), None)),
        }
    }
}

mod agent_writers;
mod profile_writers;
mod project_configure;
mod project_writers;
mod session_spawn;
mod skill_tools;
mod template_tools;

use template_tools::template_list;

#[cfg(test)]
mod tests;
