// The scenario-step classifier (card 7dedef6f, docs/port-order.md section 2 rule 5): assigns every judge scenario to the port step that owns the LAST route, tool or fixture it reaches.
// The ownership tables are section 7 of docs/port-order.md. A route, tool or fixture the tables do not name, or a call this scanner cannot resolve, fails the run; there is no default step.
//   node judge/traceability/scenario-step.mjs            write judge/port-steps.json
//   node judge/traceability/scenario-step.mjs --check    fail if the committed JSON differs from a fresh classification
//   node judge/traceability/scenario-step.mjs --explain <scenario id>
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Corpus, argMounts, enclosingTupleTokens, fakeMcpCalls, implicitMounts, iteratedNames, pathLiterals, requestSites, toolFacts, tokensOf } from "./facts.mjs";
import { DROPPED, EXTERNAL, ownerOfRoute, ownerOfTool, parseOwnership, stepNumber } from "./ownership.mjs";
import { ABSENT_OK, SWEEPS, selectedRoutes } from "../lib/sweeps.mjs";

const JUDGE = path.resolve(import.meta.dirname, "..");
const REPO = path.resolve(JUDGE, "..");
const HOLE = "\u0001";
const SERVER = /^loom-[a-z-]+$/;
const NOT_A_CALL = new Set(["includes", "has", "indexOf", "lastIndexOf", "startsWith", "endsWith", "push", "add", "set", "delete", "test", "eq", "check", "status"]);

const tsv = (name) => fs.readFileSync(path.join(JUDGE, "traceability", name), "utf8").trim().split("\n").slice(1).map((l) => l.replace(/\r$/, "").split("\t"));

export function loadInventory() {
  const routes = [...new Set(tsv("routes.tsv").map((r) => r[1]))];
  const tools = tsv("tools.tsv").map(([server, tool]) => ({ server, tool }));
  return { routes, tools, toolNames: new Set(tools.map((t) => t.tool)), servers: new Set(tools.map((t) => t.server)) };
}

