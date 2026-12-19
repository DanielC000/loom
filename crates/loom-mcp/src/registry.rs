//! The tool registry. A tool is data: the definition the reference daemon registered (name, description, input schema, recorded by
//! `judge/tools/mcp-tool-defs.mjs`, never written by hand), the roles that see it, and a predicate that decides whether it is registered at all.
//! A tool whose predicate is false is absent from `tools/list` and refused by name, which is what a conditionally registered tool is in the reference.

use std::sync::Arc;

use loom_contract::enums::SessionRole;
use rmcp::model::Tool;
use serde::Deserialize;
use serde_json::{Map, Value};

/// The roles whose `tools/list` carries a group of tools. A session with no role (a plain session) is `None`.
#[derive(Debug, Clone)]
pub enum RoleSet {
    Any,
    Only(Vec<SessionRole>),
}

impl RoleSet {
    pub fn only(roles: impl IntoIterator<Item = SessionRole>) -> Self {
        Self::Only(roles.into_iter().collect())
    }

    pub fn contains(&self, role: Option<&SessionRole>) -> bool {
        match (self, role) {
            (Self::Any, _) => true,
            (Self::Only(roles), Some(role)) => roles.contains(role),
            (Self::Only(_), None) => false,
        }
    }

    fn overlaps(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Only(a), Self::Only(b)) => a.iter().any(|r| b.contains(r)),
            _ => true,
        }
    }
}

/// The state a conditionally registered tool reads when its router builds the surface. A fact that cannot be read because the database fails is `false`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RegistryCtx {
    /// `LOOM_SUPERVISED` was exactly `"1"` when the daemon started; the app state captures it once.
    pub supervised: bool,
    /// The project's resolved `orchestration.deployCommand` (platform layer included) is truthy; an empty string is off.
    pub deploy_command: bool,
    /// Any `project_links` row has the manager's project on either side.
    pub peer_links: bool,
}

pub type Enabled = fn(&RegistryCtx) -> bool;

/// The conditions the reference registers a tool under, as the recorded definitions name them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Condition {
    Supervised,
    DeployCommand,
    PeerLinks,
}

