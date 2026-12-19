//! The setup surface's workflow-template tools. TS: `mcp/setup.ts` 700 to 762 (`template_list`, `template_apply`).
//!
//! `template_apply` is ONE store job (`template_apply_with`): the project, its reserved check, the template, the strict profile pre-check and the plan are
//! decided on the rows the writes then land on. The caller is never a human, so every resolved profile is judged at the strict default and a
//! manager-role profile is refused in a project no manager session can start in (decisions 3de74275 and ced4285e).

use loom_contract::workflow_template::{
    catalogue_json, find_workflow_template, plan_apply, template_assignable_profile_error, ApplyFacts, ApplyOpts,
};
use rmcp::ErrorData as McpError;
use serde_json::Value;

use super::{SetupTools, TemplateApply};
use crate::handler::store_error;
use crate::output::{data, refusal, ToolOutput, STORE_FAULT};
use crate::setup::setup_may_touch_project_error;

/// A template as the list shows it: name, description and the roster of agents with their bundled profile names; the REST catalogue's board seed is
/// not part of this tool's answer.
pub(super) fn template_list() -> ToolOutput {
    let mut catalogue = catalogue_json();
    if let Value::Array(templates) = &mut catalogue {
        for template in templates.iter_mut().filter_map(Value::as_object_mut) {
            template.shift_remove("boardSeed");
        }
    }
    data(&catalogue)
}

impl SetupTools {
    /// A fault answers an ordinary `{error}` result, as the reference's catch does (`setup.ts` 755 to 759).
    pub(super) async fn template_apply(&self, a: TemplateApply) -> Result<ToolOutput, McpError> {
        Ok(self.apply(a).await.unwrap_or_else(|_| refusal(STORE_FAULT)))
    }

    async fn apply(&self, a: TemplateApply) -> Result<ToolOutput, McpError> {
        let home = self.home.clone();
        let now = loom_store::iso_now();
        let applied = self
            .store
            .template_apply_with(move |facts| {
                let Some(project) = facts.project(&a.project_id) else { return Err("project not found".to_owned()) };
                if let Some(refused) = setup_may_touch_project_error(&project) {
                    return Err(refused.to_owned());
                }
                let Some(template) = find_workflow_template(&a.template_name) else {
                    return Err(format!("unknown workflow template: \"{}\"", a.template_name));
                };
                let profiles = facts.profiles();
                if let Some(error) = template_assignable_profile_error(template, &profiles) {
                    return Err(error);
                }
                let agents = facts.agents_in_project(&project.id);
                let task_titles = facts.task_titles(&project.id);
                let apply_facts = ApplyFacts {
                    project: &project,
                    profiles: &profiles,
                    agents: &agents,
                    task_titles: &task_titles,
                    scope: facts.new_name_scope(&project.id),
                    repo_is_loom_home_or_ancestor: home.is_loom_home_or_ancestor(&project.repo_path),
                };
                let mut new_id = || uuid::Uuid::new_v4().to_string();
                plan_apply(template, &apply_facts, ApplyOpts { human_authorized: false }, &mut new_id, &now)
            })
            .await
            .map_err(|e| store_error(&e))?;
        Ok(match applied {
            Ok(plan) => data(&plan.to_json()),
            Err(error) => refusal(error),
        })
    }
}