/** The route texts a path literal can stand for: an exact route, else the routes under it (flagged `prefix`: a bare prefix is not a route), else a probe row of the table; `[]` when nothing owns it. */
export function resolvePath(text, routes, table) {
  const cut = text.split("?")[0].replace(/\/$/, "").replace(/:$/, "");
  const segs = cut.split("/").slice(1).map((s) => safeDecode(s));
  const fits = (inv, k, allowLiteralForHole) => {
    const param = inv[k].startsWith(":");
    const s = segs[k];
    if (!s.includes(HOLE)) return param || inv[k] === s;
    if (s === HOLE) return param || allowLiteralForHole;
    const re = new RegExp(`^${s.split(HOLE).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
    return param || re.test(inv[k]);
  };
  const match = (allowLiteralForHole, exact) => routes.filter((r) => {
    const inv = r.split("/").slice(1);
    if (exact ? inv.length !== segs.length : inv.length <= segs.length) return false;
    return segs.every((_, k) => fits(inv, k, allowLiteralForHole));
  });
  const exact = match(false, true);
  if (exact.length) return exact;
  const loose = match(true, true);
  if (loose.length) return loose;
  const under = match(true, false);
  if (under.length) return Object.assign(under, { prefix: true });
  const probe = table.routes.filter((r) => !r.segs.some((x) => x.startsWith(":") || x === "*") && r.segs.length === segs.length && r.segs.every((x, k) => x === segs[k]));
  return probe.map((r) => r.pattern);
}

const safeDecode = (s) => { try { return decodeURIComponent(s.replaceAll(HOLE, "%01")).replaceAll("\u0001", HOLE); } catch { return s; } };

/** The step of a tool called through the routers `mounts`: the highest owner over the mounted routers that have it; with no such router, the single owner every router that has it agrees on. */
export function toolOwner(table, inv, tool, mounts) {
  const has = inv.tools.filter((t) => t.tool === tool).map((t) => t.server);
  const via = has.filter((s) => mounts.has(s));
  const pool = via.length ? via : has;
  const owners = pool.map((s) => ({ server: s, owner: ownerOfTool(table, s, tool) }));
  const missing = owners.find((o) => !o.owner);
  if (missing) throw new Error(`tool ${tool} on ${missing.server} has no row in the section 7 MCP table`);
  const distinct = [...new Set(owners.map((o) => o.owner))];
  if (!via.length && distinct.length > 1) throw new Error(`tool ${tool} is on ${has.join(", ")} (owners ${distinct.join(", ")}) and the scenario mounts none of them`);
  const best = owners.reduce((x, y) => (stepNumber(y.owner) > stepNumber(x.owner) ? y : x));
  return { owner: best.owner, server: best.server };
}

function checkInventoryCovered(table, inv) {
  const gaps = [];
  for (const r of inv.routes) if (!ownerOfRoute(table, r)) gaps.push(`route ${r}`);
  for (const { server, tool } of inv.tools) if (!ownerOfTool(table, server, tool)) gaps.push(`tool ${server}/${tool}`);
  if (gaps.length) throw new Error(`section 7 does not own ${gaps.length} inventory entries: ${gaps.join(", ")}`);
}

const portLater = (owner) => owner === DROPPED || owner === "P8-12";

/**
 * A sweep scenario is owned by the routes its own filter selects (lib/sweeps.mjs), classified for the Rust target. A selected port-later route is skipped by a recorded "Sweep prune" row,
 * or needs none where the sweep's assertion admits an absent route (ABSENT_OK); a prune row that selects nothing, or that an absent route already satisfies, is stale.
 */
export function addSweep(id, table, addRoute, errors, selected, absentOk = ABSENT_OK[id]) {
  const prunes = new Set(table.prunes.filter((r) => r.scenario === id).map((r) => r.route));
  const used = new Set();
  for (const [method, route] of selected) {
    const key = `${method} ${route}`;
    const row = ownerOfRoute(table, route);
    if (row && portLater(row.owner)) {
      if (absentOk?.([method, route])) { if (prunes.has(key)) errors.push(`"Sweep prune" row ${id} / ${key} is redundant: the sweep's assertion already admits an absent route`); }
      else if (prunes.has(key)) used.add(key);
      else errors.push(`sweep ${id} selects ${key}, owned by ${row.owner} (port-later), and section 7 has no "Sweep prune" row for it`);
    } else addRoute(route);
  }
  for (const key of prunes) if (!used.has(key) && !(absentOk && selected.some(([m, r]) => `${m} ${r}` === key && absentOk([m, r])))) errors.push(`"Sweep prune" row ${id} / ${key} is not a port-later route the sweep selects`);
}

/** Keys of a port-later config the code sends: an object-literal key `key:` or `"key":`. */
const sendsKey = (tokens, key) => tokens.some((t, k) => (t.t === "id" || t.t === "str") && t.v === key && tokens[k + 1]?.v === ":" && ["{", ","].includes(tokens[k - 1]?.v));

const rel = (file) => path.relative(REPO, file).replaceAll("\\", "/");

