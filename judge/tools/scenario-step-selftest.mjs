// Selftest of the scenario-step classifier (judge/traceability/scenario-step.mjs): synthetic scenarios, tables and inventory in a temp dir, no daemon and no network.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Corpus } from "../traceability/facts.mjs";
import { parseOwnership } from "../traceability/ownership.mjs";
import { pathLiterals, tokensOf } from "../traceability/facts.mjs";
import { sweepRoutes, sweepRoutesChecked, selectedRoutes } from "../lib/sweeps.mjs";
import { addSweep, checkDocCounts, decide, resolvePath, scenarioFacts } from "../traceability/scenario-step.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ss-selftest-"));
let failed = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` -- ${detail}`}`);
  if (!ok) failed++;
};
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };

const inv = {
  routes: ["/api/sessions/:id/input", "/api/sessions/:id/merge", "/api/projects/:id/board", "/api/projects/:id/git/log", "/api/projects/:id/git/push", "/internal/shutdown", "/api/late", "/api/projects", "/api/projects/:id", "/api/projects/archived", "/api/skills/:name"],
  tools: [{ server: "loom-tasks", tool: "memory_read" }, { server: "loom-orchestration", tool: "memory_read" }, { server: "loom-orchestration", tool: "worker_spawn" }],
  toolNames: new Set(["memory_read", "worker_spawn"]),
  servers: new Set(["loom-tasks", "loom-orchestration"]),
};

const lib = write("lib.mjs", `
export const queueOf = async (c, id) => (await c.api.get(\`/api/sessions/\${id}/input\`)).json;
export async function fixture(c) { const m = await c.manager(); return m; }
export const unrelated = async (c) => c.api.get("/api/sessions/x/merge");
export class Client {
  constructor() { this.n = 0; }
  async used(c) { return c.api.get("/api/sessions/x/input"); }
  async unused(c) { return c.api.get("/api/sessions/x/merge"); }
  async chain(c) { return this.deep(c); }
  async deep(c) { return c.api.get("/api/projects/x/board"); }
}
export const wrap = (tool, args) => mcp.call(tool, args);
`);
const scenarioFile = write("scn.mjs", `
import { queueOf, fixture, unrelated, Client, wrap } from "./lib.mjs";
export default [];
`);

const keyOf = (name) => new Corpus().key(lib, name);
const md = (extraRoutes = "", extraTools = "") => `## 7. Tables

| Route pattern | Owner | Why |
|---|---|---|
| \`/api/projects/*\` | \`P8-2\` | crud |
| \`/api/projects/:id/board\` | \`P8-3\` | board |
| \`/api/sessions/*\` | \`P8-5\` | sessions |
| \`/api/sessions/:id/merge\` | \`P8-8\` | landing |
| \`/api/skills/*\` | \`P8-2\` | skills |
| \`/api/projects/:id/git/push\` | \`P8-9\` | push |
| \`/internal/shutdown\` | \`P8-2\` | stop |
| \`/api/late\` | \`P8-12\` | port-later |
${extraRoutes}
| MCP router | Tools | Owner | Why |
|---|---|---|---|
| \`loom-tasks\` | \`*\` | \`P8-3\` | core |
| \`loom-orchestration\` | \`*\` | \`P8-7\` | orch |
${extraTools}
| Fixture | Defined at | Owner | Mounts |
|---|---|---|---|
| \`fixture(c)\` | \`${keyOf("fixture")}\` | \`P8-7\` | \`loom-orchestration\` |

| Sweep | Pruned route | Scope |
|---|---|---|
| \`sw\` | \`GET /api/late\` | T03 card policies |

| Body key | Owner | Scope |
|---|---|---|
| \`cardPolicies\` | \`P8-12\` | T03 card policies |
`;
const table = parseOwnership(md());
const facts = (src, t = table, i = inv, file = scenarioFile) => {
  const id = "synthetic";
  const corpus = new Corpus();
  corpus.fixtureNames = new Set();
  return scenarioFacts({ id, run: eval(`(${src})`), file }, corpus, t, i);
};
const owners = (r) => r.items.map((x) => `${x.kind}:${x.what}:${x.owner}`).sort();

// 1. template-string routes
check("template: a whole-segment interpolation is one parameter segment", JSON.stringify(resolvePath("/api/sessions/\u0001/input", inv.routes, table)) === JSON.stringify(["/api/sessions/:id/input"]), JSON.stringify(resolvePath("/api/sessions/\u0001/input", inv.routes, table)));
check("template: an interpolation glued to a literal segment still matches (`board${q}`)", JSON.stringify(resolvePath("/api/projects/\u0001/board\u0001", inv.routes, table)) === JSON.stringify(["/api/projects/:id/board"]), "");
check("template: a whole-segment interpolation is never a literal segment of another route", resolvePath("/api/projects/", inv.routes, table).join() === "/api/projects/:id", resolvePath("/api/projects/", inv.routes, table).join());
check("template: a query string is cut", resolvePath("/api/projects?x=\u0001", inv.routes, table).join() === "/api/projects", "");
const prefixHits = resolvePath("/api/projects/\u0001/git", inv.routes, table);
check("template: a bare prefix resolves to the routes under it, flagged as only a prefix", prefixHits.prefix === true && prefixHits.length === 2, JSON.stringify(prefixHits));
const composed = facts("async (c) => { const b = `/api/projects/${p.id}/git`; await c.api.post(`${b}/log`, {}); }");
check("prefix: a prefix composed with its suffix (`${b}/log`) reaches only that route, not its siblings", owners(composed).join() === "route:/api/projects/:id/git/log:P8-2", owners(composed).join());
const composedPlus = facts("async (c) => { const b = '/api/projects/x/git'; await c.api.post(b + '/log', {}); }");
check("prefix: `b + \"/log\"` composes too", owners(composedPlus).join() === "route:/api/projects/:id/git/log:P8-2", owners(composedPlus).join());
const bare = facts("async (c) => { await c.api.get(`/api/projects/${id}/git`); }");
check("prefix: a bare prefix with no suffix in reach is an error, never every route under it", bare.errors.some((e) => e.includes("only a prefix")) && !bare.items.some((i) => i.kind === "route"), JSON.stringify(bare));
check("concat: a literal followed by + ends in a hole (`\"/api/projects/\" + id`)", pathLiterals(tokensOf('c.api.get("/api/projects/" + id)'))[0]?.text === "/api/projects/\u0001", JSON.stringify(pathLiterals(tokensOf('c.api.get("/api/projects/" + id)'))));
const tpl = facts("async (c) => { await c.api.get(`/api/sessions/${id}/input`); }");
check("template: a scenario's template route reaches its owning row", owners(tpl).includes("route:/api/sessions/:id/input:P8-5"), owners(tpl).join());

// 2. lib-helper import resolution, by call and by name
const viaHelper = facts("async (c) => { await queueOf(c, 1); }");
check("helper: a route reached only through an imported lib function is found", owners(viaHelper).includes("route:/api/sessions/:id/input:P8-5"), owners(viaHelper).join());
check("helper: an imported function the scenario does not name is not followed", !owners(viaHelper).some((o) => o.includes("merge")), owners(viaHelper).join());
const viaFixture = facts("async (c) => { await fixture(c); }");
check("helper: a fixture row is reached through the imported function and carries its mounts", owners(viaFixture).includes("fixture:fixture:P8-7") && owners(viaFixture).includes("mount:loom-orchestration:P8-7"), owners(viaFixture).join());

// 2a. a unit re-exported by an `export { ... }` list resolves to the declaration it stands for
write("reexport-hub.mjs", `
import { queueOf } from "./lib.mjs";
export { queueOf };
`);
write("reexport-alias.mjs", `
import { queueOf as q } from "./lib.mjs";
export { q as queueAlias };
`);
write("reexport-from.mjs", `export { queueOf as viaFrom } from "./lib.mjs";\n`);
const reexported = (file, name) => {
  const src = write(`reexport-${name}.mjs`, `import { ${name} } from "./${file}";\nexport default [];\n`);
  return facts("async (c) => { await NAME(c, 1); }".replace("NAME", name), table, inv, src);
};
for (const [file, name, form] of [["reexport-hub.mjs", "queueOf", "export { x }"], ["reexport-alias.mjs", "queueAlias", "export { x as y }"], ["reexport-from.mjs", "viaFrom", "export { x } from"]]) {
  const r = (() => { try { return owners(reexported(file, name)); } catch (e) { return [String(e.message)]; } })();
  check(`reexport: a unit exported through \`${form}\` is followed to its declaration`, r.includes("route:/api/sessions/:id/input:P8-5"), r.join());
}

// 2b. a class is reached per method, never whole
const usedOnly = facts("async (c) => { await new Client().used(c); }");
check("class: a method the scenario calls is reached and its sibling is not", owners(usedOnly).join() === "route:/api/sessions/:id/input:P8-5", owners(usedOnly).join());
const ctorOnly = facts("async (c) => { new Client(); }");
check("class: an uncalled class method is not reached (naming the class reaches its constructor only)", !ctorOnly.items.some((i) => i.kind === "route"), owners(ctorOnly).join());
const chained = facts("async (c) => { await new Client().chain(c); }");
check("class: a method reached through this.<method> inside a reached method is reached", owners(chained).join() === "route:/api/projects/:id/board:P8-3", owners(chained).join());
const wrapped = facts("async (c) => { await wrap(c, 1); c.check('x', true); c.api.get('/api/projects'); }");
check("tool: a call that passes on a function parameter delegates the name and is not an unreadable call", !wrapped.errors.some((e) => e.includes("tool name")), JSON.stringify(wrapped.errors));

// 2c. a literal array of tuples walked by .map makes its strings the literals of the scenario inside the callback
const tupleRun = "async (c) => { const m = c.mcp(s, server); await m.call(tool, {}); }";
const tupleFile = write("tuples.mjs", `export default [...[["a", "loom-orchestration", "worker_spawn"]].map(([x, server, tool]) => (${tupleRun}))];`);
const tupleFacts = (file) => scenarioFacts({ id: "synthetic", run: eval(`(${tupleRun})`), file }, Object.assign(new Corpus(), { fixtureNames: new Set() }), table, inv);
check("tuples: the strings of the enclosing literal array of tuples are literals the scenario reaches (its mount)", owners(tupleFacts(tupleFile)).includes("mount:loom-orchestration:P8-7"), owners(tupleFacts(tupleFile)).join());
const noTupleFile = write("no-tuples.mjs", `export default [(${tupleRun})];`);
check("tuples: a scenario with no enclosing tuple array gets none", tupleFacts(noTupleFile).errors.length > 0, JSON.stringify(tupleFacts(noTupleFile)));

// 3. a miss fails, never defaults
const unknownRoute = facts("async (c) => { await c.api.get('/api/projects'); await c.api.get('/api/nowhere/at/all'); }");
check("miss: a route in no table and no inventory fails the scenario", unknownRoute.errors.some((e) => e.includes("matches no route")), JSON.stringify(unknownRoute));
const noRow = facts("async (c) => { await c.api.get('/api/skills/x'); }", parseOwnership(md().replace("| `/api/skills/*` | `P8-2` | skills |\n", "")));
check("miss: an inventory route no table row owns fails the scenario", noRow.errors.some((e) => e.includes("no row")), JSON.stringify(noRow));
const unknownTool = facts("async (c) => { await m.call('worker_spawn', {}); }", parseOwnership(md().replace("| `loom-orchestration` | `*` | `P8-7` | orch |\n", "")));
check("miss: a tool whose router has no table row fails the scenario", unknownTool.errors.length > 0, JSON.stringify(unknownTool));
const dynamicTool = facts("async (c) => { const tool = pick(); await m.call(tool, {}); }");
check("miss: a tool name the scanner cannot read, with no literal in reach, fails", dynamicTool.errors.some((e) => e.includes("tool name")), JSON.stringify(dynamicTool));
const nothing = facts("async (c) => { c.check('x', true); }");
check("miss: a scenario that reaches nothing fails, not a default step", nothing.errors.some((e) => e.includes("nothing to classify")), JSON.stringify(nothing));

// 4. the highest step wins
const mixed = decide(facts("async (c) => { await c.api.get('/api/projects'); await c.api.get('/api/projects/x/board'); await c.api.post('/api/sessions/x/merge'); await c.api.get('/api/sessions/x/input'); }").items);
check("highest: the latest owner among the routes decides", mixed.step === "P8-8" && mixed.decidedBy.join() === "route /api/sessions/:id/merge", JSON.stringify(mixed));
const lower = decide([{ kind: "route", what: "a", owner: "P8-3" }, { kind: "fixture", what: "b", owner: "P8-7" }, { kind: "route", what: "c", owner: "P8-2" }]);
check("highest: a fixture outranks lower routes, and P8-10 outranks P8-9 numerically", lower.step === "P8-7" && decide([{ kind: "route", what: "a", owner: "P8-9" }, { kind: "route", what: "b", owner: "P8-10" }]).step === "P8-10", JSON.stringify(lower));
check("highest: a dropped route is flagged, not assigned", JSON.stringify(decide([{ kind: "route", what: "r", owner: "dropped" }])) === JSON.stringify({ step: null, decidedBy: ["route r"], flagged: ["route r"] }), "");

// 5. a tool shared by two routers is decided by the router the scenario mounts
const shared = facts("async (c) => { await t.call('memory_read', {}); const m = c.mcp(s, 'loom-tasks'); }");
check("mounts: a tool on two routers takes the mounted router's owner", owners(shared).includes("tool:loom-tasks/memory_read:P8-3"), owners(shared).join());
const unmounted = facts("async (c) => { await t.call('memory_read', {}); }");
check("mounts: a tool on two routers with different owners and no mount fails", unmounted.errors.some((e) => e.includes("mounts none")), JSON.stringify(unmounted));

// 5b. stop and restart reach the shutdown route; FAKE:MCP lines are tool calls; arrays of tools that are walked are called; a mount string needs a call
const stops = facts("async (c) => { await c.daemon.restart(); }");
check("shutdown: c.daemon.restart reaches /internal/shutdown", owners(stops).includes("route:/internal/shutdown:P8-2"), owners(stops).join());
const fake = facts("async (c) => { await c.api.post('/api/projects', { text: `FAKE:MCP loom-orchestration worker_spawn ${x}` }); }");
check("fake-mcp: a FAKE:MCP line is a call to that tool", owners(fake).some((o) => o.startsWith("tool:loom-orchestration/worker_spawn:")), owners(fake).join());
const fakeUnknown = facts("async (c) => { await c.api.post('/api/projects', { text: 'FAKE:MCP loom-orchestration no_such_tool {}' }); }");
check("fake-mcp: a tool the inventory does not list is an error", fakeUnknown.errors.some((e) => e.includes("no_such_tool")), JSON.stringify(fakeUnknown));
const walkedArray = facts("async (c) => { const m = c.mcp(s, 'loom-orchestration'); const W = [['worker_spawn', {}]]; for (const [t, x] of W) await m.call(t, x); }");
check("array: a tool in an array the scenario walks is called", owners(walkedArray).some((o) => o.startsWith("tool:loom-orchestration/worker_spawn:")), owners(walkedArray).join());
const idleArray = facts("async (c) => { const m = c.mcp(s, 'loom-orchestration'); const W = [['worker_spawn', {}]]; c.check('x', W.length === 1); }");
check("array: a tool in an array nothing walks is not called", !owners(idleArray).some((o) => o.startsWith("tool:")), owners(idleArray).join());
const stringOnly = facts("async (c) => { await c.api.get('/api/projects'); const keys = Object.keys(boot.mcpServers); c.eq('k', keys, ['loom-orchestration']); }");
check("mount: a mount name asserted with no tool call is not a mount", !owners(stringOnly).some((o) => o.startsWith("mount:")), owners(stringOnly).join());
const stringCalled = facts("async (c) => { const u = boot.mcpServers['loom-orchestration']; await t.call('worker_spawn', {}); }");
check("mount: a mount name beside a tool call is a mount", owners(stringCalled).includes("mount:loom-orchestration:P8-7"), owners(stringCalled).join());

// 5c. body keys, sweeps
const sentKey = facts("async (c) => { await c.api.patch('/api/projects/x', { config: { orchestration: { cardPolicies: [] } } }); }");
check("body key: a port-later key sent in an object literal is owned by its row", owners(sentKey).includes("body key:cardPolicies:P8-12"), owners(sentKey).join());
const readKey = facts("async (c) => { const r = await c.api.get('/api/projects/x'); c.eq('p', r.json.cardPolicies, []); }");
check("body key: a property read of the key is not a send", !owners(readKey).some((o) => o.startsWith("body key")), owners(readKey).join());
const sweepFacts = (prunes, selected) => {
  const items = []; const errors = [];
  addSweep("sw", { ...table, prunes }, (r) => items.push(r), errors, selected);
  return { items, errors };
};
const pr = table.prunes;
const okSweep = sweepFacts(pr, [["GET", "/api/projects"], ["GET", "/api/late"]]);
check("sweep: a pruned port-later route is skipped and the rest are the sweep's routes", okSweep.errors.length === 0 && okSweep.items.join() === "/api/projects", JSON.stringify(okSweep));
const noPrune = sweepFacts([], [["GET", "/api/projects"], ["GET", "/api/late"]]);
check("sweep: a selected port-later route with no prune row is an error", noPrune.errors.some((e) => e.includes("no \"Sweep prune\" row")), JSON.stringify(noPrune));
const absent = sweepFacts([], [["GET", "/api/projects"], ["POST", "/api/late"]]);
const absentOk = (id, selected, prunes) => { const items = []; const errors = []; addSweep(id, { ...table, prunes }, (r) => items.push(r), errors, selected, ([m]) => m !== "GET"); return { items, errors }; };
const skipped = absentOk("sw", [["GET", "/api/projects"], ["POST", "/api/late"]], []);
check("sweep: a port-later route the assertion admits absent needs no prune row and is not a route of the sweep", skipped.errors.length === 0 && skipped.items.join() === "/api/projects", JSON.stringify(skipped));
const redundant = absentOk("sw", [["POST", "/api/late"]], [{ scenario: "sw", route: "POST /api/late", scope: "T03" }]);
check("sweep: a prune row for a route an absent route already satisfies is an error", redundant.errors.some((e) => e.includes("redundant")), JSON.stringify(redundant));
check("sweep: without the absent-ok rule that same route is an error (a GET is not satisfied by absence)", absent.errors.some((e) => e.includes("no \"Sweep prune\" row")), JSON.stringify(absent));
const stalePrune = sweepFacts(pr, [["GET", "/api/projects"]]);
check("sweep: a prune row that selects nothing is an error", stalePrune.errors.some((e) => e.includes("not a port-later route")), JSON.stringify(stalePrune));

// 5d. the sweep scenarios prune only on the Rust target
const READS = "rest-parameterless-reads-answer";
const prunesOf = (id) => parseOwnership(fs.readFileSync(path.join(import.meta.dirname, "../../docs/port-order.md"), "utf8")).prunes.filter((r) => r.scenario === id);
const quiet = (fn) => { const log = console.log; console.log = () => {}; try { return fn(); } finally { console.log = log; } };
const refRun = quiet(() => sweepRoutes(READS, { rust: false }));
const rustRun = quiet(() => sweepRoutes(READS, { rust: true }));
check("target: the reference sweeps every selected route and prunes none", refRun.pruned.length === 0 && refRun.kept.length === selectedRoutes(READS).length, `${refRun.kept.length}/${refRun.pruned.length}`);
check("target: the Rust target prunes exactly the section 7 rows of the sweep", rustRun.pruned.length === prunesOf(READS).length && rustRun.pruned.length > 0 && rustRun.kept.length + rustRun.pruned.length === selectedRoutes(READS).length, `${rustRun.kept.length}/${rustRun.pruned.length}`);
const fakeCtx = () => { const bad = []; return { bad, eq: (name, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) bad.push(name); } }; };
const refCtx = fakeCtx();
quiet(() => sweepRoutesChecked(refCtx, READS, { rust: false }));
const rustCtx = fakeCtx();
quiet(() => sweepRoutesChecked(rustCtx, READS, { rust: true }));
check("target: the checked sweep passes on both targets", refCtx.bad.length === 0 && rustCtx.bad.length === 0, JSON.stringify([refCtx.bad, rustCtx.bad]));
const staleMd = fs.readFileSync(path.join(import.meta.dirname, "../../docs/port-order.md"), "utf8").replace("| `GET /api/harness/drain` | H03 default harness |", "| `GET /api/no-such-route` | H03 default harness |");
const staleCtx = fakeCtx();
quiet(() => sweepRoutesChecked(staleCtx, READS, { rust: true, md: staleMd }));
check("target: a prune row that selects no route fails the checked sweep on Rust", staleCtx.bad.length === 1, JSON.stringify(staleCtx.bad));

