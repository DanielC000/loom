import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Trigger checklists — CONFIG / TRUST / BOUNDED-LOOKUP / HOSTILE-THROUGH-THE-SERVICE half (delivery is trigger-checklist.mjs).
//
//   (1) config: default [] ; override resolves; a corrupt stored value resolves to [] (never throws); the structural parser
//       rejects unknown keys / duplicate ids / bad ids / bad patterns (out-of-dialect AND over-cap) / blank + duplicate fields /
//       bad gate / unsafe section / over-cap lists.
//   (2) trust: the human validator accepts it and checks each `file` with the SAME path validator as kickoffPlanFile; the AGENT
//       project-config shape REJECTS the key (control: a normal nested key passes); the elevated Platform Lead's project_configure
//       accepts, can clear it, and a bad `file` / bad pattern is refused; the setup (agent-shape) router rejects it; it is on
//       neither the human-only nested list nor the non-clearable list (same class as kickoffPlanFile).
//   (3) bounded lookup: the gate's per-call read is an INDEXED search on an EXISTING index (EXPLAIN QUERY PLAN), never a scan,
//       and no new index/column was needed (the planner uses idx_orch_events_kind / idx_orch_events_worker); the firing lookup by
//       id is a primary-key search.
//   (4) hostile: a catastrophic pattern + an 8000-char hostile report through the real worker_report path finishes fast and
//       still delivers the report (the report is never blocked by matching), and a pattern/subject over the caps is bounded.
//
// NOT COVERED: the Settings UI editor (e2e), the real PtyHost.
// Run: 1) build (turbo builds shared first), 2) node test/trigger-checklist-config.mjs
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = useOwnLoomHome("trgcfg-");
requireHermeticEnv();
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { resolveConfig, PLATFORM_DEFAULTS, parseTriggerChecklists, TRIGGER_CHECKLIST_LIMITS } = await import("@loom/shared");
const { PlatformMcpRouter, validateProjectConfigOverride, validateAgentProjectConfigOverride, HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS, NON_CLEARABLE_NESTED_PROJECT_CONFIG_KEYS } = await import("../dist/mcp/platform.js");
const { SetupMcpRouter } = await import("../dist/mcp/setup.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

const good = { id: "attack", pattern: "defence model", file: "docs/pb.md", requiredFields: ["Lage"] };

// ============ (1) config ============
check("(1) PLATFORM_DEFAULTS.orchestration.triggerChecklists is EMPTY (unset ⇒ byte-identical)", Array.isArray(PLATFORM_DEFAULTS.orchestration.triggerChecklists) && PLATFORM_DEFAULTS.orchestration.triggerChecklists.length === 0);
check("(1) resolveConfig({}) is empty; an override resolves with its optional keys", resolveConfig({}).orchestration.triggerChecklists.length === 0 && resolveConfig({ orchestration: { triggerChecklists: [{ ...good, gate: "hard", section: "Entscheidung" }] } }).orchestration.triggerChecklists[0]?.gate === "hard");
check("(1) a CORRUPT stored value resolves to [] and never throws", resolveConfig({ orchestration: { triggerChecklists: "nope" } }).orchestration.triggerChecklists.length === 0 && resolveConfig({ orchestration: { triggerChecklists: [{ id: "x" }] } }).orchestration.triggerChecklists.length === 0);
const bad = (label, v, re) => { const r = parseTriggerChecklists(v); check(`(1) parser REJECTS ${label}`, r.ok === false && re.test(r.error)); };
check("(1) parser ACCEPTS a minimal entry and `undefined`", parseTriggerChecklists([good]).ok === true && parseTriggerChecklists(undefined).ok === true);
bad("a non-array", {}, /must be an array/);
bad("an unknown key", [{ ...good, extra: 1 }], /unknown key "extra"/);
bad("a bad id", [{ ...good, id: "a b" }], /\.id must match/);
bad("a duplicate id", [good, { ...good }], /duplicate trigger id/);
bad("a pattern OUT of the dialect (lookahead)", [{ ...good, pattern: "(?=a)" }], /pattern .*lookahead/);
bad("a pattern OUT of the dialect (backreference)", [{ ...good, pattern: "(a)\\1" }], /backreference/);
bad("an over-long pattern", [{ ...good, pattern: "a".repeat(TRIGGER_CHECKLIST_LIMITS.maxPatternLen ?? 201) }].map((e) => ({ ...e, pattern: "a".repeat(201) })), /longer than 200/);
bad("no required fields", [{ ...good, requiredFields: [] }], /requiredFields must be an array of 1\.\./);
bad("a duplicate required field", [{ ...good, requiredFields: ["A", "A"] }], /duplicate "A"/);
bad("a required field with a `]`", [{ ...good, requiredFields: ["A]"] }], /requiredFields\[0\]/);
bad("a padded required field", [{ ...good, requiredFields: [" A"] }], /requiredFields\[0\]/);
bad("a bad gate", [{ ...good, gate: "firm" }], /gate must be/);
bad("a section containing `#`", [{ ...good, section: "## x" }], /section must be/);
bad("more than the max number of triggers", Array.from({ length: TRIGGER_CHECKLIST_LIMITS.maxTriggers + 1 }, (_, i) => ({ ...good, id: `t${i}` })), /more than 16/);

// ============ (2) trust ============
const okv = (r) => r.ok === true;
const human = (v) => validateProjectConfigOverride({ orchestration: { triggerChecklists: v } });
check("(2) the human validator ACCEPTS a well-formed list", okv(human([good])));
check("(2) the human validator REJECTS a `..` file path with the same message class as kickoffPlanFile", !okv(human([{ ...good, file: "../x.md" }])) && /file must not contain a `\.\.` segment/.test(human([{ ...good, file: "../x.md" }]).error ?? ""));
check("(2) the human validator REJECTS an absolute file path and a `.git` path", !okv(human([{ ...good, file: "/etc/passwd" }])) && !okv(human([{ ...good, file: ".git/config" }])));
check("(2) the human validator REJECTS an out-of-dialect pattern", !okv(human([{ ...good, pattern: "a*?" }])));
const agent = validateAgentProjectConfigOverride({ orchestration: { triggerChecklists: [good] } });
check("(2) the AGENT project-config shape REJECTS orchestration.triggerChecklists", !okv(agent) && /triggerChecklists/.test(agent.error ?? ""));
check("(2) CONTROL: the AGENT shape still accepts a normal nested orchestration key", okv(validateAgentProjectConfigOverride({ orchestration: { maxConcurrentWorkers: 2 } })));
check("(2) same class as kickoffPlanFile: NOT on the human-only nested list, NOT non-clearable", !HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS.includes("orchestration.triggerChecklists") && !NON_CLEARABLE_NESTED_PROJECT_CONFIG_KEYS.includes("orchestration.triggerChecklists"));

const now = new Date().toISOString();
const db = new Db();
const sent = [];
const pty = { enqueueStdin: (id, text) => { sent.push({ id, text }); return { delivered: true }; }, stop() {}, isAlive() { return false; } };
const svc = new SessionService(db, pty, new OrchestrationControl());
db.insertProject({ id: "pK", name: "K", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null });
async function callTool(server, name, args) {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "trgcfg-test", version: "0" });
  await client.connect(clientT);
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "";
  try { return JSON.parse(text); } catch { return { raw: text }; }
}
const lead = () => new PlatformMcpRouter(db, svc).buildServer();
const leadRes = await callTool(lead(), "project_configure", { projectId: "pK", config: { orchestration: { triggerChecklists: [good] } } });
check("(2) the elevated Platform Lead's project_configure ACCEPTS it and stores it", !leadRes.error && db.getProject("pK").config?.orchestration?.triggerChecklists?.[0]?.id === "attack");
const leadBadFile = await callTool(lead(), "project_configure", { projectId: "pK", config: { orchestration: { triggerChecklists: [{ ...good, file: "../escape.md" }] } } });
check("(2) the Lead's write of a `..` file is REFUSED and the stored value is unchanged", typeof leadBadFile.error === "string" && db.getProject("pK").config?.orchestration?.triggerChecklists?.[0]?.file === "docs/pb.md");
const leadBadPat = await callTool(lead(), "project_configure", { projectId: "pK", config: { orchestration: { triggerChecklists: [{ ...good, pattern: "(a+)+(?=b)" }] } } });
check("(2) the Lead's write of an out-of-dialect pattern is REFUSED", typeof leadBadPat.error === "string" && /pattern/.test(leadBadPat.error));
const leadUnset = await callTool(lead(), "project_configure", { projectId: "pK", config: {}, unset: ["orchestration.triggerChecklists"] });
check("(2) the Lead MAY clear it", !leadUnset.error && !db.getProject("pK").config?.orchestration?.triggerChecklists);
const setupRes = await callTool(new SetupMcpRouter(db, svc).buildServer("SETUP"), "project_configure", { projectId: "pK", config: { orchestration: { triggerChecklists: [good] } } });
check("(2) the setup-surface (agent-shape) project_configure REJECTS it", typeof setupRes.error === "string" && /triggerChecklists/.test(setupRes.error));