/** Facts of one scenario: `{ items: [{ kind, what, owner }], errors: [] }`. `owner` is a step, DROPPED or EXTERNAL. */
export function scenarioFacts({ id, run, file }, corpus, table, inv) {
  const whole = table.fixtures.find((f) => f.kind === "file" && f.at === rel(file));
  if (whole) return { items: [{ kind: "scenario file", what: whole.at, owner: whole.owner }], errors: [] };
  const seed = [...tokensOf(run.toString()), ...enclosingTupleTokens(file, run.toString())];
  const reached = corpus.reach(seed, file);
  const fixtureByUnit = new Map(table.fixtures.filter((f) => f.kind === "unit").map((f) => [f.at, f]));
  const literals = table.fixtures.filter((f) => f.kind === "literal");
  const units = [{ tokens: seed, fixture: null, key: "(scenario)" }, ...[...reached.values()].map((u) => ({ ...u, fixture: fixtureByUnit.get(u.key) ?? null }))];
  const items = [];
  const errors = [];
  for (const u of units) for (const bk of table.bodyKeys) if (sendsKey(u.tokens, bk.key)) items.push({ kind: "body key", what: bk.key, owner: bk.owner });
  const mounts = new Set();
  const stringMounts = new Set();
  const opaque = table.fixtures.filter((x) => x.kind === "unit" && x.opaque).map((x) => x.at.split("#")[1]);

  for (const u of units) {
    for (const t of u.tokens) {
      if (t.t !== "str") continue;
      for (const f of literals) if (t.v === f.at) items.push({ kind: "marker", what: f.at, owner: f.owner });
    }
    if (u.fixture) {
      items.push({ kind: "fixture", what: u.key.split("#")[1], owner: u.fixture.owner });
      for (const m of u.fixture.mounts) mounts.add(m);
      if (u.fixture.opaque || u.fixture.mounts.length) continue;
    }
    for (const t of u.tokens) if (t.t === "str" && SERVER.test(t.v) && inv.servers.has(t.v)) stringMounts.add(t.v);
    for (const m of implicitMounts(u.tokens)) mounts.add(m);
    for (const o of opaque) for (const m of argMounts(u.tokens, o, inv.servers)) mounts.add(m);
  }
  const callsATool = units.some((u) => toolFacts(u.tokens, inv.toolNames).sites.length || fakeMcpCalls(u.tokens).length);
  if (callsATool) for (const m of stringMounts) mounts.add(m);
  for (const m of mounts) {
    const owner = table.tools.find((r) => r.router === m && r.tools === "*")?.owner;
    if (!owner) errors.push(`mounted router ${m} has no "*" row in the section 7 MCP table`);
    else items.push({ kind: "mount", what: m, owner });
  }

  let directPaths = 0;
  let unreadable = 0;
  let pathLits = 0;
  let toolLits = 0;
  let indirectTools = 0;
  let mountUrls = false;
  const seenRoutes = new Set();
  const seenTools = new Set();
  const toolLiterals = [];
  const addRoute = (route) => {
    if (seenRoutes.has(route)) return;
    seenRoutes.add(route);
    const row = ownerOfRoute(table, route);
    if (!row) errors.push(`route ${route} has no row in the section 7 route table`);
    else items.push({ kind: "route", what: route, owner: row.owner });
  };
  if (SWEEPS[id]) addSweep(id, table, addRoute, errors, selectedRoutes(id));
  for (const u of units.filter((x) => !x.key?.startsWith("judge/lib/sweeps.mjs#"))) {
    const lits = pathLiterals(u.tokens);
    const composedBindings = new Set(lits.filter((l) => l.composedFrom !== undefined).map((l) => l.composedFrom));
    pathLits += lits.length;
    for (const l of lits) {
      const hits = resolvePath(l.text, inv.routes, table);
      const shown = l.text.replaceAll(HOLE, "${}");
      if (!hits.length) errors.push(`path matches no route in the inventory and no probe row: ${shown}`);
      else if (hits.prefix && !composedBindings.has(l.at)) {
        const said = table.pathResolutions.get(shown);
        if (said) for (const route of said) addRoute(route);
        else errors.push(`path ${shown} is only a prefix of ${hits.length} route(s) and is never composed with a suffix this scanner can read`);
      } else if (!hits.prefix) for (const route of hits) addRoute(route);
    }
    const sweeps = u.tokens.filter((t) => t.t === "str" && (t.v === "routes.tsv" || t.v === "tools.tsv")).map((t) => t.v);
    if (sweeps.includes("routes.tsv") && !SWEEPS[id]) errors.push(`reads routes.tsv but scenario ${id} has no filter in judge/lib/sweeps.mjs`);
    if (sweeps.includes("tools.tsv")) errors.push("a tools.tsv sweep has no rule in this classifier");
    if (u.tokens.some((t) => t.t === "id" && t.v === "mcpServers") || u.tokens.some((t, k) => t.v === "url" && u.tokens[k - 1]?.v === ".")) mountUrls = true;
    for (const site of requestSites(u.tokens)) {
      const f = site.first;
      const isPath = f && (f.t === "str" || f.t === "tpl") && lits.some((l) => u.tokens[l.at] === f);
      if (isPath) directPaths++;
      else unreadable++;
    }
    if (u.tokens.some((t, k) => t.v === "daemon" && u.tokens[k + 1]?.v === "." && ["stop", "restart"].includes(u.tokens[k + 2]?.v) && u.tokens[k + 3]?.v === "(")) addRoute("/internal/shutdown");
    for (const { server, tool } of fakeMcpCalls(u.tokens)) {
      if (!inv.toolNames.has(tool)) { errors.push(`FAKE:MCP ${server} ${tool} names a tool the inventory does not list`); continue; }
      try {
        const named = inv.tools.some((t) => t.server === server && t.tool === tool);
        const hit = toolOwner(table, inv, tool, new Set(named ? [server] : mounts));
        items.push({ kind: "tool", what: `${hit.server}/${tool}`, owner: hit.owner });
      } catch (e) { errors.push(e.message); }
    }
    const tf = toolFacts(u.tokens, inv.toolNames);
    toolLits += tf.literals.length;
    for (const s of tf.sites) if (!(s.first && s.first.t === "str") && !s.delegating) indirectTools++;
    toolLiterals.push(...tf.literals);
  }
  const walked = new Set(units.flatMap((u) => [...iteratedNames(u.tokens)]));
  const wrappers = new Set(units.filter((u) => toolFacts(u.tokens, inv.toolNames).sites.some((x) => !(x.first && x.first.t === "str"))).map((u) => (u.key ?? "").split("#")[1]).filter(Boolean));
  for (const { name: tool, direct, callee, first, arr } of toolLiterals) {
    const called = direct || (first && !NOT_A_CALL.has(callee)) || wrappers.has(callee) || (arr && walked.has(arr));
    if (seenTools.has(tool) || !called) continue;
    const mounted = inv.tools.some((t) => t.tool === tool && mounts.has(t.server));
    if (!direct && !mounted) continue;
    seenTools.add(tool);
    try {
      const { owner, server } = toolOwner(table, inv, tool, mounts);
      items.push({ kind: "tool", what: `${server}/${tool}`, owner });
    } catch (e) { errors.push(e.message); }
  }
  if (unreadable && pathLits <= directPaths && !(mountUrls && mounts.size) && !SWEEPS[id]) errors.push(`${unreadable} request call(s) take a path this scanner cannot read and no other path literal or MCP mount URL is in reach`);
  if (indirectTools && !toolLits) errors.push(`${indirectTools} MCP call(s) take a tool name this scanner cannot read and no tool-name literal is in reach`);
  if (!items.length) errors.push("no route, tool or fixture reached: nothing to classify by");
  return { items, errors };
}

