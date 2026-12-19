#!/usr/bin/env node
// Usage: node judge/tools/store-companion-compare.mjs [--rust-companion <path to the loom-store `companion` example>] [--ts-db <path to the built TS db.js>] [--keep]
// Card 1d07d071: runs one fixed sequence of companion operations (config, bindings, home channel, allowed senders, pairing mint and redeem with its lockout and
// refusals, capability grants, reminders, voice prefs, chat history with conversations, previews, eviction and the ring buffer) through the TS `Db` and through the Rust `Store`, each over its own fresh database, and compares every operation's result and the companion tables
// afterwards. Ids and ISO timestamps are folded, in order of first appearance; epoch-millisecond columns are compared as they are. A pairing code is minted by TS
// with its real random secret and by Rust with a derived one; the sequence says only "right" or "wrong", and each side presents its own. Needs the TS daemon built
// (`pnpm build`) and `cargo build -p loom-store --example companion`. Exit 0 = all equal.
// To extend: add operations to the table at the bottom of `ops` and one entry to `tsOps` (and one arm to examples/companion.rs).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : dflt; };
const rustCompanion = arg("--rust-companion", path.join(root, "target/debug/examples/companion" + (process.platform === "win32" ? ".exe" : "")));
const tsDb = arg("--ts-db", path.join(root, "packages/daemon/dist/db.js"));

const ops = [];
const add = (op) => ops.push(op) - 1;
const TEL = "telegram";
const bind = (session, channel, chatId, scope) => add({ op: "bind", session, channel, chatId, scope });
const mint = (session, channel, grant, ttl, now) => add({ op: "mint", session, channel, grant, ttl, now });
const redeem = (of, o) => add({ op: "redeem", of, secret: "right", channel: TEL, sender: "sender", chatId: "50", grant: "dm-bind", session: undefined, now: 5000, ...o });

add({ op: "sql", sql: "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', 't'); INSERT INTO agents (id, project_id, name) VALUES ('a', 'p', 'a'); INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, turn_seq) VALUES ('s1', 'p', 'a', '/w', 't', 't', 7);" });

// config: first insert, preserve-on-omit, reads
add({ op: "config_upsert", session: "s1", chatId: "42", provisioned: true, name: "Ann", hb: 15, prompt: "ping", token: "v1:one" });
add({ op: "config_upsert", session: "s1", chatId: "43", hb: 30 });
add({ op: "config_upsert", session: "s1", chatId: "43", provisioned: false, name: "" });
add({ op: "config_get", session: "s1" });
add({ op: "config_get", session: "ghost" });

// bindings: the write chokepoint, the seeded mark, route collision, the numeric refusal, the shape flag, same-route flag keeping
bind("s1", TEL, "42", "dm");
add({ op: "config_get", session: "s1" });
bind("s1", TEL, "43", "group");
bind("s1", "in-app", "s1", "dm");
bind("s2", TEL, "43", "dm");
bind("s2", TEL, "@chan", "dm");
bind("s2", TEL, "@chan", "group");
bind("s3", TEL, "-1001", "dm");
bind("s4", TEL, "-5", "group");
bind("s5", "in-app", "-5", "dm");
bind("s6", TEL, "", "dm");
bind("s7", TEL, "0x10", "dm");
bind("s8", TEL, "Infinity", "dm");
bind("s9", TEL, " -7 ", "dm");
add({ op: "flag", session: "s5", channel: "in-app" });
bind("s5", "in-app", "-5", "dm");
bind("s5", "in-app", "-6", "dm");
add({ op: "flag", session: "s1", channel: TEL });
bind("s1", TEL, "43", "group");
bind("s1", TEL, "43", "dm");
add({ op: "flag", session: "ghost", channel: TEL });
add({ op: "config_upsert", session: "s2", chatId: "9" });
add({ op: "config_upsert", session: "s10", chatId: "9" });
bind("s10", TEL, "77", "dm");
add({ op: "config_get", session: "s10" });
add({ op: "bindings" });
add({ op: "bindings_for", session: "s1" });
add({ op: "unbound_refused", session: "s1", channel: TEL, chatId: "7" });

