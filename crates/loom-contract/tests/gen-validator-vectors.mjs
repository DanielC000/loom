// Writes validator_vectors.json from the TS reference (packages/daemon/dist/mcp/platform.js, built): `node gen-validator-vectors.mjs`.
// Each case is a validator, an input (and, for the human validator, the stored sessionEnv names) and what TS answered. The Rust
// validators must answer byte for byte the same, error text and key order included.
// Cases that depend on the host platform (`~` expansion, drive-letter paths, the case of CLAUDE_CONFIG_DIR) are left out here and
// unit-tested in Rust instead.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
process.env.LOOM_HOME = mkdtempSync(path.join(tmpdir(), "loom-vectors-"));
delete process.env.LOOM_PORT;
const m = await import(pathToFileURL(path.join(here, "../../../packages/daemon/dist/mcp/platform.js")).href);

const RUN = {
  human: (i, prior) => m.validateProjectConfigOverride(i, prior ? { priorSessionEnvKeys: new Set(prior) } : undefined),
  agent: (i) => m.validateAgentProjectConfigOverride(i),
  platformPatch: (i) => m.validatePlatformConfigPatch(i),
  platformOverride: (i) => m.validatePlatformConfigOverride(i),
};

const cases = [];
const seen = new Set();
function add(k, input, prior) {
  const text = JSON.stringify(input);
  const key = `${k}|${text}|${JSON.stringify(prior ?? null)}`;
  if (seen.has(key)) return;
  seen.add(key);
  const r = RUN[k](input === undefined ? undefined : JSON.parse(text), prior);
  const c = { k, i: input === undefined ? null : JSON.parse(text) };
  if (prior) c.p = prior;
  c.r = r.ok ? { ok: true, v: r.value } : { ok: false, e: r.error };
  cases.push(c);
}

function setPath(dotted, value) {
  const parts = dotted.split(".");
  let out = value;
  for (let i = parts.length - 1; i >= 0; i--) out = /^\d+$/.test(parts[i]) ? [out] : { [parts[i]]: out };
  return out;
}

const BATTERY = [null, true, "x", "", 0, 1, -1, 1.5, 21, 101, 70000, 1e300, [], {}, ["x"], { a: 1 }];

const PROJECT_LEAVES = [
  "kanbanColumns", "kanbanColumns.0", "kanbanColumns.0.key", "kanbanColumns.0.label", "kanbanColumns.0.role",
  "permission", "permission.mode", "permission.allow", "permission.allow.0", "permission.deny", "permission.startupModeCycles",
  "pty", "pty.cols", "pty.rows", "sessionEnv", "sessionEnv.A",
  "orchestration", "orchestration.gateCommand", "orchestration.mergeGate", "orchestration.mergeGateInterval", "orchestration.commitTrailers",
  "orchestration.commitLogBody", "orchestration.cardPolicies", "orchestration.tasklessGuardedPaths", "orchestration.gateCommandTimeoutMs",
  "orchestration.ungatedLandingCheckCommand", "orchestration.ungatedLandingCheckTimeoutMs", "orchestration.deployCommand",
  "orchestration.deployCommandTimeoutMs", "orchestration.alertWebhook", "orchestration.alertWebhook.url", "orchestration.alertWebhook.events",
  "orchestration.alertWebhook.events.0", "orchestration.alertWebhookTimeoutMs", "orchestration.maxConcurrentWorkers",
  "orchestration.maxConcurrentManagers", "orchestration.recycleAtContextRatio", "orchestration.emergencyRecycleAtContextRatio",
  "orchestration.workerContextWarnRatio", "orchestration.workerContextInterruptRatio", "orchestration.recycleNudgeIntervalMinutes",
  "orchestration.maxUnansweredRecycleNudges", "orchestration.idleNudgeMinutes", "orchestration.maxUnansweredNudges",
  "orchestration.idleDefaultSnoozeMinutes", "orchestration.maxNoticesPerHour", "orchestration.attachmentMaxBytes",
  "orchestration.attachmentMaxCount", "orchestration.idleWorkerMinutes", "orchestration.stuckWorkerMinutes",
  "orchestration.managerBlindTurnMinutes", "orchestration.recycleAtTurnsNoTelemetry", "orchestration.crashRecoveryMaxAttempts",
  "orchestration.resumeDocFilename", "orchestration.rotationMarkers", "orchestration.rotationMarkers.0", "orchestration.rotationMarkers.0.token",
  "orchestration.rotationMarkers.0.caseSensitive", "orchestration.rotationMarkers.0.note", "orchestration.rotationLiveCommitmentsHeading",
  "orchestration.rotationLiveCommitmentsFloor", "orchestration.rotationLiveCommitmentsMarker",
  "docLint", "codescape", "codescape.enabled", "obsidian", "obsidian.autoStart", "obsidian.path", "python", "python.interpreterPath",
  "memory", "memory.budgetTokens", "memory.topK", "memory.maxNotes", "memory.duplicateReportIntervalHours",
  "harness", "harness.default", "harness.scope", "notAKey",
];

