// Writes config_vectors.json from the TS reference (packages/shared, built to dist): `node gen-config-vectors.mjs`.
// Each case is the inputs plus the leaf paths whose resolved value differs from the platform default.
import { writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const shared = await import(pathToFileURL(path.join(here, "../../../packages/shared/dist/config.js")).href);
const { resolveConfig, PLATFORM_DEFAULTS } = shared;

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

function leaves(value, prefix = "", out = {}) {
  if (isObj(value)) {
    for (const [k, v] of Object.entries(value)) leaves(v, prefix ? `${prefix}.${k}` : k, out);
  } else {
    out[prefix] = value;
  }
  return out;
}

const defaultLeaves = leaves(JSON.parse(JSON.stringify(PLATFORM_DEFAULTS)));
const ENV_NAMES = [
  "LOOM_IDLE_NUDGE_MINUTES", "LOOM_BACKUP_INTERVAL_MINUTES", "LOOM_GATE_RETRY_ENABLED", "LOOM_GATE_RETRY_SETTLE_MS",
  "LOOM_UPDATE_CHECK_INTERVAL_MS", "LOOM_CONTEXT_WATCH_INTERVAL_MS", "LOOM_IDLE_WATCH_INTERVAL_MS", "LOOM_RATE_LIMIT_WATCH_INTERVAL_MS",
  "LOOM_USAGE_POLL_INTERVAL_MS", "LOOM_WAKE_INTERVAL_MS", "LOOM_SCHEDULER_INTERVAL_MS", "LOOM_RECONCILE_INTERVAL_MS",
  "LOOM_SNAPSHOT_INTERVAL_MS", "LOOM_CRASH_RECOVERY_WATCH_INTERVAL_MS", "LOOM_POLL_INTERVAL_MS",
];

function run(project, platform, env = {}) {
  for (const n of ENV_NAMES) delete process.env[n];
  Object.assign(process.env, env);
  const resolved = JSON.parse(JSON.stringify(resolveConfig(project, platform)));
  for (const n of ENV_NAMES) delete process.env[n];
  const now = leaves(resolved);
  const changes = {};
  for (const [k, v] of Object.entries(now)) if (JSON.stringify(defaultLeaves[k]) !== JSON.stringify(v)) changes[k] = v;
  return changes;
}

const cases = [];
const add = (name, project, platform, env) => {
  const c = { name };
  if (project !== undefined) c.project = project;
  if (platform !== undefined) c.platform = platform;
  if (env) c.env = env;
  c.changes = run(project, platform, env);
  cases.push(c);
};

const nest = (dotted, value) => dotted.split(".").reduceRight((acc, k) => ({ [k]: acc }), value);
const sentinel = (v) => (typeof v === "number" ? 7 : typeof v === "boolean" ? !v : typeof v === "string" ? "x" : undefined);

add("no override at all", undefined, undefined);
add("an empty project override equals none", {}, undefined);
add("an empty platform override equals none", undefined, {});

// Every default leaf, set through the project layer, the platform layer at the same path, and the platform layer's flat global keys.
for (const [leaf, d] of Object.entries(defaultLeaves)) {
  const value = sentinel(d);
  if (value === undefined) continue;
  add(`project sets ${leaf}`, nest(leaf, value), undefined);
  add(`platform sets ${leaf}`, undefined, nest(leaf, value));
  const flat = leaf.replace(/^(platform|orchestration)\./, "");
  if (flat !== leaf) add(`platform sets ${flat}`, undefined, nest(flat, value));
}

// A value of zero or false is set, not unset.
for (const leaf of ["orchestration.idleNudgeMinutes", "orchestration.maxNoticesPerHour", "orchestration.attachmentMaxCount", "memory.topK"]) {
  add(`project zero ${leaf}`, nest(leaf, 0), undefined);
}
add("platform zero values survive", undefined, { rateLimit: { resetBufferMs: 0 }, maxConcurrentGates: 0, schedulerEnabled: false, backup: { keep: 0, enabled: false } });
add("explicit null reads as unset", { orchestration: { gateCommand: null, mergeGate: null }, pty: null, harness: { default: null } }, { backup: null, rateLimit: { resetBufferMs: null }, maxConcurrentGates: null });

// Structured and optional values.
add("kanban columns replace the default", { kanbanColumns: [{ key: "a", label: "A" }, { key: "b", label: "B", role: "terminal", wipLimit: 2 }] }, undefined);
add("permission allow is a deduped union and deny replaces", { permission: { allow: ["Bash(x:*)", "mcp__loom-tasks", "Bash(x:*)"], deny: ["Edit"], mode: "plan", startupModeCycles: 0 } }, undefined);
add("permission mode outside the known set passes through", { permission: { mode: "auto" } }, undefined);
add("session env merges and keeps the derived keys last", { sessionEnv: { A: "1", CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: "0", LOOM_OBSIDIAN_AUTOSTART: "no" }, obsidian: { autoStart: true, path: "C:/o" }, python: { interpreterPath: "/usr/bin/python3" } }, undefined);
add("obsidian off derives nothing and an empty path derives nothing", { obsidian: { autoStart: false, path: "p" }, python: { interpreterPath: "" } }, undefined);
add("obsidian on without a path", { obsidian: { autoStart: true } }, undefined);
add("obsidian on with an empty path derives no path key", { obsidian: { autoStart: true, path: "" } }, undefined);
add("optional orchestration keys", { orchestration: { mergeGateInterval: 4, alertWebhook: { url: "https://h/x", events: ["merged"] }, rotationMarkers: [{ token: "T", caseSensitive: true, note: "n" }] } }, undefined);
add("unknown enum values pass through", { orchestration: { mergeGate: "sometimes", commitTrailers: "x", commitLogBody: "y" }, harness: { default: "gemini", scope: "everyone" } }, { harness: { default: "other" } });
add("harness: project beats platform per field", { harness: { default: "codex" } }, { harness: { default: "claude", scope: "fleet" } });
add("harness: platform fills what the project leaves", { harness: {} }, { harness: { scope: "fleet" } });
add("emergency ratio below the ordinary one is raised", { orchestration: { recycleAtContextRatio: 0.7, emergencyRecycleAtContextRatio: 0.5 } }, undefined);
add("a disabled ratio is not clamped", { orchestration: { recycleAtContextRatio: 0.7, emergencyRecycleAtContextRatio: 0 } }, undefined);
add("worker interrupt ratio below warn is raised", { orchestration: { workerContextWarnRatio: 0.9, workerContextInterruptRatio: 0.5 } }, undefined);
add("a ratio of 1 prints as an integer", { orchestration: { recycleAtContextRatio: 1, emergencyRecycleAtContextRatio: 1 } }, undefined);
add("memory is clamped to its ceiling", { memory: { budgetTokens: 99999, topK: 99, maxNotes: 99999, duplicateReportIntervalHours: 99999 } }, undefined);
add("loop breaker base above ceiling is lowered", undefined, { rateLimit: { loopBreakerBackoffBaseMs: 900, loopBreakerBackoffCeilingMs: 100 } });
add("remote access: optional keys and a whole rateLimit replace", undefined, { remoteAccess: { enabled: true, port: 9, allowedHosts: ["a"], proxyPort: 8, trustedProxyOrigins: ["https://o"], tls: { certPath: "c", keyPath: "k" }, rateLimit: { perIpPerMin: 1, perTokenPerMin: 2, authFailLockout: { maxAttempts: 3, windowMs: 4, lockoutMs: 5 } } } });
add("platform lists replace", undefined, { mutedBrowserNotifications: ["request"], sharedVaultRoots: ["/v"], coalesceAgentMessages: true, companionVoiceEnabled: true, attachmentRetentionDays: 9 });
add("a per-project daemon-global key is ignored", { orchestration: { schedulerEnabled: true, maxConcurrentManagers: 9, maxConcurrentAuditors: 9, maxConcurrentGates: 9, gateRetry: { enabled: false, settleMs: 1 } } }, undefined);
add("the platform layer beats a per-project global key", { orchestration: { maxConcurrentGates: 9, schedulerEnabled: true } }, { maxConcurrentGates: 2, schedulerEnabled: false });
add("a valid card policy and guarded path are carried", { orchestration: { cardPolicies: [{ id: "p1", match: { types: ["feat"] }, require: [{ kind: "code-review-report" }] }], tasklessGuardedPaths: ["docs/**"] } }, undefined);

// The env layer, each variable alone and in the forms JavaScript's Number() reads.
const FORMS = ["5", "0x10", "0X1f", "0b101", "0o17", " 12 ", "1e3", "-3", "0", "1.5", "abc", "Infinity", "-Infinity", "NaN", "0x", "1_000", "+7", ".5", "5.", "", "0x20000", "0b100000000000000000", "0o400000", "070000", "1e5"];
for (const name of ENV_NAMES.filter((n) => n !== "LOOM_GATE_RETRY_ENABLED")) {
  for (const form of FORMS) add(`env ${name}=${JSON.stringify(form)}`, undefined, undefined, { [name]: form });
}
for (const form of ["0", "1", "false", "true", "", "  ", " 0", "0 ", "yes"]) add(`env LOOM_GATE_RETRY_ENABLED=${JSON.stringify(form)}`, undefined, undefined, { LOOM_GATE_RETRY_ENABLED: form });
add("env idle nudge: project beats env", { orchestration: { idleNudgeMinutes: 3 } }, undefined, { LOOM_IDLE_NUDGE_MINUTES: "99" });
add("env watcher: platform beats env and env floors at 5000", undefined, { watchers: { wakeMs: 70000 } }, { LOOM_WAKE_INTERVAL_MS: "99", LOOM_POLL_INTERVAL_MS: "10" });
add("env backup and gate retry: platform beats env", undefined, { backup: { intervalMinutes: 11 }, gateRetry: { settleMs: 22 } }, { LOOM_BACKUP_INTERVAL_MINUTES: "5", LOOM_GATE_RETRY_SETTLE_MS: "6", LOOM_GATE_RETRY_ENABLED: "0" });
add("env update check: clamped and platform beats env", undefined, undefined, { LOOM_UPDATE_CHECK_INTERVAL_MS: "1000" });
for (const ms of ["86400000", "86400001", "172800000", "3600000", "3599999"]) add(`env update check at the ceiling ends: ${ms}`, undefined, undefined, { LOOM_UPDATE_CHECK_INTERVAL_MS: ms });
add("env update check: platform override beats env", undefined, { updateCheckIntervalMs: 4000000 }, { LOOM_UPDATE_CHECK_INTERVAL_MS: "5000000" });
add("env applies with a project override too", { pty: { cols: 100 } }, undefined, { LOOM_IDLE_NUDGE_MINUTES: "8", LOOM_BACKUP_INTERVAL_MINUTES: "9" });

const served = (() => {
  const r = resolveConfig(undefined, undefined);
  return JSON.stringify({ ...r.platform, remoteAccess: r.remoteAccess });
})();

writeFileSync(path.join(here, "config_vectors.json"), JSON.stringify({ defaults: JSON.parse(JSON.stringify(PLATFORM_DEFAULTS)), served, cases }, null, 1) + "\n");
console.log(`${cases.length} cases`);