// home channel
add({ op: "home_get", session: "s1" });
add({ op: "home_set", session: "s1", channel: TEL, chatId: "42" });
add({ op: "home_set", session: "s2", channel: "in-app", chatId: "s2" });
add({ op: "home_get", session: "s1" });
add({ op: "home_clear", session: "s1" });
add({ op: "home_get", session: "s1" });
add({ op: "home_get", session: "s2" });

// allowed senders
const u1 = add({ op: "sender_add", session: "s1", channel: TEL, senderId: "u1", label: "Ann" });
add({ op: "sender_add", session: "s1", channel: TEL, senderId: "u1", label: "Anne" });
add({ op: "sender_add", session: "s1", channel: TEL, senderId: "u1" });
add({ op: "sender_add", session: "s1", channel: TEL, senderId: "u2", label: "Bob" });
add({ op: "senders", session: "s1" });
add({ op: "sender_allowed", session: "s1", channel: TEL, senderId: "u1" });
add({ op: "sender_allowed", session: "s1", channel: "in-app", senderId: "u1" });
add({ op: "sender_allowed", session: "s2", channel: TEL, senderId: "u1" });
add({ op: "sender_remove", of: u1 });
add({ op: "sender_remove", of: u1 });
add({ op: "senders", session: "s1" });

// pairing: every refusal answers the same, the failed checks count a strike, locked-out / takeover / collision / invalid chat do not
const a = mint("s20", TEL, "dm-bind", 10000, 1000);
add({ op: "pairing_get", of: a });
redeem(a, { secret: "wrong", session: "s20" });
redeem(a, { now: 20000, session: "s20" });
redeem(a, { channel: "in-app", session: "s20" });
redeem(a, { grant: "group-sender", session: "s20" });
redeem(a, { session: "other" });
redeem(a, { chatId: "@chan", session: "s20" });
redeem(a, { chatId: "43", session: "s20" });
redeem(a, { chatId: "-1002", session: "s20" });
add({ op: "pairing_get", of: a });
redeem(a, { session: "s20" });
const takeover = mint("s1", TEL, "dm-bind", 10000, 1000);
redeem(takeover, { chatId: "99", session: "s1" });
add({ op: "pairing_get", of: takeover });
const group = mint("s1", TEL, "group-sender", 10000, 1000);
redeem(group, { grant: "group-sender", sender: "u9", session: "s1", chatId: "g" });
redeem(group, { grant: "group-sender", sender: "u9", session: "s1", chatId: "g" });
const failClosed = mint("s1", TEL, "group-sender", 10000, 1000);
redeem(failClosed, { grant: "group-sender", sender: "u8", chatId: "g" });
redeem(failClosed, { grant: "group-sender", sender: "u8", session: "other", chatId: "g" });
add({ op: "senders", session: "s1" });
const sameChat = mint("s21", TEL, "dm-bind", 10000, 1000);
bind("s21", TEL, "60", "dm");
redeem(sameChat, { chatId: "60", session: "s21", sender: "again" });
const noSession = mint("s22", TEL, "dm-bind", 10000, 1000);
redeem(noSession, { chatId: "61", sender: "nosession" });
const otherChannel = mint("s23", TEL, "dm-bind", 10000, 1000);
bind("s23", "in-app", "s23", "dm");
redeem(otherChannel, { chatId: "62", session: "s23", sender: "other" });