export function decide(items) {
  const owned = items.filter((i) => i.owner !== DROPPED && i.owner !== EXTERNAL);
  const flagged = items.filter((i) => i.owner === DROPPED).map((i) => `${i.kind} ${i.what}`);
  if (!owned.length) return { step: null, decidedBy: flagged, flagged };
  const top = Math.max(...owned.map((i) => stepNumber(i.owner)));
  const decidedBy = [...new Set(owned.filter((i) => stepNumber(i.owner) === top).map((i) => `${i.kind} ${i.what}`))].sort();
  return { step: `P8-${top}`, decidedBy: decidedBy.slice(0, 6), ...(flagged.length ? { flagged } : {}) };
}

async function loadScenarios() {
  const dir = path.join(JUDGE, "scenarios");
  const out = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".mjs")).sort()) {
    const file = path.join(dir, f);
    for (const s of (await import(pathToFileURL(file).href)).default) out.push({ id: s.id, run: s.run, file });
  }
  const ids = new Set();
  for (const s of out) { if (ids.has(s.id)) throw new Error(`duplicate scenario id ${s.id}`); ids.add(s.id); }
  return out;
}

export async function classifyAll(portOrderMd) {
  const table = parseOwnership(portOrderMd);
  const inv = loadInventory();
  checkInventoryCovered(table, inv);
  const corpus = new Corpus();
  corpus.fixtureNames = new Set(table.fixtures.filter((f) => f.kind === "unit").map((f) => f.at.split("#")[1]));
  const result = {};
  const failures = [];
  const detail = new Map();
  for (const sc of await loadScenarios()) {
    const facts = scenarioFacts(sc, corpus, table, inv);
    detail.set(sc.id, facts.items);
    if (facts.errors.length) { failures.push({ id: sc.id, file: path.basename(sc.file), errors: [...new Set(facts.errors)] }); continue; }
    result[sc.id] = { file: path.basename(sc.file), ...decide(facts.items) };
  }
  const ids = new Set([...Object.keys(result), ...failures.map((f) => f.id)]);
  for (const [id, o] of table.overrides) {
    if (!ids.has(id)) { failures.push({ id, file: "docs/port-order.md", errors: ["a \"Scenario\" override row names no scenario"] }); continue; }
    if (!result[id]) continue;
    if (result[id].step === o.owner) { failures.push({ id, file: "docs/port-order.md", errors: [`override to ${o.owner} is redundant: the classifier already decides it`] }); continue; }
    result[id] = { file: result[id].file, step: o.owner, decidedBy: [`override: ${o.why}`], classified: result[id].step };
  }
  return { result, failures, detail };
}

