//! Runs a list of companion operations (JSON on stdin) against a `Store` booted over the home named on the command line, and
//! prints one result per operation as a JSON array, in the shape the TS reference's `Db` returns once
//! `judge/tools/store-companion-compare.mjs` has normalised it. That tool drives it next to the TS `Db`.
//!
//! An operation names an earlier one by index (`of`) when it needs that operation's id (`id`, or `codeId` for a mint). A pairing
//! code is minted here with a salt and hash this example derives from a secret it remembers; a redemption presents that secret
//! (`"secret": "right"`) or a wrong one, and the verifier handed to the store is the same recomputation. Add an operation by
//! adding one arm to `run_op` here and one entry to `tsOps` in the compare tool.

use std::collections::HashMap;
use std::error::Error;
use std::io::Read;
use std::path::PathBuf;

use loom_contract::companion::{CompanionConfigRow, CompanionRoute, GrantType};
use loom_contract::companion_data::{CompanionReminder, GrantMode, VoiceReplies};
use loom_contract::enums::{ChatScope, MessageAuthor};
use loom_contract::maybe::Maybe;
use loom_contract::secret::Secret;
use loom_store::{
    BindingWrite, LockoutPolicy, NewBinding, NewCompanionConfig, NewCompanionMessage, NewGrant, NewPairingCode, NewVoicePref,
    PairingCodeRow, RedeemInput, Redeemed, Store, StoreError,
};
use serde_json::{json, Value};

fn text(op: &Value, key: &str) -> String {
    op.get(key).and_then(Value::as_str).unwrap_or_default().to_owned()
}