// the lockout window: three wrong secrets lock, a locked sender is rejected before any code is loaded, the lock ends at its instant
const locked = mint("s24", TEL, "dm-bind", 10000000, 1000);
for (const now of [2000, 2001, 2002]) redeem(locked, { secret: "wrong", sender: "bad", session: "s24", chatId: "70", now, max: 3, lockout: 5000 });
redeem(locked, { sender: "bad", session: "s24", chatId: "70", now: 3000, max: 3, lockout: 5000 });
redeem(locked, { sender: "bad", session: "s24", chatId: "70", now: 7001, max: 3, lockout: 5000 });
redeem(locked, { sender: "bad", session: "s24", chatId: "70", now: 7002, max: 3, lockout: 5000 });
redeem(locked, { secret: "wrong", sender: "slow", session: "s24", chatId: "70", now: 2000, window: 1000 });
redeem(locked, { secret: "wrong", sender: "slow", session: "s24", chatId: "70", now: 4000, window: 1000 });

// mint purges what expired before it; purge keeps a code expiring at the instant
const old = mint("s30", TEL, "dm-bind", 100, 0);
const edge = mint("s30", TEL, "dm-bind", 1000, 0);
mint("s30", TEL, "dm-bind", 1000, 1000);
add({ op: "pairing_get", of: old });
add({ op: "pairing_get", of: edge });
add({ op: "purge", now: 1000 });
add({ op: "pairing_get", of: edge });
add({ op: "purge", now: 1001 });
add({ op: "pairing_get", of: edge });

// unbind cascades, the grant cascade, config reply counters, config delete
add({ op: "sql", sql: "INSERT INTO companion_capability_grants (id, session_id, capability, project_id, mode, config_json, created_at) VALUES ('grant-1', 's1', 'c', NULL, 'read', '{}', 't');" });
add({ op: "unbind", session: "s1", channel: TEL });
add({ op: "bindings_for", session: "s1" });
add({ op: "senders", session: "s1" });
add({ op: "sql", sql: "INSERT INTO companion_pairing_codes (code_id, session_id, channel, grant_type, code_hash, code_salt, minted_at, expires_at) VALUES ('kept', 's1', 'in-app', 'dm-bind', 'h', 's', 0, 99999);" });
add({ op: "unbind", session: "s1" });
add({ op: "bindings_for", session: "s1" });
add({ op: "senders", session: "s1" });
add({ op: "auto_recycle", session: "s1", on: true });
add({ op: "auto_recycle", session: "ghost", on: true });
add({ op: "zero_alert", session: "s1", turnSeq: 9 });
add({ op: "config_get", session: "s1" });
add({ op: "reply_record", session: "s1", turnSeq: 5 });
add({ op: "config_get", session: "s1" });
add({ op: "zero_alert", session: "s1", turnSeq: 11 });
add({ op: "reply_delivered", session: "s1" });
add({ op: "reply_delivered", session: "ghost" });
add({ op: "config_get", session: "s1" });
add({ op: "home_set", session: "s1", channel: TEL, chatId: "42" });
add({ op: "config_upsert", session: "s1", chatId: "43", enabled: false, scope: "group" });
add({ op: "config_list" });
add({ op: "config_delete", session: "s1" });
add({ op: "config_delete", session: "s1" });
add({ op: "home_get", session: "s1" });
add({ op: "config_list" });