const GROUPS = {
  rateLimit: ["defaultBackoffMs", "resetBufferMs", "deadlineAfterResetMs", "deadlineNoResetMs", "recencyWindowMs", "exhaustedThresholdPct",
    "loopBreakerMaxRecaps", "loopBreakerQuickGapMs", "loopBreakerBackoffBaseMs", "loopBreakerBackoffCeilingMs"],
  watchers: ["contextWatchMs", "idleWatchMs", "rateLimitWatchMs", "usagePollMs", "wakeMs", "schedulerMs", "reconcileMs", "snapshotMs", "crashRecoveryWatchMs", "pollMs"],
  timeouts: ["gitOpMs", "gitLocalMs", "gitPushMs", "provisionMs", "busyStaleMs", "runMs"],
  backup: ["intervalMinutes", "keep", "enabled"],
  gateRetry: ["enabled", "settleMs"],
  connections: ["requestTimeoutMs", "maxResponseBytes", "rateLimitMax", "rateLimitWindowMs"],
};
const PLATFORM_LEAVES = [
  "sharedVaultRoots", "sharedVaultRoots.0",
  ...Object.entries(GROUPS).flatMap(([g, ks]) => [g, ...ks.map((k) => `${g}.${k}`)]),
  "integrations", "integrations.codescape", "integrations.codescape.path", "integrations.codescape.memoryCeilingMb",
  "coalesceAgentMessages", "companionVoiceEnabled", "harness", "harness.default", "harness.scope",
  "mutedBrowserNotifications", "mutedBrowserNotifications.0", "attachmentRetentionDays",
  "remoteAccess", "remoteAccess.enabled", "remoteAccess.bindHost", "remoteAccess.port", "remoteAccess.allowedHosts", "remoteAccess.allowedHosts.0",
  "remoteAccess.proxyPort", "remoteAccess.trustedProxyOrigins", "remoteAccess.trustedProxyOrigins.0", "remoteAccess.tls", "remoteAccess.tls.certPath",
  "remoteAccess.tls.keyPath", "remoteAccess.rateLimit", "remoteAccess.rateLimit.perIpPerMin", "remoteAccess.rateLimit.perTokenPerMin",
  "remoteAccess.rateLimit.authFailLockout", "remoteAccess.rateLimit.authFailLockout.maxAttempts", "remoteAccess.rateLimit.authFailLockout.windowMs",
  "remoteAccess.rateLimit.authFailLockout.lockoutMs", "schedulerEnabled", "maxConcurrentGates", "maxConcurrentManagers", "maxConcurrentAuditors",
  "usageSampleIntervalMs", "usageSampleRetentionDays", "updateCheckIntervalMs", "notAKey",
];

for (const leaf of PROJECT_LEAVES) for (const v of BATTERY) for (const k of ["human", "agent"]) add(k, setPath(leaf, v));
for (const leaf of PLATFORM_LEAVES) for (const v of BATTERY) for (const k of ["platformPatch", "platformOverride"]) add(k, setPath(leaf, v));

const roots = [undefined, null, [], "x", 5, true, {}];
for (const r of roots) for (const k of Object.keys(RUN)) add(k, r);

const both = (input, prior) => { add("human", input, prior); add("agent", input); };
const human = (input, prior) => add("human", input, prior);
const patch = (input) => { add("platformPatch", input); add("platformOverride", input); };

