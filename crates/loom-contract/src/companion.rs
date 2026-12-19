//! Companion routes, bindings, allowlisted senders and run configs, and the Telegram chat-id rules every writer shares.

use serde::{Deserialize, Serialize};

use crate::enums::ChatScope;
use crate::number::parse_js_number;
use crate::secret::Secret;

pub const TELEGRAM_CHANNEL: &str = "telegram";

/// A negative integer chat id is a Telegram group. Only ever a reason to suppress outbound, never to refuse inbound.
pub fn is_likely_group_telegram_chat_id(channel: &str, chat_id: &str) -> bool {
    channel == TELEGRAM_CHANNEL && {
        let id = parse_js_number(chat_id);
        id.is_finite() && id < 0.0
    }
}

/// No private Telegram chat id is ever non-numeric, so a dm-scope binding on one is refused, not flagged.
pub fn is_non_numeric_telegram_chat_id(channel: &str, chat_id: &str) -> bool {
    channel == TELEGRAM_CHANNEL && !parse_js_number(chat_id).is_finite()
}

pub fn invalid_telegram_chat_id_message(channel: &str, chat_id: &str) -> String {
    let shown = serde_json::to_string(chat_id).unwrap_or_default();
    format!(
        "a dm-scope {channel} binding's chatId must be numeric (Telegram's private-chat id scheme) — got {shown}; bind it with scope \"group\" instead, or supply the chat's real numeric id"
    )
}

/// What a pairing code grants when redeemed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GrantType {
    DmBind,
    GroupSender,
}

impl GrantType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DmBind => "dm-bind",
            Self::GroupSender => "group-sender",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionRoute {
    pub channel: String,
    pub chat_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionBinding {
    pub session_id: String,
    pub channel: String,
    pub chat_id: String,
    pub scope: ChatScope,
    pub created_at: String,
    pub flagged_non_private: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionAllowedSender {
    pub id: String,
    pub session_id: String,
    pub channel: String,
    pub sender_id: String,
    pub label: Option<String>,
    pub created_at: String,
}

/// A stored run config. It carries the envelope ciphertext of the bot token for the boot resolver, so it has no `Serialize`: a
/// REST response is built from the masked fields, never from this row.
#[derive(Debug, Clone, PartialEq)]
pub struct CompanionConfigRow {
    pub session_id: String,
    pub bot_token_blob: Secret,
    pub channel: String,
    pub allowed_chat_id: String,
    pub chat_scope: ChatScope,
    pub heartbeat_interval_minutes: i64,
    pub heartbeat_prompt: Option<String>,
    pub enabled: bool,
    pub provisioned: bool,
    pub name: String,
    pub created_at: String,
    pub updated_at: String,
    pub last_chat_reply_turn_seq: Option<i64>,
    pub zero_reply_alert_turn_seq: Option<i64>,
    pub bindings_seeded: bool,
    pub auto_recycle_on_exhaustion: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    const ODD: &[&str] = &[
        "",
        " ",
        "-0",
        "0",
        "-1001",
        " -5 ",
        "\u{feff}-5\u{a0}",
        "-1e3",
        "1e3",
        "-0x10",
        "0x10",
        "-.5",
        ".5",
        "Infinity",
        "-Infinity",
        "+Infinity",
        "NaN",
        "@chan",
        "12abc",
        "1_0",
        "-",
        "--1",
        "\u{85}-5",
    ];

    fn group(id: &str) -> bool {
        is_likely_group_telegram_chat_id(TELEGRAM_CHANNEL, id)
    }

    fn non_numeric(id: &str) -> bool {
        is_non_numeric_telegram_chat_id(TELEGRAM_CHANNEL, id)
    }

    #[test]
    fn a_negative_finite_number_is_a_likely_group_with_javascript_number_semantics() {
        for yes in ["-1", "-1001234", " -5 ", "\u{feff}-5\u{a0}", "-1e3", "-.5", "-0.1"] {
            assert!(group(yes), "{yes:?}");
        }
        for no in ["", " ", "-0", "0", "5", "1e3", "0x10", "-0x10", "Infinity", "-Infinity", "NaN", "@chan", "12abc", "-", "\u{85}-5"] {
            assert!(!group(no), "{no:?}");
        }
    }

    #[test]
    fn only_a_non_finite_number_is_non_numeric_so_blank_hex_and_exponent_forms_are_numeric() {
        for numeric in ["", " ", "-0", "0", "-1001", " -5 ", "1e3", "-1e3", "0x10", ".5", "-.5"] {
            assert!(!non_numeric(numeric), "{numeric:?}");
        }
        for not in ["@chan", "12abc", "Infinity", "-Infinity", "+Infinity", "NaN", "-0x10", "1_0", "-", "--1", "\u{85}-5"] {
            assert!(non_numeric(not), "{not:?}");
        }
    }

    #[test]
    fn a_group_id_is_never_non_numeric_and_neither_predicate_fires_off_telegram() {
        for id in ODD {
            assert!(!(group(id) && non_numeric(id)), "{id:?}");
            assert!(!is_likely_group_telegram_chat_id("in-app", id), "{id:?}");
            assert!(!is_non_numeric_telegram_chat_id("in-app", id), "{id:?}");
            assert!(!is_non_numeric_telegram_chat_id("Telegram", id), "the channel match is exact: {id:?}");
        }
    }

    #[test]
    fn a_radix_literal_that_overflows_a_double_is_infinity_so_non_numeric() {
        let huge_hex = format!("0x{}", "f".repeat(300));
        let huge_binary = format!("0b{}", "1".repeat(1100));
        for text in [huge_hex.as_str(), huge_binary.as_str()] {
            assert!(non_numeric(text), "{}", &text[..8]);
            assert!(!group(text), "{}", &text[..8]);
        }
        assert!(!non_numeric(&format!("0x{}", "f".repeat(200))), "a literal that still fits a double is numeric");
    }

    #[test]
    fn the_refusal_message_quotes_the_chat_id_as_json() {
        assert_eq!(
            invalid_telegram_chat_id_message("telegram", "@a\"b"),
            "a dm-scope telegram binding's chatId must be numeric (Telegram's private-chat id scheme) — got \"@a\\\"b\"; bind it with scope \"group\" instead, or supply the chat's real numeric id"
        );
    }

    #[test]
    fn a_config_row_debug_never_shows_the_token_ciphertext() {
        let row = CompanionConfigRow {
            session_id: "s".into(),
            bot_token_blob: Secret::from("v1:cipher"),
            channel: "telegram".into(),
            allowed_chat_id: "1".into(),
            chat_scope: ChatScope::Dm,
            heartbeat_interval_minutes: 0,
            heartbeat_prompt: None,
            enabled: true,
            provisioned: false,
            name: String::new(),
            created_at: String::new(),
            updated_at: String::new(),
            last_chat_reply_turn_seq: None,
            zero_reply_alert_turn_seq: None,
            bindings_seeded: false,
            auto_recycle_on_exhaustion: false,
        };
        assert!(!format!("{row:?}").contains("v1:cipher"));
    }
}