// capability grants: the NULL project key, preserve-on-omit, per-session reads, and the cascades from unbind and config delete
add({ op: "sql", sql: "INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, turn_seq) SELECT s, 'p', 'a', '/w', 't', 't', 0 FROM (SELECT 's90' AS s UNION SELECT 's91' UNION SELECT 's92' UNION SELECT 's93');" });
const grantOf = (o) => add({ op: "grant_upsert", session: "s90", capability: "vault-read", ...o });
grantOf({ mode: "act", config: { z: 1, a: [2] } });
grantOf({});
grantOf({ project: "p1" });
grantOf({ mode: "read", config: {} });
grantOf({ capability: "media-out", project: "p1", config: { n: null } });
add({ op: "grant_get", session: "s90", capability: "vault-read" });
add({ op: "grant_get", session: "s90", capability: "vault-read", project: "p1" });
add({ op: "grant_get", session: "s90", capability: "vault-read", project: "p2" });
add({ op: "grant_get", session: "ghost", capability: "vault-read" });
add({ op: "grants", session: "s90" });
add({ op: "grant_delete", session: "s90", capability: "vault-read" });
add({ op: "grant_delete", session: "s90", capability: "vault-read" });
add({ op: "grant_delete", session: "s90", capability: "ghost", project: "p1" });
add({ op: "grants", session: "s90" });
add({ op: "grant_upsert", session: "s91", capability: "c" });
add({ op: "unbind", session: "s91", channel: TEL });
add({ op: "grants", session: "s91" });
add({ op: "unbind", session: "s91" });
add({ op: "grants", session: "s91" });
add({ op: "config_upsert", session: "s92", chatId: "9" });
add({ op: "grant_upsert", session: "s92", capability: "c" });
add({ op: "config_delete", session: "s92" });
add({ op: "grants", session: "s92" });
add({ op: "grant_upsert", session: "s93", capability: "a" });
add({ op: "grant_upsert", session: "s93", capability: "b", project: "p" });
add({ op: "grants_delete", session: "s93" });
add({ op: "grants", session: "s93" });
add({ op: "grants", session: "s90" });

// reminders
const stampAt = (ms) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, ms)).toISOString();
const remind = (rid, session, ms, o) => add({ op: "reminder_insert", rid, session, cron: "0 9 * * *", prompt: `prompt ${rid}`, createdAt: stampAt(ms), ...o });
remind("r1", "s90", 1, { label: "Standup", route: { channel: TEL, chatId: "42" } });
remind("r2", "s90", 2, {});
remind("r3", "s91", 3, { route: { channel: "in-app", chatId: "s91" }, enabled: false });
add({ op: "reminder_get", rid: "r1" });
add({ op: "reminder_get", rid: "ghost" });
add({ op: "reminders", session: "s90" });
add({ op: "reminders_enabled" });
add({ op: "reminders_enabled", session: "s90" });
add({ op: "reminder_enable", rid: "r2", on: false });
add({ op: "reminder_enable", rid: "r3", on: true });
add({ op: "reminder_enable", rid: "ghost", on: true });
add({ op: "reminders_enabled" });
add({ op: "reminders_enabled", session: "s91" });
add({ op: "reminder_clear_route", rid: "r1" });
add({ op: "reminder_clear_route", rid: "ghost" });
add({ op: "reminder_get", rid: "r1" });
add({ op: "reminder_get", rid: "r3" });
add({ op: "reminder_delete", rid: "r2" });
add({ op: "reminder_delete", rid: "r2" });
add({ op: "reminders", session: "s90" });

// voice prefs: partial upsert, null versus absent, the empty-string sender, legacy reply modes
const voiceOf = (o) => add({ op: "voice_upsert", session: "s90", channel: TEL, chatId: "42", ...o });
voiceOf({ sttLang: "en", voice: "on" });
voiceOf({ ttsLang: "fr", ttsVoice: "amelie" });
voiceOf({ sttLang: null, voice: "auto" });
voiceOf({ senderId: "u1", sttLang: "de" });
voiceOf({});
voiceOf({ chatId: "43", voice: "off" });
add({ op: "voice_get", session: "s90", channel: TEL, chatId: "42" });
add({ op: "voice_get", session: "s90", channel: TEL, chatId: "42", senderId: "u1" });
add({ op: "voice_get", session: "s90", channel: TEL, chatId: "42", senderId: "u2" });
add({ op: "voices", session: "s90" });
add({ op: "voices", session: "s91" });
for (const set of ["1", "'1'", "0", "'loud'", "2", "'on'"]) {
  add({ op: "sql", sql: `UPDATE companion_voice_prefs SET voice_replies = ${set} WHERE chat_id = '43';` });
  add({ op: "voice_get", session: "s90", channel: TEL, chatId: "43" });
}
add({ op: "sql", sql: "UPDATE companion_voice_prefs SET voice_replies = 1 WHERE chat_id = '43';" });
voiceOf({ chatId: "43", sttLang: "es" });