// Valid and multi-issue project configs.
both({ orchestration: { maxConcurrentWorkers: 3.0, recycleAtContextRatio: 0.25, resumeDocFilename: "  ok.md ", gateCommand: "pnpm test && pnpm build" }, docLint: true });
both({ orchestration: { maxConcurrentWorkers: 0, bogus: 1, other: 2 } });
both({ orchestration: { maxConcurrentWorkers: 0.5 } });
both({ orchestration: { maxConcurrentWorkers: 1e300 } });
both({ orchestration: { maxConcurrentWorkers: -1e300 } });
both({ orchestration: { recycleNudgeIntervalMinutes: -1e300 } });
both({ orchestration: { resumeDocFilename: ".." } });
both({ orchestration: { resumeDocFilename: "a/b.." } });
both({ orchestration: { resumeDocFilename: "C:/x" } });
both({ orchestration: { resumeDocFilename: "C:x" } });
both({ orchestration: { resumeDocFilename: "ok" }, orchestration2: 1 });
both({ orchestration: { rotationMarkers: [{ token: "", bad: 1 }, { token: "x", caseSensitive: "y" }] } });
both({ orchestration: { rotationMarkers: [{ token: " t ", note: "n" }] } });
both({ orchestration: { alertWebhook: { url: "nope", events: [""] } } });
both({ orchestration: { alertWebhook: { url: "https://x.y/z", events: ["a"] } } });
both({ orchestration: { alertWebhook: { url: "ftp://a", events: [] } } });
both({ orchestration: { alertWebhook: { url: "http://", events: [] } } });
both({ orchestration: { alertWebhook: { url: "a:b", events: [] } } });
both({ orchestration: { alertWebhook: { events: [] } } });
both({ orchestration: { alertWebhook: { url: "https://a.b", events: [], x: 1 } } });
both({ orchestration: { gateCommand: "&&" } });
both({ orchestration: { gateCommand: "   " } });
both({ orchestration: { gateCommand: "" } });
both({ orchestration: { gateCommand: "a '&& b' && \"c && d\"" } });
both({ orchestration: { ungatedLandingCheckCommand: "&& &&" } });
both({ orchestration: { cardPolicies: [] } });
both({ orchestration: { cardPolicies: null } });
both({ orchestration: { cardPolicies: "x" } });
for (const policy of [
  { id: "a", match: { types: ["zz"] }, require: [{ kind: "code-review-report" }] },
  { id: "a", match: { types: ["feat", "fix"], scopes: ["daemon"], cardIds: ["abcdef12"] }, require: [{ kind: "approved-request", requestKind: "mockup" }, { kind: "investigate-checkpoint" }] },
  { id: "a b", match: { types: ["feat"] }, require: [{ kind: "code-review-report" }] },
  { id: "a", name: 5, match: { types: ["feat"] }, require: [{ kind: "code-review-report" }] },
  { id: "a", match: {}, require: [{ kind: "code-review-report" }] },
  { id: "a", match: { types: [] }, require: [{ kind: "code-review-report" }] },
  { id: "a", match: { scopes: ["Bad"] }, require: [{ kind: "code-review-report" }] },
  { id: "a", match: { scopes: ["a b"] }, require: [{ kind: "code-review-report" }] },
  { id: "a", match: { cardIds: ["short"] }, require: [{ kind: "code-review-report" }] },
  { id: "a", match: { types: ["feat"] }, require: [] },
  { id: "a", match: { types: ["feat"] }, require: [{ kind: "nope" }] },
  { id: "a", match: { types: ["feat"] }, require: [{ kind: "code-review-report", extra: 1 }] },
  { id: "a", match: { types: ["feat"] }, require: [{ kind: "approved-request", requestKind: "x" }] },
  { id: "a", match: { types: ["feat"], other: 1 }, require: [{ kind: "code-review-report" }] },
  { id: "a", match: { types: ["feat"] }, require: [{ kind: "code-review-report" }], extra: 1 },
  "notanobject",
]) human({ orchestration: { cardPolicies: [policy] } });
human({ orchestration: { cardPolicies: [{ id: "a", match: { types: ["feat"] }, require: [{ kind: "code-review-report" }] }, { id: "a", match: { types: ["feat"] }, require: [{ kind: "code-review-report" }] }] } });
for (const g of [["/a"], ["a\\b"], ["a/../b"], [" a"], [""], [5], "x", ["src/**", "docs/*.md"], Array.from({ length: 51 }, (_, i) => `p${i}`), ["x".repeat(201)]]) human({ orchestration: { tasklessGuardedPaths: g } });
both({ orchestration: { mergeGateInterval: 1001 } });
both({ orchestration: { mergeGate: "off", mergeGateInterval: 3 } });
both({ orchestration: { gateCommandTimeoutMs: 2147483648 } });
both({ orchestration: { attachmentMaxBytes: 524288001 } });
both({ memory: { budgetTokens: 25001, topK: 0 } });
both({ pty: { cols: 0, rows: 2001 } });
both({ permission: { startupModeCycles: 21, allow: [1], deny: ["a"] } });
both({ permission: { mode: "plan" } });
both({ permission: { mode: "acceptEdits", allow: ["a"], deny: ["b"] } });
both({ permission: { mode: "bypassPermissions" } });
both({ permission: { mode: "default" } });
both({ permission: { mode: 5 } });
both({ permission: "x" });
both({ permission: { startupModeCycles: 1 } });
both({ codescape: { enabled: 1 } });
both({ obsidian: { path: "" } });
both({ obsidian: { autoStart: true } });
both({ python: {} });
both({ harness: { default: "codex", scope: "workers" } });
both({ harness: { scope: "fleet" } });
both({ harness: { default: "gpt" } });
both({ orchestration: {}, pty: {}, memory: {} });
both({ orchestration: { a: 1 }, pty: { cols: 5 } });
both({ kanbanColumns: [] });
both({ kanbanColumns: [{ key: "a", label: "A" }] });
both({ kanbanColumns: [{ key: "a", label: "A", role: "defaultLanding" }, { key: "b", label: "B", role: "terminal" }] });
both({ kanbanColumns: [{ key: "a", label: "A", role: "defaultLanding" }, { key: "a", label: "B", role: "terminal" }, { key: "c", label: "C", role: "active" }, { key: "d", label: "D", role: "active" }] });
both({ kanbanColumns: [{ key: "a", label: "A", role: "defaultLanding", accentColor: "red" }, { key: "a", label: "B", role: "terminal" }] });
both({ kanbanColumns: [{ key: 1 }] });
both({ kanbanColumns: "x" });
both({ kanbanColumns: [{ key: "a", label: "A", role: "defaultLanding" }, { key: "b", label: "B", role: "defaultLanding" }, { key: "c", label: "C", role: "terminal" }, { key: "d", label: "D", role: "review" }, { key: "e", label: "E", role: "review" }] });
both({ kanbanColumns: [{ key: "a", label: "A", role: "nope" }] });