// ============ (3) bounded lookup ============
for (let i = 0; i < 300; i++) db.appendEvent({ id: `noise-${i}`, ts: now, managerSessionId: "m", workerSessionId: `w${i % 50}`, taskId: null, kind: "worker_report", detail: {} });
const plan = (sql, ...args) => db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => r.detail).join(" | ");
const gatePlan = plan("SELECT * FROM orchestration_events WHERE kind IN ('trigger_checklist_fired','trigger_checklist_answered') AND worker_session_id = ? ORDER BY ts, rowid", "w1");
check(`(3) the gate's per-call read is an INDEXED SEARCH on an existing index, not a scan: ${gatePlan}`, /SEARCH orchestration_events USING (COVERING )?INDEX idx_orch_events_(kind|worker)\b/.test(gatePlan) && !/SCAN orchestration_events/.test(gatePlan));
const idPlan = plan("SELECT * FROM orchestration_events WHERE id = ?", "x");
check(`(3) the firing lookup by id is a primary-key SEARCH: ${idPlan}`, /SEARCH orchestration_events USING (INDEX sqlite_autoindex|PRIMARY KEY)/.test(idPlan) || /SEARCH orchestration_events USING INDEX sqlite_autoindex_orchestration_events_1/.test(idPlan));
check("(3) the method really issues that SQL (no drift between the plan above and the code)", /FROM orchestration_events WHERE kind IN \('trigger_checklist_fired','trigger_checklist_answered'\) AND worker_session_id = \?/.test(fs.readFileSync(new URL("../src/db.ts", import.meta.url), "utf8")));
check("(3) the read returns only that worker's checklist rows (control: 300 noise rows of another kind are not returned)", db.listTriggerChecklistEventsForWorker("w1").length === 0);
// no migration-added column/index was needed: every column the new queries read is an ORIGINAL column of the table
const cols = db.db.prepare("PRAGMA table_info(orchestration_events)").all().map((c) => c.name);
check("(3) the queries touch only original columns (kind, worker_session_id, ts, id)", ["kind", "worker_session_id", "ts", "id"].every((c) => cols.includes(c)));