// chat history: conversations, the /new no-op guard, previews, eviction at 20, the 200-row ring buffer
let tick = 10;
const say = (mid, o) => add({ op: "msg_insert", mid, session: "s90", channel: "in-app", chatId: "s90", author: "user", text: mid, createdAt: stampAt(tick++), ...o });
say("m1", { text: "  hello \n\t world  " });
say("m2", { author: "companion", viaVoice: true, proactive: true });
say("m3", { channel: TEL, chatId: "42" });
add({ op: "msgs", session: "s90", channel: "in-app" });
add({ op: "msgs", session: "s90", channel: TEL });
add({ op: "msgs_all", session: "s90" });
add({ op: "msgs_current", session: "s90" });
add({ op: "latest_user", session: "s90", channel: "in-app" });
add({ op: "latest_user", session: "s90", channel: TEL });
add({ op: "latest_user", session: "s90", channel: "nope" });
add({ op: "last_delivery", session: "s90" });
add({ op: "convs", session: "s90" });
add({ op: "conv_new", session: "s90" });
add({ op: "conv_new", session: "s90" });
add({ op: "msgs_current", session: "s90" });
add({ op: "convs", session: "s90" });
say("m4", { text: `${"😀".repeat(70)} tail` });
say("m5", { author: "companion", text: "line one\nline two" });
add({ op: "conv_new", session: "s90" });
add({ op: "conv_new", session: "s90" });
for (const seq of [1, 2, 99]) add({ op: "msgs_conv", session: "s90", seq });
add({ op: "convs", session: "s90" });
add({ op: "msgs_clear", session: "s90", channel: "in-app" });
add({ op: "msgs_clear", session: "ghost", channel: "in-app" });
add({ op: "msgs_all", session: "s90" });
add({ op: "last_delivery", session: "s90" });
add({ op: "last_delivery", session: "ghost" });
add({ op: "convs", session: "s90" });
for (let i = 1; i <= 22; i++) {
  add({ op: "msg_insert", mid: `e${i}`, session: "s91", channel: "in-app", chatId: "s91", author: "user", text: `turn ${i}`, createdAt: stampAt(tick++) });
  add({ op: "conv_new", session: "s91" });
}
add({ op: "convs", session: "s91" });
add({ op: "msgs_all", session: "s91" });
for (const text of ["a".repeat(130), "😀".repeat(70), "a  \u0085b﻿c\n\td", "x".repeat(119) + "y", "   "]) {
  add({ op: "msg_insert", mid: `p${tick}`, session: "s93", channel: "in-app", chatId: "s93", author: "user", text, createdAt: stampAt(tick++) });
  add({ op: "conv_new", session: "s93" });
}
add({ op: "convs", session: "s93" });
for (let i = 0; i < 2; i++) add({ op: "msg_insert", mid: `t${i}`, session: "s92", channel: TEL, chatId: "9", author: "user", text: `tg ${i}`, createdAt: stampAt(tick++) });
for (let i = 0; i < 205; i++) add({ op: "msg_insert", mid: `r${i}`, session: "s92", channel: "in-app", chatId: "s92", author: i % 2 ? "companion" : "user", text: `ring ${i}`, createdAt: stampAt(tick++) });
add({ op: "msgs", session: "s92", channel: "in-app" });
add({ op: "msgs", session: "s92", channel: TEL });
add({ op: "conv_new", session: "s92" });
add({ op: "msg_insert", mid: "after", session: "s92", channel: "in-app", chatId: "s92", author: "user", text: "after", createdAt: stampAt(tick++) });
add({ op: "convs", session: "s92" });
add({ op: "msgs_current", session: "s92" });

const idOf = (op, results) => {
  const r = results[op.of];
  return (r && (r.id ?? r.codeId)) ?? "missing";
};

const bound = (fn) => {
  try { return fn(); } catch (e) {
    if (e?.name === "InvalidTelegramChatIdError") return { error: "invalid-telegram-chat-id", message: e.message };
    if (e?.code === "SQLITE_CONSTRAINT_UNIQUE") return { error: "route-taken" };
    throw e;
  }
};

