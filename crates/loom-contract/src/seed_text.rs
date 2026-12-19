//! The prompts and the checklist the boot seeders write. TS: `setup/seed.ts` and `platform/seed.ts` (the prompt constants, their `*_PRIOR_VALUES`
//! lists, `SETUP_CHECKLIST`, `PLATFORM_AGENTS`, `PLATFORM_PROMPT_REFRESH`, `PLATFORM_PROMPT_MIGRATION_KEY`).
//!
//! The text is the generated `seed_text.json` (`tests/gen-seed-text.mjs`, which cuts each constant out of the reference source), embedded whole:
//! nothing here is copied by hand, and `gen-seed-text.mjs --check` fails when the file is stale.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use serde::Deserialize;

/// A prompt's current text and every text Loom shipped before it, byte for byte.
#[derive(Debug, Default, Deserialize)]
pub struct Prompt {
    pub current: String,
    pub prior: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct ChecklistCard {
    pub title: String,
    pub body: String,
}

#[derive(Debug, Default, Deserialize)]
pub struct SetupText {
    pub assistant: Prompt,
    pub lead: Prompt,
    pub auditor: Prompt,
    pub companion: Prompt,
    pub checklist: Vec<ChecklistCard>,
}

#[derive(Debug, Default, Deserialize)]
pub struct PlatformAgent {
    pub name: String,
    #[serde(rename = "profileName")]
    pub profile_name: String,
    #[serde(rename = "startupPrompt")]
    pub startup_prompt: String,
}

/// An agent's prompt before and after the phase note was stripped.
#[derive(Debug, Default, Deserialize)]
pub struct Refresh {
    pub prior: String,
    pub clean: String,
}

#[derive(Debug, Default, Deserialize)]
pub struct PlatformText {
    pub lead: Prompt,
    pub audit: Prompt,
    #[serde(rename = "migrationKey")]
    pub migration_key: String,
    pub agents: Vec<PlatformAgent>,
    pub refresh: BTreeMap<String, Refresh>,
}

#[derive(Debug, Default, Deserialize)]
pub struct SeedText {
    pub setup: SetupText,
    pub platform: PlatformText,
}

static TEXT: LazyLock<SeedText> = LazyLock::new(|| serde_json::from_str(include_str!("seed_text.json")).unwrap_or_default());

/// The embedded text. The file is fixed at compile time and `embedded_text_parses_and_is_complete` fails if it does not parse.
pub fn seed_text() -> &'static SeedText {
    &TEXT
}

#[cfg(test)]
mod tests;
