// Usage: node judge/tools/store-companion-mutate.mjs <mutant id|all|list> [--root <tree>] [--apply]
// `--apply` writes ONE mutant and leaves it, without running anything: for a throwaway copy, to build the differential's Rust side from a known-bad tree.
// Card 1d07d071: applies ONE source mutant of the loom-store companion repositories to a tree, runs the companion unit tests
// (`cargo test -p loom-store --lib -- companion_bindings::tests companion_senders::tests companion_pairing::tests companion_config::tests lockout::tests
// companion_grants::tests companion_reminders::tests companion_voice::tests companion_messages::tests`)
// and restores the file. A mutant is RED (killed) only when the run fails AND the test it names (`kills`, a substring of a test name) is among the failures; a
// failure elsewhere is WRONG-TEST, not a kill. `all` prints one verdict line per mutant.
// A mutant is a list of exact-once text edits in one file (a CRLF checkout is handled); an edit that does not match exactly once is an ERROR, not a verdict.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const B = "crates/loom-store/src/companion_bindings.rs";
const P = "crates/loom-store/src/companion_pairing.rs";
const S = "crates/loom-store/src/companion_senders.rs";
const C = "crates/loom-store/src/companion_config.rs";
const L = "crates/loom-store/src/lockout.rs";
const GR = "crates/loom-store/src/companion_grants.rs";
const RM = "crates/loom-store/src/companion_reminders.rs";
const VO = "crates/loom-store/src/companion_voice.rs";
const MS = "crates/loom-store/src/companion_messages.rs";

const GATE = "if is_locked_out(attempt.as_ref(), now_ms) {";
const TAKEOVER = "if prior.is_some_and(|chat_id| chat_id != input.chat_id) {";
const VERIFY = "&& verify(input.secret.as_str(), code.code_salt.as_str(), code.code_hash.as_str());";
const TABLE = "every_rejected_cause_is_the_same_reply";
const HOME_CLEAR = "companion_bindings::home_clear(tx, session_id)";

