//! The setup surface's project tools. TS: `mcp/setup.ts` 207 to 290 (`project_create`), 296 to 342 (`project_init`), 427 to 520 (`project_update`).
//!
//! Every filesystem and git walk runs on the blocking pool through the host's `PathProbe` BEFORE the store write, never inside the store call, and
//! the validators are the ones the human REST routes run (`loom-setup-host`). The config is judged by the AGENT validator only, so `gateCommand` and
//! `alertWebhook` are unknown keys by construction. Each write is one store job: an insert checks the commondir pins and writes in the same
//! transaction, and `project_update` re-reads the row inside the job that writes it.

use std::path::Path;

use loom_contract::config::host::expand_tilde;
use loom_contract::config::project_schema::validate_agent_project_config_override;
use loom_contract::config::{resolve_config, EnvLayer};
use loom_contract::project::{Project, DEFAULT_DENY_GLOBS};
use loom_setup_host::project_validate::foreign::foreign_repo_context;
use loom_setup_host::project_validate::probe::pin_walks;
use loom_setup_host::project_validate::vault_path::{
    check_vault_only_on_update, check_vault_path_update, check_vault_repo_triple_containment, validate_vault_path, ForeignRepoContext,
    PairPatch, Triple,
};
use loom_setup_host::project_validate::{Host, WINDOWS};
use loom_setup_host::{bootstrap_project_dir, check_commit_identity, ensure_vault_root, remove_created, resolve_project_init_target};
use loom_store::{PinWrite, ProjectEdit, ProjectEdited, Walks};
use rmcp::ErrorData as McpError;
use serde_json::{json, Map, Value};

use super::project_configure::merged_patch;
use super::{ProjectCreate, ProjectInit, ProjectKind, ProjectUpdate, SetupTools};
use crate::handler::store_error;
use crate::output::{data, refusal, ToolOutput, STORE_FAULT};
use crate::views::project_fields;

/// What `project_update` answers when the project's paths changed between the checks it ran and the write (the reference leaves that window open).
pub(super) const CHANGED_UNDER_UPDATE: &str =
    "the project's repoPath, vaultPath, vault-only flag or repo registry changed while this update was being checked — read the project again and retry";

async fn on_pool<T: Send + 'static>(job: impl FnOnce() -> T + Send + 'static) -> Result<T, McpError> {
    tokio::task::spawn_blocking(job).await.map_err(|e| {
        tracing::error!(error = %e, "a setup project tool's host task failed");
        McpError::internal_error("internal error", None)
    })
}

fn registry_paths(project: &Project) -> Vec<String> {
    project.repos.iter().filter_map(|r| r.get("path").and_then(Value::as_str).map(str::to_owned)).collect()
}

/// The facts the update's checks read: a project that moved on any of them was judged on a row that no longer exists.
fn judged_facts_differ(judged: &Project, fresh: &Project) -> bool {
    (&judged.repo_path, &judged.vault_path, judged.vault_only, &judged.repos)
        != (&fresh.repo_path, &fresh.vault_path, fresh.vault_only, &fresh.repos)
}

/// The bound project as the reference returns it (`{...project}`), with the advisory last when there is one.
fn bound(project: &Project, identity_warning: Option<String>) -> Result<ToolOutput, McpError> {
    let mut body = serde_json::to_value(project).map_err(|e| McpError::internal_error(e.to_string(), None))?;
    if let (Some(warning), Some(members)) = (identity_warning, body.as_object_mut()) {
        members.insert("identityWarning".into(), Value::String(warning));
    }
    Ok(data(&body))
}

fn new_project(name: String, repo_path: String, vault_path: String, config: Value, vault_only: bool) -> Project {
    Project {
        id: uuid::Uuid::new_v4().to_string(),
        name,
        repo_path,
        vault_path,
        config,
        created_at: loom_store::iso_now(),
        archived_at: None,
        reserved: false,
        reference_repos: Vec::new(),
        no_gate_by_design: false,
        deny_globs: DEFAULT_DENY_GLOBS.iter().map(|g| (*g).to_owned()).collect(),
        repos: Vec::new(),
        vault_only,
    }
}

impl SetupTools {
    /// The config as the agent validator accepts it, or its refusal text; no config is the empty override.
    fn agent_config(&self, config: Option<Map<String, Value>>) -> Result<Value, String> {
        match config {
            None => Ok(json!({})),
            Some(members) => validate_agent_project_config_override(&Value::Object(members), &self.validator_env)
                .map_err(|e| format!("invalid config: {e}")),
        }
    }

    /// What every OTHER project owns, so a write cannot make one project's vault auto-committer commit into another project's repo (decision c24dfd28).
    async fn foreign_context(&self, exclude: Option<&str>) -> Result<ForeignRepoContext, McpError> {
        let all = self.store.projects_list_live_then_archived().await.map_err(|e| store_error(&e))?;
        let (_, platform) = self.store.platform_config_view().await.map_err(|e| store_error(&e))?;
        let roots = resolve_config(None, Some(&platform), &EnvLayer::default()).platform.shared_vault_roots;
        Ok(foreign_repo_context(&all, exclude, roots))
    }