fn opt(op: &Value, key: &str) -> Option<String> {
    op.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn number(op: &Value, key: &str, default: i64) -> i64 {
    op.get(key).and_then(Value::as_i64).unwrap_or(default)
}

fn flag(op: &Value, key: &str, default: bool) -> bool {
    op.get(key).and_then(Value::as_bool).unwrap_or(default)
}

fn scope(op: &Value) -> ChatScope {
    ChatScope::from(opt(op, "scope").as_deref().unwrap_or("dm"))
}

/// A key absent leaves the stored value, a JSON `null` clears it, a string writes it.
fn maybe(op: &Value, key: &str) -> Maybe<String> {
    match op.get(key) {
        None => Maybe::Absent,
        Some(Value::Null) => Maybe::Null,
        Some(v) => v.as_str().map_or(Maybe::Absent, |s| Maybe::Value(s.to_owned())),
    }
}

fn grant_mode(op: &Value) -> Option<GrantMode> {
    match opt(op, "mode").as_deref() {
        Some("act") => Some(GrantMode::Act),
        Some("read") => Some(GrantMode::Read),
        _ => None,
    }
}

fn voice_mode(op: &Value) -> Option<VoiceReplies> {
    match opt(op, "voice").as_deref() {
        Some("on") => Some(VoiceReplies::On),
        Some("off") => Some(VoiceReplies::Off),
        Some("auto") => Some(VoiceReplies::Auto),
        _ => None,
    }
}

fn grant(op: &Value) -> GrantType {
    if opt(op, "grant").as_deref() == Some("group-sender") {
        GrantType::GroupSender
    } else {
        GrantType::DmBind
    }
}

/// The id an operation refers to: the id in an earlier result, `"missing"` when it names none.
fn target(op: &Value, results: &[Value]) -> String {
    let earlier = op.get("of").and_then(Value::as_u64).and_then(|i| results.get(usize::try_from(i).ok()?));
    earlier.and_then(|r| r.get("id").or_else(|| r.get("codeId"))).and_then(Value::as_str).unwrap_or("missing").to_owned()
}

fn config_json(c: &CompanionConfigRow) -> Value {
    json!({
        "sessionId": c.session_id, "botTokenBlob": c.bot_token_blob.as_str(), "channel": c.channel, "allowedChatId": c.allowed_chat_id,
        "chatScope": c.chat_scope, "heartbeatIntervalMinutes": c.heartbeat_interval_minutes, "heartbeatPrompt": c.heartbeat_prompt,
        "enabled": c.enabled, "provisioned": c.provisioned, "name": c.name, "createdAt": c.created_at, "updatedAt": c.updated_at,
        "lastChatReplyTurnSeq": c.last_chat_reply_turn_seq, "zeroReplyAlertTurnSeq": c.zero_reply_alert_turn_seq,
        "bindingsSeeded": c.bindings_seeded, "autoRecycleOnExhaustion": c.auto_recycle_on_exhaustion,
    })
}

fn binding_result(outcome: BindingWrite) -> Result<Value, serde_json::Error> {
    Ok(match outcome {
        BindingWrite::Written(binding) => serde_json::to_value(binding)?,
        BindingWrite::InvalidTelegramChatId(message) => json!({ "error": "invalid-telegram-chat-id", "message": message }),
        BindingWrite::RouteTaken => json!({ "error": "route-taken" }),
    })
}

fn redeemed_json(outcome: Redeemed) -> Value {
    match outcome {
        Redeemed::Rejected => json!({ "outcome": "rejected" }),
        Redeemed::Bound(b) => json!({
            "outcome": "bound", "sessionId": b.session_id, "channel": b.channel, "chatId": b.chat_id, "scope": b.scope,
            "flaggedNonPrivate": b.flagged_non_private,
        }),
        Redeemed::SenderAdded { session_id } => json!({ "outcome": "sender-added", "sessionId": session_id }),
    }
}

fn code_json(c: PairingCodeRow) -> Value {
    json!({
        "codeId": c.code_id, "sessionId": c.session_id, "channel": c.channel, "grantType": c.grant_type, "mintedAt": c.minted_at,
        "expiresAt": c.expires_at, "consumedAt": c.consumed_at, "consumedBy": c.consumed_by,
    })
}

fn verify(presented: &str, salt: &str, hash: &str) -> bool {
    hash == format!("{salt}|{presented}")
}

struct Run {
    store: Store,
    secrets: HashMap<String, String>,
}

impl Run {
    async fn mint_code(&mut self, op: &Value) -> Result<Value, StoreError> {
        let id = uuid::Uuid::new_v4().to_string();
        let secret = format!("secret-{id}");
        let salt = format!("salt-{id}");
        let new = NewPairingCode {
            id: id.clone(),
            hash: Secret::from(format!("{salt}|{secret}")),
            salt: Secret::from(salt),
            session_id: text(op, "session"),
            channel: text(op, "channel"),
            grant: grant(op),
            ttl_ms: number(op, "ttl", 10_000),
        };
        let expires_at = self.store.pairing_mint(new, number(op, "now", 0)).await?;
        self.secrets.insert(id.clone(), secret);
        Ok(json!({ "codeId": id, "expiresAt": expires_at }))
    }

    async fn redeem(&self, op: &Value, code_id: String) -> Result<Value, StoreError> {
        let secret =
            if text(op, "secret") == "right" { self.secrets.get(&code_id).cloned().unwrap_or_default() } else { "wrong".to_owned() };
        let input = RedeemInput {
            code_id,
            secret: Secret::from(secret),
            channel: text(op, "channel"),
            sender_id: text(op, "sender"),
            chat_id: text(op, "chatId"),
            expected: grant(op),
            binding_session_id: opt(op, "session"),
            policy: LockoutPolicy {
                max_attempts: number(op, "max", 5),
                window_ms: number(op, "window", 60_000),
                lockout_ms: number(op, "lockout", 600_000),
            },
        };
        Ok(redeemed_json(self.store.pairing_redeem(input, number(op, "now", 0), verify).await?))
    }

    async fn run_op(&mut self, op: &Value, results: &[Value]) -> Result<Value, Box<dyn Error>> {
        let id = target(op, results);
        let (session, channel) = (text(op, "session"), text(op, "channel"));
        let store = self.store.clone();
        Ok(match text(op, "op").as_str() {
            "sql" => {
                let sql = text(op, "sql");
                store.call(move |conn| conn.execute_batch(&sql).map_err(StoreError::from)).await?;
                Value::Null
            }
            "config_upsert" => {
                let new = NewCompanionConfig {
                    session_id: session,
                    bot_token_blob: Secret::from(opt(op, "token").unwrap_or_else(|| "v1:token".to_owned())),
                    channel: opt(op, "channel").unwrap_or_else(|| "telegram".to_owned()),
                    allowed_chat_id: text(op, "chatId"),
                    chat_scope: scope(op),
                    heartbeat_interval_minutes: number(op, "hb", 0),
                    heartbeat_prompt: opt(op, "prompt"),
                    enabled: flag(op, "enabled", true),
                    provisioned: op.get("provisioned").and_then(Value::as_bool),
                    name: opt(op, "name"),
                };
                config_json(&store.companion_config_upsert(new).await?)
            }
            "config_get" => store.companion_config_get(session).await?.as_ref().map_or(Value::Null, config_json),
            "config_list" => Value::Array(store.companion_config_list().await?.iter().map(config_json).collect()),
            "config_delete" => {
                store.companion_config_delete(session).await?;
                Value::Null
            }
            "auto_recycle" => Value::Bool(store.companion_auto_recycle_set(session, flag(op, "on", true)).await?),
            "reply_record" => {
                store.companion_chat_reply_record(session, number(op, "turnSeq", 0)).await?;
                Value::Null
            }
            "reply_delivered" => {
                store.companion_chat_reply_delivered(session).await?;
                Value::Null
            }
            "zero_alert" => {
                store.companion_zero_reply_alert_mark(session, number(op, "turnSeq", 0)).await?;
                Value::Null
            }
            "bind" => {
                let new = NewBinding { session_id: session, channel, chat_id: text(op, "chatId"), scope: scope(op) };
                binding_result(store.binding_upsert(new).await?)?
            }
            "bindings" => serde_json::to_value(store.binding_list().await?)?,
            "bindings_for" => serde_json::to_value(store.bindings_for_session(session).await?)?,
            "flag" => {
                store.binding_flag_non_private(session, channel).await?;
                Value::Null
            }
            "unbound_refused" => {
                store.binding_unbound_route_refused(session, channel, text(op, "chatId")).await?;
                Value::Null
            }
            "unbind" => {
                store.binding_delete(session, opt(op, "channel")).await?;
                Value::Null
            }
            "home_get" => serde_json::to_value(store.home_get(session).await?)?,
            "home_set" => {
                store.home_set(session, CompanionRoute { channel, chat_id: text(op, "chatId") }).await?;
                Value::Null
            }
            "home_clear" => {
                store.home_clear(session).await?;
                Value::Null
            }
            "sender_add" => serde_json::to_value(store.sender_add(session, channel, text(op, "senderId"), opt(op, "label")).await?)?,
            "senders" => serde_json::to_value(store.senders_list(session).await?)?,
            "sender_allowed" => Value::Bool(store.sender_allowed(session, channel, text(op, "senderId")).await?),
            "sender_remove" => {
                store.sender_remove(id).await?;
                Value::Null
            }
            "mint" => self.mint_code(op).await?,
            "redeem" => self.redeem(op, id).await?,
            "pairing_get" => store.pairing_get(id).await?.map_or(Value::Null, code_json),
            "purge" => {
                store.pairing_purge_expired(number(op, "now", 0)).await?;
                Value::Null
            }
            "grant_upsert" => {
                let new = NewGrant {
                    session_id: session,
                    capability: text(op, "capability"),
                    project_id: opt(op, "project"),
                    mode: grant_mode(op),
                    config: op.get("config").and_then(Value::as_object).cloned(),
                };
                serde_json::to_value(store.grant_upsert(new).await?)?
            }
            "grant_get" => serde_json::to_value(store.grant_get(session, text(op, "capability"), opt(op, "project")).await?)?,
            "grants" => serde_json::to_value(store.grants_for_session(session).await?)?,
            "grant_delete" => {
                store.grant_delete(session, text(op, "capability"), opt(op, "project")).await?;
                Value::Null
            }
            "grants_delete" => {
                store.grants_delete_for_session(session).await?;
                Value::Null
            }
            "reminder_insert" => {
                let new = CompanionReminder {
                    id: text(op, "rid"),
                    session_id: session,
                    cron: text(op, "cron"),
                    prompt: text(op, "prompt"),
                    label: opt(op, "label"),
                    route: op.get("route").and_then(|route| serde_json::from_value(route.clone()).ok()),
                    enabled: flag(op, "enabled", true),
                    created_at: text(op, "createdAt"),
                };
                store.reminder_insert(new).await?;
                Value::Null
            }
            "reminder_get" => serde_json::to_value(store.reminder_get(text(op, "rid")).await?)?,
            "reminders" => serde_json::to_value(store.reminders_for_session(session).await?)?,
            "reminders_enabled" => serde_json::to_value(store.reminders_enabled(opt(op, "session")).await?)?,
            "reminder_delete" => {
                store.reminder_delete(text(op, "rid")).await?;
                Value::Null
            }
            "reminder_enable" => {
                store.reminder_set_enabled(text(op, "rid"), flag(op, "on", true)).await?;
                Value::Null
            }
            "reminder_clear_route" => {
                store.reminder_clear_route(text(op, "rid")).await?;
                Value::Null
            }
            "voice_upsert" => {
                let new = NewVoicePref {
                    session_id: session,
                    channel,
                    chat_id: text(op, "chatId"),
                    sender_id: opt(op, "senderId"),
                    stt_lang: maybe(op, "sttLang"),
                    tts_lang: maybe(op, "ttsLang"),
                    tts_voice: maybe(op, "ttsVoice"),
                    voice_replies: voice_mode(op),
                };
                serde_json::to_value(store.voice_upsert(new).await?)?
            }
            "voice_get" => serde_json::to_value(store.voice_get(session, channel, text(op, "chatId"), opt(op, "senderId")).await?)?,
            "voices" => serde_json::to_value(store.voices_for_session(session).await?)?,
            "msg_insert" => {
                let new = NewCompanionMessage {
                    id: text(op, "mid"),
                    session_id: session,
                    channel,
                    chat_id: text(op, "chatId"),
                    author: MessageAuthor::from(text(op, "author").as_str()),
                    text: text(op, "text"),
                    created_at: text(op, "createdAt"),
                    via_voice: flag(op, "viaVoice", false),
                    proactive: flag(op, "proactive", false),
                };
                store.message_insert(new).await?;
                Value::Null
            }
            "msgs" => serde_json::to_value(store.messages_list(session, channel).await?)?,
            "latest_user" => serde_json::to_value(store.message_latest_user_at(session, channel).await?)?,
            "msgs_all" => serde_json::to_value(store.messages_list_all(session).await?)?,
            "msgs_current" => serde_json::to_value(store.messages_list_current(session).await?)?,
            "msgs_conv" => serde_json::to_value(store.messages_list_for_conversation(session, number(op, "seq", 0)).await?)?,
            "convs" => serde_json::to_value(store.conversations_list(session).await?)?,
            "conv_new" => {
                store.conversation_new(session).await?;
                Value::Null
            }
            "msgs_clear" => {
                store.messages_clear(session, channel).await?;
                Value::Null
            }
            "last_delivery" => serde_json::to_value(store.message_last_delivery(session).await?)?,
            other => json!({ "error": format!("unknown op {other}") }),
        })
    }
}

async fn run(home: PathBuf, ops: Vec<Value>) -> Result<Vec<Value>, Box<dyn Error>> {
    let mut run = Run { store: Store::boot(&home).await?, secrets: HashMap::new() };
    let mut results: Vec<Value> = Vec::new();
    for op in &ops {
        let result = run.run_op(op, &results).await?;
        results.push(result);
    }
    Ok(results)
}

fn main() -> Result<(), Box<dyn Error>> {
    let home = PathBuf::from(std::env::args().nth(1).ok_or("usage: companion <home> < ops.json")?);
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input)?;
    let ops: Vec<Value> = serde_json::from_str(&input)?;
    let results = tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(run(home, ops))?;
    println!("{}", serde_json::to_string(&results)?);
    Ok(())
}