// 6. the document's per-step counts are checked against the classification
const doc = (n1, n2) => `assigns to P8-1 (${n1} scenarios) ... assigns to P8-2 (${n2} scenario)`;
const only12 = (problems) => problems.filter((p) => /\bP8-[12]\b/.test(p));
check("doc: counts that match the classification raise no problem for those steps", only12(checkDocCounts(doc(5, 1), { "P8-1": 5, "P8-2": 1 })).length === 0, checkDocCounts(doc(5, 1), { "P8-1": 5, "P8-2": 1 }).join());
check("doc: a stale count is named", only12(checkDocCounts(doc(5, 1), { "P8-1": 6, "P8-2": 1 })).some((p) => p.includes("P8-1 has 5")), checkDocCounts(doc(5, 1), { "P8-1": 6 }).join());
check("doc: a step the document never counts is named", checkDocCounts("", {}).length === 13, String(checkDocCounts("", {}).length));

// 7. --explain of an id that is not a scenario fails loudly
const explain = spawnSync(process.execPath, [path.join(import.meta.dirname, "../traceability/scenario-step.mjs"), "--explain", "no-such-scenario-id"], { encoding: "utf8" });
check("explain: an unknown scenario id exits non-zero and names the id", explain.status === 2 && explain.stderr.includes("no-such-scenario-id"), `${explain.status} ${explain.stderr.slice(0, 120)}`);

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