    async fn triple_check(
        &self,
        exclude: Option<&str>,
        (repo, vault, repos): (String, String, Vec<String>),
        pairing_is_intentional: bool,
    ) -> Result<Result<(), String>, McpError> {
        let foreign = self.foreign_context(exclude).await?;
        let probe = self.host.probe.clone();
        on_pool(move || {
            let triple = Triple { repo_path: &repo, vault_path: &vault, repos: &repos };
            check_vault_repo_triple_containment(probe.as_ref(), &triple, pairing_is_intentional, Some(&foreign))
        })
        .await
    }

    async fn pin_walks(&self, paths: Vec<String>) -> Result<Walks, McpError> {
        let probe = self.host.probe.clone();
        on_pool(move || pin_walks(probe.as_ref(), &paths)).await
    }

    async fn identity_warning(&self, dir: String) -> Result<Option<String>, McpError> {
        let git = self.host.git.clone();
        on_pool(move || check_commit_identity(git.as_ref(), Path::new(&dir))).await
    }

    /// A fault answers `isError:true`, as the reference's thrown handler does (`setup.ts` 275).
    pub(super) async fn project_create(&self, a: ProjectCreate) -> Result<ToolOutput, McpError> {
        Ok(self.create(a).await.unwrap_or_else(|_| ToolOutput::Error(STORE_FAULT.to_owned())))
    }

    /// A fault answers `isError:true`, as the reference's thrown handler does (`setup.ts` 333).
    pub(super) async fn project_init(&self, a: ProjectInit) -> Result<ToolOutput, McpError> {
        Ok(self.init(a).await.unwrap_or_else(|_| ToolOutput::Error(STORE_FAULT.to_owned())))
    }

    /// A fault answers an ordinary `{error}` result, as the reference's catch does (`setup.ts` 513).
    pub(super) async fn project_update(&self, a: ProjectUpdate, session_id: &str) -> Result<ToolOutput, McpError> {
        Ok(self.update(a, session_id).await.unwrap_or_else(|_| refusal(STORE_FAULT)))
    }

    async fn create(&self, a: ProjectCreate) -> Result<ToolOutput, McpError> {
        let config = match self.agent_config(a.config) {
            Ok(config) => config,
            Err(error) => return Ok(refusal(error)),
        };
        let home = self.validator_env.home.clone();
        let repo_path = a.repo_path.map(|path| expand_tilde(&path, &home, WINDOWS));
        let mut vault_path = a.vault_path.map(|path| expand_tilde(&path, &home, WINDOWS));
        if vault_path.as_deref().is_some_and(|v| !v.is_empty()) {
            match validate_vault_path(&vault_path.take().unwrap_or_default(), Host { home: &home }) {
                Ok(valid) => vault_path = Some(valid),
                Err(error) => return Ok(refusal(error)),
            }
        }
        let probe = self.host.probe.clone();
        let (repo, vault, code_project) = match repo_path {
            Some(repo) => {
                let (walker, checked) = (probe.clone(), repo.clone());
                if !on_pool(move || walker.is_git_repo(&checked)).await? {
                    return Ok(refusal(format!("repoPath is not an existing git repository: {repo}")));
                }
                let vault = vault_path.unwrap_or_default();
                if let Err(error) = self.triple_check(None, (repo.clone(), vault.clone(), Vec::new()), false).await? {
                    return Ok(refusal(error));
                }
                if !vault.is_empty() {
                    let root = vault.clone();
                    on_pool(move || ensure_vault_root(Path::new(&root))).await?;
                }
                (repo, vault, true)
            }
            None => {
                let Some(vault) = vault_path else {
                    return Ok(refusal(
                        "provide repoPath (an existing git repo) or vaultPath (an existing notes folder for a vault-only project)",
                    ));
                };
                let (walker, checked) = (probe.clone(), vault.clone());
                if !on_pool(move || walker.is_dir(&checked)).await? {
                    return Ok(refusal(format!("vaultPath is not an existing directory: {vault}")));
                }
                if let Err(error) = self.triple_check(None, (vault.clone(), vault.clone(), Vec::new()), true).await? {
                    return Ok(refusal(error));
                }
                (vault.clone(), vault, false)
            }
        };
        let project = new_project(a.name, repo.clone(), vault, config, !code_project);
        let walks = self.pin_walks(vec![repo.clone()]).await?;
        if let PinWrite::PinConflict(text) = self.store.project_insert(project.clone(), walks).await.map_err(|e| store_error(&e))? {
            return Ok(refusal(text));
        }
        let warning = if code_project { self.identity_warning(repo).await? } else { None };
        bound(&project, warning)
    }

