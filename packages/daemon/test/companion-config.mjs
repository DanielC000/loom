import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
const NO_SEALED_ROWS = { hasSealedSecretRows: () => false }; // card 6ad95cfe: encryptSecret's required sealed-row probe (these fixtures do not exercise the mint guard)
// Loom Companion — the DB-backed RUN-config layer (Companion epic Phase 3, SECURITY-CRITICAL). Fully
// hermetic: a REAL Db on a temp LOOM_HOME + the REAL buildServer (app.inject) + the REAL envelope key file
// under the temp home; NO live network, NO real claude, NO daemon, NO live Telegram. The bot token is an
// OUTWARD credential the daemon must decrypt to use, so the whole point of this layer is: encrypted at
// rest, decrypted only internally, and NEVER returned in clear or logged. These assert it holds:
//   0. default-OFF byte-identical: no env + no DB row ⇒ resolveAllCompanionConfigs empty + no row written.
//   1. round-trip + encryption-at-rest + masked read: the stored blob is CIPHERTEXT (plaintext absent),
//      decrypts internally to the token, but the masked view is configured:true + last-4 only (plaintext
//      NEVER present in the masked JSON).
//   2. env bootstrap + OVERRIDE precedence: LOOM_COMPANION_* with no row seeds the row (token encrypted) +
//      lays app_meta home; with BOTH env and a row, env WINS; an enabled row with no env resolves; a
//      disabled row / a corrupt blob ⇒ dropped (never a crash); MORE THAN ONE enabled row resolves ALL of
//      them (multi-companion runtime — no more "pick one, warn the rest away").
//   3. REST CRUD via the real buildServer: POST→GET(masked)→PUT→DELETE, token never in ANY body, the stored
//      blob is ciphertext, and every validation 400 leaves no row.
//   3b. WRITE-ROUTE ROLE GATE: POST /config, /bindings, /allowed-senders, /pairing resolve the sessionId via
//      the SAME resolveCompanionAgent the read routes use — a non-assistant (manager/worker) sessionId is
//      refused (400, matching the read routes' error shape) and writes no row; an assistant sessionId still
//      succeeds on every one of the four routes.
//   2.5. card 1b0df437: store.ts's OWN env/bootstrap HOME-seed guard refuses a bad-shape
//      LOOM_COMPANION_HOME_CHAT_ID with a specific SETUP log, leaving no home seeded (distinct from the
//      binding-bootstrap refusal covered in Part 2/companion-nonnumeric-telegram-chatid-refusal.mjs); the
//      boot-time backstop catches an ALREADY-STORED home with NO live binding backing it on EVERY enabled
//      row (not just the env-pinned session) — bad-SHAPED or not (Code Review item 2: the shape check
//      alone missed a numeric-but-unbound home) — never clears/rewrites it, skips a disabled row, and
//      exempts ANY home (shape notwithstanding) actually backed by a live binding, group-scope included.
//   4. token never in any captured log line across the whole run.
//   5. HUMAN-ONLY: the companion's OWN agent-facing MCP surface (orchestration assistant + manager) carries
//      NO config/token tool — it can never read/write its own bot token.
// Run: 1) build (turbo builds shared first), 2) node test/companion-config.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// --- Hermetic LOOM_HOME + sandboxed HOME. Set BEFORE importing dist (paths.ts reads LOOM_HOME at import). ---
const tmpHome = path.join(os.tmpdir(), `loom-companion-config-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome; // Windows: os.homedir() reads USERPROFILE
process.env.HOME = sandboxHome;        // POSIX: os.homedir() reads HOME
// Ensure the ambient process env carries NO real companion vars (a dev shell might) — every env-path test
// passes an EXPLICIT env object, so the resolver never reads process.env here; belt-and-suspenders.
for (const k of Object.keys(process.env)) if (k.startsWith("LOOM_COMPANION_")) delete process.env[k];

import { requireHermeticEnv } from "./_guard.mjs";
import { cleanupPathSync } from "./_tmp-fixture.mjs";
requireHermeticEnv(); // confirm LOOM_HOME is the temp dir (no port — no HTTP daemon; app.inject only)

// --- Capture EVERY console line (teed, still printed) so we can prove the plaintext token never logs. ---
const logSink = [];
for (const m of ["log", "warn", "error", "info"]) {
  const orig = console[m].bind(console);
  console[m] = (...args) => { logSink.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")); orig(...args); };
}

const { Db } = await import("../dist/db.js");
const { resolveAllCompanionConfigs, maskCompanionConfig } = await import("../dist/companion/store.js");
const { DEFAULT_HEARTBEAT_PROMPT } = await import("../dist/companion/config.js");
const { encryptSecret, decryptSecret } = await import("../dist/keys/envelope.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");

const dbFile = (name) => path.join(tmpHome, name);
// A distinctive plaintext token used throughout — its presence in ANY body/blob/log is a hard failure.
const PLAINTEXT = "8123456789:AAHsecret-DO-NOT-LEAK-abcdefghij";
const LAST4 = PLAINTEXT.slice(-4);

try {
  // ============ Part 0 — DEFAULT-OFF byte-identical ============
  {
    const db = new Db(dbFile("p0.db"));
    check("default-off: pristine db has NO companion configs", db.listCompanionConfigs().length === 0);
    check("default-off: getCompanionConfig(any) is undefined", db.getCompanionConfig("nope") === undefined);
    check("default-off: no env + no row ⇒ resolveAllCompanionConfigs empty (companion never built)", resolveAllCompanionConfigs(db, {}).length === 0);
    check("default-off: the resolve wrote NO row (reads/OFF never seed)", db.listCompanionConfigs().length === 0);
    db.close();
  }

  // ============ Part 1 — round-trip + encryption at rest + masked read ============
  {
    const db = new Db(dbFile("p1.db"));
    const blob = encryptSecret(PLAINTEXT, NO_SEALED_ROWS);
    const stored = db.upsertCompanionConfig({
      sessionId: "sess-1", botTokenBlob: blob, channel: "telegram", allowedChatId: "chat-1",
      chatScope: "dm", heartbeatIntervalMinutes: 360, heartbeatPrompt: null, enabled: true,
    });
    check("round-trip: upsert stamped created_at + updated_at", !!stored.createdAt && !!stored.updatedAt);
    const row = db.getCompanionConfig("sess-1");
    check("round-trip: the row reads back", !!row && row.sessionId === "sess-1" && row.allowedChatId === "chat-1");
    // Encryption AT REST: the stored blob is ciphertext, NOT the plaintext (and doesn't contain it).
    check("at-rest: stored blob is NOT the plaintext token", row.botTokenBlob !== PLAINTEXT);
    check("at-rest: stored blob does NOT contain the plaintext substring", !row.botTokenBlob.includes(PLAINTEXT));
    check("at-rest: stored blob is a v1 envelope", row.botTokenBlob.startsWith("v1:"));
    // Internally the daemon CAN decrypt it back (that's the point of a recoverable envelope).
    check("at-rest: decrypts internally back to the exact token", decryptSecret(row.botTokenBlob) === PLAINTEXT);
    // Masked read: configured + last-4 only — the plaintext is NEVER present in the masked JSON.
    const masked = maskCompanionConfig(row, db.getCompanionHome("sess-1"));
    check("masked: configured:true", masked.configured === true);
    check("masked: exposes ONLY the last-4 of the token", masked.tokenLast4 === LAST4);
    check("masked: carries channel/cadence/scope/enabled", masked.channel === "telegram" && masked.heartbeatIntervalMinutes === 360 && masked.chatScope === "dm" && masked.enabled === true);
    check("masked: name is empty string when never named", masked.name === "");
    // card b95e3bd0: with NO stored heartbeatPrompt (row.heartbeatPrompt is null), the masked read must
    // carry the RAW null — NOT pre-resolve it to the default text. Pre-resolving is exactly what let a web
    // form seed the default into its editable field and re-send it on an unrelated save, permanently
    // pinning today's default as a literal override and breaking that companion's tracking of future
    // default changes.
    check("masked: heartbeatPrompt is the RAW null when no override is stored (never pre-resolved to the default)", masked.heartbeatPrompt === null);
    check("masked: heartbeatPromptDefault separately carries the resolved default text", masked.heartbeatPromptDefault === DEFAULT_HEARTBEAT_PROMPT);
    // A row that DOES carry a genuine stored override round-trips that exact text, never the default.
    const customPrompt = "Check on the thing we discussed.";
    const withOverride = db.upsertCompanionConfig({
      sessionId: "sess-1", botTokenBlob: blob, channel: "telegram", allowedChatId: "chat-1",
      chatScope: "dm", heartbeatIntervalMinutes: 360, heartbeatPrompt: customPrompt, enabled: true,
    });
    const maskedOverride = maskCompanionConfig(withOverride, db.getCompanionHome("sess-1"));
    check("masked: a genuine stored override round-trips verbatim (not swapped for the default)", maskedOverride.heartbeatPrompt === customPrompt);
    check("masked: heartbeatPromptDefault is still reported alongside a real override", maskedOverride.heartbeatPromptDefault === DEFAULT_HEARTBEAT_PROMPT);
    // name round-trip: a config given a name surfaces it in the masked read (the read-back fix under test).
    const named = db.upsertCompanionConfig({
      sessionId: "sess-1", botTokenBlob: blob, channel: "telegram", allowedChatId: "chat-1",
      chatScope: "dm", heartbeatIntervalMinutes: 360, heartbeatPrompt: null, enabled: true, name: "Ada",
    });
    check("masked: a set name round-trips through maskCompanionConfig", maskCompanionConfig(named, db.getCompanionHome("sess-1")).name === "Ada");
    const maskedJson = JSON.stringify(masked);
    check("masked: the plaintext token is ABSENT from the masked JSON", !maskedJson.includes(PLAINTEXT));
    check("masked: no property named like a token blob leaked", !maskedJson.includes("botToken") && !maskedJson.includes("v1:"));
    // envPinned: false with no env; true only when an env config targets THIS row's sessionId.
    check("masked: envPinned false when no env passed", masked.envPinned === false);
    const envMatch = { LOOM_COMPANION_BOT_TOKEN: "t", LOOM_COMPANION_CHAT_ID: "c", LOOM_COMPANION_SESSION_ID: "sess-1" };
    check("masked: envPinned TRUE when env config targets this row's sessionId (env would override on next boot)", maskCompanionConfig(row, db.getCompanionHome("sess-1"), envMatch).envPinned === true);
    const envOther = { LOOM_COMPANION_BOT_TOKEN: "t", LOOM_COMPANION_CHAT_ID: "c", LOOM_COMPANION_SESSION_ID: "other-sess" };
    check("masked: envPinned FALSE when env targets a DIFFERENT session", maskCompanionConfig(row, db.getCompanionHome("sess-1"), envOther).envPinned === false);
    // card e731bc77: heartbeatPromptDefault must report what an UNSET override actually resolves to for
    // THIS companion, not the bare constant. The boot path writes LOOM_COMPANION_HEARTBEAT_PROMPT straight
    // into the row (resolveAllCompanionConfigs), so for an env-pinned companion a cleared override is
    // re-pinned to the env text on the next start — reporting DEFAULT_HEARTBEAT_PROMPT there made the UI
    // placeholder misstate what the heartbeat would send. These five pin each arm of that resolution.
    const ENV_PROMPT = "Env-pinned check-in: only ping me about the deploy.";
    const envWithPrompt = { ...envMatch, LOOM_COMPANION_HEARTBEAT_PROMPT: ENV_PROMPT };
    const maskedEnvPrompt = maskCompanionConfig(row, db.getCompanionHome("sess-1"), envWithPrompt);
    check("masked: heartbeatPromptDefault is the ENV prompt when env-pinned AND LOOM_COMPANION_HEARTBEAT_PROMPT is set",
      maskedEnvPrompt.heartbeatPromptDefault === ENV_PROMPT && maskedEnvPrompt.envPinned === true);
    check("masked: the env-pinned default did NOT also become a stored override (heartbeatPrompt stays raw null)",
      maskedEnvPrompt.heartbeatPrompt === null);
    // env pins this session but sets NO prompt var ⇒ still the built-in constant (readCompanionConfig
    // resolves env-or-constant itself, so this arm needs no separate branch in the masking edge).
    check("masked: heartbeatPromptDefault falls back to the constant when env pins this session but sets no prompt",
      maskCompanionConfig(row, db.getCompanionHome("sess-1"), envMatch).heartbeatPromptDefault === DEFAULT_HEARTBEAT_PROMPT);
    // An env prompt aimed at a DIFFERENT session must never leak into this row's reported default.
    check("masked: an env prompt for ANOTHER session never leaks into this row's default",
      maskCompanionConfig(row, db.getCompanionHome("sess-1"), { ...envOther, LOOM_COMPANION_HEARTBEAT_PROMPT: ENV_PROMPT }).heartbeatPromptDefault === DEFAULT_HEARTBEAT_PROMPT);
    // HALF-CONFIGURED env (a prompt var but no token/chat/session) boots no companion at all —
    // readCompanionConfig returns null — so it must pin nothing and report nothing. This arm is the reason
    // the masking edge routes through that resolver instead of reading the env var directly.
    check("masked: a prompt var with no token/chat/session pins nothing (half-configured env is never a companion)",
      maskCompanionConfig(row, db.getCompanionHome("sess-1"), { LOOM_COMPANION_HEARTBEAT_PROMPT: ENV_PROMPT }).heartbeatPromptDefault === DEFAULT_HEARTBEAT_PROMPT);
    // bindingsSeeded (card 72bd4322): the masked read must CARRY it, because the human UI cannot derive it.
    // `allowedChatId` seeds the FIRST binding only (factory.ts's `!cfg.bindingsSeeded` guard, card
    // a8480338); afterwards editing it never re-binds. The UI can infer "seeded" from a NON-EMPTY bindings
    // list, but the zero-bindings-plus-token case is genuinely AMBIGUOUS (never-seeded vs seeded-then-
    // revoked) — deriving it from the list would reproduce in the UI the exact bug a8480338 fixed, so the
    // flag has to ride the config read. A NUMERIC chat id here because a dm-scope telegram binding with a
    // non-numeric chatId is refused at the upsert chokepoint (card 94754bbe).
    const seedRow = db.upsertCompanionConfig({
      sessionId: "sess-seed", botTokenBlob: blob, channel: "telegram", allowedChatId: "123456789",
      chatScope: "dm", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true,
    });
    check("masked: bindingsSeeded FALSE on a fresh row that has never been bound", maskCompanionConfig(seedRow, db.getCompanionHome("sess-seed")).bindingsSeeded === false);
    db.upsertCompanionBinding({ sessionId: "sess-seed", channel: "telegram", chatId: "123456789", scope: "dm" });
    check("masked: bindingsSeeded TRUE after the first upsertCompanionBinding", maskCompanionConfig(db.getCompanionConfig("sess-seed"), db.getCompanionHome("sess-seed")).bindingsSeeded === true);
    // THE load-bearing one for the UI: revoking the binding leaves ZERO bindings but must NOT reset the
    // flag — that residual true is the only thing distinguishing "revoked, will never re-seed" from "never
    // seeded, will seed on next start", and the two are indistinguishable from the bindings list alone.
    db.deleteCompanionBinding("sess-seed", "telegram");
    check("masked: bindingsSeeded STAYS true after the binding is revoked (zero bindings, still seeded)",
      db.listCompanionBindings().filter((b) => b.sessionId === "sess-seed").length === 0
      && maskCompanionConfig(db.getCompanionConfig("sess-seed"), db.getCompanionHome("sess-seed")).bindingsSeeded === true);
    // card 9a42e660: `effectiveHome` must report what an UNSET `home` actually resolves to for THIS
    // companion — through the SAME resolver the send path uses (`resolveHomeRoute`/`buildConfigFromRow`),
    // never a re-derivation. `home` itself stays the RAW stored value (null when unset) so a reader can
    // still tell set-from-unset; `row` here is "sess-1" (channel: "telegram", allowedChatId: "chat-1"),
    // with no app_meta home ever set for it in this block.
    check("masked: home is the raw null when unset", masked.home === null);
    check(
      "masked: effectiveHome falls back to channel/allowedChatId when home is unset (the send path's own fallback)",
      JSON.stringify(masked.effectiveHome) === JSON.stringify({ channel: "telegram", chatId: "chat-1" }),
    );
    // Arm 2: once a real home IS stored, effectiveHome must equal it exactly — never the allowedChatId
    // fallback — proving effectiveHome isn't just a constant echo of allowedChatId.
    db.setCompanionHome("sess-1", { channel: "telegram", chatId: "chat-home-explicit" });
    const maskedWithHome = maskCompanionConfig(row, db.getCompanionHome("sess-1"));
    check(
      "masked: home carries the raw stored route once set",
      JSON.stringify(maskedWithHome.home) === JSON.stringify({ channel: "telegram", chatId: "chat-home-explicit" }),
    );
    check(
      "masked: effectiveHome equals the stored home (not the allowedChatId fallback) once a home is set",
      JSON.stringify(maskedWithHome.effectiveHome) === JSON.stringify({ channel: "telegram", chatId: "chat-home-explicit" }),
    );
    db.close();
  }

  // ============ Part 2 — env bootstrap + OVERRIDE precedence + OFF edge cases (resolveAllCompanionConfigs) ============
  {
    // (2a) env set, NO existing row → boot seeding creates the row (token encrypted) + lays app_meta home.
    const db = new Db(dbFile("p2a.db"));
    const env = {
      LOOM_COMPANION_BOT_TOKEN: PLAINTEXT, LOOM_COMPANION_CHAT_ID: "700800101", LOOM_COMPANION_SESSION_ID: "sess-env",
      LOOM_COMPANION_HEARTBEAT_INTERVAL_MINUTES: "120",
    };
    const resolved = resolveAllCompanionConfigs(db, env);
    check("env-bootstrap: resolves a live config", resolved.length === 1 && resolved[0].sessionId === "sess-env" && resolved[0].botToken === PLAINTEXT);
    check("env-bootstrap: cadence carried from env", resolved[0].heartbeatIntervalMinutes === 120);
    const seeded = db.getCompanionConfig("sess-env");
    check("env-bootstrap: a DB row was seeded", !!seeded && seeded.allowedChatId === "700800101");
    check("env-bootstrap: the seeded token is ENCRYPTED (blob decrypts to the token, not stored plaintext)", seeded.botTokenBlob !== PLAINTEXT && decryptSecret(seeded.botTokenBlob) === PLAINTEXT);
    check("env-bootstrap: app_meta home laid from env, PER SESSION (defaults to allowedChatId)", JSON.stringify(db.getCompanionHome("sess-env")) === JSON.stringify({ channel: "telegram", chatId: "700800101" }));
    db.close();

    // (2b) BOTH env AND a pre-existing DB row (SAME session) → env OVERRIDES (env wins per the PL ruling).
    const db2 = new Db(dbFile("p2b.db"));
    db2.upsertCompanionConfig({
      sessionId: "sess-1", botTokenBlob: encryptSecret("DB-OLD-TOKEN-should-be-overridden", NO_SEALED_ROWS), channel: "telegram",
      allowedChatId: "chat-DB-old", chatScope: "dm", heartbeatIntervalMinutes: 999, heartbeatPrompt: "old", enabled: true,
    });
    const envOverride = {
      LOOM_COMPANION_BOT_TOKEN: PLAINTEXT, LOOM_COMPANION_CHAT_ID: "chat-ENV-new", LOOM_COMPANION_SESSION_ID: "sess-1",
      LOOM_COMPANION_HEARTBEAT_INTERVAL_MINUTES: "45",
    };
    const over = resolveAllCompanionConfigs(db2, envOverride);
    check("env-override: resolved config reflects ENV token", over.length === 1 && over[0].botToken === PLAINTEXT);
    check("env-override: resolved config reflects ENV chat id + cadence", over[0].allowedChatId === "chat-ENV-new" && over[0].heartbeatIntervalMinutes === 45);
    const overRow = db2.getCompanionConfig("sess-1");
    check("env-override: the DB row was overwritten to env (blob decrypts to env token)", decryptSecret(overRow.botTokenBlob) === PLAINTEXT && overRow.allowedChatId === "chat-ENV-new" && overRow.heartbeatIntervalMinutes === 45);
    db2.close();

    // (2c) NO env, an enabled DB row present → resolve picks it up (the REST-configured, env-free path).
    const db3 = new Db(dbFile("p2c.db"));
    db3.upsertCompanionConfig({
      sessionId: "sess-rest", botTokenBlob: encryptSecret(PLAINTEXT, NO_SEALED_ROWS), channel: "telegram", allowedChatId: "chat-rest",
      chatScope: "group", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true,
    });
    const noEnv = resolveAllCompanionConfigs(db3, {});
    check("no-env: an enabled DB row alone resolves (REST-configured companion boots)", noEnv.length === 1 && noEnv[0].sessionId === "sess-rest" && noEnv[0].botToken === PLAINTEXT && noEnv[0].chatScope === "group");

    // (2d) a DISABLED row + no env → OFF (empty array).
    db3.upsertCompanionConfig({
      sessionId: "sess-rest", botTokenBlob: encryptSecret(PLAINTEXT, NO_SEALED_ROWS), channel: "telegram", allowedChatId: "chat-rest",
      chatScope: "group", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: false,
    });
    check("disabled: a disabled row + no env ⇒ OFF (empty array)", resolveAllCompanionConfigs(db3, {}).length === 0);
    db3.close();

    // (2e) a CORRUPT/undecryptable blob → dropped from the set (OFF for that row), never a crash.
    const db4 = new Db(dbFile("p2e.db"));
    db4.upsertCompanionConfig({
      sessionId: "sess-x", botTokenBlob: "not-a-valid-envelope", channel: "telegram", allowedChatId: "chat-x",
      chatScope: "dm", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true,
    });
    let threw = false, corrupt;
    try { corrupt = resolveAllCompanionConfigs(db4, {}); } catch { threw = true; }
    check("corrupt: an undecryptable blob ⇒ dropped (empty array), NOT a crash", threw === false && corrupt.length === 0);
    db4.close();

    // (2f) MULTI-COMPANION (the whole point of the card): MORE THAN ONE enabled row on DISTINCT tokens + no
    // env → resolves ALL of them (every enabled row gets its own CompanionConfig, no "pick one + warn the
    // rest away"). Same-TOKEN collision is a SEPARATE guard (2g below) — distinct tokens stay first-class.
    const db5 = new Db(dbFile("p2f.db"));
    const TOKEN_DISTINCT_A = "8100000001:AAA-distinct-token-A-abcdefg";
    const TOKEN_DISTINCT_B = "8100000002:BBB-distinct-token-B-abcdefg";
    db5.upsertCompanionConfig({ sessionId: "sess-A", botTokenBlob: encryptSecret(TOKEN_DISTINCT_A, NO_SEALED_ROWS), channel: "telegram", allowedChatId: "chat-A", chatScope: "dm", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true });
    db5.upsertCompanionConfig({ sessionId: "sess-B", botTokenBlob: encryptSecret(TOKEN_DISTINCT_B, NO_SEALED_ROWS), channel: "telegram", allowedChatId: "chat-B", chatScope: "dm", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true });
    const warnBefore = logSink.filter((l) => /shares its Telegram bot token/.test(l)).length;
    const multi = resolveAllCompanionConfigs(db5, {});
    const warnAfter = logSink.filter((l) => /shares its Telegram bot token/.test(l)).length;
    check(">1-enabled (distinct tokens): resolves BOTH enabled rows (multi-companion runtime)", multi.length === 2 && multi.some((c) => c.sessionId === "sess-A") && multi.some((c) => c.sessionId === "sess-B"));
    check(">1-enabled (distinct tokens): emits NO shared-token warning (distinct tokens are first-class, not a misconfiguration)", warnAfter === warnBefore);
    // A single enabled row still resolves to exactly that one (no regression from the multi-row case).
    db5.upsertCompanionConfig({ sessionId: "sess-B", botTokenBlob: encryptSecret(TOKEN_DISTINCT_B, NO_SEALED_ROWS), channel: "telegram", allowedChatId: "chat-B", chatScope: "dm", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: false });
    const single = resolveAllCompanionConfigs(db5, {});
    check(">1-enabled: disabling one drops it — exactly the remaining enabled row resolves", single.length === 1 && single[0].sessionId === "sess-A");
    db5.close();

    // (2g) SAME-TOKEN COLLISION GUARD (companion multi-bot-token collision guard): Telegram allows only ONE
    // getUpdates long-poll consumer per token, so two ENABLED rows sharing the SAME token must arm exactly
    // ONE (deterministically — the OLDEST/created-first row, since listCompanionConfigs orders by
    // created_at, rowid) and SKIP the rest with a clear diagnostic naming both sessions, instead of letting
    // the 2nd thrash forever on Telegram's HTTP 409.
    const db6 = new Db(dbFile("p2g.db"));
    db6.upsertCompanionConfig({ sessionId: "sess-old", botTokenBlob: encryptSecret(PLAINTEXT, NO_SEALED_ROWS), channel: "telegram", allowedChatId: "chat-old", chatScope: "dm", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true });
    db6.upsertCompanionConfig({ sessionId: "sess-new", botTokenBlob: encryptSecret(PLAINTEXT, NO_SEALED_ROWS), channel: "telegram", allowedChatId: "chat-new", chatScope: "dm", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true });
    const collideWarnBefore = logSink.filter((l) => /shares its Telegram bot token/.test(l)).length;
    const collided = resolveAllCompanionConfigs(db6, {});
    const collideWarnAfter = logSink.filter((l) => /shares its Telegram bot token/.test(l)).length;
    check("same-token collision: arms exactly ONE of the two (the oldest, sess-old)", collided.length === 1 && collided[0].sessionId === "sess-old");
    check("same-token collision: emits exactly one diagnostic naming BOTH sessions", collideWarnAfter === collideWarnBefore + 1 && logSink.some((l) => l.includes("sess-old") && l.includes("sess-new") && /shares its Telegram bot token/.test(l)));
    check("same-token collision: the diagnostic never leaks the plaintext token", logSink.every((l) => !l.includes(PLAINTEXT)));
    // Once given a DISTINCT token, the previously-skipped session arms too (the guard is token-scoped only).
    db6.upsertCompanionConfig({ sessionId: "sess-new", botTokenBlob: encryptSecret(TOKEN_DISTINCT_B, NO_SEALED_ROWS), channel: "telegram", allowedChatId: "chat-new", chatScope: "dm", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true });
    const distinctNow = resolveAllCompanionConfigs(db6, {});
    check("same-token collision: given a distinct token, BOTH sessions now arm", distinctNow.length === 2);
    db6.close();

    // (2h) SAME-HOME COLLISION GUARD (f1d7a22b investigation): two ENABLED sessions on DISTINCT tokens
    // (so the token guard above never fires) that resolve to the SAME home route must arm the HEARTBEAT on
    // only ONE — the session with the most real activity (highest ctxTurns) — while BOTH configs still
    // resolve (unlike the token guard, this never drops a whole config, only zeroes the loser's cadence).
    const db7 = new Db(dbFile("p2h.db"));
    const p2hNow = new Date().toISOString();
    db7.insertProject({ id: "p2h-proj", name: "Home Collision", repoPath: "p2h-proj", vaultPath: "p2h-proj", config: {}, createdAt: p2hNow, archivedAt: null });
    db7.insertAgent({ id: "p2h-agent", projectId: "p2h-proj", name: "Companion", startupPrompt: "P", position: 0, profileId: null, endpoint: false, ioSchema: null });
    const TOKEN_HOME_A = "8200000001:home-collision-token-A-abcdefg";
    const TOKEN_HOME_B = "8200000002:home-collision-token-B-abcdefg";
    const SHARED_HOME = { channel: "telegram", chatId: "chat-shared-owner" };
    // "sess-active" has real history (ctxTurns=50); "sess-quiet" is a near-empty thread (ctxTurns=1) — the
    // active one should keep its heartbeat armed regardless of creation order.
    db7.insertSession({ id: "sess-active", projectId: "p2h-proj", agentId: "p2h-agent", engineSessionId: "eng-sess-active", title: null, cwd: "p2h-proj", processState: "live", resumability: "resumable", busy: false, createdAt: p2hNow, lastActivity: p2hNow, lastError: null, role: "assistant" });
    db7.insertSession({ id: "sess-quiet", projectId: "p2h-proj", agentId: "p2h-agent", engineSessionId: "eng-sess-quiet", title: null, cwd: "p2h-proj", processState: "live", resumability: "resumable", busy: false, createdAt: p2hNow, lastActivity: p2hNow, lastError: null, role: "assistant" });
    db7.setContextCounters("sess-active", { ctxInputTokens: 10000, ctxTurns: 50 });
    db7.setContextCounters("sess-quiet", { ctxInputTokens: 200, ctxTurns: 1 });
    db7.upsertCompanionConfig({ sessionId: "sess-active", botTokenBlob: encryptSecret(TOKEN_HOME_A, NO_SEALED_ROWS), channel: "telegram", allowedChatId: "chat-active", chatScope: "dm", heartbeatIntervalMinutes: 360, heartbeatPrompt: null, enabled: true });
    db7.upsertCompanionConfig({ sessionId: "sess-quiet", botTokenBlob: encryptSecret(TOKEN_HOME_B, NO_SEALED_ROWS), channel: "telegram", allowedChatId: "chat-quiet", chatScope: "dm", heartbeatIntervalMinutes: 360, heartbeatPrompt: null, enabled: true });
    db7.setCompanionHome("sess-active", SHARED_HOME);
    db7.setCompanionHome("sess-quiet", SHARED_HOME);
    const homeWarnBefore = logSink.filter((l) => /resolves the same home/.test(l)).length;
    const homeCollided = resolveAllCompanionConfigs(db7, {});
    const homeWarnAfter = logSink.filter((l) => /resolves the same home/.test(l)).length;
    check("same-home collision: BOTH configs still resolve (unlike the token guard, neither is dropped)", homeCollided.length === 2);
    check(
      "same-home collision: only the most-active session (sess-active) keeps its heartbeat armed",
      homeCollided.find((c) => c.sessionId === "sess-active")?.heartbeatIntervalMinutes === 360 &&
        homeCollided.find((c) => c.sessionId === "sess-quiet")?.heartbeatIntervalMinutes === 0,
    );
    check(
      "same-home collision: emits exactly one diagnostic naming both sessions",
      // Diagnostics log an 8-char session-id PREFIX (matching the token guard's own convention) — check
      // against the sliced prefixes, not the full ids, so this doesn't depend on id length.
      homeWarnAfter === homeWarnBefore + 1 &&
        logSink.some((l) => l.includes("sess-qui") && l.includes("sess-act") && /resolves the same home/.test(l)),
    );
    // Distinct homes are completely unaffected — both heartbeats stay armed (no false-positive de-dup).
    db7.setCompanionHome("sess-quiet", { channel: "telegram", chatId: "chat-not-shared" });
    const distinctHomes = resolveAllCompanionConfigs(db7, {});
    check(
      "distinct homes: both heartbeats stay armed (the guard never fires on non-colliding homes)",
      distinctHomes.every((c) => c.heartbeatIntervalMinutes === 360),
    );
    db7.close();

    // (2i) SAME-HOME TIE-BREAK: equal ctxTurns (including both unmeasured/0) falls back to the OLDEST
    // session (earliest createdAt) — the longest-running real thread — rather than arrival/iteration order.
    const db8 = new Db(dbFile("p2i.db"));
    const tOld = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const tNew = new Date().toISOString();
    db8.insertProject({ id: "p2i-proj", name: "Home Tie-Break", repoPath: "p2i-proj", vaultPath: "p2i-proj", config: {}, createdAt: tOld, archivedAt: null });
    db8.insertAgent({ id: "p2i-agent", projectId: "p2i-proj", name: "Companion", startupPrompt: "P", position: 0, profileId: null, endpoint: false, ioSchema: null });
    db8.insertSession({ id: "sess-newer", projectId: "p2i-proj", agentId: "p2i-agent", engineSessionId: "eng-sess-newer", title: null, cwd: "p2i-proj", processState: "live", resumability: "resumable", busy: false, createdAt: tNew, lastActivity: tNew, lastError: null, role: "assistant" });
    db8.insertSession({ id: "sess-older", projectId: "p2i-proj", agentId: "p2i-agent", engineSessionId: "eng-sess-older", title: null, cwd: "p2i-proj", processState: "live", resumability: "resumable", busy: false, createdAt: tOld, lastActivity: tOld, lastError: null, role: "assistant" });
    db8.upsertCompanionConfig({ sessionId: "sess-newer", botTokenBlob: encryptSecret(TOKEN_HOME_A, NO_SEALED_ROWS), channel: "telegram", allowedChatId: "chat-newer", chatScope: "dm", heartbeatIntervalMinutes: 360, heartbeatPrompt: null, enabled: true });
    db8.upsertCompanionConfig({ sessionId: "sess-older", botTokenBlob: encryptSecret(TOKEN_HOME_B, NO_SEALED_ROWS), channel: "telegram", allowedChatId: "chat-older", chatScope: "dm", heartbeatIntervalMinutes: 360, heartbeatPrompt: null, enabled: true });
    db8.setCompanionHome("sess-newer", SHARED_HOME);
    db8.setCompanionHome("sess-older", SHARED_HOME);
    const tieBroken = resolveAllCompanionConfigs(db8, {});
    check(
      "same-home tie-break: equal (unmeasured) ctxTurns favors the OLDEST session",
      tieBroken.find((c) => c.sessionId === "sess-older")?.heartbeatIntervalMinutes === 360 &&
        tieBroken.find((c) => c.sessionId === "sess-newer")?.heartbeatIntervalMinutes === 0,
    );
    db8.close();

    // (2j) LIVENESS GATE (Code Review CRITICAL fix): a companion_config row SURVIVES its session's pty
    // death (enabled is untouched — see controller.ts's onSessionExit) — an EXITED/ARCHIVED-but-enabled
    // session must NEVER win a same-home group nor suppress a LIVE sibling, even if it would otherwise
    // out-rank it (higher ctxTurns, or older on an unmeasured tie). Two independent homes in one db so
    // the two cases don't interact.
    const db9 = new Db(dbFile("p2j.db"));
    const p2jOld = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const p2jNow = new Date().toISOString();
    db9.insertProject({ id: "p2j-proj", name: "Dead Winner", repoPath: "p2j-proj", vaultPath: "p2j-proj", config: {}, createdAt: p2jNow, archivedAt: null });
    db9.insertAgent({ id: "p2j-agent", projectId: "p2j-proj", name: "Companion", startupPrompt: "P", position: 0, profileId: null, endpoint: false, ioSchema: null });
    const TOKEN_DEAD_A1 = "8300000001:dead-winner-token-A1-abcdefg";
    const TOKEN_DEAD_A2 = "8300000002:dead-winner-token-A2-abcdefg";
    const TOKEN_DEAD_B1 = "8300000003:dead-winner-token-B1-abcdefg";
    const TOKEN_DEAD_B2 = "8300000004:dead-winner-token-B2-abcdefg";
    const HOME_CTXTURNS_CASE = { channel: "telegram", chatId: "chat-ctxturns-case" };
    const HOME_TIEBREAK_CASE = { channel: "telegram", chatId: "chat-tiebreak-case" };

    // Case A — the DEAD session has the HIGHER ctxTurns (would win on activity alone): must NOT suppress
    // the live, lower-activity sibling.
    db9.insertSession({ id: "sess-dead-active", projectId: "p2j-proj", agentId: "p2j-agent", engineSessionId: "eng-sess-dead-active", title: null, cwd: "p2j-proj", processState: "live", resumability: "resumable", busy: false, createdAt: p2jNow, lastActivity: p2jNow, lastError: null, role: "assistant" });
    db9.insertSession({ id: "sess-live-quiet", projectId: "p2j-proj", agentId: "p2j-agent", engineSessionId: "eng-sess-live-quiet", title: null, cwd: "p2j-proj", processState: "live", resumability: "resumable", busy: false, createdAt: p2jNow, lastActivity: p2jNow, lastError: null, role: "assistant" });
    db9.setContextCounters("sess-dead-active", { ctxInputTokens: 50000, ctxTurns: 99 });
    db9.setContextCounters("sess-live-quiet", { ctxInputTokens: 200, ctxTurns: 2 });
    db9.upsertCompanionConfig({ sessionId: "sess-dead-active", botTokenBlob: encryptSecret(TOKEN_DEAD_A1, NO_SEALED_ROWS), channel: "telegram", allowedChatId: "chat-dead-active", chatScope: "dm", heartbeatIntervalMinutes: 360, heartbeatPrompt: null, enabled: true });
    db9.upsertCompanionConfig({ sessionId: "sess-live-quiet", botTokenBlob: encryptSecret(TOKEN_DEAD_A2, NO_SEALED_ROWS), channel: "telegram", allowedChatId: "chat-live-quiet", chatScope: "dm", heartbeatIntervalMinutes: 360, heartbeatPrompt: null, enabled: true });
    db9.setCompanionHome("sess-dead-active", HOME_CTXTURNS_CASE);
    db9.setCompanionHome("sess-live-quiet", HOME_CTXTURNS_CASE);
    // Now kill it: exited + archived, config row's `enabled` left untouched (mirrors index.ts's onExit).
    db9.setProcessState("sess-dead-active", "exited");
    db9.archiveSession("sess-dead-active");

    // Case B — same shape, but the DEAD session is merely the OLDER of an unmeasured (0 ctxTurns) tie:
    // must NOT suppress the live, newer sibling on the tie-break either.
    db9.insertSession({ id: "sess-dead-older", projectId: "p2j-proj", agentId: "p2j-agent", engineSessionId: "eng-sess-dead-older", title: null, cwd: "p2j-proj", processState: "live", resumability: "resumable", busy: false, createdAt: p2jOld, lastActivity: p2jOld, lastError: null, role: "assistant" });
    db9.insertSession({ id: "sess-live-newer", projectId: "p2j-proj", agentId: "p2j-agent", engineSessionId: "eng-sess-live-newer", title: null, cwd: "p2j-proj", processState: "live", resumability: "resumable", busy: false, createdAt: p2jNow, lastActivity: p2jNow, lastError: null, role: "assistant" });
    db9.upsertCompanionConfig({ sessionId: "sess-dead-older", botTokenBlob: encryptSecret(TOKEN_DEAD_B1, NO_SEALED_ROWS), channel: "telegram", allowedChatId: "chat-dead-older", chatScope: "dm", heartbeatIntervalMinutes: 360, heartbeatPrompt: null, enabled: true });
    db9.upsertCompanionConfig({ sessionId: "sess-live-newer", botTokenBlob: encryptSecret(TOKEN_DEAD_B2, NO_SEALED_ROWS), channel: "telegram", allowedChatId: "chat-live-newer", chatScope: "dm", heartbeatIntervalMinutes: 360, heartbeatPrompt: null, enabled: true });
    db9.setCompanionHome("sess-dead-older", HOME_TIEBREAK_CASE);
    db9.setCompanionHome("sess-live-newer", HOME_TIEBREAK_CASE);
    db9.setProcessState("sess-dead-older", "exited");
    db9.archiveSession("sess-dead-older");

    const deadWinnerResolved = resolveAllCompanionConfigs(db9, {});
    check(
      "liveness gate: a DEAD session with HIGHER ctxTurns does NOT suppress its live sibling",
      deadWinnerResolved.find((c) => c.sessionId === "sess-live-quiet")?.heartbeatIntervalMinutes === 360,
    );
    check(
      "liveness gate: a DEAD OLDER session on an unmeasured tie does NOT suppress its live (newer) sibling",
      deadWinnerResolved.find((c) => c.sessionId === "sess-live-newer")?.heartbeatIntervalMinutes === 360,
    );
    // Both dead rows still resolve (enabled is untouched by exit — a separate, pre-existing revive concern,
    // out of scope here) — just never as the WINNER of a live liveness comparison.
    check("liveness gate: both dead-but-enabled configs still resolve (untouched by this guard)", deadWinnerResolved.length === 4);
    db9.close();

    // (2k) HOME-LESS DEDUP COLLISION FIX: an in-app-only companion with NO explicit home resolves
    // (buildConfigFromRow) to homeChannel = row.channel ("in-app") and homeChatId = row.allowedChatId
    // (""), since `home` is null. TWO such home-less in-app companions previously both keyed to the SAME
    // `"in-app\0"` dedup bucket and the same-home guard wrongly silenced one of them, even though they
    // share no real destination. Both must now independently keep their heartbeat armed.
    const db10 = new Db(dbFile("p2k.db"));
    const p2kNow = new Date().toISOString();
    db10.insertProject({ id: "p2k-proj", name: "Home-less In-App", repoPath: "p2k-proj", vaultPath: "p2k-proj", config: {}, createdAt: p2kNow, archivedAt: null });
    db10.insertAgent({ id: "p2k-agent", projectId: "p2k-proj", name: "Companion", startupPrompt: "P", position: 0, profileId: null, endpoint: false, ioSchema: null });
    db10.insertSession({ id: "sess-inapp-1", projectId: "p2k-proj", agentId: "p2k-agent", engineSessionId: "eng-sess-inapp-1", title: null, cwd: "p2k-proj", processState: "live", resumability: "resumable", busy: false, createdAt: p2kNow, lastActivity: p2kNow, lastError: null, role: "assistant" });
    db10.insertSession({ id: "sess-inapp-2", projectId: "p2k-proj", agentId: "p2k-agent", engineSessionId: "eng-sess-inapp-2", title: null, cwd: "p2k-proj", processState: "live", resumability: "resumable", busy: false, createdAt: p2kNow, lastActivity: p2kNow, lastError: null, role: "assistant" });
    // No token (in-app-only), no allowedChatId, and — crucially — no setCompanionHome call for either
    // session: this is the exact home-less shape the bug reproduces on.
    db10.upsertCompanionConfig({ sessionId: "sess-inapp-1", botTokenBlob: "", channel: "in-app", allowedChatId: "", chatScope: "dm", heartbeatIntervalMinutes: 360, heartbeatPrompt: null, enabled: true });
    db10.upsertCompanionConfig({ sessionId: "sess-inapp-2", botTokenBlob: "", channel: "in-app", allowedChatId: "", chatScope: "dm", heartbeatIntervalMinutes: 360, heartbeatPrompt: null, enabled: true });
    const inAppResolved = resolveAllCompanionConfigs(db10, {});
    check(
      "home-less dedup fix: BOTH home-less in-app companions keep their heartbeat armed (no false collision)",
      inAppResolved.find((c) => c.sessionId === "sess-inapp-1")?.heartbeatIntervalMinutes === 360 &&
        inAppResolved.find((c) => c.sessionId === "sess-inapp-2")?.heartbeatIntervalMinutes === 360,
    );
    // A genuinely SHARED real home (both explicitly bound to the same channel+chatId) must still dedup —
    // proves the fix narrows the guard to home-less configs only, without regressing the legitimate case.
    db10.setCompanionHome("sess-inapp-1", { channel: "in-app", chatId: "shared-chat" });
    db10.setCompanionHome("sess-inapp-2", { channel: "in-app", chatId: "shared-chat" });
    const inAppSharedHome = resolveAllCompanionConfigs(db10, {});
    check(
      "real shared home still dedups: exactly one of the two in-app companions keeps its heartbeat armed",
      inAppSharedHome.filter((c) => c.heartbeatIntervalMinutes === 360).length === 1,
    );
    db10.close();
  }

  // ============ Part 2.5 — card 1b0df437: the env/bootstrap HOME-seed refusal (distinct from Part 2's
  //      binding-bootstrap refusal coverage), and the boot-time stale-STORED-home backstop ============
  {
    // (2.5a) env sets a VALID numeric allowedChatId (the binding bootstrap succeeds) but a BAD non-numeric
    // LOOM_COMPANION_HOME_CHAT_ID — store.ts's OWN home-seed guard (a SEPARATE check from factory.ts's
    // binding-bootstrap refusal, already covered in Part 2 above and companion-nonnumeric-telegram-chatid-
    // refusal.mjs's section G) must refuse to seed it, log a SPECIFIC SETUP error, and leave NO home
    // written — while the config row + binding still arm normally (only HOME was bad).
    const db = new Db(dbFile("p25a.db"));
    const envBadHome = {
      LOOM_COMPANION_BOT_TOKEN: PLAINTEXT, LOOM_COMPANION_CHAT_ID: "700800202", LOOM_COMPANION_SESSION_ID: "sess-badhome",
      LOOM_COMPANION_HOME_CHAT_ID: "@badhome",
    };
    const logBefore = logSink.length;
    const resolved = resolveAllCompanionConfigs(db, envBadHome);
    const newLines = logSink.slice(logBefore);
    check("(2.5a) the companion still resolves (the BINDING chatId was fine — only HOME was bad)", resolved.length === 1 && resolved[0].sessionId === "sess-badhome");
    check("(2.5a) NO home was seeded for the bad env HOME_CHAT_ID", db.getCompanionHome("sess-badhome") === null);
    check(
      "(2.5a) a SPECIFIC SETUP console.error names the session (short form) + 'env/bootstrap home target' + the remedy",
      newLines.some((l) => l.includes("sess-badhome".slice(0, 8)) && /env\/bootstrap home target/.test(l) && /numeric/i.test(l) && /PUT \/api\/companion\/home/.test(l)),
    );
    db.close();

    // (2.5a control) the SAME shape but a GOOD numeric HOME_CHAT_ID seeds the home normally (no regression).
    const dbGood = new Db(dbFile("p25a-control.db"));
    const envGoodHome = {
      LOOM_COMPANION_BOT_TOKEN: PLAINTEXT, LOOM_COMPANION_CHAT_ID: "700800203", LOOM_COMPANION_SESSION_ID: "sess-goodhome",
      LOOM_COMPANION_HOME_CHAT_ID: "700800203",
    };
    resolveAllCompanionConfigs(dbGood, envGoodHome);
    check("(2.5a control) a numeric HOME_CHAT_ID seeds the home normally", JSON.stringify(dbGood.getCompanionHome("sess-goodhome")) === JSON.stringify({ channel: "telegram", chatId: "700800203" }));
    dbGood.close();

    // (2.5b) BOOT-TIME BACKSTOP: a home ALREADY STORED with a bad shape (set directly, bypassing every
    // write-time guard — simulating a legacy row written before 94754bbe's writers existed, or by an older
    // daemon build) is NEVER caught by the env-seed guard above (it only fires when getCompanionHome is
    // UNSET) — RED on the pre-card code: this used to sail through silently every boot. resolveAllConfigs
    // must now warn for EVERY enabled row with a bad-shape stored home, not just the env-pinned session.
    const db2 = new Db(dbFile("p25b.db"));
    db2.upsertCompanionConfig({ sessionId: "sess-stale-home", botTokenBlob: "", channel: "in-app", allowedChatId: "", chatScope: "dm", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true });
    db2.setCompanionHome("sess-stale-home", { channel: "telegram", chatId: "@stalehandle" });
    const logBefore2 = logSink.length;
    resolveAllCompanionConfigs(db2, {});
    const newLines2 = logSink.slice(logBefore2);
    check(
      "(2.5b) an ALREADY-STORED bad-shape home is caught at boot (no env involved at all)",
      newLines2.some((l) => l.includes("sess-stale-home".slice(0, 8)) && /STORED home target/.test(l) && /card 1b0df437/.test(l)),
    );
    check("(2.5b) the stale home is NEVER cleared/rewritten — a WARNING pass only", JSON.stringify(db2.getCompanionHome("sess-stale-home")) === JSON.stringify({ channel: "telegram", chatId: "@stalehandle" }));

    // (2.5b control) a GOOD numeric stored home, WITH a live binding backing it, never warns.
    db2.upsertCompanionConfig({ sessionId: "sess-good-home", botTokenBlob: "", channel: "in-app", allowedChatId: "", chatScope: "dm", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true });
    db2.upsertCompanionBinding({ sessionId: "sess-good-home", channel: "telegram", chatId: "700800300", scope: "dm" });
    db2.setCompanionHome("sess-good-home", { channel: "telegram", chatId: "700800300" });
    const logBefore2b = logSink.length;
    resolveAllCompanionConfigs(db2, {});
    const newLines2b = logSink.slice(logBefore2b);
    check("(2.5b control) a numeric stored home backed by a live binding never warns", !newLines2b.some((l) => l.includes("sess-good-home".slice(0, 8))));

    // (2.5b gap-fix, Code Review item 2) a numeric-SHAPED stored home with NO live binding backing it at
    // all DOES now warn — RED before this fix: the shape check alone never caught this, since the chatId
    // looks like a perfectly ordinary private Telegram chat id.
    db2.upsertCompanionConfig({ sessionId: "sess-numeric-unbound-home", botTokenBlob: "", channel: "in-app", allowedChatId: "", chatScope: "dm", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true });
    db2.setCompanionHome("sess-numeric-unbound-home", { channel: "telegram", chatId: "700800301" }); // no matching binding ever created
    const logBefore2d = logSink.length;
    resolveAllCompanionConfigs(db2, {});
    const newLines2d = logSink.slice(logBefore2d);
    check(
      "(2.5b gap-fix) a numeric-shaped stored home with NO live binding now warns too (not just a bad-shape one)",
      newLines2d.some((l) => l.includes("sess-numeric-unbound-home".slice(0, 8)) && /no live binding/i.test(l) && /card 1b0df437/.test(l)),
    );
    check("(2.5b gap-fix) that home is NEVER cleared/rewritten either — a WARNING pass only, same as the bad-shape case", JSON.stringify(db2.getCompanionHome("sess-numeric-unbound-home")) === JSON.stringify({ channel: "telegram", chatId: "700800301" }));

    // (2.5b control 2) a DISABLED row's bad home never warns (only enabled rows are checked).
    db2.upsertCompanionConfig({ sessionId: "sess-disabled-badhome", botTokenBlob: "", channel: "in-app", allowedChatId: "", chatScope: "dm", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: false });
    db2.setCompanionHome("sess-disabled-badhome", { channel: "telegram", chatId: "@disabledstale" });
    const logBefore2c = logSink.length;
    resolveAllCompanionConfigs(db2, {});
    const newLines2c = logSink.slice(logBefore2c);
    check("(2.5b control 2) a DISABLED row's bad-shape home never warns", !newLines2c.some((l) => l.includes("sess-disabled-badhome".slice(0, 8))));
    db2.close();

    // (2.5c) card 1b0df437 item 6: a group-"@handle" home backed by a LIVE GROUP binding on the EXACT
    // same route is NOT a bad config — it's deliberately exempt, mirroring ChatGateway.deliveryBlockReason's
    // own group-scope exemption (docs/decisions/94754bbe...​.md's new "Is a group @handle HOME supported?"
    // section) — must NOT warn.
    const db3 = new Db(dbFile("p25c.db"));
    db3.upsertCompanionConfig({ sessionId: "sess-group-home", botTokenBlob: "", channel: "in-app", allowedChatId: "", chatScope: "dm", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true });
    db3.setCompanionHome("sess-group-home", { channel: "telegram", chatId: "@ourgroup" });
    db3.upsertCompanionBinding({ sessionId: "sess-group-home", channel: "telegram", chatId: "@ourgroup", scope: "group" });
    const logBefore3 = logSink.length;
    resolveAllCompanionConfigs(db3, {});
    const newLines3 = logSink.slice(logBefore3);
    check("(2.5c) a group-handle home backed by a LIVE GROUP binding on the exact route is exempt — no warning", !newLines3.some((l) => l.includes("sess-group-home".slice(0, 8))));

    // (2.5c negative control) the SAME shape but the binding is dm-scope (not group) — the exemption must
    // NOT apply; this is a genuinely bad config and must still warn.
    db3.upsertCompanionConfig({ sessionId: "sess-dm-badhome", botTokenBlob: "", channel: "in-app", allowedChatId: "", chatScope: "dm", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true });
    db3.setCompanionHome("sess-dm-badhome", { channel: "telegram", chatId: "@notourgroup" });
    db3.upsertCompanionBinding({ sessionId: "sess-dm-badhome", channel: "in-app", chatId: "sess-dm-badhome", scope: "dm" });
    const logBefore3b = logSink.length;
    resolveAllCompanionConfigs(db3, {});
    const newLines3b = logSink.slice(logBefore3b);
    check("(2.5c negative control) a group-handle home with NO live group binding on that route still warns", newLines3b.some((l) => l.includes("sess-dm-badhome".slice(0, 8)) && /STORED home target/.test(l)));
    db3.close();

    // (2.5d, card ddf08614) THE REAL REPRO: a home backed by a LIVE binding ROW that `ChatGateway.
    // deliveryBlockReason` would STILL refuse (here: a dm-scope Telegram binding on a negative/group-
    // shaped chatId, auto-flagged non-private by the write chokepoint itself — card 61e33b99) must still
    // warn. RED on the pre-fix `hasLiveCompanionBinding` row-exists-only check: the binding ROW exists, so
    // the old guard silently skipped this exact case — the gap the Code Review of 1b0df437 found.
    const db4 = new Db(dbFile("p25d.db"));
    db4.upsertCompanionConfig({ sessionId: "sess-flagged-home", botTokenBlob: "", channel: "in-app", allowedChatId: "", chatScope: "dm", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true });
    db4.upsertCompanionBinding({ sessionId: "sess-flagged-home", channel: "telegram", chatId: "-100555", scope: "dm" });
    db4.setCompanionHome("sess-flagged-home", { channel: "telegram", chatId: "-100555" });
    const logBefore4 = logSink.length;
    resolveAllCompanionConfigs(db4, {});
    const newLines4 = logSink.slice(logBefore4);
    check(
      "(2.5d) a home backed by a LIVE but flagged-non-private/group-shaped binding row still warns",
      newLines4.some((l) => l.includes("sess-flagged-home".slice(0, 8)) && /STORED home target/.test(l) && /card 1b0df437/.test(l)),
    );
    check("(2.5d) the home is never cleared/rewritten — a WARNING pass only, same as every other case here", JSON.stringify(db4.getCompanionHome("sess-flagged-home")) === JSON.stringify({ channel: "telegram", chatId: "-100555" }));
    db4.close();
  }

  // ============ Part 3 — the human-only REST CRUD via the REAL buildServer (app.inject) ============
  {
    const db = new Db(dbFile("p3.db"));
    const stub = {};
    const app = await buildServer({ db, pty: stub, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, userAuditMcp: stub, setupMcp: stub, runMcp: stub, control: stub, usageStatus: stub });
    const bodies = []; // every response body — swept for the plaintext at the end.
    const inject = async (opts) => { const r = await app.inject(opts); bodies.push(r.payload); return r; };

    // Real assistant-role sessions backing every sessionId this part exercises on a WRITE route (the
    // write routes now resolve the session via resolveCompanionAgent, same as the read routes) — plus one
    // non-assistant (worker) session to prove the write-route role gate below.
    const p3Now = new Date().toISOString();
    db.insertProject({ id: "p3-proj", name: "Config REST", repoPath: "p3-proj", vaultPath: "p3-proj", config: {}, createdAt: p3Now, archivedAt: null });
    db.insertAgent({ id: "p3-agent-asst", projectId: "p3-proj", name: "Companion", startupPrompt: "P", position: 0, profileId: null, endpoint: false, ioSchema: null });
    for (const sid of ["sess-1", "sess-2", "fresh"]) {
      db.insertSession({
        id: sid, projectId: "p3-proj", agentId: "p3-agent-asst", engineSessionId: `eng-${sid}`, title: null, cwd: "p3-proj",
        processState: "live", resumability: "resumable", busy: false, createdAt: p3Now, lastActivity: p3Now, lastError: null, role: "assistant",
      });
    }
    db.insertAgent({ id: "p3-agent-worker", projectId: "p3-proj", name: "Worker", startupPrompt: "W", position: 1, profileId: null, endpoint: false, ioSchema: null });
    db.insertSession({
      id: "sess-worker", projectId: "p3-proj", agentId: "p3-agent-worker", engineSessionId: "eng-sess-worker", title: null, cwd: "p3-proj",
      processState: "live", resumability: "resumable", busy: false, createdAt: p3Now, lastActivity: p3Now, lastError: null, role: "worker",
    });

    // Empty list to start.
    const list0 = await inject({ method: "GET", url: "/api/companion/config" });
    check("REST GET: empty list before any create", list0.statusCode === 200 && JSON.parse(list0.payload).length === 0);

    // CREATE. card d3f9b4d2 round 2: the config route's own `home` field is now routed through the SAME
    // live-binding guard PUT /api/companion/home uses, so the home's route needs a live binding first —
    // same precondition companion-unbind-reconcile.mjs's own case 9 and 8's PUT /home control exercise.
    db.upsertCompanionBinding({ sessionId: "sess-1", channel: "telegram", chatId: "700800002", scope: "dm" });
    const create = await inject({ method: "POST", url: "/api/companion/config", payload: {
      sessionId: "sess-1", botToken: PLAINTEXT, allowedChatId: "700800001", chatScope: "dm",
      heartbeatIntervalMinutes: 360, home: { channel: "telegram", chatId: "700800002" },
    } });
    const created = JSON.parse(create.payload);
    check("REST POST: create → 201 masked", create.statusCode === 201 && created.configured === true && created.tokenLast4 === LAST4);
    check("REST POST: masked create carries home from the body", JSON.stringify(created.home) === JSON.stringify({ channel: "telegram", chatId: "700800002" }));
    // card b95e3bd0: a create that never set heartbeatPrompt reads back RAW null (not the resolved default).
    check("REST POST: create with no heartbeatPrompt reads back null, not the resolved default", created.heartbeatPrompt === null && created.heartbeatPromptDefault === DEFAULT_HEARTBEAT_PROMPT);
    check("REST POST: envPinned false (no LOOM_COMPANION_* in process.env)", created.envPinned === false);
    check("REST POST: create body has NO plaintext token", !create.payload.includes(PLAINTEXT));
    // The STORED blob is ciphertext.
    check("REST POST: stored blob is encrypted (decrypts to the token, plaintext not stored)", (() => { const row = db.getCompanionConfig("sess-1"); return row.botTokenBlob !== PLAINTEXT && decryptSecret(row.botTokenBlob) === PLAINTEXT; })());

    // GET (list + by id) masked.
    const getList = await inject({ method: "GET", url: "/api/companion/config" });
    check("REST GET list: one masked row, last-4 only", getList.statusCode === 200 && JSON.parse(getList.payload).length === 1 && JSON.parse(getList.payload)[0].tokenLast4 === LAST4);
    const getOne = await inject({ method: "GET", url: "/api/companion/config/sess-1" });
    check("REST GET by id: masked row", getOne.statusCode === 200 && JSON.parse(getOne.payload).sessionId === "sess-1");
    check("REST GET by id: unknown session → 404", (await inject({ method: "GET", url: "/api/companion/config/nope" })).statusCode === 404);

    // UPDATE via POST (upsert), tokenless → the stored token is PRESERVED, cadence changes → 200.
    const upd = await inject({ method: "POST", url: "/api/companion/config", payload: { sessionId: "sess-1", heartbeatIntervalMinutes: 30 } });
    check("REST POST update (tokenless): → 200, cadence updated, token PRESERVED (last-4 unchanged)", upd.statusCode === 200 && JSON.parse(upd.payload).heartbeatIntervalMinutes === 30 && JSON.parse(upd.payload).tokenLast4 === LAST4);
    // card b95e3bd0 — an UNRELATED save (cadence only, no heartbeatPrompt in the body at all). Split into
    // the two halves that catch DIFFERENT things, so neither looks like coverage it isn't:
    //   - the STORED-ROW half (db.getCompanionConfig) passes even PRE-FIX: buildCompanionUpsert already
    //     kept `existing?.heartbeatPrompt ?? null` on an omitted field — that write-path logic was never
    //     broken. It's asserted here as a contract pin, not a regression catcher.
    //   - the RESPONSE half (upd.payload, what a client would actually read back and re-seed a form from)
    //     is THE actual regression catcher: pre-fix, maskCompanionConfig resolved this to the default TEXT
    //     (non-null) instead of null — a web form seeded from that response would then re-send the default
    //     on its NEXT save, pinning it. This is the half that goes RED against the pre-fix code.
    check("REST POST update (unrelated field only): the stored row keeps heartbeatPrompt null (contract pin — true pre-fix too)", db.getCompanionConfig("sess-1").heartbeatPrompt === null);
    check("REST POST update (unrelated field only): the masked RESPONSE also reads null, never the resolved default (THE regression catch)", JSON.parse(upd.payload).heartbeatPrompt === null);

    // PUT a NEW token → last-4 changes; the new blob is ciphertext.
    const NEWTOKEN = "9999999999:BBBnew-secret-token-zzz9876";
    const put = await inject({ method: "PUT", url: "/api/companion/config/sess-1", payload: { botToken: NEWTOKEN } });
    check("REST PUT: new token → 200, last-4 reflects the NEW token", put.statusCode === 200 && JSON.parse(put.payload).tokenLast4 === NEWTOKEN.slice(-4));
    check("REST PUT: new blob is ciphertext (decrypts to the new token)", (() => { const row = db.getCompanionConfig("sess-1"); return decryptSecret(row.botTokenBlob) === NEWTOKEN; })());
    check("REST PUT: body carries neither the old nor the new plaintext token", !put.payload.includes(PLAINTEXT) && !put.payload.includes(NEWTOKEN));
    check("REST PUT: unknown session → 404", (await inject({ method: "PUT", url: "/api/companion/config/ghost", payload: { botToken: NEWTOKEN } })).statusCode === 404);

    // --- SAME-TOKEN COLLISION GUARD (companion multi-bot-token collision guard): the REST config-set path
    // rejects a create/edit that would arm a Telegram token already used by another ENABLED companion —
    // catching it before the reconcile-time skip-and-warn safety net ever has to act. `sess-1` is currently
    // enabled on NEWTOKEN (from the PUT above).
    const collideCreate = await inject({ method: "POST", url: "/api/companion/config", payload: {
      sessionId: "sess-2", botToken: NEWTOKEN, allowedChatId: "700800003", chatScope: "dm",
    } });
    check("REST POST: creating a 2nd ENABLED companion on sess-1's token → 409", collideCreate.statusCode === 409 && /already used by another enabled companion/.test(JSON.parse(collideCreate.payload).error));
    check("REST POST: the rejected collision leaves NO 'sess-2' row", db.getCompanionConfig("sess-2") === undefined);
    check("REST POST: the collision error names the OTHER session, never the plaintext token", !collideCreate.payload.includes(NEWTOKEN) && collideCreate.payload.includes("sess-1".slice(0, 8)));

    // A DISABLED create on the same token is unaffected (never armed, so never a collision).
    const disabledSameToken = await inject({ method: "POST", url: "/api/companion/config", payload: {
      sessionId: "sess-2", botToken: NEWTOKEN, allowedChatId: "700800003", chatScope: "dm", enabled: false,
    } });
    check("REST POST: a DISABLED create on the same token is NOT a collision → 201", disabledSameToken.statusCode === 201);

    // A DIFFERENT token for sess-2 (now enabling it) succeeds — distinct tokens are never a collision.
    const TOKEN_SESS2 = "7000000001:sess-2-own-distinct-token-xyz";
    const enableDistinct = await inject({ method: "PUT", url: "/api/companion/config/sess-2", payload: { botToken: TOKEN_SESS2, enabled: true } });
    check("REST PUT: enabling sess-2 on its OWN distinct token succeeds → 200", enableDistinct.statusCode === 200);

    // Now editing sess-2 to sess-1's token (both enabled) → 409, and sess-2's stored token is UNCHANGED.
    const collidePut = await inject({ method: "PUT", url: "/api/companion/config/sess-2", payload: { botToken: NEWTOKEN } });
    check("REST PUT: editing sess-2 onto sess-1's token (both enabled) → 409", collidePut.statusCode === 409);
    check("REST PUT: the rejected collision left sess-2's token UNCHANGED", decryptSecret(db.getCompanionConfig("sess-2").botTokenBlob) === TOKEN_SESS2);

    // Re-saving sess-1 itself (unchanged token) is NOT a self-collision.
    const selfResave = await inject({ method: "PUT", url: "/api/companion/config/sess-1", payload: { heartbeatIntervalMinutes: 15 } });
    check("REST PUT: re-saving sess-1 with its OWN unchanged token is not a self-collision → 200", selfResave.statusCode === 200);
    // Clean up sess-2 so the remaining assertions below (bodies-never-leak-PLAINTEXT sweep) aren't affected.
    await inject({ method: "DELETE", url: "/api/companion/config/sess-2" });

    // Validation 400s — none of these write/keep a bad row.
    check("REST POST: missing sessionId → 400", (await inject({ method: "POST", url: "/api/companion/config", payload: { botToken: PLAINTEXT, allowedChatId: "c" } })).statusCode === 400);
    check("REST POST: create with NO token → 400", (await inject({ method: "POST", url: "/api/companion/config", payload: { sessionId: "fresh", allowedChatId: "c" } })).statusCode === 400);
    check("REST POST: create with NO allowedChatId → 400", (await inject({ method: "POST", url: "/api/companion/config", payload: { sessionId: "fresh", botToken: PLAINTEXT } })).statusCode === 400);
    check("REST POST: invalid chatScope → 400", (await inject({ method: "POST", url: "/api/companion/config", payload: { sessionId: "fresh", botToken: PLAINTEXT, allowedChatId: "c", chatScope: "public" } })).statusCode === 400);
    check("REST POST: negative cadence → 400", (await inject({ method: "POST", url: "/api/companion/config", payload: { sessionId: "fresh", botToken: PLAINTEXT, allowedChatId: "700800004", heartbeatIntervalMinutes: -5 } })).statusCode === 400);
    check("REST POST: a rejected create left no 'fresh' row", db.getCompanionConfig("fresh") === undefined);

    // ---- WRITE-ROUTE ROLE GATE (bug fix regression): POST /config, /bindings, /allowed-senders, /pairing
    // now resolve the session via resolveCompanionAgent — same as the read routes — so a non-assistant
    // (manager/worker) sessionId is refused, matching the read routes' error shape, while an assistant
    // sessionId still succeeds. Previously these write routes took ANY raw sessionId with no role check.
    const wrongRoleConfig = await inject({ method: "POST", url: "/api/companion/config", payload: {
      sessionId: "sess-worker", botToken: PLAINTEXT, allowedChatId: "chat-worker",
    } });
    check("write-gate: POST /config on a worker (non-assistant) sessionId → 400", wrongRoleConfig.statusCode === 400);
    check("write-gate: POST /config error matches the read routes' shape", /not a companion \(assistant-role\) session/.test(JSON.parse(wrongRoleConfig.payload).error));
    check("write-gate: the rejected config write left no row for 'sess-worker'", db.getCompanionConfig("sess-worker") === undefined);

    const unknownSessionConfig = await inject({ method: "POST", url: "/api/companion/config", payload: {
      sessionId: "no-such-session", botToken: PLAINTEXT, allowedChatId: "chat-x",
    } });
    check("write-gate: POST /config on a sessionId with no session row at all → 404", unknownSessionConfig.statusCode === 404);

    const wrongRoleBinding = await inject({ method: "POST", url: "/api/companion/bindings", payload: {
      sessionId: "sess-worker", channel: "telegram", chatId: "chat-worker", scope: "dm",
    } });
    check("write-gate: POST /bindings on a worker sessionId → 400", wrongRoleBinding.statusCode === 400);
    check("write-gate: the rejected binding write created no binding row", db.listCompanionBindings().every((b) => b.sessionId !== "sess-worker"));

    const wrongRoleAllowedSender = await inject({ method: "POST", url: "/api/companion/allowed-senders", payload: {
      sessionId: "sess-worker", channel: "telegram", senderId: "u1",
    } });
    check("write-gate: POST /allowed-senders on a worker sessionId → 400", wrongRoleAllowedSender.statusCode === 400);

    const wrongRolePairing = await inject({ method: "POST", url: "/api/companion/pairing", payload: {
      sessionId: "sess-worker", grantType: "dm-bind",
    } });
    check("write-gate: POST /pairing on a worker sessionId → 400", wrongRolePairing.statusCode === 400);

    // An assistant-role sessionId still succeeds on every one of the four write routes (no regression).
    const okBinding = await inject({ method: "POST", url: "/api/companion/bindings", payload: {
      sessionId: "sess-1", channel: "telegram", chatId: "920920001", scope: "dm",
    } });
    check("write-gate: POST /bindings on an assistant sessionId still succeeds → 201", okBinding.statusCode === 201);
    const okAllowedSender = await inject({ method: "POST", url: "/api/companion/allowed-senders", payload: {
      sessionId: "sess-1", channel: "telegram", senderId: "u1",
    } });
    check("write-gate: POST /allowed-senders on an assistant sessionId still succeeds → 201", okAllowedSender.statusCode === 201);
    const okPairing = await inject({ method: "POST", url: "/api/companion/pairing", payload: {
      sessionId: "sess-1", grantType: "dm-bind",
    } });
    check("write-gate: POST /pairing on an assistant sessionId still succeeds → 201", okPairing.statusCode === 201);
    // (POST /config on an assistant sessionId is already proven throughout Part 3's create/update flow above.)

    // DELETE.
    const del = await inject({ method: "DELETE", url: "/api/companion/config/sess-1" });
    check("REST DELETE: → ok + row gone", del.statusCode === 200 && db.getCompanionConfig("sess-1") === undefined);
    check("REST DELETE: GET list empty again", JSON.parse((await inject({ method: "GET", url: "/api/companion/config" })).payload).length === 0);
    check("REST DELETE: unknown session is idempotent (200)", (await inject({ method: "DELETE", url: "/api/companion/config/whatever" })).statusCode === 200);

    // The plaintext token appears in NO response body across the whole sequence.
    check("REST: the plaintext token appears in NO response body", bodies.every((b) => !b.includes(PLAINTEXT)));

    await app.close();
    db.close();
  }

  // ============ Part 4 — the token never appears in ANY captured log line ============
  {
    check("logs: the plaintext token appears in NO captured log line", logSink.every((line) => !line.includes(PLAINTEXT)));
  }

  // ============ Part 5 — HUMAN-ONLY: the companion's own MCP surface has NO config/token tool ============
  {
    const db = new Db(dbFile("p5.db"));
    class SeamHost extends createSeamHost(PtyHost) {
      createPty(opts) { return { ...super.createPty(opts), pid: 1 }; }
      stop() {}
    }
    const host = new SeamHost({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} });
    const svc = new SessionService(db, host, new OrchestrationControl());
    const orch = new OrchestrationMcpRouter(db, svc, { companionSessionIds: new Set(["assist-1"]), deliverReply: async () => ({ delivered: true }) });
    const listOf = async (server) => {
      const [clientT, serverT] = InMemoryTransport.createLinkedPair();
      await server.connect(serverT);
      const client = new Client({ name: "cfg-test", version: "0" });
      await client.connect(clientT);
      const names = (await client.listTools()).tools.map((t) => t.name);
      await client.close();
      return names;
    };
    const assistantTools = await listOf(orch.buildServer("assist-1", "assistant"));
    const managerTools = await listOf(orch.buildServer("mgr-1", "manager"));
    // The companion RUN config (bot token!) is human-only loopback REST — no config/token tool on ANY agent
    // surface, LEAST OF ALL the companion's own assistant surface.
    const forbidden = /config|token/i;
    const badAssistant = assistantTools.filter((t) => forbidden.test(t));
    const badManager = managerTools.filter((t) => forbidden.test(t));
    check(`human-only: the companion assistant surface (${assistantTools.length} tools) has NO config/token tool (found: ${badAssistant.join(",") || "none"})`, badAssistant.length === 0);
    check(`human-only: the manager surface has NO config/token tool (found: ${badManager.join(",") || "none"})`, badManager.length === 0);
    // Negative control — prove the gate has teeth.
    check("human-only: negative control — a phantom 'companion_config_set' WOULD trip the gate", forbidden.test("companion_config_set"));
    db.close();
  }
} finally {
  cleanupPathSync(tmpHome);
}

console.log(failures === 0
  ? "\n✅ ALL PASS — DB-backed companion config: bot token ENCRYPTED at rest (plaintext never stored/returned/logged), masked reads expose only configured+last-4, env bootstraps + OVERRIDES the DB row, an enabled row alone boots, disabled/corrupt ⇒ OFF, default-OFF byte-identical, REST CRUD round-trips, NO config/token tool on the companion's MCP surface, a bad-shape env HOME_CHAT_ID is refused with a specific SETUP log (never seeded, the binding still arms), an ALREADY-STORED home with NO live binding is caught at every boot (not just the env-seed path, and not just a bad-SHAPED one — a perfectly numeric-shaped unbound home now warns too) without ever being cleared/rewritten, a disabled row's bad home is never checked, and a home actually backed by a live binding (group-handle included) is exempt from that warning."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
