//! The startup prompt of a fresh claude session. TS: `startNew` and `startManager` (sessions/service.ts:4600-4640, :4756-4782) and
//! `appendMemoryRecallToStartupPrompt` (sessions/assistant-prompt.ts:144). The order is load-bearing: the agent's prompt (a manager's behind its
//! "Where things live" block), then the opt-in current-plan block, then the project-memory digest; each is appended after a `---` rule, and an absent
//! block leaves the text byte-identical.
//! @decision eae46e99 — the plan block goes only to a RESOLVED manager or worker, and before the memory digest.

mod manager;
mod resume_doc;

use loom_contract::enums::SessionRole;
use loom_contract::number::js_trim;

pub use manager::{compose_manager_prompt, ManagerLoc};

/// `${prompt}\n\n---\n\n${block}`, or the prompt itself when there is no block (an empty one is none, as in JavaScript).
pub fn append_block(prompt: &str, block: Option<&str>) -> String {
    match block.filter(|block| !block.is_empty()) {
        Some(block) => format!("{prompt}\n\n---\n\n{block}"),
        None => prompt.to_owned(),
    }
}

/// `appendScheduledPrompt` (sessions/manager-prompt.ts:196): a schedule's own prompt after the composed one, under a `Scheduled task:` heading. Both
/// sides are trimmed; a blank schedule prompt leaves the text as it is, and an empty base leaves the block alone.
pub fn append_scheduled_prompt(base: Option<String>, prompt: Option<&str>) -> Option<String> {
    let Some(custom) = prompt.map(js_trim).filter(|custom| !custom.is_empty()) else { return base };
    let block = format!("Scheduled task:\n{custom}");
    match base.as_deref().map(js_trim).filter(|base| !base.is_empty()) {
        Some(base) => Some(format!("{base}\n\n---\n{block}")),
        None => Some(block),
    }
}

/// What a fresh start composes its prompt from.
#[derive(Default)]
pub struct StartPrompt<'a> {
    pub role: Option<&'a SessionRole>,
    /// The agent's own prompt, already resolved through its profile.
    pub agent_prompt: Option<&'a str>,
    /// The prompt of the schedule that started a manager, set only by the scheduler.
    pub scheduled_prompt: Option<&'a str>,
    /// A manager's block context; read only for the manager role.
    pub manager: Option<ManagerBlock<'a>>,
    pub plan_block: Option<&'a str>,
    pub memory_digest: Option<&'a str>,
}

/// The manager block's inputs: the project facts, the pre-rendered deploy note (empty when there is none) and the ISO time of the size note.
pub struct ManagerBlock<'a> {
    pub loc: ManagerLoc<'a>,
    pub deploy_note: &'a str,
    pub measured_at: &'a str,
}

/// Whether a session of this RESOLVED role gets the current-plan block: a manager or a worker, no other.
pub fn takes_plan_block(role: Option<&SessionRole>) -> bool {
    matches!(role, Some(SessionRole::Manager | SessionRole::Worker))
}

/// The composed prompt, or `None` for a plain agent with no prompt and no block (nothing to deliver).
pub fn compose_start_prompt(input: &StartPrompt<'_>) -> Option<String> {
    let base = match (input.role, &input.manager) {
        (Some(SessionRole::Manager), Some(block)) => {
            Some(compose_manager_prompt(input.agent_prompt, &block.loc, block.deploy_note, block.measured_at))
        }
        _ => input.agent_prompt.map(str::to_owned),
    };
    let base = append_scheduled_prompt(base, input.scheduled_prompt);
    let with_plan = match input.plan_block.filter(|plan| takes_plan_block(input.role) && !plan.is_empty()) {
        Some(plan) => Some(append_block(base.as_deref().unwrap_or_default(), Some(plan))),
        None => base,
    };
    match input.memory_digest.filter(|digest| !digest.is_empty()) {
        Some(digest) => Some(append_block(with_plan.as_deref().unwrap_or_default(), Some(digest))),
        None => with_plan,
    }
}

#[cfg(test)]
mod tests;
