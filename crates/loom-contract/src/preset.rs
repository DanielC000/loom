//! Preset prompts (the global terminal action-buttons) and the suggestions that become them.

use serde::Serialize;
use serde_json::Value;

use crate::enums::SuggestionStatus;
use crate::number::{js_length, js_trim, JsNumber};

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetPrompt {
    pub id: String,
    pub label: String,
    pub prompt: String,
    pub position: JsNumber,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetPromptSuggestion {
    pub id: String,
    pub label: String,
    pub prompt: String,
    pub rationale: Option<String>,
    pub status: SuggestionStatus,
    pub position: JsNumber,
    pub created_at: String,
    pub updated_at: String,
}

pub const PRESET_LABEL_MAX: usize = 200;
pub const PRESET_PROMPT_MAX: usize = 10_000;
pub const PRESET_RATIONALE_MAX: usize = 2_000;

/// The text a preset field must carry: a string that is not blank and is at most `max` UTF-16 code units long. `None` is a field
/// the request did not send. TS: `validatePresetField` (presetValidation.ts 14).
pub fn validate_preset_field(name: &str, value: Option<&Value>, max: usize) -> Option<String> {
    let Some(Value::String(text)) = value else { return Some(format!("{name} must be a string")) };
    if js_trim(text).is_empty() {
        return Some(format!("{name} must not be empty"));
    }
    (js_length(text) > max).then(|| format!("{name} must be at most {max} characters"))
}

/// A whole suggestion: label, then prompt, then the optional rationale (absent or `null` passes). TS: `validatePresetSuggestion`.
pub fn validate_preset_suggestion(label: Option<&Value>, prompt: Option<&Value>, rationale: Option<&Value>) -> Option<String> {
    if let Some(error) =
        validate_preset_field("label", label, PRESET_LABEL_MAX).or_else(|| validate_preset_field("prompt", prompt, PRESET_PROMPT_MAX))
    {
        return Some(error);
    }
    match rationale {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => {
            (js_length(text) > PRESET_RATIONALE_MAX).then(|| format!("rationale must be at most {PRESET_RATIONALE_MAX} characters"))
        }
        Some(_) => Some("rationale must be a string".into()),
    }
}

/// What a suggestion answers when a preset already carries its text.
pub const DEDUPED_BY_PRESET: &str = "a preset prompt with this text already exists";
/// What a suggestion answers when any earlier suggestion (pending, adopted or dismissed) carries its text.
pub const DEDUPED_BY_SUGGESTION: &str = "this prompt has already been suggested";

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn field(value: Value, max: usize) -> Option<String> {
        validate_preset_field("label", Some(&value), max)
    }

    #[test]
    fn a_field_must_be_a_string_that_is_not_blank_and_within_its_bound() {
        assert_eq!(validate_preset_field("label", None, 5).as_deref(), Some("label must be a string"));
        for not_text in [json!(null), json!(5), json!(["a"]), json!({})] {
            assert_eq!(field(not_text, 5).as_deref(), Some("label must be a string"));
        }
        for blank in ["", "  ", "\t\n\u{a0}\u{feff}"] {
            assert_eq!(field(json!(blank), 5).as_deref(), Some("label must not be empty"), "{blank:?}");
        }
        assert_eq!(field(json!("\u{85}"), 5), None, "U+0085 is not JavaScript whitespace, so it is text");
        assert_eq!(field(json!("abcde"), 5), None);
        assert_eq!(field(json!("abcdef"), 5).as_deref(), Some("label must be at most 5 characters"));
    }

    #[test]
    fn the_bound_counts_utf16_code_units_and_the_text_is_not_trimmed_first() {
        assert_eq!(field(json!("\u{1F600}\u{1F600}"), 4), None);
        assert_eq!(field(json!("\u{1F600}\u{1F600}"), 3).as_deref(), Some("label must be at most 3 characters"));
        assert!(field(json!("  ab  "), 5).is_some(), "the untrimmed length counts");
    }

    #[test]
    fn a_suggestion_checks_label_then_prompt_then_the_rationale() {
        let ok = json!("x");
        let rationale_ok = json!("r");
        assert_eq!(validate_preset_suggestion(Some(&ok), Some(&ok), None), None);
        assert_eq!(validate_preset_suggestion(Some(&ok), Some(&ok), Some(&json!(null))), None);
        assert_eq!(validate_preset_suggestion(Some(&ok), Some(&ok), Some(&rationale_ok)), None);
        assert_eq!(validate_preset_suggestion(None, None, None).as_deref(), Some("label must be a string"));
        assert_eq!(validate_preset_suggestion(Some(&ok), None, Some(&json!(1))).as_deref(), Some("prompt must be a string"));
        assert_eq!(validate_preset_suggestion(Some(&ok), Some(&ok), Some(&json!(1))).as_deref(), Some("rationale must be a string"));
        let long = json!("r".repeat(PRESET_RATIONALE_MAX + 1));
        assert_eq!(
            validate_preset_suggestion(Some(&ok), Some(&ok), Some(&long)).as_deref(),
            Some("rationale must be at most 2000 characters")
        );
        assert_eq!(validate_preset_suggestion(Some(&ok), Some(&ok), Some(&json!("r".repeat(PRESET_RATIONALE_MAX)))), None);
    }
}