    async fn init(&self, a: ProjectInit) -> Result<ToolOutput, McpError> {
        let config = match self.agent_config(a.config) {
            Ok(config) => config,
            Err(error) => return Ok(refusal(error)),
        };
        let is_git = !matches!(a.kind, Some(ProjectKind::Vault));
        let base = self.host.workspaces.clone();
        let (resolve_base, name, dir_name) = (base.clone(), a.name.clone(), a.dir_name);
        let target = match on_pool(move || resolve_project_init_target(&resolve_base, &name, dir_name.as_deref())).await? {
            Ok(target) => target,
            Err(error) => return Ok(refusal(error)),
        };
        let target_text = target.to_string_lossy().into_owned();
        let vault_path = if is_git { String::new() } else { target_text.clone() };
        let project = new_project(a.name, target_text.clone(), vault_path, config, !is_git);
        let walks = self.pin_walks(vec![target_text.clone()]).await?;
        if let Some(text) = self.store.project_pin_preflight(project.clone(), walks).await.map_err(|e| store_error(&e))? {
            return Ok(refusal(text));
        }
        let (git, make_base, make_target) = (self.host.git.clone(), base.clone(), target.clone());
        let made = on_pool(move || bootstrap_project_dir(&make_base, &make_target, is_git.then_some(git.as_ref()))).await;
        match made {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => return Ok(refusal(error)),
            Err(fault) => {
                self.remove_made(&base, &target).await;
                return Err(fault);
            }
        }
        let written = match self.pin_walks(vec![target_text.clone()]).await {
            Ok(walks) => self.store.project_insert(project.clone(), walks).await.map_err(|e| store_error(&e)),
            Err(fault) => Err(fault),
        };
        match written {
            Ok(PinWrite::Done) => {}
            Ok(PinWrite::PinConflict(text)) => return Ok(refusal(text)),
            Err(fault) => {
                self.remove_made(&base, &target).await;
                return Err(fault);
            }
        }
        let warning = if is_git { self.identity_warning(target_text).await? } else { None };
        bound(&project, warning)
    }

    /// Removes a directory this call just made after a fault: never anything it did not make.
    async fn remove_made(&self, base: &Path, dir: &Path) {
        let (base, dir) = (base.to_path_buf(), dir.to_path_buf());
        if on_pool(move || remove_created(&base, &dir)).await.is_err() {
            tracing::warn!("the directory of a faulted project_init could not be removed (the blocking pool refused the job)");
        }
    }

    async fn update(&self, a: ProjectUpdate, session_id: &str) -> Result<ToolOutput, McpError> {
        let ProjectUpdate { project_id, name, vault_path, config } = a;
        let project = match self.writable_project(&project_id, true).await? {
            Ok(project) => project,
            Err(refused) => return Ok(refused),
        };
        let vault = match check_vault_path_update(&project, vault_path.as_deref(), Host { home: &self.validator_env.home }) {
            Ok(vault) => vault,
            Err(error) => return Ok(refusal(error)),
        };
        if let Some(vault) = &vault {
            let triple = (project.repo_path.clone(), vault.clone(), registry_paths(&project));
            if let Err(error) = self.triple_check(Some(&project.id), triple, project.vault_only).await? {
                return Ok(refusal(error));
            }
        }
        let (probe, judged, moved_to) = (self.host.probe.clone(), project.clone(), vault.clone());
        let unpaired = on_pool(move || {
            check_vault_only_on_update(probe.as_ref(), &judged, &PairPatch { repo_path: None, vault_path: moved_to.as_deref() })
        })
        .await?;
        if let Err(error) = unpaired {
            return Ok(refusal(error));
        }
        let (env, judged) = (self.validator_env.clone(), project);
        let edited = self
            .store
            .project_update_with_config(judged.id.clone(), format!("setup:{session_id}"), move |fresh| {
                if judged_facts_differ(&judged, fresh) {
                    return Err(CHANGED_UNDER_UPDATE.to_owned());
                }
                let merged = match config {
                    None => None,
                    Some(members) => {
                        let valid = validate_agent_project_config_override(&Value::Object(members), &env)
                            .map_err(|e| format!("invalid config: {e}"))?;
                        Some(merged_patch(&fresh.config, &valid)?)
                    }
                };
                Ok(ProjectEdit { name, vault_path: vault, config: merged })
            })
            .await
            .map_err(|e| store_error(&e))?;
        Ok(match edited {
            ProjectEdited::Written(project) => data(&project_fields(&project)),
            ProjectEdited::NotFound => refusal("project not found"),
            ProjectEdited::Corrupt => refusal("the stored project config is not a JSON object"),
            ProjectEdited::Invalid(error) | ProjectEdited::Refused(error) => refusal(error),
        })
    }
}
