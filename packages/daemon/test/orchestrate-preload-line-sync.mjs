import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 43d239d0: the one-shot ToolSearch `select:` preload line(s) in orchestrate/SKILL.md must stay in sync with
// the manager tools the SAME skill's core text names. Two directions:
//   (A) every tool that is (1) a REAL registered manager-surface tool and (2) named inside a backtick span in the
//       core SKILL.md must appear in the preload line — a missing one costs every manager seat an extra ToolSearch;
//   (B) every preload entry must be a REAL registered manager-surface tool under the right namespace — a stale or
//       misspelled entry loads nothing.
// Scope decision: ONLY the core SKILL.md counts for (A), not references/** — the preload is for the always-needed
// loop; a reference's tools are loaded on demand when the reference is read. Name-PRESENCE check only (not that the
// doctrine explains a tool correctly). Real surfaces are built the way role-surface-tools-named-in-doctrine.mjs does.
//
// Run: 1) build, 2) node test/orchestrate-preload-line-sync.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-opls-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
const repo = path.join(tmpHome, "repo");
fs.mkdirSync(repo, { recursive: true });

import { requireHermeticEnv } from "./_guard.mjs";
import { cleanupPathSync } from "./_tmp-fixture.mjs";
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { TaskMcpRouter } = await import("../dist/mcp/server.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

const skillPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "skills", "orchestrate", "SKILL.md");

const now = new Date().toISOString();
const db = new Db();
// `deploy` registers only when the project has a deployCommand: configure it so the surface under test is
// the SUPERSET a manager can ever see (the peer tools register for every manager, no link needed).
db.insertProject({ id: "p1", name: "P", repoPath: repo, vaultPath: repo, config: { orchestration: { deployCommand: "true" } }, createdAt: now, archivedAt: null, reserved: false });
db.insertAgent({ id: "a1", projectId: "p1", name: "A", startupPrompt: "x", position: 0, profileId: null });
db.insertSession({
  id: "s-manager", projectId: "p1", agentId: "a1", engineSessionId: null, title: null, cwd: repo,
  processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
  role: "manager", parentSessionId: null,
});

async function listToolNames(server) {
  const client = new Client({ name: "orchestrate-preload-sync-test", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  await client.close();
  return names;
}

// daemon_restart registers only when isSupervised(); union both states so the result is environment-independent.
async function orchManagerToolNames(orch) {
  const saved = process.env.LOOM_SUPERVISED;
  try {
    process.env.LOOM_SUPERVISED = "1";
    const a = await listToolNames(orch.buildServer("s-manager", "manager"));
    delete process.env.LOOM_SUPERVISED;
    const b = await listToolNames(orch.buildServer("s-manager", "manager"));
    return [...new Set([...a, ...b])].sort();
  } finally {
    if (saved === undefined) delete process.env.LOOM_SUPERVISED; else process.env.LOOM_SUPERVISED = saved;
  }
}

const NS_ORCH = "mcp__loom-orchestration__";
const NS_TASKS = "mcp__loom-tasks__";
const orchTools = await orchManagerToolNames(new OrchestrationMcpRouter(db, {}));
const taskTools = await listToolNames(new TaskMcpRouter(db, {}).buildServer("p1", "s-manager"));
check("manager surfaces register tools (guards a vacuous pass)", orchTools.length > 0 && taskTools.length > 0);
const qualified = new Map(); // qualified name -> bare name
for (const t of orchTools) qualified.set(NS_ORCH + t, t);
for (const t of taskTools) qualified.set(NS_TASKS + t, t);
const bareToQualified = new Map();
for (const [q, b] of qualified) bareToQualified.set(b, [...(bareToQualified.get(b) ?? []), q]);

// ALLOWLIST of tools the core names (backticked) but deliberately leaves out of the preload: "<bare>" -> reason.
// Every entry must still be registered, still named, and still absent from the preload (stale entries fail).
const ALLOWLIST = {
  daemon_restart: "supervised/dev-only tool (registered only under isSupervised()); mentions of it in shipped skills are capped by platform-end-user-no-dogfood.mjs, so the preload line cannot carry it",
};

const text = fs.readFileSync(skillPath, "utf8");

// Preload = every `select:` line that carries mcp__ names (a continuation line "(add `mcp__...`)" also counts).
const preloaded = new Set();
const selectLines = text.split(/\r?\n/).filter((l) => l.includes("select:mcp__"));
check("orchestrate SKILL.md carries a `select:` preload line", selectLines.length > 0);
for (const line of selectLines) {
  const m = line.match(/select:([^\s`]+)/);
  for (const n of (m ? m[1] : "").split(",")) if (n) preloaded.add(n);
}
// "(add `mcp__x,mcp__y` ...)" continuation lines are part of the preload too.
for (const line of text.split(/\r?\n/)) {
  const m = line.match(/^\(add `([^`]+)`/);
  if (m) for (const n of m[1].split(",")) if (n) preloaded.add(n);
}

// (B) every preload entry is a real registered tool under the right namespace.
const unknown = [...preloaded].filter((n) => !qualified.has(n));
if (unknown.length) console.log(`  preload entries that are not registered manager tools: ${unknown.join(", ")}`);
check("(B) every preload entry is a real registered manager-surface tool", unknown.length === 0);

// (A) every real manager tool named in a backtick span of the core text is preloaded.
const spans = [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]).filter((s) => !s.startsWith("select:"));
const spanText = spans.join("\n");
const preloadedBare = new Set([...preloaded].map((n) => qualified.get(n)).filter(Boolean));
const tokenIn = (hay, tool) => new RegExp(`(?<![A-Za-z0-9_])${tool}(?![A-Za-z0-9_])`).test(hay);
const missing = [];
const seenAllow = new Set();
for (const bare of bareToQualified.keys()) {
  if (!tokenIn(spanText, bare)) continue;
  if (bare in ALLOWLIST) { seenAllow.add(bare); if (preloadedBare.has(bare)) missing.push(`${bare} (allowlisted but now preloaded — remove the stale entry)`); continue; }
  if (!preloadedBare.has(bare)) missing.push(bare);
}
if (missing.length) console.log(`  named in core doctrine but missing from the preload line: ${missing.join(", ")}`);
check("(A) every manager tool the core doctrine names (backticked) is in the preload line", missing.length === 0);
for (const k of Object.keys(ALLOWLIST)) check(`allowlist entry ${k} is still registered`, seenAllow.has(k));

console.log(failures === 0 ? `\nAll checks passed.` : `\n${failures} check(s) FAILED.`);
db.close();
cleanupPathSync(tmpHome);
process.exit(failures === 0 ? 0 : 1);