// sessionEnv.
const raw = (text) => JSON.parse(text);
both(raw('{"sessionEnv":{"__proto__":"x"}}'));
both(raw('{"sessionEnv":{"a":"x","__proto__":"x"}}'));
both({ sessionEnv: [] });
both({ sessionEnv: "x" });
both({ sessionEnv: { a: "x", b: 2, "c.d": "e" } });
both({ sessionEnv: { "": "x" } });
both({ sessionEnv: { "a.b": "x" } });
both({ sessionEnv: { "a.b": "x", "c.d": "y" } });
both({ sessionEnv: { "a.b": "x", c: "y" } }, ["a.b"]);
both({ sessionEnv: { "a.b": "x", "c.d": "y" } }, ["a.b"]);
both({ sessionEnv: { A: "x" } }, ["A"]);
both({ sessionEnv: { CLAUDE_CONFIG_DIR: "x" } });
both({ sessionEnv: { CLAUDE_CONFIG_DIR: "x" } }, ["CLAUDE_CONFIG_DIR"]);
both({ sessionEnv: { CLAUDE_CONFIG_DIR_X: "x", CLAUDE: "y" } });
both({ sessionEnv: { A: "•••" } });
both({ sessionEnv: { A: "x" }, obsidian: { path: "/opt/obsidian" }, python: { interpreterPath: "/usr/bin/python3" } });