impl Condition {
    fn predicate(self) -> Enabled {
        match self {
            Self::Supervised => |ctx| ctx.supervised,
            Self::DeployCommand => |ctx| ctx.deploy_command,
            Self::PeerLinks => |ctx| ctx.peer_links,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Recorded {
    name: String,
    description: String,
    input_schema: Map<String, Value>,
    #[serde(default)]
    when: Option<Condition>,
}

#[derive(Debug, Clone)]
pub struct ToolDef {
    pub tool: Tool,
    pub enabled: Enabled,
}

fn always(_: &RegistryCtx) -> bool {
    true
}

impl ToolDef {
    pub fn new(tool: Tool, enabled: Enabled) -> Self {
        Self { tool, enabled }
    }
}

/// The tools one set of roles sees, in the reference's registration order.
#[derive(Debug, Clone)]
pub struct Group {
    roles: RoleSet,
    defs: Vec<ToolDef>,
}

impl Group {
    pub fn new(roles: RoleSet, defs: Vec<ToolDef>) -> Result<Self, String> {
        let mut seen = std::collections::HashSet::new();
        if let Some(d) = defs.iter().find(|d| !seen.insert(d.tool.name.to_string())) {
            return Err(format!("the tool '{}' is registered twice for one set of roles", d.tool.name));
        }
        Ok(Self { roles, defs })
    }

    /// A group read from a recorded `[{name, description, inputSchema, when?}]` document.
    pub fn recorded(roles: RoleSet, json: &str) -> Result<Self, String> {
        let recorded: Vec<Recorded> = serde_json::from_str(json).map_err(|e| format!("a recorded tool list does not parse: {e}"))?;
        let defs = recorded
            .into_iter()
            .map(|r| {
                let tool = Tool::new(r.name, r.description, Arc::new(r.input_schema));
                ToolDef::new(tool, r.when.map_or(always as Enabled, Condition::predicate))
            })
            .collect();
        Self::new(roles, defs)
    }
}

#[derive(Debug, Clone)]
pub struct Registry {
    groups: Vec<Group>,
}

impl Registry {
    pub fn new(groups: Vec<Group>) -> Result<Self, String> {
        for (i, a) in groups.iter().enumerate() {
            if groups[i + 1..].iter().any(|b| a.roles.overlaps(&b.roles)) {
                return Err("two groups of tools name the same role, so that role's tools/list would hold both".to_owned());
            }
        }
        Ok(Self { groups })
    }

    fn visible<'a>(&'a self, role: Option<&SessionRole>, ctx: &'a RegistryCtx) -> impl Iterator<Item = &'a ToolDef> {
        let role = role.cloned();
        self.groups.iter().filter(move |g| g.roles.contains(role.as_ref())).flat_map(|g| g.defs.iter()).filter(move |d| (d.enabled)(ctx))
    }

    /// The `tools/list` of a session with this role.
    pub fn list(&self, role: Option<&SessionRole>, ctx: &RegistryCtx) -> Vec<Tool> {
        self.visible(role, ctx).map(|d| d.tool.clone()).collect()
    }

    /// Whether a session with this role may call `name`: it is registered for the role and its predicate holds.
    pub fn admits(&self, role: Option<&SessionRole>, ctx: &RegistryCtx, name: &str) -> bool {
        self.visible(role, ctx).any(|d| d.tool.name == name)
    }

    /// Every tool name any role could see under any condition, in order of first registration.
    pub fn names(&self) -> Vec<&str> {
        let mut out: Vec<&str> = Vec::new();
        for d in self.groups.iter().flat_map(|g| g.defs.iter()) {
            if !out.contains(&d.tool.name.as_ref()) {
                out.push(&d.tool.name);
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const DOC: &str = r#"[
        {"name": "a", "description": "tool a", "inputSchema": {"type": "object", "additionalProperties": false}},
        {"name": "b", "description": "tool b", "inputSchema": {"type": "object"}, "when": "supervised"}
    ]"#;

    fn setup() -> RoleSet {
        RoleSet::only([SessionRole::Setup])
    }

    fn names(tools: &[Tool]) -> Vec<&str> {
        tools.iter().map(|t| t.name.as_ref()).collect()
    }

    #[test]
    fn a_recorded_definition_is_listed_with_its_text_and_schema_unchanged() {
        let registry = Registry::new(vec![Group::recorded(setup(), DOC).unwrap()]).unwrap();
        let listed = registry.list(Some(&SessionRole::Setup), &RegistryCtx { supervised: true, ..RegistryCtx::default() });
        let wire = serde_json::to_value(&listed).unwrap();
        assert_eq!(
            wire,
            json!([
                {"name": "a", "description": "tool a", "inputSchema": {"type": "object", "additionalProperties": false}},
                {"name": "b", "description": "tool b", "inputSchema": {"type": "object"}},
            ])
        );
    }

    #[test]
    fn a_tool_whose_condition_is_false_is_absent_from_the_list_and_refused_by_name() {
        let registry = Registry::new(vec![Group::recorded(setup(), DOC).unwrap()]).unwrap();
        let off = RegistryCtx::default();
        assert_eq!(names(&registry.list(Some(&SessionRole::Setup), &off)), ["a"]);
        assert!(registry.admits(Some(&SessionRole::Setup), &off, "a"));
        assert!(!registry.admits(Some(&SessionRole::Setup), &off, "b"));
        let on = RegistryCtx { supervised: true, ..off };
        assert_eq!(names(&registry.list(Some(&SessionRole::Setup), &on)), ["a", "b"]);
        assert!(registry.admits(Some(&SessionRole::Setup), &on, "b"));
    }

    #[test]
    fn a_predicate_that_is_false_hides_a_tool_whatever_the_state() {
        let tool = Tool::new("hidden", "never registered", Arc::new(Map::new()));
        let group = Group::new(RoleSet::Any, vec![ToolDef::new(tool, |_| false)]).unwrap();
        let registry = Registry::new(vec![group]).unwrap();
        let everything = RegistryCtx { supervised: true, deploy_command: true, peer_links: true };
        assert!(registry.list(None, &everything).is_empty());
        assert!(!registry.admits(None, &everything, "hidden"));
    }

    #[test]
    fn each_condition_reads_its_own_state() {
        let one = |ctx: RegistryCtx, c: Condition| (c.predicate())(&ctx);
        assert!(one(RegistryCtx { supervised: true, ..Default::default() }, Condition::Supervised));
        assert!(!one(RegistryCtx { deploy_command: true, peer_links: true, ..Default::default() }, Condition::Supervised));
        assert!(one(RegistryCtx { deploy_command: true, ..Default::default() }, Condition::DeployCommand));
        assert!(!one(RegistryCtx { supervised: true, peer_links: true, ..Default::default() }, Condition::DeployCommand));
        assert!(one(RegistryCtx { peer_links: true, ..Default::default() }, Condition::PeerLinks));
        assert!(!one(RegistryCtx { supervised: true, deploy_command: true, ..Default::default() }, Condition::PeerLinks));
    }

    #[test]
    fn only_the_roles_of_a_group_see_its_tools() {
        let registry = Registry::new(vec![Group::recorded(setup(), DOC).unwrap()]).unwrap();
        let on = RegistryCtx { supervised: true, ..RegistryCtx::default() };
        for role in [
            SessionRole::Manager,
            SessionRole::Worker,
            SessionRole::Platform,
            SessionRole::Auditor,
            SessionRole::WorkspaceAuditor,
            SessionRole::Assistant,
            SessionRole::Run,
        ] {
            assert!(registry.list(Some(&role), &on).is_empty(), "{role:?}");
            assert!(!registry.admits(Some(&role), &on, "a"), "{role:?}");
        }
        assert!(registry.list(None, &on).is_empty());
        assert!(registry.list(Some(&SessionRole::Other("operator".into())), &on).is_empty());
    }

    #[test]
    fn a_group_for_any_role_includes_a_plain_session() {
        let registry = Registry::new(vec![Group::recorded(RoleSet::Any, DOC).unwrap()]).unwrap();
        assert_eq!(names(&registry.list(None, &RegistryCtx::default())), ["a"]);
    }

    #[test]
    fn a_malformed_definition_is_refused_whole() {
        for doc in [
            r#"[{"name": "a", "description": "d", "inputSchema": {}, "extra": 1}]"#,
            r#"[{"name": "a", "description": "d", "inputSchema": {}, "when": "sometimes"}]"#,
            r#"[{"name": "a", "inputSchema": {}}]"#,
            r#"[{"name": "a", "description": "d", "inputSchema": []}]"#,
            "not json",
        ] {
            assert!(Group::recorded(RoleSet::Any, doc).is_err(), "{doc}");
        }
    }

    #[test]
    fn a_tool_registered_twice_for_one_set_of_roles_is_refused() {
        let doc = r#"[{"name": "a", "description": "d", "inputSchema": {}}, {"name": "a", "description": "e", "inputSchema": {}}]"#;
        assert!(Group::recorded(RoleSet::Any, doc).unwrap_err().contains("'a' is registered twice"));
    }

    #[test]
    fn two_groups_that_share_a_role_are_refused() {
        let one = Group::recorded(RoleSet::only([SessionRole::Worker, SessionRole::Manager]), DOC).unwrap();
        let two = Group::recorded(RoleSet::only([SessionRole::Manager]), DOC).unwrap();
        assert!(Registry::new(vec![one.clone(), two]).is_err());
        let disjoint = Group::recorded(RoleSet::only([SessionRole::Setup]), DOC).unwrap();
        assert!(Registry::new(vec![one, disjoint]).is_ok());
    }

    #[test]
    fn the_names_are_listed_once_each_in_order_of_first_registration() {
        let manager = Group::recorded(RoleSet::only([SessionRole::Manager]), DOC).unwrap();
        let other = r#"[{"name": "z", "description": "d", "inputSchema": {}}, {"name": "a", "description": "d", "inputSchema": {}}]"#;
        let worker = Group::recorded(RoleSet::only([SessionRole::Worker]), other).unwrap();
        assert_eq!(Registry::new(vec![manager, worker]).unwrap().names(), ["a", "b", "z"]);
    }
}