export function counts(result) {
  const c = {};
  for (const r of Object.values(result)) c[r.step ?? DROPPED] = (c[r.step ?? DROPPED] ?? 0) + 1;
  return Object.fromEntries(Object.entries(c).sort(([a], [b]) => (Number.isFinite(stepNumber(a)) ? stepNumber(a) : 99) - (Number.isFinite(stepNumber(b)) ? stepNumber(b) : 99)));
}

/** Problems with the per-step counts the document states ("assigns to P8-n (N scenarios)"): a step missing, stated twice or stated wrongly. */
export function checkDocCounts(md, have) {
  const stated = {};
  for (const m of md.matchAll(/assigns to (P8-\d+) \((\d+) scenarios?\b/g)) (stated[m[1]] ??= []).push(Number(m[2]));
  const problems = [];
  for (let n = 0; n <= 12; n++) {
    const step = `P8-${n}`;
    const want = have[step] ?? 0;
    const got = stated[step];
    if (!got) problems.push(`port-order.md does not state the count of ${step} (${want})`);
    else if (got.length > 1) problems.push(`port-order.md states the count of ${step} ${got.length} times`);
    else if (got[0] !== want) problems.push(`port-order.md says ${step} has ${got[0]} scenarios, port-steps.json has ${want}`);
  }
  return problems;
}

export const render = (result) => `${JSON.stringify({ counts: counts(result), scenarios: result }, null, 2)}\n`;

async function main() {
  const args = process.argv.slice(2);
  const md = fs.readFileSync(path.join(REPO, "docs/port-order.md"), "utf8");
  const { result, failures, detail } = await classifyAll(md);
  if (args[0] === "--explain") {
    if (!detail.has(args[1])) { console.error(`--explain: no scenario with id ${args[1] ?? "(none given)"}`); process.exit(2); }
    for (const i of detail.get(args[1]) ?? []) console.log(`${i.owner}\t${i.kind}\t${i.what}`);
    return;
  }
  if (failures.length) {
    for (const f of failures) console.error(`${f.file} :: ${f.id}\n${f.errors.map((e) => `    ${e}`).join("\n")}`);
    console.error(`\n${failures.length} scenario(s) could not be classified. Fix the section 7 tables in docs/port-order.md, never port-steps.json.`);
    process.exit(1);
  }
  const out = path.join(JUDGE, "port-steps.json");
  const text = render(result);
  if (args[0] === "--check") {
    const have = fs.existsSync(out) ? fs.readFileSync(out, "utf8").replace(/\r\n/g, "\n") : "";
    if (have !== text) { console.error("judge/port-steps.json is out of date: run node judge/traceability/scenario-step.mjs"); process.exit(1); }
    const stale = checkDocCounts(md.replace(/\r\n/g, "\n"), counts(result));
    if (stale.length) { console.error(stale.join("\n")); process.exit(1); }
    console.log(`port-steps.json and the per-step counts in port-order.md are current (${Object.keys(result).length} scenarios)`);
    return;
  }
  const crlf = fs.existsSync(out) && fs.readFileSync(out, "utf8").includes("\r\n");
  fs.writeFileSync(out, crlf ? text.replace(/\n/g, "\r\n") : text);
  console.log(JSON.stringify(counts(result)));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) await main();