// Every key the agent schema must refuse, written on its own.
for (const k of ["gateCommand", "gateCommandTimeoutMs", "mergeGate", "mergeGateInterval", "ungatedLandingCheckCommand", "ungatedLandingCheckTimeoutMs",
  "deployCommand", "deployCommandTimeoutMs", "alertWebhook", "alertWebhookTimeoutMs", "maxNoticesPerHour", "commitTrailers", "commitLogBody",
  "cardPolicies", "tasklessGuardedPaths", "attachmentMaxBytes", "attachmentMaxCount"]) {
  both({ orchestration: { [k]: k.endsWith("Ms") ? 5000 : k === "alertWebhook" ? { url: "https://a.b", events: [] } : k.startsWith("commit") || k === "mergeGate" ? "on" : "x" } });
}
both({ obsidian: { path: "/x" } });
both({ python: { interpreterPath: "/x" } });
both({ harness: { default: "claude" } });
both({ sessionEnv: { A: "b" } });
both({ permission: { startupModeCycles: 3 } });
both({ orchestration: { alertWebhook: { url: "https://a.b", events: [] }, gateCommand: "x", mergeGate: "off" }, docLint: true });

// Platform.
patch({ rateLimit: { defaultBackoffMs: null }, schedulerEnabled: null });
patch({ rateLimit: null });
patch({ rateLimit: { defaultBackoffMs: 5 } });
patch({ harness: { scope: "fleet" } });
patch({ harness: { default: "codex" } });
patch({ harness: null });
patch({ remoteAccess: null });
patch({ remoteAccess: { port: 4317 } });
patch({ remoteAccess: { proxyPort: 4317 } });
patch({ remoteAccess: { port: 4318, proxyPort: 4319 } });
patch({ remoteAccess: { port: 0 } });
patch({ remoteAccess: { port: 70000 } });
patch({ remoteAccess: { port: 1.5 } });
for (const h of ["0x7f.0.0.1", "192.168.001.050", "0.0.0.0", "::", "::1", "2001:db8::1", "[::1]", "-bad", "a..b", "bad-", "example.com", "Example.COM", "a_b", "2130706433", "1.2.3", "localhost", " host ", "x".repeat(254), "fe80::1%eth0", "a b"]) patch({ remoteAccess: { bindHost: h } });
patch({ remoteAccess: { enabled: true, bindHost: "0.0.0.0" } });
for (const h of ["127.0.0.1", "localhost", "ok.example", "a.localhost", "::ffff:7f00:1", "::7f00:1", "0:0:0:0:0:0:0:1", "0.example", "10.0.0.5", "0.0.0.0", "::", "0x7f.0.0.1", "[::1]", "::ffff:a00:1"]) patch({ remoteAccess: { allowedHosts: [h] } });
patch({ remoteAccess: { allowedHosts: Array.from({ length: 33 }, (_, i) => `h${i}.example`) } });
for (const o of ["http://a.example", "https://x/y", "https://*.a", "https://localhost", "HTTPS://A.ts.net:443", "http://a.ts.net:8080", " https://a.example", "https://a.example/", "https://u@a.example", "https://a.example.", "https://[2001:db8::1]", "https://127.0.0.1", "ftp://a.example", "https://a.example:8443", "https://a_b.example", "https://-a.example", "https://A.Example"]) patch({ remoteAccess: { trustedProxyOrigins: [o] } });
patch({ remoteAccess: { trustedProxyOrigins: Array.from({ length: 17 }, (_, i) => `https://h${i}.example`) } });
patch({ remoteAccess: { tls: { certPath: "a" } } });
patch({ remoteAccess: { tls: { certPath: "a", keyPath: "b" } } });
patch({ remoteAccess: { tls: null } });
patch({ remoteAccess: { rateLimit: { perIpPerMin: 1 } } });
patch({ remoteAccess: { rateLimit: { perIpPerMin: 1, perTokenPerMin: 2, authFailLockout: { maxAttempts: 1, windowMs: 1000, lockoutMs: 1000 } } } });
patch({ remoteAccess: { rateLimit: { perIpPerMin: 0, perTokenPerMin: 100001, authFailLockout: { maxAttempts: 1001, windowMs: 999, lockoutMs: 86400001 } } } });
patch({ remoteAccess: { enabled: null, bindHost: null, port: null, allowedHosts: null, rateLimit: null } });
patch({ integrations: { codescape: { path: null, memoryCeilingMb: -1 } } });
patch({ integrations: { codescape: { path: "/x", memoryCeilingMb: 4096 } } });
patch({ integrations: { codescape: { memoryCeilingMb: 0 } } });
patch({ integrations: { codescape: null } });
patch({ integrations: null });
patch({ integrations: { other: 1 } });
patch({ connections: { requestTimeoutMs: null } });
patch({ connections: { requestTimeoutMs: 5000, maxResponseBytes: 1024, rateLimitMax: 10, rateLimitWindowMs: 1000 } });
patch({ companionVoiceEnabled: null });
patch({ attachmentRetentionDays: null });
patch({ sharedVaultRoots: null });
patch({ sharedVaultRoots: ["/y"] });
patch({ sharedVaultRoots: ["rel"] });
patch({ sharedVaultRoots: ["/a", ""] });
patch({ sharedVaultRoots: Array.from({ length: 65 }, (_, i) => `/r${i}`) });
patch({ mutedBrowserNotifications: null });
patch({ mutedBrowserNotifications: [] });
patch({ mutedBrowserNotifications: ["request", "quiet-board"] });
patch({ mutedBrowserNotifications: ["zz"] });
patch({ usageSampleIntervalMs: 59999, updateCheckIntervalMs: null });
patch({ usageSampleIntervalMs: 60000, updateCheckIntervalMs: 3600000, usageSampleRetentionDays: 10 });
patch({ watchers: { pollMs: 4999, x: 1 } });
patch({ watchers: { pollMs: 5000, contextWatchMs: 3600000 } });
patch({ backup: { keep: 0, enabled: null } });
patch({ backup: { intervalMinutes: 1440, keep: 500, enabled: false } });
patch({ gateRetry: null });
patch({ gateRetry: { settleMs: 60001 } });
patch({ rateLimit: { exhaustedThresholdPct: 49 }, timeouts: { runMs: 3600001 } });
patch({ coalesceAgentMessages: true, schedulerEnabled: false, maxConcurrentGates: 2, maxConcurrentManagers: 4, maxConcurrentAuditors: 1 });
patch({ maxConcurrentGates: 51 });
patch({ nope: 1, nope2: 2 });
patch({ operatorEnabled: true });

