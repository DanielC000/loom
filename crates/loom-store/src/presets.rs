//! Preset prompts (the global terminal action-buttons) and the suggestions that become them: pending, then adopted or
//! dismissed. Adopted and dismissed rows stay, because they back the dedupe.
//!
//! TS: `listPresetPrompts` to `dismissPresetPromptSuggestion` (db.ts 5617 to 5710). TS runs adopt as two separate writes (a
//! crash between them leaves a preset and a still-pending suggestion); here the claim and the preset are one transaction.
//! A suggestion is claimed by one `UPDATE ... WHERE status = 'pending'`, so a double adopt or dismiss has one winner.

use loom_contract::enums::SuggestionStatus;
use loom_contract::number::{js_trim, JsNumber};
use loom_contract::preset::{PresetPrompt, PresetPromptSuggestion, DEDUPED_BY_PRESET, DEDUPED_BY_SUGGESTION};
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::migrate::new_id;
use crate::repo::{exists, in_tx, query_all, Sets};
use crate::time::iso_now;
use crate::{Store, StoreError};

fn position(r: &Row<'_>) -> rusqlite::Result<JsNumber> {
    Ok(JsNumber(r.get("position")?))
}

fn preset(r: &Row<'_>) -> rusqlite::Result<PresetPrompt> {
    Ok(PresetPrompt {
        id: r.get("id")?,
        label: r.get("label")?,
        prompt: r.get("prompt")?,
        position: position(r)?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

fn suggestion(r: &Row<'_>) -> rusqlite::Result<PresetPromptSuggestion> {
    Ok(PresetPromptSuggestion {
        id: r.get("id")?,
        label: r.get("label")?,
        prompt: r.get("prompt")?,
        rationale: r.get("rationale")?,
        status: SuggestionStatus::from(r.get::<_, String>("status")?.as_str()),
        position: position(r)?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

/// A partial edit: only the fields given are written. An empty patch writes nothing, `updated_at` included.
#[derive(Debug, Clone, Default)]
pub struct PresetPatch {
    pub label: Option<String>,
    pub prompt: Option<String>,
    pub position: Option<f64>,
}

/// The outcome of a suggestion: a new pending row, or the reason it was not stored.
#[derive(Debug, Clone, PartialEq)]
pub enum Suggested {
    Fresh(PresetPromptSuggestion),
    Deduped { reason: &'static str },
}

/// The outcome of adopting a suggestion. `NotPending` carries its current status (TS: `suggestion <id> is already <status>`).
#[derive(Debug, Clone, PartialEq)]
pub enum Adopt {
    Adopted(PresetPrompt),
    NotFound,
    NotPending(SuggestionStatus),
}

/// The outcome of dismissing a suggestion. `NotPending` carries its current status (TS: `suggestion <id> is already <status>`).
#[derive(Debug, Clone, PartialEq)]
pub enum Dismiss {
    Done,
    NotFound,
    NotPending(SuggestionStatus),
}

pub(crate) fn list(conn: &Connection) -> Result<Vec<PresetPrompt>, StoreError> {
    query_all(conn, "SELECT * FROM preset_prompts ORDER BY position, rowid", [], preset)
}

pub(crate) fn get(conn: &Connection, id: &str) -> Result<Option<PresetPrompt>, StoreError> {
    Ok(conn.query_row("SELECT * FROM preset_prompts WHERE id = ?", [id], preset).optional()?)
}

/// Appends at the end: one statement, so the position it reads is the position it writes.
pub(crate) fn create(conn: &Connection, label: &str, prompt: &str) -> Result<PresetPrompt, StoreError> {
    let (id, now) = (new_id(), iso_now());
    conn.execute(
        "INSERT INTO preset_prompts (id, label, prompt, position, created_at, updated_at)
         VALUES (?1, ?2, ?3, (SELECT COALESCE(MAX(position), -1) + 1 FROM preset_prompts), ?4, ?4)",
        params![id, label, prompt, now],
    )?;
    get(conn, &id)?.ok_or(StoreError::Invariant("a preset prompt just inserted was not found"))
}

pub(crate) fn update(conn: &Connection, id: &str, patch: PresetPatch) -> Result<(), StoreError> {
    let mut sets = Sets::default();
    sets.set_opt("label", patch.label).set_opt("prompt", patch.prompt).set_opt("position", patch.position);
    if !sets.is_empty() {
        sets.set("updated_at", iso_now());
        sets.run(conn, "preset_prompts", id)?;
    }
    Ok(())
}

pub(crate) fn delete(conn: &Connection, id: &str) -> Result<(), StoreError> {
    conn.execute("DELETE FROM preset_prompts WHERE id = ?", [id])?;
    Ok(())
}

/// The pending suggestions only.
pub(crate) fn list_suggestions(conn: &Connection) -> Result<Vec<PresetPromptSuggestion>, StoreError> {
    query_all(conn, "SELECT * FROM preset_prompt_suggestions WHERE status = 'pending' ORDER BY position, rowid", [], suggestion)
}

pub(crate) fn get_suggestion(conn: &Connection, id: &str) -> Result<Option<PresetPromptSuggestion>, StoreError> {
    Ok(conn.query_row("SELECT * FROM preset_prompt_suggestions WHERE id = ?", [id], suggestion).optional()?)
}

/// Why `prompt` must not be stored again, if it must not. The text is trimmed the way JavaScript trims, but the stored
/// column is trimmed by SQLite's `TRIM`, which strips spaces only: a stored prompt with a trailing newline never matches.
pub(crate) fn duplicate_of(conn: &Connection, prompt: &str) -> Result<Option<&'static str>, StoreError> {
    let normalized = js_trim(prompt);
    if exists(conn, "SELECT 1 FROM preset_prompts WHERE TRIM(prompt) = ? LIMIT 1", [normalized])? {
        return Ok(Some(DEDUPED_BY_PRESET));
    }
    if exists(conn, "SELECT 1 FROM preset_prompt_suggestions WHERE TRIM(prompt) = ? LIMIT 1", [normalized])? {
        return Ok(Some(DEDUPED_BY_SUGGESTION));
    }
    Ok(None)
}

pub(crate) fn insert_suggestion(
    conn: &Connection,
    label: &str,
    prompt: &str,
    rationale: Option<&str>,
) -> Result<PresetPromptSuggestion, StoreError> {
    let (id, now) = (new_id(), iso_now());
    conn.execute(
        "INSERT INTO preset_prompt_suggestions (id, label, prompt, rationale, status, position, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 'pending', (SELECT COALESCE(MAX(position), -1) + 1 FROM preset_prompt_suggestions), ?5, ?5)",
        params![id, label, prompt, rationale, now],
    )?;
    get_suggestion(conn, &id)?.ok_or(StoreError::Invariant("a suggestion just inserted was not found"))
}

pub(crate) fn suggest(conn: &Connection, label: &str, prompt: &str, rationale: Option<&str>) -> Result<Suggested, StoreError> {
    in_tx(conn, |tx| match duplicate_of(tx, prompt)? {
        Some(reason) => Ok(Suggested::Deduped { reason }),
        None => Ok(Suggested::Fresh(insert_suggestion(tx, label, prompt, rationale)?)),
    })
}

enum Claimed {
    Won(PresetPromptSuggestion),
    NotFound,
    NotPending(SuggestionStatus),
}

/// Moves a pending suggestion to `to` in one statement; the row that was not pending says why.
fn claim(conn: &Connection, id: &str, to: &SuggestionStatus) -> Result<Claimed, StoreError> {
    let won = conn
        .query_row(
            "UPDATE preset_prompt_suggestions SET status = ?1, updated_at = ?2 WHERE id = ?3 AND status = 'pending' RETURNING *",
            params![to.as_str(), iso_now(), id],
            suggestion,
        )
        .optional()?;
    if let Some(s) = won {
        return Ok(Claimed::Won(s));
    }
    Ok(get_suggestion(conn, id)?.map_or(Claimed::NotFound, |s| Claimed::NotPending(s.status)))
}

pub(crate) fn adopt(conn: &Connection, id: &str) -> Result<Adopt, StoreError> {
    in_tx(conn, |tx| match claim(tx, id, &SuggestionStatus::Adopted)? {
        Claimed::Won(s) => Ok(Adopt::Adopted(create(tx, &s.label, &s.prompt)?)),
        Claimed::NotFound => Ok(Adopt::NotFound),
        Claimed::NotPending(status) => Ok(Adopt::NotPending(status)),
    })
}

pub(crate) fn dismiss(conn: &Connection, id: &str) -> Result<Dismiss, StoreError> {
    Ok(match claim(conn, id, &SuggestionStatus::Dismissed)? {
        Claimed::Won(_) => Dismiss::Done,
        Claimed::NotFound => Dismiss::NotFound,
        Claimed::NotPending(status) => Dismiss::NotPending(status),
    })
}

impl Store {
    pub async fn preset_list(&self) -> Result<Vec<PresetPrompt>, StoreError> {
        self.call(list).await
    }

    pub async fn preset_get(&self, id: String) -> Result<Option<PresetPrompt>, StoreError> {
        self.call(move |conn| get(conn, &id)).await
    }

    pub async fn preset_create(&self, label: String, prompt: String) -> Result<PresetPrompt, StoreError> {
        self.call(move |conn| create(conn, &label, &prompt)).await
    }

    pub async fn preset_update(&self, id: String, patch: PresetPatch) -> Result<(), StoreError> {
        self.call(move |conn| update(conn, &id, patch)).await
    }

    pub async fn preset_delete(&self, id: String) -> Result<(), StoreError> {
        self.call(move |conn| delete(conn, &id)).await
    }

    pub async fn suggestion_list(&self) -> Result<Vec<PresetPromptSuggestion>, StoreError> {
        self.call(list_suggestions).await
    }

    pub async fn suggestion_get(&self, id: String) -> Result<Option<PresetPromptSuggestion>, StoreError> {
        self.call(move |conn| get_suggestion(conn, &id)).await
    }

    pub async fn suggestion_suggest(&self, label: String, prompt: String, rationale: Option<String>) -> Result<Suggested, StoreError> {
        self.call(move |conn| suggest(conn, &label, &prompt, rationale.as_deref())).await
    }

    pub async fn suggestion_adopt(&self, id: String) -> Result<Adopt, StoreError> {
        self.call(move |conn| adopt(conn, &id)).await
    }

    pub async fn suggestion_dismiss(&self, id: String) -> Result<Dismiss, StoreError> {
        self.call(move |conn| dismiss(conn, &id)).await
    }
}

#[cfg(test)]
mod tests;
