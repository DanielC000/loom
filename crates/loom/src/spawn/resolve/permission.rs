//! The permission policy a session spawns with: the project's, then the profile's allow delta, then what no custom allow may strip, then the
//! role's boot-cycle pin. TS: `resolveAgentSpawn` (sessions/service.ts:4002-4033), `withBaselineAllow` (:2273), `withRolePermissionModeCyclesPin` (:2798).

use loom_contract::config::PermissionPolicy;
use loom_contract::enums::SessionRole;
use loom_contract::number::JsNumber;
use loom_engine::{cycles_to_reach_from_accept_edits, LandedMode};

/// The task-board server a session hangs on without (acceptEdits does not auto-approve MCP tools). A custom allow adds to it, never removes it.
const BASELINE_SESSION_ALLOW: [&str; 1] = ["mcp__loom-tasks"];

pub fn session_permission(config: &PermissionPolicy, profile_allow: &[String], role: Option<&SessionRole>) -> PermissionPolicy {
    with_role_cycles_pin(with_baseline_allow(layered(config, profile_allow)), role)
}

/// `withRolePermissionModeCyclesPin(config.permission, role)` alone: a resume whose agent row is gone keeps the role's boot-cycle pin and gets no
/// profile delta and no baseline allow (service.ts:5295, decision e98877b1).
pub fn role_pinned_permission(config: &PermissionPolicy, role: Option<&SessionRole>) -> PermissionPolicy {
    with_role_cycles_pin(config.clone(), role)
}

fn layered(config: &PermissionPolicy, profile_allow: &[String]) -> PermissionPolicy {
    let mut policy = config.clone();
    policy.allow.extend(profile_allow.iter().cloned());
    policy
}

fn with_baseline_allow(mut policy: PermissionPolicy) -> PermissionPolicy {
    for entry in BASELINE_SESSION_ALLOW {
        if !policy.allow.iter().any(|allowed| allowed == entry) {
            policy.allow.push(entry.to_owned());
        }
    }
    policy
}

/// A spawned worker or assistant has no human at its terminal to answer an acceptEdits-only prompt, so its boot cycles are pinned to `auto`
/// whatever the project's `startupModeCycles` says (decisions 760cd01d, 5603f40f).
fn with_role_cycles_pin(mut policy: PermissionPolicy, role: Option<&SessionRole>) -> PermissionPolicy {
    if matches!(role, Some(SessionRole::Worker | SessionRole::Assistant)) {
        policy.startup_mode_cycles = JsNumber(cycles_to_reach_from_accept_edits(LandedMode::Auto) as f64);
    }
    policy
}