const MUTANTS = {
  "drop-consume": { file: P, kills: "a_valid_dm_bind_binds_the_session_consumes_the_code", edits: [["consumed_by = ? WHERE code_id = ?\"", "consumed_by = ? WHERE code_id = ? AND 0\""]] },
  "drop-lockout-gate": { file: P, kills: "five_failures_lock_the_sender_out", edits: [[GATE, "if false && is_locked_out(attempt.as_ref(), now_ms) {"]] },
  "skip-failure-bump": { file: P, kills: TABLE, edits: [["record_failure(conn, input, now_ms, attempt.as_ref())?;", "let _ = &attempt;"]] },
  "bump-on-locked-out": { file: P, kills: TABLE, edits: [[GATE, "if is_locked_out(attempt.as_ref(), now_ms) && record_failure(conn, input, now_ms, attempt.as_ref()).is_ok() {"]] },
  "bump-on-takeover": { file: P, kills: TABLE, edits: [[TAKEOVER, "if prior.is_some_and(|chat_id| chat_id != input.chat_id) && record_failure(conn, input, now_ms, None).is_ok() {"]] },
  "drop-group-sender-session-check": {
    file: P,
    kills: TABLE,
    edits: [["(Some(session), _) => code.session_id == *session,", "(Some(session), GrantType::DmBind) => code.session_id == *session,\n        (Some(_), GrantType::GroupSender) => true,"]],
  },
  "group-sender-without-a-session-passes": { file: P, kills: TABLE, edits: [["(None, GrantType::GroupSender) => false,", "(None, GrantType::GroupSender) => true,"]] },
  "drop-channel-check": { file: P, kills: TABLE, edits: [["&& code.channel == input.channel", "&& true"]] },
  "drop-grant-type-check": { file: P, kills: TABLE, edits: [["&& code.grant_type == input.expected.as_str()", "&& true"]] },
  "drop-expiry-check": { file: P, kills: TABLE, edits: [["&& now_ms < code.expires_at", "&& true"]] },
  "expiry-boundary-is-inclusive": { file: P, kills: "a_code_redeems_up_to_the_millisecond_before_its_expiry", edits: [["&& now_ms < code.expires_at", "&& now_ms <= code.expires_at"]] },
  "drop-consumed-check": { file: P, kills: TABLE, edits: [["let valid = code.consumed_at.is_none()", "let valid = true"]] },
  "verifier-never-called": { file: P, kills: "the_verifier_runs_once_inside_the_transaction", edits: [[VERIFY, "&& { let _ = &verify; true };"]] },
  "verifier-false-is-ignored": {
    file: P,
    kills: "a_verifier_that_refuses_rejects",
    edits: [[VERIFY, "&& { let _ = verify(input.secret.as_str(), code.code_salt.as_str(), code.code_hash.as_str()); true };"]],
  },
  "drop-takeover-refusal": { file: P, kills: TABLE, edits: [[TAKEOVER, "if false && prior.is_some_and(|chat_id| chat_id != input.chat_id) {"]] },
  "skip-clear-attempts-on-success": {
    file: P,
    kills: "a_valid_dm_bind_binds_the_session",
    edits: [["DELETE FROM companion_pairing_attempts WHERE channel = ? AND sender_id = ?\"", "DELETE FROM companion_pairing_attempts WHERE channel = ? AND sender_id = ? AND 0\""]],
  },
  "redeem-without-a-transaction": {
    file: P,
    kills: "a_failure_after_the_grant_was_written_rolls_the_whole_redemption_back",
    edits: [["in_tx(conn, |tx| claim(tx, input, now_ms, verify))", "claim(conn, input, now_ms, verify)"]],
  },
  "mint-without-purge": { file: P, kills: "minting_first_purges", edits: [["purge_expired(tx, now_ms)?;", "let _ = now_ms;"]] },
  "clear-the-flag-on-a-same-route-rebind": {
    file: B,
    kills: "a_same_route_rebind_keeps_a_runtime_flag",
    edits: [["let kept_flag = same_route && before.as_ref().is_some_and(|b| b.flagged != 0);", "let kept_flag = false;"]],
  },
  "drop-dm-scope-numeric-refusal": {
    file: B,
    kills: "a_dm_scope_telegram_chat_id_that_is_not_numeric_is_refused",
    edits: [["if dm && is_non_numeric_telegram_chat_id(&new.channel, &new.chat_id) {", "if false && dm && is_non_numeric_telegram_chat_id(&new.channel, &new.chat_id) {"]],
  },
  "drop-bindings-seeded-mark": { file: B, kills: "bindings_seeded_is_set_only_by_a_successful_write", edits: [["WHERE session_id = ? AND bindings_seeded = 0\",", "WHERE session_id = ? AND bindings_seeded = 0 AND 0\","]] },
  "drop-per-channel-cascade": {
    file: B,
    kills: "unbinding_one_channel_clears",
    edits: [
      ["[&str; 3]", "[&str; 1]"],
      ["[\"companion_bindings\", \"companion_allowed_senders\", \"companion_pairing_codes\"];", "[\"companion_bindings\"];"],
    ],
  },
  "skip-full-unbind-grant-cascade": {
    file: B,
    kills: "a_full_unbind_clears_every_channel",
    edits: [
      ["[&str; 4]", "[&str; 3]"],
      [", \"companion_capability_grants\"];", "];"],
    ],
  },
  "a-re-add-mints-a-new-sender-id": { file: S, kills: "a_re_add_keeps_the_id_and_creation_time", edits: [["Some((id, created_at)) => (id, created_at.unwrap_or_else(iso_now)),", "Some((_, created_at)) => (new_id(), created_at.unwrap_or_else(iso_now)),"]] },
  "a-config-update-rederives-bindings-seeded": {
    file: C,
    kills: "a_first_insert_derives_bindings_seeded",
    edits: [["Some(b) => b.bindings_seeded == 1,", "Some(_) => exists(tx, \"SELECT 1 FROM companion_bindings WHERE session_id = ?\", [new.session_id.as_str()])?,"]],
  },
  "provisioned-is-not-preserved": {
    file: C,
    kills: "provisioned_and_name_are_kept_when_omitted",
    edits: [["new.provisioned.unwrap_or_else(|| before.as_ref().is_some_and(|b| b.provisioned == 1))", "new.provisioned.unwrap_or(false)"]],
  },
  "name-is-not-preserved": {
    file: C,
    kills: "provisioned_and_name_are_kept_when_omitted",
    edits: [["new.name.clone().or_else(|| before.as_ref().and_then(|b| b.name.clone())).unwrap_or_default()", "new.name.clone().unwrap_or_default()"]],
  },
  "config-delete-clears-the-pairing-attempts": {
    file: C,
    kills: "deleting_a_config_cascades_to_routing",
    edits: [[HOME_CLEAR, "{ tx.execute(\"DELETE FROM companion_pairing_attempts\", [])?; companion_bindings::home_clear(tx, session_id) }"]],
  },
  "config-delete-keeps-the-home-key": { file: C, kills: "deleting_a_config_cascades_to_routing", edits: [[HOME_CLEAR, "Ok(())"]] },
  "lockout-window-edge-is-exclusive": { file: L, kills: "failures_inside_the_window_accumulate", edits: [["now_ms.saturating_sub(s.window_start) <= policy.window_ms", "now_ms.saturating_sub(s.window_start) < policy.window_ms"]] },
  "lockout-needs-one-strike-more": { file: L, kills: "a_single_strike_policy_locks_on_the_first_failure", edits: [["(attempts >= policy.max_attempts)", "(attempts > policy.max_attempts)"]] },
  "lockout-lasts-through-its-instant": { file: L, kills: "a_lock_ends_exactly_at_its_instant", edits: [[".is_some_and(|until| now_ms < until)", ".is_some_and(|until| now_ms <= until)"]] },
  "grant-null-key-uses-equals": { file: GR, kills: "a_null_project_grant_is_found_updated_and_deleted_by_its_null_key", edits: [["AND project_id IS ?3\";", "AND project_id = ?3\";"]] },
  "grant-upsert-without-the-read": {
    file: GR,
    kills: "racing_upserts_of_a_null_project_grant_leave_one_row",
    edits: [["let existing = get(tx, &new.session_id, &new.capability, new.project_id.as_deref())?;", "let existing: Option<CompanionCapabilityGrant> = None;"]],
  },
  "grant-upsert-resets-an-omitted-mode": {
    file: GR,
    kills: "a_re_upsert_keeps_the_id_and_creation_time",
    edits: [["new.mode.or_else(|| existing.as_ref().map(|e| e.mode)).unwrap_or(GrantMode::Read)", "new.mode.unwrap_or(GrantMode::Read)"]],
  },
  "grant-upsert-resets-an-omitted-config": {
    file: GR,
    kills: "a_re_upsert_keeps_the_id_and_creation_time",
    edits: [["new.config.clone().or_else(|| existing.as_ref().map(|e| e.config.clone())).unwrap_or_default()", "new.config.clone().unwrap_or_default()"]],
  },
  "grant-re-upsert-mints-a-new-id": {
    file: GR,
    kills: "a_re_upsert_keeps_the_id_and_creation_time",
    edits: [["existing.as_ref().map_or_else(new_id, |e| e.id.clone())", "new_id()"]],
  },
  "grants-delete-for-session-ignores-the-session": {
    file: GR,
    kills: "a_session_delete_clears_only_its_own",
    edits: [["\"DELETE FROM companion_capability_grants WHERE session_id = ?\", [session_id]", "\"DELETE FROM companion_capability_grants WHERE session_id = ? OR 1\", [session_id]"]],
  },
  "reminder-enabled-list-ignores-the-session": {
    file: RM,
    kills: "the_enabled_list_is_scoped_to_one_session",
    edits: [["(?1 IS NULL OR session_id = ?1)", "(?1 IS NULL OR session_id = ?1 OR 1)"]],
  },
  "reminder-clear-route-clears-every-route": {
    file: RM,
    kills: "clearing_a_route_clears_only_that_reminders_route",
    edits: [["\"UPDATE companion_reminders SET route = NULL WHERE id = ?\"", "\"UPDATE companion_reminders SET route = NULL WHERE id = ? OR 1\""]],
  },
  "reminder-set-enabled-sets-every-reminder": {
    file: RM,
    kills: "enabling_and_deleting_touch_only_the_named_reminder",
    edits: [["\"UPDATE companion_reminders SET enabled = ? WHERE id = ?\"", "\"UPDATE companion_reminders SET enabled = ? WHERE id = ? OR 1\""]],
  },
  "voice-upsert-overwrites-an-omitted-field": { file: VO, kills: "a_partial_upsert_keeps_every_field_it_does_not_supply", edits: [["Maybe::Absent => stored,", "Maybe::Absent => None,"]] },
  "voice-upsert-resets-an-omitted-mode": {
    file: VO,
    kills: "a_partial_upsert_keeps_every_field_it_does_not_supply",
    edits: [[".or_else(|| before.as_ref().map(|b| b.voice_replies)).unwrap_or(VoiceReplies::Off)", ".unwrap_or(VoiceReplies::Off)"]],
  },
  "voice-upsert-resets-the-creation-time": {
    file: VO,
    kills: "a_partial_upsert_keeps_every_field_it_does_not_supply",
    edits: [["created_at: before.as_ref().map_or_else(|| now.clone(), |b| b.created_at.clone()),", "created_at: now.clone(),"]],
  },
  "voice-upsert-without-the-read": {
    file: VO,
    kills: "racing_partial_upserts_of_different_fields_all_survive",
    edits: [["let before = get(tx, &new.session_id, &new.channel, &new.chat_id, new.sender_id.as_deref())?;", "let before: Option<CompanionVoicePref> = None;"]],
  },
  "voice-legacy-integer-mode-reads-off": { file: VO, kills: "a_stored_reply_mode_reads_as_on_off_or_auto", edits: [["Cell::Integer(1) => VoiceReplies::On,", "Cell::Integer(1) => VoiceReplies::Off,"]] },
  "message-insert-never-reuses-the-open-conversation": {
    file: MS,
    kills: "the_first_message_opens_conversation_one_and_later_ones_reuse_it",
    edits: [["Some(seq) => Ok(seq),", "Some(_) => open_next(conn, session_id, &iso_now()),"]],
  },
  "drop-the-new-conversation-no-op-guard": { file: MS, kills: "new_with_nothing_sent_reuses_the_empty_open_conversation", edits: [["if empty_open {", "if false && empty_open {"]] },
  "new-conversation-leaves-the-old-one-open": {
    file: MS,
    kills: "a_new_conversation_closes_the_open_one_and_opens_the_next",
    edits: [["SET ended_at = ? WHERE session_id = ? AND ended_at IS NULL\"", "SET ended_at = ? WHERE session_id = ? AND ended_at IS NULL AND 0\""]],
  },
  "drop-conversation-eviction": { file: MS, kills: "the_oldest_conversations_are_evicted_once_more_than_twenty_are_held", edits: [["prune_old_conversations(tx, session_id)", "Ok(())"]] },
  "retention-cap-is-twenty-one": {
    file: MS,
    kills: "the_oldest_conversations_are_evicted_once_more_than_twenty_are_held",
    edits: [["const MAX_RETAINED_CONVERSATIONS: i64 = 20;", "const MAX_RETAINED_CONVERSATIONS: i64 = 21;"]],
  },
  "ring-buffer-keeps-one-too-many": { file: MS, kills: "the_ring_buffer_keeps_the_newest_200", edits: [["const MAX_MESSAGES: i64 = 200;", "const MAX_MESSAGES: i64 = 201;"]] },
  "ring-buffer-keeps-one-too-few": { file: MS, kills: "the_ring_buffer_keeps_the_newest_200", edits: [["const MAX_MESSAGES: i64 = 200;", "const MAX_MESSAGES: i64 = 199;"]] },
  "drop-the-ring-prune": {
    file: MS,
    kills: "the_ring_buffer_keeps_the_newest_200",
    edits: [["AND conversation_seq = ?3 AND id NOT IN (", "AND conversation_seq = ?3 AND 0 AND id NOT IN ("]],
  },
  "ring-buffer-spans-channels": {
    file: MS,
    kills: "the_ring_buffer_keeps_the_newest_200",
    edits: [["AND channel = ?2 AND conversation_seq = ?3 AND id NOT IN (", "AND conversation_seq = ?3 AND id NOT IN ("]],
  },
  "conversation-list-includes-empty-conversations": {
    file: MS,
    kills: "the_conversation_list_is_newest_first_skips_empty_ones",
    edits: [["JOIN companion_messages m ON", "LEFT JOIN companion_messages m ON"]],
  },
  "conversation-preview-is-the-last-message": {
    file: MS,
    kills: "the_conversation_list_is_newest_first_skips_empty_ones",
    edits: [["ORDER BY created_at, rowid LIMIT 1) AS preview", "ORDER BY created_at DESC, rowid DESC LIMIT 1) AS preview"]],
  },
  "preview-counts-characters-not-utf16-units": {
    file: MS,
    kills: "a_preview_collapses_javascript_whitespace_and_cuts_at_120_utf16_units",
    edits: [
      [
        "let cut = String::from_utf16_lossy(&one_line.encode_utf16().take(PREVIEW_MAX_UTF16).collect::<Vec<_>>());",
        "let cut: String = one_line.chars().take(PREVIEW_MAX_UTF16).collect();",
      ],
    ],
  },
  "preview-never-truncates": {
    file: MS,
    kills: "a_preview_collapses_javascript_whitespace_and_cuts_at_120_utf16_units",
    edits: [["if js_length(&one_line) <= PREVIEW_MAX_UTF16 {", "if true {"]],
  },
  "preview-keeps-newlines": {
    file: MS,
    kills: "a_preview_collapses_javascript_whitespace_and_cuts_at_120_utf16_units",
    edits: [["text.split(is_js_space)", "text.split(' ')"]],
  },
  "last-delivery-ignores-the-author": {
    file: MS,
    kills: "the_last_delivery_is_the_newest_companion_reply",
    edits: [["WHERE session_id = ? AND author = 'companion' ORDER BY", "WHERE session_id = ? ORDER BY"]],
  },
  "latest-user-time-reads-companion-rows": { file: MS, kills: "the_latest_user_time_reads_only_the_owners_rows", edits: [["AND author = 'user'\",", "\","]] },
  "verifier-arguments-in-the-wrong-order": {
    file: P,
    kills: "the_verifier_runs_once_inside_the_transaction",
    edits: [[VERIFY, "&& verify(code.code_salt.as_str(), input.secret.as_str(), code.code_hash.as_str());"]],
  },
  "any-constraint-failure-is-a-taken-route": {
    file: B,
    kills: "only_a_taken_route_is_an_answer",
    edits: [["f.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE", "f.code == rusqlite::ErrorCode::ConstraintViolation"]],
  },
  "lockout-arithmetic-wraps": {
    file: L,
    kills: "extreme_stored_values_saturate",
    edits: [["now_ms.saturating_add(policy.lockout_ms)", "now_ms.wrapping_add(policy.lockout_ms)"]],
  },
  "clear-ignores-the-channel": {
    file: MS,
    kills: "clearing_a_channel_removes_only_its_messages",
    edits: [["\"DELETE FROM companion_messages WHERE session_id = ? AND channel = ?\"", "\"DELETE FROM companion_messages WHERE session_id = ? AND (channel = ? OR 1)\""]],
  },
};