// Fix round 1: an own `__proto__` is skipped by a strict object, in every group a schema nests.
both(raw('{"__proto__":{"a":1}}'));
both(raw('{"__proto__":{"a":1},"bogus":1}'));
both(raw('{"orchestration":{"__proto__":{"x":1}}}'));
both(raw('{"orchestration":{"__proto__":{"x":1},"maxConcurrentWorkers":2}}'));
both(raw('{"orchestration":{"__proto__":{"x":1},"bogus":1}}'));
both(raw('{"memory":{"__proto__":{"x":1}}}'));
both(raw('{"permission":{"__proto__":{"x":1}}}'));
both(raw('{"orchestration":{"rotationMarkers":[{"token":"t","__proto__":{"x":1}}]}}'));
both(raw('{"orchestration":{"rotationMarkers":[{"token":"t","__proto__":1,"bad":1}]}}'));
patch(raw('{"__proto__":{"a":1}}'));
patch(raw('{"remoteAccess":{"__proto__":{"a":1}}}'));
patch(raw('{"rateLimit":{"__proto__":{"a":1},"defaultBackoffMs":60000}}'));
patch(raw('{"backup":{"__proto__":1,"nope":1}}'));

// url() trims with the JS whitespace set before it parses, and stores the trimmed text.
for (const u of [" https://a.b/x ", "\tnope\n", "﻿https://a.b", "https://a.b ", " https://a.b ", "​https://a.b", "https://a.b\u0085"]) {
  both({ orchestration: { alertWebhook: { url: u, events: ["a"] } } });
}

