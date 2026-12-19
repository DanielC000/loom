#!/usr/bin/env node
// Proposes a scenario for each B1 (black-box-expressible) test of the frozen v0.32.0 corpus, then applies the reviewed verdicts.
//   node judge/traceability/map-b1.mjs [--check] [<test-classification.csv> <packages/daemon/test>]
// The inputs default to the committed classification-v2.csv and the tree of this repo's v0.32.0 tag (git archive).
// Writes b1-tests.tsv next to this file (--check writes nothing and exits 1 unless regeneration reproduces it). A row named in a
// b1-<family>-round<N>.tsv (see b1-rounds.mjs) takes its verdict from the latest round, else from b1-review.tsv; every other row is the mechanical guess.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { B1_STATUSES, checkRowValues, here, loadRoundRows, shadowedReviewRows } from "./b1-rounds.mjs";
import { extractFrozenTests } from "./frozen-tests.mjs";
import { refuseUnknownFlags } from "../mutants/script-args.mjs";

const USAGE = "usage: node judge/traceability/map-b1.mjs [--check] [<test-classification.csv> <packages/daemon/test>] [--help]";
refuseUnknownFlags(process.argv.slice(2), { bool: ["--check"], positional: true, usage: USAGE });

const root = path.resolve(here, "..");
const lf = (t) => t.replaceAll("\r\n", "\n");
const [givenCsv, givenTests] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const csvPath = givenCsv ?? path.join(here, "classification-v2.csv");
let testDir = givenTests;
if (!testDir) {
  try { const frozen = extractFrozenTests(); testDir = frozen.dir; process.on("exit", frozen.cleanup); } catch (e) { console.error(e.message); process.exit(2); }
}
if (!fs.existsSync(csvPath) || !fs.existsSync(testDir)) { console.error(USAGE); process.exit(2); }

const read = (f) => fs.readFileSync(path.join(here, f), "utf8").replaceAll("\r\n", "\n");
const tsv = (f) => read(f).trim().split("\n").slice(1).map((l) => l.split("\t"));

const parseCsv = (t) => {
  const out = []; let row = []; let field = ""; let quoted = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (quoted) { if (c === '"') { if (t[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += c; }
    else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field.replace(/\r$/, "")); out.push(row); row = []; field = ""; }
    else field += c;
  }
  if (field || row.length) { row.push(field); out.push(row); }
  return out;
};
const [head, ...body] = parseCsv(fs.readFileSync(csvPath, "utf8"));
const col = Object.fromEntries(head.map((h, i) => [h, i]));
const b1 = body.filter((r) => r[col.bucket] === "B1").map((r) => ({ file: r[col.file], protocol: r[col.protocol], trigger: r[col.trigger], behaviour: r[col.behaviour] }));

const scenarios = [];
for (const f of fs.readdirSync(path.join(root, "scenarios")).filter((x) => x.endsWith(".mjs")).sort()) scenarios.push(...(await import(pathToFileURL(path.join(root, "scenarios", f)).href)).default);
const scenarioIds = new Set(scenarios.map((s) => s.id));
const coverage = JSON.parse(read("coverage.json"));

// Surface keys: route paths (method-blind) and tool names, shared by a test and a scenario.
const routePaths = [...new Set(tsv("routes.tsv").filter(([m]) => m !== "ALL").map(([, p]) => p))];
const toolNames = [...new Set(tsv("tools.tsv").map(([, t]) => t))];
const statusRules = tsv("status.tsv").map(([pattern, status, reason]) => ({ re: new RegExp("^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$"), status, reason }));
const PLUMBING_PATHS = new Set(["/api/projects", "/api/projects/:id/agents", "/api/agents/:id/sessions", "/api/sessions", "/api/sessions/:id/input", "/internal/shutdown", "/api/projects/:id/tasks", "/api/tasks/:id", "/api/setup/home", "/api/version", "/api/orchestration/pause"]);
const segs = (p) => p.split("/");
const matchRoute = (observed) => routePaths.filter((r) => { const a = segs(r); const b = segs(observed); return a.length === b.length && a.every((s, i) => s.startsWith(":") || s === b[i] || b[i] === ":x"); }).sort((a, b) => segs(b).filter((s) => !s.startsWith(":")).length - segs(a).filter((s) => !s.startsWith(":")).length)[0];