const codeRow = (r) => r ? { codeId: r.code_id, sessionId: r.session_id, channel: r.channel, grantType: r.grant_type, mintedAt: r.minted_at, expiresAt: r.expires_at, consumedAt: r.consumed_at, consumedBy: r.consumed_by } : null;

const tsOps = {
  sql: (db, o) => { db.db.exec(o.sql); return null; },
  config_upsert: (db, o) => db.upsertCompanionConfig({
    sessionId: o.session, botTokenBlob: o.token ?? "v1:token", channel: o.channel ?? "telegram", allowedChatId: o.chatId, chatScope: o.scope ?? "dm",
    heartbeatIntervalMinutes: o.hb ?? 0, heartbeatPrompt: o.prompt ?? null, enabled: o.enabled ?? true, provisioned: o.provisioned, name: o.name,
  }),
  config_get: (db, o) => db.getCompanionConfig(o.session) ?? null,
  config_list: (db) => db.listCompanionConfigs(),
  config_delete: (db, o) => { db.deleteCompanionConfig(o.session); return null; },
  auto_recycle: (db, o) => db.setCompanionAutoRecycle(o.session, o.on ?? true),
  reply_record: (db, o) => { db.recordCompanionChatReply(o.session, o.turnSeq ?? 0); return null; },
  reply_delivered: (db, o) => { db.recordChatReplyDelivered(o.session); return null; },
  zero_alert: (db, o) => { db.markCompanionZeroReplyAlert(o.session, o.turnSeq ?? 0); return null; },
  bind: (db, o) => bound(() => db.upsertCompanionBinding({ sessionId: o.session, channel: o.channel, chatId: o.chatId, scope: o.scope ?? "dm" })),
  bindings: (db) => db.listCompanionBindings(),
  bindings_for: (db, o) => db.getCompanionBindingsForSession(o.session),
  flag: (db, o) => { db.flagCompanionBindingNonPrivate(o.session, o.channel); return null; },
  unbound_refused: (db, o) => { db.recordCompanionUnboundRouteRefused(o.session, o.channel, o.chatId); return null; },
  unbind: (db, o) => { db.deleteCompanionBinding(o.session, o.channel); return null; },
  home_get: (db, o) => db.getCompanionHome(o.session),
  home_set: (db, o) => { db.setCompanionHome(o.session, { channel: o.channel, chatId: o.chatId }); return null; },
  home_clear: (db, o) => { db.clearCompanionHome(o.session); return null; },
  sender_add: (db, o) => db.addAllowedSender({ sessionId: o.session, channel: o.channel, senderId: o.senderId, label: o.label ?? null }),
  senders: (db, o) => db.listAllowedSenders(o.session),
  sender_allowed: (db, o) => db.isSenderAllowed(o.session, o.channel, o.senderId),
  sender_remove: (db, o, id) => { db.removeAllowedSender(id); return null; },
  mint: (db, o, id, ctx) => {
    const r = db.mintPairingCode({ sessionId: o.session, channel: o.channel, grantType: o.grant, ttlMs: o.ttl ?? 10000 }, o.now ?? 0);
    ctx.secrets.set(r.codeId, r.code.slice(r.code.indexOf(".") + 1));
    return { codeId: r.codeId, expiresAt: r.expiresAt };
  },
  redeem: (db, o, id, ctx) => db.redeemPairingCode({
    codeId: id, secret: o.secret === "right" ? (ctx.secrets.get(id) ?? "") : "wrong", channel: o.channel, senderId: o.sender, chatId: o.chatId,
    expectedGrantType: o.grant, bindingSessionId: o.session, maxAttempts: o.max ?? 5, windowMs: o.window ?? 60000, lockoutMs: o.lockout ?? 600000,
  }, o.now ?? 0),
  pairing_get: (db, o, id) => codeRow(db.getPairingCodeById(id)),
  purge: (db, o) => { db.purgeExpiredPairingCodes(o.now ?? 0); return null; },
  grant_upsert: (db, o) => db.upsertCompanionCapabilityGrant({ sessionId: o.session, capability: o.capability, projectId: o.project ?? null, mode: o.mode, config: o.config }),
  grant_get: (db, o) => db.getCompanionCapabilityGrant(o.session, o.capability, o.project ?? null),
  grants: (db, o) => db.listCompanionCapabilityGrantsForSession(o.session),
  grant_delete: (db, o) => { db.deleteCompanionCapabilityGrant(o.session, o.capability, o.project ?? null); return null; },
  grants_delete: (db, o) => { db.deleteCompanionCapabilityGrantsForSession(o.session); return null; },
  reminder_insert: (db, o) => { db.insertCompanionReminder({ id: o.rid, sessionId: o.session, cron: o.cron, prompt: o.prompt, label: o.label ?? null, route: o.route ?? null, enabled: o.enabled ?? true, createdAt: o.createdAt }); return null; },
  reminder_get: (db, o) => db.getCompanionReminder(o.rid),
  reminders: (db, o) => db.listCompanionRemindersForSession(o.session),
  reminders_enabled: (db, o) => db.listEnabledCompanionReminders(o.session),
  reminder_delete: (db, o) => { db.deleteCompanionReminder(o.rid); return null; },
  reminder_enable: (db, o) => { db.setCompanionReminderEnabled(o.rid, o.on ?? true); return null; },
  reminder_clear_route: (db, o) => { db.clearCompanionReminderRoute(o.rid); return null; },
  voice_upsert: (db, o) => db.upsertCompanionVoicePref({ sessionId: o.session, channel: o.channel, chatId: o.chatId, senderId: o.senderId ?? null, sttLang: o.sttLang, ttsLang: o.ttsLang, ttsVoice: o.ttsVoice, voiceReplies: o.voice }),
  voice_get: (db, o) => db.getCompanionVoicePref(o.session, o.channel, o.chatId, o.senderId ?? null),
  voices: (db, o) => db.listCompanionVoicePrefsForSession(o.session),
  msg_insert: (db, o) => { db.insertCompanionMessage({ id: o.mid, sessionId: o.session, channel: o.channel, chatId: o.chatId, author: o.author, text: o.text, createdAt: o.createdAt, viaVoice: o.viaVoice, proactive: o.proactive }); return null; },
  msgs: (db, o) => db.listCompanionMessages(o.session, o.channel),
  latest_user: (db, o) => db.latestCompanionUserMessageAt(o.session, o.channel),
  msgs_all: (db, o) => db.listAllCompanionMessages(o.session),
  msgs_current: (db, o) => db.listCurrentCompanionMessages(o.session),
  msgs_conv: (db, o) => db.listCompanionMessagesForConversation(o.session, o.seq),
  convs: (db, o) => db.listCompanionConversations(o.session),
  conv_new: (db, o) => { db.startNewCompanionConversation(o.session); return null; },
  msgs_clear: (db, o) => { db.clearCompanionMessages(o.session, o.channel); return null; },
  last_delivery: (db, o) => db.getLastCompanionDelivery(o.session),
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const STAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g;
/** Ids by order of first appearance, every timestamp one token; key order untouched. A secret derived from a code id folds with it. */
const fold = (value) => {
  const seen = new Map();
  const text = JSON.stringify(value ?? null).replace(UUID, (m) => { if (!seen.has(m)) seen.set(m, `<id${seen.size}>`); return seen.get(m); }).replace(STAMP, "<ts>");
  return JSON.parse(text);
};

const dump = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
    return {
      bindings: rows("SELECT session_id, channel, chat_id, scope, created_at, flagged_non_private FROM companion_bindings ORDER BY rowid"),
      senders: rows("SELECT id, session_id, channel, sender_id, label, created_at FROM companion_allowed_senders ORDER BY rowid"),
      codes: rows("SELECT code_id, session_id, channel, grant_type, minted_at, expires_at, consumed_at, consumed_by, length(code_salt) > 0 AS has_salt, length(code_hash) > 0 AS has_hash FROM companion_pairing_codes ORDER BY rowid"),
      attempts: rows("SELECT channel, sender_id, attempts, window_start, locked_until FROM companion_pairing_attempts ORDER BY channel, sender_id"),
      configs: rows("SELECT session_id, bot_token_blob, channel, allowed_chat_id, chat_scope, heartbeat_interval_minutes, heartbeat_prompt, enabled, provisioned, name, created_at, updated_at, last_chat_reply_turn_seq, zero_reply_alert_turn_seq, bindings_seeded, auto_recycle_on_exhaustion FROM companion_config ORDER BY rowid"),
      grants: rows("SELECT id, session_id, capability, project_id, mode, config_json, created_at FROM companion_capability_grants ORDER BY rowid"),
      reminders: rows("SELECT id, session_id, cron, prompt, label, route, enabled, created_at FROM companion_reminders ORDER BY rowid"),
      voice: rows("SELECT session_id, channel, chat_id, sender_id, stt_lang, tts_lang, tts_voice, voice_replies, typeof(voice_replies) AS voice_type, created_at, updated_at FROM companion_voice_prefs ORDER BY rowid"),
      messages: rows("SELECT id, session_id, channel, chat_id, author, text, created_at, via_voice, conversation_seq, proactive FROM companion_messages ORDER BY rowid"),
      conversations: rows("SELECT session_id, seq, started_at, ended_at FROM companion_conversations ORDER BY session_id, seq"),
      home: rows("SELECT key, value FROM app_meta WHERE key LIKE 'companion_home:%' ORDER BY key"),
      events: rows("SELECT manager_session_id, kind, detail_json FROM orchestration_events WHERE kind LIKE 'companion_%' ORDER BY seq"),
    };
  } finally { db.close(); }
};