// Array issue order: the items first, then the length checks, then the refinements.
patch({ sharedVaultRoots: ["rel", ...Array.from({ length: 64 }, (_, i) => `/r${i}`)] });
patch({ sharedVaultRoots: [1, ...Array.from({ length: 64 }, (_, i) => `/r${i}`)] });
patch({ remoteAccess: { allowedHosts: ["0x7f.0.0.1", ...Array.from({ length: 32 }, (_, i) => `h${i}.example`)] } });
patch({ remoteAccess: { trustedProxyOrigins: ["bad", ...Array.from({ length: 16 }, (_, i) => `https://h${i}.example`)] } });
patch({ remoteAccess: { trustedProxyOrigins: [1, ...Array.from({ length: 16 }, (_, i) => `https://h${i}.example`)] } });
both({ orchestration: { rotationMarkers: [{ token: "" }, ...Array.from({ length: 200 }, (_, i) => ({ token: `t${i}` }))] } });
both({ orchestration: { rotationMarkers: [{ bad: 1 }, ...Array.from({ length: 200 }, (_, i) => ({ token: `t${i}` }))] } });
both({ kanbanColumns: [] });
both({ kanbanColumns: [{ key: "a", label: "A", role: "nope" }, { key: "a", label: "A" }] });
both({ kanbanColumns: [{ key: "a", label: "" }, { key: "a", label: "A" }] });
both({ kanbanColumns: [{ key: "a" }, { key: "a", label: "A" }] });
both({ kanbanColumns: [{ key: "a", label: "A", extra: 1 }, { key: "a", label: "A" }] });

// JS own-key order: integer-like keys first, ascending.
both(raw('{"sessionEnv":{"b":"x","1":"y","0":"z"}}'));
both(raw('{"sessionEnv":{"b":1,"2":2,"1":"y"}}'));
both(raw('{"sessionEnv":{"b":"x","a.b":"y","2":"z","1.5":"q"}}'));
both(raw('{"zz":1,"2":1,"1":1,"aa":1}'));
both(raw('{"orchestration":{"zz":1,"10":1,"9":1}}'));
patch(raw('{"zz":1,"2":1,"1":1}'));
both(raw('{"orchestration":{"cardPolicies":[{"id":"a","zz":1,"2":1,"1":1,"match":{"types":["feat"]},"require":[{"kind":"code-review-report"}]}]}}'));
both(raw('{"orchestration":{"cardPolicies":[{"id":"a","match":{"types":["feat"],"zz":1,"1":1},"require":[{"kind":"code-review-report"}]}]}}'));
both(raw('{"orchestration":{"cardPolicies":[{"id":"a","match":{"types":["feat"]},"require":[{"kind":"code-review-report","b":1,"1":1}]}]}}'));

// Card-policy scope whitespace is JS `\s`, and an unknown policy key prints raw.
for (const s of ["a b", "a b", "a﻿b", "a b", "a​b", "a\u0085b", "a\tb", "ok", "A", 'q"x']) {
  both({ orchestration: { cardPolicies: [{ id: "p", match: { scopes: [s] }, require: [{ kind: "code-review-report" }] }] } });
}
both({ orchestration: { cardPolicies: [{ id: "p", bogus: 1, match: { scopes: ["a"] }, require: [{ kind: "code-review-report" }] }] } });
both({ orchestration: { cardPolicies: [{ id: "p", 'q"k': 1, match: { scopes: ["a"] }, require: [{ kind: "code-review-report" }] }] } });
both({ orchestration: { cardPolicies: [{ id: "p", "é\n": 1, match: { scopes: ["a"] }, require: [{ kind: "code-review-report" }] }] } });

const lists = {
  configTopLevelKeys: m.CONFIG_TOP_LEVEL_KEYS,
  agentConfigTopLevelKeys: m.AGENT_CONFIG_TOP_LEVEL_KEYS,
  humanOnlyProjectKeys: m.HUMAN_ONLY_PROJECT_CONFIG_KEYS,
  humanOnlyNestedKeys: m.HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS,
  nonClearableNestedKeys: m.NON_CLEARABLE_NESTED_PROJECT_CONFIG_KEYS,
  platformTopLevelKeys: m.PLATFORM_CONFIG_TOP_LEVEL_KEYS,
  platformRemoteAccessKeys: m.PLATFORM_CONFIG_REMOTE_ACCESS_KEYS,
};
writeFileSync(path.join(here, "validator_vectors.json"), JSON.stringify({ lists, cases }) + "\n");
console.log(`${cases.length} cases`);