const snake = (id) => id.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
const testSurface = (text) => {
  const keys = new Set();
  for (const m of text.matchAll(/["'`](\/(?:api|internal|hooks|ws)\/[^"'`?\s]*)/g)) {
    const p = m[1].replace(/\$\{[^}]*\}/g, ":x").replace(/\/+$/, "");
    const hit = matchRoute(p);
    if (hit && !hit.startsWith("/internal/test/")) keys.add(`route ${hit}`);
  }
  const quoted = new Set([...text.matchAll(/["'`]([a-z][a-z0-9_]*)["'`]/g)].map((m) => m[1]));
  const idents = new Set([...text.matchAll(/\b([a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*)\b/g)].map((m) => snake(m[1])));
  for (const t of toolNames) if (t.includes("_") ? quoted.has(t) || idents.has(t) : quoted.has(t)) keys.add(`tool ${t}`);
  return keys;
};
const scenarioSurface = (s) => {
  const keys = new Set();
  const d = coverage[s.id];
  if (!d || d.sweep) return keys;
  const covers = s.covers ?? [];
  for (const [req, st] of Object.entries(d.requests)) {
    const p = req.slice(req.indexOf(" ") + 1);
    if (/^\/mcp/.test(p) || !Object.keys(st).some((x) => x !== "401")) continue;
    if (PLUMBING_PATHS.has(p) && !covers.some((c) => c.includes(p))) continue;
    keys.add(`route ${p}`);
  }
  for (const [k, o] of Object.entries(d.tools)) if (Object.keys(o).some((x) => x !== "not-found")) keys.add(`tool ${k.split(":")[1]}`);
  return keys;
};

const STOP = new Set("a an and the of to in on for is it its by with from not no or as at be are that this when only never every one two any its into than then but via does do once each own test tests mjs card".split(" "));
const words = (s) => (s.toLowerCase().match(/[a-z][a-z0-9]+/g) ?? []).map((w) => w.replace(/(ies)$/, "y").replace(/(es|s)$/, "")).filter((w) => w.length > 2 && !STOP.has(w));
const header = (text) => text.split("\n").slice(0, 25).filter((l) => /^\s*(\/\/|\*|\/\*)/.test(l)).join(" ");

const tests = b1.map((t) => {
  const text = fs.readFileSync(path.join(testDir, t.file), "utf8");
  return { ...t, surface: testSurface(text), words: words(`${t.file.replace(/\.mjs$/, "").replaceAll("-", " ")} ${t.behaviour} ${header(text)}`) };
});
const scen = scenarios.map((s) => ({ id: s.id, surface: scenarioSurface(s), words: words(`${s.id.replaceAll("-", " ")} ${s.title} ${(s.covers ?? []).join(" ")}`) }));

const df = new Map();
for (const s of scen) for (const k of s.surface) df.set(k, (df.get(k) ?? 0) + 1);
const idf = (k) => Math.log((scen.length + 1) / ((df.get(k) ?? 0) + 1));
const wdf = new Map();
for (const s of scen) for (const w of new Set(s.words)) wdf.set(w, (wdf.get(w) ?? 0) + 1);
const vec = (ws) => { const v = new Map(); for (const w of ws) if (wdf.has(w)) v.set(w, (v.get(w) ?? 0) + Math.log((scen.length + 1) / (wdf.get(w) + 1))); return v; };
const cos = (a, b) => { let d = 0; for (const [k, x] of a) d += x * (b.get(k) ?? 0); const n = (v) => Math.sqrt([...v.values()].reduce((s, x) => s + x * x, 0)); return d ? d / (n(a) * n(b)) : 0; };
for (const s of scen) s.vec = vec(s.words);

const SURFACE_MIN = 2.5;
const TEXT_MIN = 0.3;
const rowKeys = (k) => { const [kind, name] = k.split(" "); return kind === "route" ? tsv("routes.tsv").filter(([, p]) => p === name).map(([m, p]) => `${m} ${p}`) : tsv("tools.tsv").filter(([, t]) => t === name).map(([s, t]) => `${s}:${t}`); };
const pruned = (k) => { const verdicts = rowKeys(k).map((key) => statusRules.find((x) => x.re.test(key))); return verdicts.length && verdicts.every((r) => r?.status === "pruned") ? verdicts[0].reason.split(".")[0] : null; };

const guess = (t) => {
  const v = vec(t.words);
  const scored = scen.map((s) => ({ id: s.id, surface: [...t.surface].filter((k) => s.surface.has(k)).reduce((a, k) => a + idf(k), 0), text: cos(v, s.vec) }))
    .map((x) => ({ ...x, score: x.surface + 4 * x.text }))
    .filter((x) => x.surface >= SURFACE_MIN || x.text >= TEXT_MIN)
    .sort((a, b) => b.score - a.score);
  const drops = [...t.surface].map(pruned).filter(Boolean);
  if (t.surface.size && drops.length === t.surface.size) return { status: "dropped", scenarios: [], note: `only reaches pruned surface: ${[...new Set(drops)].join("; ")}` };
  if (!scored.length) return { status: "not yet", scenarios: [], note: t.trigger === "external" ? "no scenario shares its surface or subject" : `no scenario shares its surface or subject; needs a ${t.trigger} hook` };
  return { status: "candidate", scenarios: scored.slice(0, 5).map((x) => x.id), note: `unreviewed guess: surface ${scored[0].surface.toFixed(1)}, text ${scored[0].text.toFixed(2)}` };
};

const review = fs.existsSync(path.join(here, "b1-review.tsv")) ? new Map(tsv("b1-review.tsv").map(([file, status, sc, note]) => [file, { status, scenarios: sc === "-" ? [] : sc.split(","), note }])) : new Map();
for (const [file, r] of review) {
  if (!tests.some((t) => t.file === file)) { console.error(`b1-review.tsv names ${file}, which is not a B1 test`); process.exit(2); }
  for (const s of r.scenarios) if (!scenarioIds.has(s)) { console.error(`b1-review.tsv row ${file} names unknown scenario ${s}`); process.exit(2); }
}
const rounds = loadRoundRows();
const roundErrors = [...rounds.errors, ...shadowedReviewRows(review.keys(), rounds.rows), ...checkRowValues(rounds.rows, { tests: new Set(tests.map((t) => t.file)), scenarioIds }), ...[...rounds.named].filter((n) => !tests.some((t) => t.file === n)).map((n) => `a round file names ${n}, which is not a B1 test`)];
if (roundErrors.length) { for (const e of [...new Set(roundErrors)]) console.error(e); process.exit(2); }
const lines = ["test\tprotocol\ttrigger\tstatus\tscenarios\tbasis\tnote"];
for (const t of tests.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))) {
  const r = rounds.rows.get(t.file) ?? review.get(t.file);
  const v = r ?? guess(t);
  lines.push([t.file, t.protocol, t.trigger, v.status, v.scenarios.join(",") || "-", r ? "reviewed" : "mechanical", v.note.replaceAll("\t", " ")].join("\t"));
}
const target = path.join(here, "b1-tests.tsv");
const existing = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
const text = lines.join(existing.includes("\r\n") ? "\r\n" : "\n") + (existing.includes("\r\n") ? "\r\n" : "\n");
const c = (s) => lines.filter((l) => l.split("\t")[3] === s).length;
const summary = `${tests.length} B1 tests; ${B1_STATUSES.map((s) => `${s} ${c(s)}`).join(", ")}; reviewed ${review.size}, round rows ${rounds.rows.size}`;
if (process.argv.includes("--check")) {
  const same = lf(existing) === lf(text);
  console.log(same ? `b1-tests.tsv regenerates unchanged: ${summary}` : "b1-tests.tsv is not what regeneration produces: re-run map-b1.mjs and read the diff");
  process.exit(same ? 0 : 1);
}
fs.writeFileSync(target, text);
console.log(`wrote b1-tests.tsv: ${summary}`);