const diff = (x, y, at, lines) => {
  if (JSON.stringify(x) === JSON.stringify(y)) return;
  if (x && y && typeof x === "object" && typeof y === "object") { for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) diff(x[k], y[k], `${at}.${k}`, lines); return; }
  lines.push(`  ${at}\n    ts:   ${JSON.stringify(x)}\n    rust: ${JSON.stringify(y)}`);
};

let work;
let failed = 0;
try {
  work = fs.mkdtempSync(path.join(os.tmpdir(), "companion-cmp-"));
  process.env.LOOM_HOME = work;
  process.env.LOOM_TEST = "1";
  const { Db } = await import(pathToFileURL(tsDb).href);
  const tsFile = path.join(work, "ts.db");
  const db = new Db(tsFile);
  const ctx = { secrets: new Map() };
  const tsResults = [];
  for (const o of ops) tsResults.push(tsOps[o.op](db, o, idOf(o, tsResults), ctx) ?? null);
  db.close();

  const rustHome = path.join(work, "rust");
  fs.mkdirSync(rustHome);
  const r = spawnSync(rustCompanion, [rustHome], { input: JSON.stringify(ops), encoding: "utf8", maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`the rust companion example failed: ${r.stderr || r.error}`);
  const rustResults = JSON.parse(r.stdout);

  const lines = [];
  diff({ results: fold(tsResults), tables: fold(dump(tsFile)) }, { results: fold(rustResults), tables: fold(dump(path.join(rustHome, "loom.db"))) }, "", lines);
  const names = ops.map((o, i) => `${i}:${o.op}`);
  console.log(`${lines.length ? "FAIL" : "PASS"} ${ops.length} operations (${[...new Set(ops.map((o) => o.op))].join(", ")}), results and the companion tables, ${lines.length} differences`);
  if (lines.length) { failed++; console.log(lines.slice(0, 40).join("\n")); console.log(`operations: ${names.join(" ")}`); }
} finally {
  if (work && !process.argv.includes("--keep")) fs.rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