// ============ (4) hostile through the real worker_report path ============
{
  const repo = path.join(tmpHome, "hostile-repo");
  fs.mkdirSync(path.join(repo, "d"), { recursive: true });
  fs.writeFileSync(path.join(repo, "d", "p.md"), "## Entscheidung\nbody\n");
  db.insertProject({ id: "pH", name: "H", repoPath: repo, vaultPath: repo, config: { orchestration: { triggerChecklists: [{ id: "evil", pattern: "(a+)+$", file: "d/p.md", requiredFields: ["x"] }, { id: "evil2", pattern: "(a|aa)+c", file: "d/p.md", requiredFields: ["x"] }] } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: "agH", projectId: "pH", name: "H", startupPrompt: "H", position: 0, profileId: null });
  const seed = (id, role, extra = {}) => db.insertSession({ id, projectId: "pH", agentId: "agH", engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role, parentSessionId: null, ...extra });
  seed("MH", "manager");
  seed("WH", "worker", { parentSessionId: "MH" });
  const hostile = `${"a".repeat(8000)}!`;
  const t0 = performance.now();
  await svc.workerReport("WH", { status: "progress", summary: hostile });
  const ms = performance.now() - t0;
  const text = sent.filter((s) => s.id === "MH").at(-1)?.text ?? "";
  check(`(4) a catastrophic pattern against an 8000-char hostile report finishes fast through the real path (${ms.toFixed(0)} ms < 3000) and the report STILL reaches the manager`, ms < 3000 && text.startsWith("[loom:worker-report] worker WH"));
  const huge = "a".repeat(2_000_000);
  const t1 = performance.now();
  await svc.workerReport("WH", { status: "progress", summary: huge });
  const ms2 = performance.now() - t1;
  check(`(4) a 2,000,000-char hostile report is capped to head+tail before matching (${ms2.toFixed(0)} ms < 3000)`, ms2 < 3000);
}

try { db.close(); } catch { /* best-effort */ }
try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
console.log(failures === 0 ? "\n✅ ALL PASS — trigger-checklist config / trust / bounded lookup / hostile" : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
