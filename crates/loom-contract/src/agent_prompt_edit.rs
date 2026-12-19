//! The three mutually exclusive ways an `agent_update`-shaped call can touch `startupPrompt`. TS: `agents/validate.ts` 56 (`resolveStartupPromptEdit`).
//!
//! Pure text: no store, no session, no project. Each caller keeps its own authorization around the call.

/// What the caller asked for; an absent field is `None`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PromptEdit {
    pub startup_prompt: Option<String>,
    pub append: Option<String>,
    pub replace: Option<(String, String)>,
}

/// The new prompt, `None` when no mode was given (the field stays as stored), or the refusal naming why no write may follow.
pub fn resolve_startup_prompt_edit(current: &str, edit: &PromptEdit) -> Result<Option<String>, String> {
    let given = [edit.startup_prompt.is_some(), edit.append.is_some(), edit.replace.is_some()].into_iter().filter(|g| *g).count();
    if given > 1 {
        return Err("agent_update: pass at most ONE of startupPrompt (full replace), appendToStartupPrompt (append), or replaceInStartupPrompt (mid-document edit)".into());
    }
    if let Some(appended) = &edit.append {
        return Ok(Some(if current.is_empty() { appended.clone() } else { format!("{current}\n\n{appended}") }));
    }
    let Some((old, new)) = &edit.replace else { return Ok(edit.startup_prompt.clone()) };
    if old.is_empty() {
        return Err("agent_update: replaceInStartupPrompt.old must not be empty".into());
    }
    let Some(first) = current.find(old.as_str()) else {
        return Err(
            "agent_update: replaceInStartupPrompt.old was not found in the agent's current startupPrompt (0 occurrences) — no write made"
                .into(),
        );
    };
    if current[first + old.len()..].contains(old.as_str()) {
        return Err("agent_update: replaceInStartupPrompt.old is not unique — it occurs more than once in the current startupPrompt; supply more surrounding context so it matches exactly once — no write made".into());
    }
    Ok(Some(format!("{}{new}{}", &current[..first], &current[first + old.len()..])))
}

#[cfg(test)]
mod tests;
