//! Companion capability grants, reminders, voice preferences and chat history.

use serde::Serialize;
use serde_json::{Map, Value};

use crate::companion::CompanionRoute;
use crate::enums::MessageAuthor;

/// A `read` grant never implies `act`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum GrantMode {
    Read,
    Act,
}

impl GrantMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Act => "act",
        }
    }
}

/// A route's voice-reply mode: `off` is always text, `on` always voice, `auto` leaves it to the agent per reply.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum VoiceReplies {
    On,
    Off,
    Auto,
}

impl VoiceReplies {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::On => "on",
            Self::Off => "off",
            Self::Auto => "auto",
        }
    }
}

/// `project_id` `None` is the companion's own bound project.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionCapabilityGrant {
    pub id: String,
    pub session_id: String,
    pub capability: String,
    pub project_id: Option<String>,
    pub mode: GrantMode,
    pub config: Map<String, Value>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionReminder {
    pub id: String,
    pub session_id: String,
    pub cron: String,
    pub prompt: String,
    pub label: Option<String>,
    pub route: Option<CompanionRoute>,
    pub enabled: bool,
    pub created_at: String,
}

/// `sender_id` is `None` for a direct-message route and the per-user key inside a shared chat otherwise.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionVoicePref {
    pub session_id: String,
    pub channel: String,
    pub chat_id: String,
    pub sender_id: Option<String>,
    pub stt_lang: Option<String>,
    pub tts_lang: Option<String>,
    pub tts_voice: Option<String>,
    pub voice_replies: VoiceReplies,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionMessage {
    pub id: String,
    pub session_id: String,
    pub channel: String,
    pub chat_id: String,
    pub author: MessageAuthor,
    pub text: String,
    pub created_at: String,
    pub via_voice: bool,
    pub conversation_seq: i64,
    pub proactive: bool,
}

/// One conversation that holds at least one message; `ended_at` is `None` for the open one.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionConversationSummary {
    pub session_id: String,
    pub seq: i64,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub message_count: i64,
    pub preview: Option<String>,
}