const args = process.argv.slice(2);
const id = args[0];
const root = path.resolve(args.includes("--root") ? args[args.indexOf("--root") + 1] : ".");

if (id === "list" || !id) {
  for (const k of Object.keys(MUTANTS)) console.log(k);
  process.exit(0);
}

function run(name) {
  const m = MUTANTS[name];
  const target = path.join(root, m.file);
  const original = fs.readFileSync(target, "utf8");
  const crlf = original.includes("\r\n");
  const eol = (text) => (crlf ? text.replaceAll("\n", "\r\n") : text);
  let mutated = original;
  for (const [from, to] of m.edits) {
    if (mutated.split(eol(from)).length !== 2) return { name, error: `an edit must match exactly once in ${m.file}: ${from.slice(0, 60)}` };
    mutated = mutated.replace(eol(from), () => eol(to));
  }
  fs.writeFileSync(target, mutated);
  if (args.includes("--apply")) return { name, applied: true };
  try {
    const filters = ["companion_bindings::tests", "companion_senders::tests", "companion_pairing::tests", "companion_config::tests", "lockout::tests", "companion_grants::tests", "companion_reminders::tests", "companion_voice::tests", "companion_messages::tests"];
    const r = spawnSync("cargo", ["test", "-p", "loom-store", "--lib", "-j", "4", "--no-fail-fast", "--", ...filters, "--test-threads=2"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
    const text = `${r.stdout}${r.stderr}`;
    const failing = [...new Set([...text.matchAll(/^test (\S+) \.\.\. FAILED$/gm)].map((x) => x[1]))];
    return { name, status: r.status, failing, kills: m.kills, brokeBuild: /^error: could not compile/m.test(text) };
  } finally {
    fs.writeFileSync(target, original);
  }
}

const names = id === "all" ? Object.keys(MUTANTS) : [id];
let notKilled = 0;
for (const name of names) {
  if (!MUTANTS[name]) {
    console.error(`unknown mutant ${name}`);
    process.exit(2);
  }
  const r = run(name);
  if (r.applied) {
    console.log(`APPLIED   ${name}  (left in the tree; use only on a throwaway copy)`);
  } else if (r.error) {
    console.log(`ERROR     ${name}  ${r.error}`);
    notKilled++;
  } else if (r.brokeBuild) {
    console.log(`BUILD-ERR ${name}  (the mutant did not compile; not a verdict)`);
    notKilled++;
  } else if (r.status === 0) {
    console.log(`ALIVE     ${name}`);
    notKilled++;
  } else if (!r.failing.some((t) => t.includes(r.kills))) {
    console.log(`WRONG-TEST ${name}  expected ${r.kills}, failed: ${r.failing.slice(0, 3).join(", ")}`);
    notKilled++;
  } else {
    const shown = r.failing.slice(0, 3).join(", ");
    console.log(`RED       ${name}  <- ${shown}${r.failing.length > 3 ? ` (+${r.failing.length - 3})` : ""}`);
  }
}
process.exit(notKilled === 0 ? 0 : 1);
