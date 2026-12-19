#!/usr/bin/env node
// Builds TRACEABILITY.md from: the reference inventory (routes.tsv, tools.tsv), a measured run (coverage.json, from
// `node judge/run.mjs --coverage judge/traceability/coverage.json`), the hand-written status.tsv / invariants.tsv, the goldens,
// and the source-test mappings b1-tests.tsv (map-b1.mjs), b1-sample.tsv and e2e.tsv.
//   node judge/traceability/build-matrix.mjs            writes judge/TRACEABILITY.md
//   node judge/traceability/build-matrix.mjs --check    exits 1 when the committed file is stale or a row has no verdict
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { B1_VERDICT_STATUSES as B1_STATUSES, checkRowValues, describeSuperseded, loadRoundRows, roundRowDrift, shadowedReviewRows } from "./b1-rounds.mjs";
import { loadCrateCoverage } from "./crate-coverage.mjs";
import { refuseUnknownFlags } from "../mutants/script-args.mjs";

refuseUnknownFlags(process.argv.slice(2), { bool: ["--check"], usage: "usage: node judge/traceability/build-matrix.mjs [--check] [--help]\nWithout --check it rewrites judge/TRACEABILITY.md; --check writes nothing and exits 1 when the file is stale or a row has no verdict." });

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const read = (f) => fs.readFileSync(path.join(here, f), "utf8").replaceAll("\r\n", "\n");
const rows = (f) => read(f).trim().split("\n").slice(1).map((l) => l.split("\t"));

const scenarios = [];
for (const f of fs.readdirSync(path.join(root, "scenarios")).filter((x) => x.endsWith(".mjs")).sort()) scenarios.push(...(await import(pathToFileURL(path.join(root, "scenarios", f)).href)).default);
const scenarioIds = new Set(scenarios.map((s) => s.id));
const coverage = JSON.parse(read("coverage.json"));

const routes = rows("routes.tsv").map(([method, p]) => ({ method, path: p })).filter((r) => r.method !== "ALL");
const mounts = rows("routes.tsv").filter(([m]) => m === "ALL").map(([, p]) => p);
const toolRows = [...new Map(rows("tools.tsv").map(([server, tool]) => [`${server}:${tool}`, { server, tool, key: `${server}:${tool}` }])).values()];
const statusRules = rows("status.tsv").map(([pattern, status, reason]) => ({ re: new RegExp("^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$"), status, reason }));
const manual = (key) => statusRules.find((r) => r.re.test(key));

const segs = (p) => p.split("/");
const matches = (pattern, observed) => { const a = segs(pattern); const b = segs(observed); return a.length === b.length && a.every((s, i) => s.startsWith(":") || s === b[i]); };
const specificity = (p) => segs(p).filter((s) => !s.startsWith(":")).length;
const GETS_ONLY_AS_WS = new Set(["/ws/term/:sessionId", "/ws/fleet", "/ws/companion/:sessionId"]);

// A route is "plumbing" when every scenario uses it to set up state; it counts as exercised only by scenarios that name it in `covers`.
const PLUMBING = new Set(["POST /api/projects", "POST /api/projects/:id/agents", "POST /api/agents/:id/sessions", "GET /api/sessions", "POST /api/sessions/:id/input", "POST /internal/shutdown", "POST /api/projects/:id/tasks", "GET /api/projects", "GET /api/projects/:id/tasks", "GET /api/tasks/:id", "POST /api/tasks/:id", "GET /api/setup/home", "GET /api/version", "POST /api/orchestration/pause"]);

// observed requests -> inventory route (most specific pattern wins)
const reached = new Map(); // route key -> Map(scenario -> statuses[])
const unmatched = new Set();
for (const [sid, data] of Object.entries(coverage)) {
  for (const [req, statuses] of Object.entries(data.requests)) {
    const [method, p] = [req.slice(0, req.indexOf(" ")), req.slice(req.indexOf(" ") + 1)];
    if (/^\/mcp[a-z-]*\//.test(p)) continue;
    const hit = routes.filter((r) => r.method === method && matches(r.path, p)).sort((a, b) => specificity(b.path) - specificity(a.path))[0];
    if (!hit) { unmatched.add(`${req}`); continue; }
    const key = `${hit.method} ${hit.path}`;
    if (!reached.has(key)) reached.set(key, new Map());
    reached.get(key).set(sid, Object.keys(statuses));
  }
  for (const [p] of Object.entries(data.ws)) {
    const hit = routes.find((r) => r.method === "GET" && GETS_ONLY_AS_WS.has(r.path) && matches(r.path, p));
    if (hit) { const key = `GET ${hit.path}`; if (!reached.has(key)) reached.set(key, new Map()); reached.get(key).set(sid, ["ws"]); }
  }
}
const names = (m) => [...m.keys()];
const namesCovering = (key, m) => (PLUMBING.has(key) ? names(m).filter((s) => (coverage[s].covers ?? []).some((c) => c === key || c.startsWith(`${key} `))) : names(m));

const routeVerdict = (r) => {
  const key = `${r.method} ${r.path}`;
  const m = manual(key);
  if (m && m.status !== "not yet") return { status: m.status, detail: m.reason, scenarios: [] };
  const seen = reached.get(key) ?? new Map();
  const handled = new Map([...seen].filter(([, st]) => st.some((x) => x !== "401")));
  const by = namesCovering(key, handled);
  if (by.length && by.every((s) => coverage[s].sweep)) return { status: "swept only", detail: "", scenarios: by };
  if (by.length) return { status: "exercised", detail: "", scenarios: by.filter((s) => !coverage[s].sweep) };
  if (seen.size) return { status: "auth-denied only", detail: "only ever answered 401 (default-deny sweep)", scenarios: names(seen) };
  return { status: "not yet", detail: m?.reason ?? "", scenarios: [] };
};

const goldenSurfaces = {};
const loadGolden = (f) => JSON.parse(fs.readFileSync(path.join(root, "goldens", f), "utf8"));
const add = (server, list) => { for (const t of list) (goldenSurfaces[`${server}:${t}`] ??= true); };
add("loom-tasks", loadGolden("mcp-initialize-and-tools.tool-names.json"));
add("loom-orchestration", loadGolden("mcp-manager-surface.manager-tool-names.json"));
add("loom-platform", loadGolden("mcp-platform-surface.tool-names.json"));
add("loom-setup", loadGolden("mcp-setup-surface.tool-names.json"));
const workerGolden = loadGolden("mcp-agent-surfaces-omit-human-only-tools.worker-tool-names.json");
add("loom-tasks", workerGolden.tasks);
add("loom-orchestration", workerGolden.orchestration);

const toolCalls = new Map(); // key -> Map(scenario -> outcomes)
for (const [sid, data] of Object.entries(coverage)) {
  for (const [key, outcomes] of Object.entries(data.tools)) {
    const live = Object.keys(outcomes).filter((o) => o !== "not-found");
    if (!live.length) continue;
    if (!toolCalls.has(key)) toolCalls.set(key, new Map());
    toolCalls.get(key).set(sid, live);
  }
}
const toolVerdict = (t) => {
  const m = manual(t.key);
  if (m && m.status !== "not yet") return { status: m.status, detail: m.reason, scenarios: [], listed: !!goldenSurfaces[t.key] };
  const calls = toolCalls.get(t.key);
  if (calls) return { status: "exercised", detail: "", scenarios: names(calls), listed: !!goldenSurfaces[t.key] };
  if (goldenSurfaces[t.key]) return { status: "listed only", detail: "present in a pinned tools/list golden, never called", scenarios: [], listed: true };
  return { status: "not yet", detail: m?.reason ?? "", scenarios: [], listed: false };
};

const rv = routes.map((r) => ({ ...r, ...routeVerdict(r) }));
const tv = toolRows.map((t) => ({ ...t, ...toolVerdict(t) }));
const count = (xs, s) => xs.filter((x) => x.status === s).length;
const STATUSES = ["exercised", "swept only", "auth-denied only", "listed only", "pruned", "deferred", "untestable", "not yet"];
const pct = (n, d) => `${((100 * n) / d).toFixed(1)}%`;
const invariants = rows("invariants.tsv").map(([id, text, sc, status, note]) => ({ id, text, scenarios: sc === "-" ? [] : sc.split(","), status, note }));
for (const i of invariants) for (const s of i.scenarios) if (!scenarioIds.has(s)) { console.error(`invariants.tsv row ${i.id} names unknown scenario ${s}`); process.exit(2); }

const short = (xs) => (xs.length > 3 ? `${xs.slice(0, 3).join(", ")} +${xs.length - 3}` : xs.join(", "));
const out = [];
const w = (s = "") => out.push(s);
w("# Judge traceability matrix");
w();
w("Generated by `node judge/traceability/build-matrix.mjs`; do not edit by hand. Inputs: the REST routes and MCP tools enumerated from the synced reference source (judge/reference.json)");
w("(`extract-inventory.mjs`, `routes.tsv`, `tools.tsv`), a measured run (`coverage.json`, from `node judge/run.mjs --coverage judge/traceability/coverage.json`),");
w("`status.tsv` (verdicts for rows no scenario exercises), `invariants.tsv` (App A section A.6) and the goldens.");
w();
w("**\"swept only\"** means the only scenarios reaching the route are inventory-driven sweeps (`sweep(...)` in `scenarios/sweeps.mjs` and `rest-write-tier-sweep`), which pin status and body kind or default-deny, not behaviour.");
w();
w("**What \"exercised\" means:** at least one scenario sent that request (or called that tool) and got an answer other than the default-deny 401 or a tool-not-found. It is a floor, not a proof that every behaviour of the");
w("route is asserted: the scenario's own checks decide that, and the `covers` text in `scenarios/*.mjs` states the intent. Routes used by nearly every scenario for setup (`PLUMBING` in the builder) count only for scenarios that name them in `covers`.");
w();
w("## Summary");
w();
w(`| | rows | ${STATUSES.join(" | ")} |`);
w(`|---|---|${STATUSES.map(() => "---").join("|")}|`);
const sumRow = (label, xs) => w(`| ${label} | ${xs.length} | ${STATUSES.map((s) => count(xs, s)).join(" | ")} |`);
sumRow("REST + WS routes", rv);
sumRow("MCP (server, tool) pairs", tv);
w();
const done = (xs) => xs.filter((x) => ["exercised", "swept only", "pruned", "deferred", "untestable"].includes(x.status)).length;
const behaviour = (xs) => count(xs, "exercised");
const withDeferred = (xs) => `${done(xs)}/${xs.length} (${pct(done(xs), xs.length)}), of which ${count(xs, "deferred")} deferred by owner mark`;
w(`G2 exit line 1 ("every route and tool has a scenario or a recorded pruned/untestable reason"), counting sweeps as scenarios and owner-deferred rows as a recorded verdict: routes ${withDeferred(rv)}, tools ${withDeferred(tv)}.`);
w(`Counting only rows a behaviour scenario exercises (not a sweep): routes ${behaviour(rv)}/${rv.length} (${pct(behaviour(rv), rv.length)}), tools ${behaviour(tv)}/${tv.length} (${pct(behaviour(tv), tv.length)}).`);
w(`Rows with no verdict yet ("not yet", "auth-denied only", "listed only"): routes ${rv.length - done(rv)}, tools ${tv.length - done(tv)}.`);
const wsRoutes = routes.filter((r) => GETS_ONLY_AS_WS.has(r.path)).length;
w(`The inventory has ${routes.length + mounts.length} route registrations: ${routes.length - wsRoutes} HTTP routes + ${wsRoutes} WebSocket upgrades (the ${routes.length} rows below) + ${mounts.length} MCP mount routes (\`ALL\`, covered through the tool rows). The plan's "275 routes" is the HTTP count. There are ${tv.length} unique (server, tool) pairs from ${rows("tools.tsv").length} registration sites (two shared registrars serve two servers each; one tool is registered twice under a role condition).`);
w(`Invariants (A.6): ${invariants.filter((i) => i.status === "covered").length} covered, ${invariants.filter((i) => i.status === "partial").length} partial, ${invariants.filter((i) => i.status === "untestable").length} untestable of ${invariants.length}.`);
const skipped = Object.entries(coverage).filter(([, d]) => d.skipped?.length).map(([id, d]) => `${id} (${d.skipped.join("; ")})`);
w(`Scenarios: ${scenarios.length}.${skipped.length ? ` Skipped checks in the run that produced coverage.json (not passes; what they cover was not exercised there): ${skipped.join(", ")}.` : " No check was skipped in the run that produced coverage.json."}`);
if (unmatched.size) { w(); w(`Observed requests that match no inventory route: ${[...unmatched].join(", ")}`); }
w();
w("Known limitations: the merge_batch two-branch landing is verified on Windows only; it needs git >= 2.38 on the Linux leg (WSL Ubuntu-22.04 has git 2.34.1), where the run reports it SKIPPED. merge-driver isolation is not exercised: no scenario plants a driver. The earlier refusal of a confirm onto a main that also changed the worker's file was a missing git identity in the sandboxed HOME (the union-merge commit needs one), now fixed in the reference: the squash step carries Loom's fallback identity, so merge-confirm-behind-main-needs-a-git-identity pins a landing under Loom <loom@localhost> (and under a configured identity when one exists), not a refusal. The refusal when the identity probe itself fails is not asserted by any scenario (a named gap); a planted driver is still never reached.");
w();
w("## Reference sync");
w();
const REF = JSON.parse(fs.readFileSync(path.join(root, "reference.json"), "utf8"));
w(`The judge pins a copy of the TS source, not primary itself. The copy was last synced to primary main \`${REF.sha}\` (${REF.subject}); the fork point was \`${REF.forkPoint}\`. \`judge/reference.json\` records it and the judge prints it at start. A bugfix-lane change reaches the copy only by a deliberate sync like this one (policy: \`judge/README.md\`). The other primary commits in the range changed no behaviour the scenarios assert, and the rows below are every scenario that went red or was added by the sync.`);
w();
w("| primary commit | scenarios | old behaviour | new behaviour | killing mutants |");
w("|---|---|---|---|---|");
for (const r of rows("reference-sync.tsv")) w(`| ${r.join(" | ")} |`);
w();
w();
w("## A.6 invariants");
w();
w("| # | invariant | scenarios | status | what is and is not asserted |");
w("|---|---|---|---|---|");
for (const i of invariants) w(`| ${i.id} | ${i.text} | ${i.scenarios.join(", ") || "-"} | ${i.status} | ${i.note} |`);
w();
w("## Features pruned or deferred with no route or tool row");
w();
w("| inventory row | status | reason |");
w("|---|---|---|");
for (const [id, status, reason] of rows("features.tsv")) w(`| ${id} | ${status} | ${reason} |`);
w();
const b1 = rows("b1-tests.tsv").map(([test, protocol, trigger, status, sc, basis, note]) => ({ test, protocol, trigger, status, scenarios: sc === "-" ? [] : sc.split(","), basis, note }));
const sample = rows("b1-sample.tsv").map(([test, scenario, verdict, note, strengthenedIn, mutants, notPinned, rejudge, authorNote]) => ({ test, scenario, verdict, note, strengthenedIn, mutants, notPinned, rejudge, authorNote }));
const e2e = rows("e2e.tsv").map(([spec, cls, sc, note]) => ({ spec, cls, scenarios: sc === "-" ? [] : sc.split(","), note }));
const unknown = (where, ids) => { for (const s of ids) if (!scenarioIds.has(s)) { console.error(`${where} names unknown scenario ${s}`); process.exit(2); } };
for (const r of b1) { if (!B1_STATUSES.includes(r.status)) { console.error(`b1-tests.tsv row ${r.test} has status ${r.status}`); process.exit(2); } unknown(`b1-tests.tsv row ${r.test}`, r.scenarios); }
for (const r of sample) { if (!["stronger", "equal", "weaker", "missing"].includes(r.verdict)) { console.error(`b1-sample.tsv row ${r.test} has verdict ${r.verdict}`); process.exit(2); } unknown(`b1-sample.tsv row ${r.test}`, r.scenario.split(",")); }
for (const r of e2e) { if (!["ui-only", "judge-covered", "gap", "pruned"].includes(r.cls)) { console.error(`e2e.tsv row ${r.spec} has class ${r.cls}`); process.exit(2); } unknown(`e2e.tsv row ${r.spec}`, r.scenarios); }
const b1Count = (xs, s) => xs.filter((x) => x.status === s).length;
const mapped = b1.filter((r) => r.status === "scenario" || r.status === "covered-by");
w("## B1 tests to scenarios");
w();
w(`\`b1-tests.tsv\` maps each of the ${b1.length} B1 (black-box-expressible) tests of the frozen v0.32.0 corpus, as classified in the vault note \`Design/Rust Rewrite — Test Corpus Classification (v0.32.0)\`, to the scenarios that re-express it. \`map-b1.mjs\` proposes candidates from the routes and tools a test drives and from its name and behaviour line, then applies the reviewed verdicts in \`b1-review.tsv\`. A reviewer checked each candidate against the scenario's checks and the classification's behaviour line, and opened the TS test where that line was unclear; this is a review of the mapping, not of assertion strength, which the sample below measures.`);
w();
w("**scenario**: a scenario's headline is the test's main black-box outcome. **covered-by**: the outcome is a sub-check of a scenario aimed at something else. **covered-by-crate**: no scenario asserts it, but named Rust crate tests do (the row's note names each as `Rust <file>::<fn>`; not counted as mapped below, since no judge scenario runs it). **not yet**: no scenario asserts the main outcome (reaching the same route does not count). **dropped**: the behaviour belongs to a feature the owner pruned, or the test exercises a repo script rather than the daemon.");
w();
w(`Mapped (scenario or covered-by): ${mapped.length}/${b1.length} (${pct(mapped.length, b1.length)}). Reviewed rows: ${b1.filter((r) => r.basis === "reviewed").length}/${b1.length}; the rest are mechanical drops of tests that reach only pruned routes or tools. A \`not yet\` verdict is a reviewer's reading of one behaviour line and can be wrong in either direction, so check the test before relying on a row.`);
w();
w(`| protocol | tests | ${B1_STATUSES.join(" | ")} |`);
w(`|---|---|${B1_STATUSES.map(() => "---").join("|")}|`);
const groupRows = (key) => { for (const g of [...new Set(b1.map((r) => r[key]))].sort()) { const xs = b1.filter((r) => r[key] === g); w(`| ${g} | ${xs.length} | ${B1_STATUSES.map((s) => b1Count(xs, s)).join(" | ")} |`); } w(`| all | ${b1.length} | ${B1_STATUSES.map((s) => b1Count(b1, s)).join(" | ")} |`); };
groupRows("protocol");
w();
w(`| trigger | tests | ${B1_STATUSES.join(" | ")} |`);
w(`|---|---|${B1_STATUSES.map(() => "---").join("|")}|`);
groupRows("trigger");
w();
const crate = loadCrateCoverage({ dir: here, repoRoot: path.resolve(root, ".."), b1Tests: new Set(b1.map((r) => r.test)) });
if (crate.errors.length) { for (const e of crate.errors) console.error(e); process.exit(2); }
w("## Tests outside the B1 pipeline covered by Rust crate tests");
w();
w("`crate-coverage.tsv` records the B2 and B3 tests of the frozen corpus that a Rust crate test covers, partly covers or leaves uncovered. Each cited test exists as a named `#[test]` or `#[tokio::test]` fn (checked textually, not run here). The `covered` and `partial` verdicts are the author's reading; the note says how far each was compared.");
w();
w("| test | bucket | status | Rust tests | note |");
w("|---|---|---|---|---|");
for (const r of crate.rows) w(`| ${r.test} | ${r.bucket} | ${r.status} | ${r.refs.map((x) => `\`${x}\``).join("<br>") || "-"} | ${r.note} |`);
w();
w("## Adversarial sample");
w();
const SAMPLE_SEED = "0x60b61a04";
const SAMPLE_DRAWN_AT = "eee59077";
w(`Reviewers who wrote none of the scenarios, and did not do the mapping, compared each sampled test's assertions with its mapped scenarios' checks, asking whether the scenario would still fail if the behaviour the TS test asserts regressed. **weaker** means at least one regression the TS test catches would pass the scenario; **missing** means the scenario stays green if the test's main behaviour regresses. The sample was drawn with \`node judge/traceability/sample-b1.mjs ${SAMPLE_SEED} ${sample.length}\` (mulberry32, partial Fisher-Yates over the sorted mapped rows) against \`b1-tests.tsv\` as committed in ${SAMPLE_DRAWN_AT}, where 190 tests were mapped. To re-draw it, check out that file at that commit. The pairs and their notes are in \`b1-sample.tsv\`.`);
w();
w(`| verdict | pairs |`);
w(`|---|---|`);
for (const v of ["stronger", "equal", "weaker", "missing"]) w(`| ${v} | ${sample.filter((r) => r.verdict === v).length} |`);
w();
w("Weaker and missing pairs (follow-up work, not fixed here):");
w();
w("| test | scenario | verdict | what the scenario does not catch | strengthened in | mutants | not pinned | re-judgment | author note |");
w("|---|---|---|---|---|---|---|---|---|");
for (const r of sample.filter((x) => x.verdict === "weaker" || x.verdict === "missing")) w(`| ${r.test} | ${r.scenario} | ${r.verdict} | ${r.note} | ${r.strengthenedIn ?? ""} | ${r.mutants ?? ""} | ${r.notPinned ?? ""} | ${r.rejudge ?? ""} | ${r.authorNote ?? ""} |`);
w();
const followup = rows("b1-followup.tsv").map(([test, pinnedBy, mutants, open, rejudge2]) => ({ test, pinnedBy, mutants, open, rejudge2 }));
for (const r of followup) { if (!sample.some((s) => s.test === r.test)) { console.error(`b1-followup.tsv row ${r.test} is not a sampled test`); process.exit(2); } unknown(`b1-followup.tsv row ${r.test}`, r.pinnedBy ? r.pinnedBy.split(",") : []); }
w("Follow-up pins (card 32a9dd9e); the old verdicts above are kept, `re-judgment 2` is for the fresh reviewer:");
w();
w("| test | pinned by | mutants | still open | re-judgment 2 |");
w("|---|---|---|---|---|");
for (const r of followup) w(`| ${r.test} | ${r.pinnedBy} | ${r.mutants} | ${r.open} | ${r.rejudge2 ?? ""} |`);
w();
w("Gap-closing round (card 0085e66c): each reachable gap the reviews of the G2 cards named is either pinned (with its mutant, killed by an assertion) or recorded with its reason and cost. `b1-round4.tsv` rows below; they supersede the `still open` cell of the same test above.");
w();
w("| test | status | mutants | note |");
w("|---|---|---|---|");
for (const [test, status, mutantIds, note] of rows("b1-round4.tsv")) { if (!followup.some((f) => f.test === test)) { console.error(`b1-round4.tsv row ${test} is not a follow-up test`); process.exit(2); } w(`| ${test} | ${status} | ${mutantIds} | ${note} |`); }
w();
w("The same round for the contract-golden, merge-quarantine and web-e2e reviews (`gaps-round4.tsv`):");
w();
w("| review | item | status | mutants | note |");
w("|---|---|---|---|---|");
for (const [source, item, status, mutantIds, note] of rows("gaps-round4.tsv")) w(`| ${source} | ${item} | ${status} | ${mutantIds} | ${note} |`);
w();
const mcpRound1 = rows("b1-mcp-round1.tsv");
for (const [test, , scs] of mcpRound1) { if (!b1.some((x) => x.test === test && x.protocol === "MCP")) { console.error(`b1-mcp-round1.tsv row ${test} is not an MCP B1 test`); process.exit(2); } unknown(`b1-mcp-round1.tsv row ${test}`, scs === "-" ? [] : scs.split(",")); }
w(`MCP-protocol mapping, round 1 (card 58719103): ${mcpRound1.length} of the \`not yet\` MCP rows, taken from the trust-boundary and refusal rows first (secret masking, human-only config keys, reserved-home and platform-role minting, skill-write refusal, profile assignment, foreign-manager refusals, worker_spawn refusals), then the cheaper loom-tasks and manager read rows that share helpers; the selection was not strictly risk-ordered, and ten external trust-boundary rows were left for round 2's first batch (listed in the operational-home row's note). Each row is pinned (with the mutants killed by an assertion), covered by a contract golden, or reasoned. The "pinned in part" notes were written from each scenario's own checks and a read of the TS file's headers, not by walking every TS check line, so read them as a lower bound on what is unasserted. 82 distinct mutants (m600-m685), none an alias of another; no m00 identity control was run in the mutant batches (the full green chunked runs on the unmutated dist stand in for it).`);
w();
w("Round 1 run logs, under \`judge/runs/\`: \`windows-mcp-round1-chunk-<i>of20.txt\` (i = 0..19, the full Windows pass, 330/330 scenarios green), \`linux-mcp-round1-chunk-<i>of20.txt\` (the full WSL pass, 330/330 green, 8 existing batch and quarantine scenarios PARTIAL on git 2.34), \`windows-mcp-round1-mutants-<k>of4.txt\` (the mutants, all killed). \`windows-mcp-round1-chunk-14of20-first-run-red.txt\` is the first run of chunk 14, red because \`rest-profiles-seeded\` saw profiles left on the shared daemon by an earlier e2e scenario (fixed by running it on its own daemon); \`windows-mcp-round1-chunk-15of20-first-run-timeout-low-memory.txt\` is the first run of chunk 15, a session-ready timeout on a host low on memory, re-run green. Both chunks' re-runs are the files without the suffix. After the review's fix round, \`windows-mcp-round1-fixround-scenarios.txt\` re-runs the 7 changed scenarios (7/7 green) and \`windows-mcp-round1-fixround-mutants.txt\` the 22 mutants those checks kill (22/22).");
w();
w("| test | disposition | scenarios | mutants | note |");
w("|---|---|---|---|---|");
for (const [test, disposition, scs, mutantIds, note] of mcpRound1) w(`| ${test} | ${disposition} | ${scs} | ${mutantIds} | ${note} |`);
w();
const mcpRound2 =rows("b1-mcp-round2.tsv");
for (const [test, , scs] of mcpRound2) { if (!b1.some((x) => x.test === test)) { console.error(`b1-mcp-round2.tsv row ${test} is not a B1 test`); process.exit(2); } unknown(`b1-mcp-round2.tsv row ${test}`, scs === "-" ? [] : scs.split(",")); }
w(`MCP-protocol mapping, round 2 (card 58719103): ${mcpRound2.length} more rows. Selection rule, stated as it was applied: the ten trust-boundary rows round 1's review named came first (human-only config keys, the grant-widening guard, secret redaction, project scope, the token override, the operational-home git and profile guards, the deny-glob review), plus the operational-home profile row through an own() daemon whose home is git-initialised; then rows chosen because one shared helper served several (the deferral family, worker lookups, strict arguments). It was NOT a strict risk order after the first ten, and the card's target of about 50 rows was not reached: this round stopped at the stop rule with the rows below dispositioned. Every note accounts for each assertion site of the TS test by line (Asserted or Not asserted, with the reason) and is checked by \`tools/check-row-notes.mjs\` against the reference copy, with its line numbers anchored to the reference sha in \`row-notes-anchor.json\`. Mutants m700-m798: a mutant counts only if an assertion killed it; m766 survives on Windows (the minted value overwrites the inherited one there) and is killed on Linux (linux-mcp-round2-mutants-m766.txt, by the engine-environment assertion); its BAD line in windows-mcp-round2-mutants-7.txt is that Windows survival, not a defect. m791-m798 are the fix round's mutants (windows-mcp-round2-mutants-12.txt) and windows-mcp-round2-mutants-13.txt re-runs a sample of earlier ones against the edited scenarios, with m774 run to completion (it is killed by the multi-blocker row's check (5) as well as the single-blocker control). Likewise the BAD and STALE lines in windows-mcp-round2-mutants-2.txt (m729, replaced by a mutant that is killed, see -2b), -3.txt (m733, m738, m742, redesigned, killed in -3b), -8.txt (m770, a stale pattern, fixed in -8b) and -8b.txt (m774, redesigned, killed in -8c) are superseded by the later logs named here.`);
w();
w("Round 2 run logs, under \`judge/runs/\`: \`windows-mcp-round2-mutants-*.txt\` (each batch of mutants, run on Windows without an m00 control; m766 reads BAD there by design, see its row), \`windows-mcp-round2-chunk-<i>of20.txt\` (the full Windows pass of the final tree, 382/382 scenarios green), and \`linux-mcp-round2-chunk-<i>of20.txt\` for i = 0..19 (WSL, a private clone at the final commit, 381 of 382 scenarios green: chunk 10 read 18/19 because \`worker-worktree-is-provisioned-per-worktree-without-secrets\`, a scenario this round does not touch, timed out its dependency install under host memory pressure, 131 s in that chunk, and it is green when run alone in \`linux-mcp-round2-rerun-worktree-provision.txt\`). \`windows-mcp-round2-postmerge-mine.txt\` is an older log of the 22 round 2 scenarios before the fix round and is superseded by the chunk logs. Each Linux chunk was started only with at least 3 GB of host memory free. An earlier Linux pass on a shared clone was discarded because another worker moved that clone to a different branch mid-run.");
w();
w("| test | disposition | scenarios | mutants | note |");
w("|---|---|---|---|---|");
for (const [test, disposition, scs, mutantIds, note] of mcpRound2) w(`| ${test} | ${disposition} | ${scs} | ${mutantIds} | ${note} |`);
w();
const dbRound1 =rows("b1-db-round1.tsv");
for (const [test, , scs] of dbRound1) { if (!b1.some((x) => x.test === test && x.protocol === "DB")) { console.error(`b1-db-round1.tsv row ${test} is not a DB B1 test`); process.exit(2); } unknown(`b1-db-round1.tsv row ${test}`, scs === "-" ? [] : scs.split(",")); }
w(`DB-protocol mapping, round 1 (card cccf796c): ${dbRound1.length} of the \`not yet\` DB \`external\` rows. Selection rule, stated as it was applied: the rows whose note says they need a legacy DB fixture, because opening an older install's DB in place is an owner-mandated compatibility requirement, worked by how much stored data a wrong port would lose or expose (secrets in the config history, credential deliveries, task, Request, memory and connection rows, one-shot backfills and their markers) before the plain additive-column rows; plus the one optimistic-concurrency row (memory version gate) that is reachable. The remaining \`external\` DB rows (the companion, mainline-watch, merge-batch, recycle, scheduler, wake and setup families, which need a fault seam, a companion or a real landing) are untouched and are not in this selection. Every migration test is read per check line and each "Not asserted" list names every check of the TS file the scenario does not assert, but not the harness-level no-throw and PRAGMA checks unless the row says so. Fixture method: the judge never copies a DB; it boots the daemon on a fresh home, creates rows through the real routes, stops it, rewrites the stored DB it owns with node:sqlite into the shape an older release left (the daemon's own current schema with the migrated columns, tables or rows removed or written in old form; the pre-migration shape is therefore the current schema minus the column, not a recorded historical image) and boots the daemon over it (\`lib/legacy-db.mjs\`). What the drop-columns method can hide (listed in \`lib/legacy-db.mjs\`): sibling columns dropped together become backfills instead of survivals, mixed column shapes no release had can occur, old index definitions are never presented (the current schema recreates them), every other table is current, and kept columns hold values from today's code. Each row names its method (drop-columns, drop-table, row-edit, hand-written CREATE). After the review round (fix commits on top): the task-manual-deferral subject and the pending-gate seven-column table are hand-written CREATEs, and the pending-gate scenario waits for the restart sweep instead of racing it. 52 distinct mutants (m800-m851), none an alias of another; 51 are killed by an assertion and m850 only by the daemon failing to boot (not counted, no row relies on it); the identity control was run on the db scenarios only (\`windows-db-round1-identity-control.txt\`), not on the whole suite.`);
w();
w("Round 1 run logs, under `judge/runs/`: `windows-db-round1-chunk-<i>of20.txt` (the full Windows pass), `linux-db-round1-chunk-<i>of20.txt` (the full WSL pass, 356/356 green, the same existing batch, quarantine and gate-seed checks SKIPPED or PARTIAL on git 2.34 as in earlier rounds, none of them db scenarios; the Windows pass is 356/356 with nothing skipped), `windows-db-round1-mutants-<k>of3.txt`, `windows-db-round1-mutants-4of4.txt` (m830-m843, two survivors) and `windows-db-round1-mutants-5of5.txt` (the two survivors, m812 and m813 re-run after the connections scenario gained raw-column checks, and m844-m846), each with its per-mutant log directory, and `windows-db-round1-identity-control.txt`.");
w();
w("| test | disposition | scenarios | mutants | note |");
w("|---|---|---|---|---|");
for (const [test, disposition, scs, mutantIds, note, method] of dbRound1) w(`| ${test} | ${disposition} | ${scs} | ${mutantIds} | method: ${method}. ${note} |`);
w();
const dbRound2 =rows("b1-db-round2.tsv");
for (const [test, , scs] of dbRound2) { if (!b1.some((x) => x.test === test && x.protocol === "DB")) { console.error(`b1-db-round2.tsv row ${test} is not a DB B1 test`); process.exit(2); } unknown(`b1-db-round2.tsv row ${test}`, scs === "-" ? [] : scs.split(",")); }
w(`DB-protocol mapping, round 2 (card cccf796c): ${dbRound2.length} more \`not yet\` DB rows, 33 pinned and 2 reasoned. Selection rule, stated as it was applied: the rows that the judge reaches through the real routes and tools or through a DB it owns (what a delete takes with it, what a read records, what a boot seeds or migrates, what a landing writes, the scheduler pair, the session rows), not a strict risk order. Every pinned note accounts for each assertion site of the TS test by line (Asserted or Not asserted, with the reason) and is checked by \`tools/check-row-notes.mjs\` against the reference copy, anchored in \`row-notes-anchor.json\`. Many TS tests here call the Db or an internal function directly; where the judge reads the stored result through a route or the DB file instead, the note says so, and the sites that need a query plan, a Db method or shared-lib code are listed as not asserted. The two reasoned rows are both reachable and not built, and both wait for a kill, edit and start helper the judge does not have: profile-update-non-clobber (the real partial writer is the boot-time operator retirement that sets only the role) and sibling-session-sweep (kill the daemon, plant a sibling worker row on the same task, boot so boot-reconcile resumes both). event-triggers is pinned in part (its due-reader and watermark need a producible event and a tick). Review fixes in a later commit: the forced-plain resume and drift-resume checks waited on \`bootOf\`, which returns the previous incarnation's boot at once (a resume keeps the session id), so they were vacuous and m1363 survived them; \`lib/runner.mjs\` now has \`bootCount\`/\`bootAfter\` to wait for a NEW boot of an id, and no other scenario had the same race (the other post-resume reads wait on a boot count or a pid change, or read a new session id). Two equivalent mutants (deleteProject's redundant DELETE FROM questions WHERE project_id, and the profileId line of seedCompanionAgent) are noted in their rows and are not kills. 81 distinct mutants (m1300-m1383, the ids m1325, m1346 and m1357 are unused), all killed by an assertion: the Windows logs are \`windows-db-round2-mutants-<k>of4.txt\` (the first 75, before the review fixes) with a per-mutant log directory each, the first of them also re-running three earlier mutants (m130, m131, m132) that the same id filter matched, and \`windows-db-round2-fix-mutants.txt\` (32 mutants, after the review fixes: the forced-plain, idle-nudge, column, event-trigger, wake, credential, seed and session-table ones, among them the new m1378-m1383). No identity control was run for this round. One fixture change: the fake engine's boot record gains \`permissionAllow\`, read by the forced-plain scenario, and the full passes below are the first that ran with it. The scheduler pair needs its own daemon with the scheduler enabled and a due time 25 seconds after boot, because an overdue schedule at boot records schedule_fire_missed.`);
w();
w("Round 2 run logs, under `judge/runs/`: `windows-db-round2-chunk-<i>of20.txt` (the full Windows pass of the final scenario code, 444/445 scenarios green: chunk 18 read 21/22 because `batch-merge-red-gate-conflict-drop-order-and-authorship`, a scenario this round does not touch, left one fake engine process alive after teardown, the same class as the known `e971b060` teardown flake, and it is green when run alone in `windows-db-round2-rerun-batch-red-gate.txt`) and `linux-db-round2-chunk-<i>of20.txt` (the full WSL pass in a private clone at the same head, 445/445 green, git 2.34 so the batch landing, union-merge and token-variable checks are SKIPPED or PARTIAL as in earlier rounds, among them this round's batch landing markers). Both passes ran before the review fixes. After them only the changed scenario files were re-run alone: \`windows-db-round2-fix-rerun-1.txt\` and \`-2.txt\` (13 scenarios green on Windows) and \`linux-db-round2-fix-rerun.txt\` (the same scenarios in the WSL clone).");
w();
w("| test | disposition | scenarios | mutants | note |");
w("|---|---|---|---|---|");
for (const [test, disposition, scs, mutantIds, note, method] of dbRound2) w(`| ${test} | ${disposition} | ${scs} | ${mutantIds} | method: ${method}. ${note} |`);
w();
const dbRound3 =rows("b1-db-round3.tsv");
for (const [test, , scs] of dbRound3) { if (!b1.some((x) => x.test === test && x.protocol === "DB")) { console.error(`b1-db-round3.tsv row ${test} is not a DB B1 test`); process.exit(2); } unknown(`b1-db-round3.tsv row ${test}`, scs === "-" ? [] : scs.split(",")); }
w(`DB-protocol mapping, round 3 (card cccf796c): ${dbRound3.length} more \`not yet\` DB rows, all pinned (2 of them pinned in part). Selection rule, stated as it was applied: the rows the judge can drive through the real routes and tools with no engine fault seam, namely the config change history, which session roles a manual spawn reuses or mints fresh, where a manager session is barred, and the id markers of the setup home's seeded agents. Not a strict risk order, and this round did not reach the card's target of about 25 rows. Every note accounts for each assertion site of the TS test by line and is checked by \`tools/check-row-notes.mjs\` against the reference copy. Finding: the TS test platform-lead-multi pins LOOM_DEV=1, and without that flag the same spawn is refused for a second live Lead (\`startPlatformLead\`'s non-dev singleton), so both states are asserted. Mutants m1384-m1399, m1600-m1618 are each killed by a scenario assertion. m1603 removes the dev-flag skip inside \`liveOtherPlatformLead\`, whose second caller is \`resume()\`, and is killed by the dev scenario resuming a stopped Lead while two others are live (a first version of this note called it an equivalent mutant, which was wrong for that site). The dev-flag skip in \`startPlatformLead\` itself has no killing mutant of its own, since a mutation of it alone is covered by the same check inside \`liveOtherPlatformLead\`.`);
w();
w("Round 3 run logs, under `judge/runs/`: `windows-db-round3-chunk-<i>of20.txt` (the full Windows pass, 531 scenarios in 20 chunks of `run-chunk.mjs`: 528 green first time and three red in scenarios this round does not touch, `batch-merge-red-gate-conflict-drop-order-and-authorship` ('failed to resolve branch tip', the known red of earlier rounds, see the card 18a8b28d paragraph below the round 1 logs), `orch-merge-batch` and `rest-credential-answer-provisions-a-connection-and-never-returns-the-secret` (a session-ready timeout), all three green when run alone in `windows-db-round3-rerun-red-scenarios.txt`), `linux-db-round3-chunk-<i>of20.txt` (the full WSL pass on a private clone at the same head, git 2.34, 531/531 scenarios green, 17 checks skipped for the usual merge-tree --write-tree reason) and `windows-db-round3-mutants-<k>of2.txt` (the 31 mutants of the round on the final scenario code, 31/31 killed by assertion, none is a no-op rewrite). The mutants were run on Windows only. Review fix round (the setup live-precedence case built from a rewritten database, the dev resume, the exact-home-path case and the resume id checks), verified on the changed scenarios only: Windows `windows-db-round3-fix-scenarios.txt` (6/6 green) and WSL `linux-db-round3-fix-scenarios.txt` (6/6 green, private clone at the fix head), and the affected and new mutants `windows-db-round3-fix-mutants.txt` (m1601, m1602, m1604-m1609, m1616 and m1617 killed by assertion, and m1603 SURVIVED there because its find hit another function of the same file first) and `windows-db-round3-fix-mutants-m1603.txt` (m1603 with its find corrected to the function's own header: killed). A second review round added m1618, the real recency-over-liveness trap (the reuse lookup looks only at the most recently active setup session), which is killed by the live-precedence step of the setup scenario and no earlier one, and m1616 is killed by the earlier different-session step: `windows-db-round3-fix2-mutants.txt`, with the changed scenarios re-run on Windows (`windows-db-round3-fix2-scenarios.txt`) and on WSL (`linux-db-round3-fix2-scenarios.txt`). The full 20-chunk passes above are those of the first head and were not re-run.");
w();
w("| test | disposition | scenarios | mutants | note |");
w("|---|---|---|---|---|");
for (const [test, disposition, scs, mutantIds, note, method] of dbRound3) w(`| ${test} | ${disposition} | ${scs} | ${mutantIds} | method: ${method}. ${note} |`);
w();
const fsgitRound1 =rows("b1-fsgit-round1.tsv");
for (const [test, , scs] of fsgitRound1) { if (!b1.some((x) => x.test === test && x.protocol === "fs-git")) { console.error(`b1-fsgit-round1.tsv row ${test} is not an fs-git B1 test`); process.exit(2); } unknown(`b1-fsgit-round1.tsv row ${test}`, scs === "-" ? [] : scs.split(",")); }
w(`fs-git mapping, round 1 (card 0676103d): ${fsgitRound1.length} of the \`not yet\` fs-git \`external\` rows. Selection rule, stated as it was applied: merge-path trust and refusal rows first (what a landing does when the canonical checkout is dirty, staged, untracked-colliding, holds leftover merge state or is a shallow clone; work committed after the manager's review; reserved-looking worker subjects and a forged option-shaped trailer in the landed message), then the commit-message switches, because they share the same real-worker fixture (\`lib/fsgit.mjs\`). It was not a strict risk order, and the card's target of about 50 rows was not reached in this round: this round dispositioned the 14 rows below and left every other fs-git row untouched (the full chunked passes on both legs take most of a round's time on this shared host). Every row is driven through worker_merge_confirm or merge_batch on real workers of a real project, never through the in-process functions the TS tests call, so each note names what that changes. Every note accounts for each assertion site of the TS test by line and is checked by \`tools/check-row-notes.mjs\` against the reference copy (strict from round 1 for this family). The git stand-in of \`lib/git-shim.mjs\` was not needed by any of these rows. The batch scenarios skip on a git without \`merge-tree --write-tree\` and the run reports that as SKIPPED. 38 mutants in the range m1200-m1245 (the ids m1216-m1219, m1229 and m1237-m1239 are unused): 37 are each killed by a scenario assertion and m1245 is a no-op rewrite that must stay green and does. The scenarios that skip on git 2.34 leave their mutants unkilled there (m1232 survives on WSL); the kills are Windows kills.`);
w();
w("| test | disposition | scenarios | mutants | note |");
w("|---|---|---|---|---|");
for (const [test, disposition, scs, mutantIds, note, method] of fsgitRound1) w(`| ${test} | ${disposition} | ${scs} | ${mutantIds} | method: ${method}. ${note} |`);
w();
w("Round 1 run logs, under `judge/runs/`: `windows-fsgit-round1-chunk-<i>of24.txt` (i = 0..23, the full Windows pass of 403 scenarios in chunks of `run-chunk.mjs`, every chunk green; after the fix round chunks 1, 2, 6 and 15, which hold the changed scenarios, were re-recorded green with the scrubbing `run-chunk.mjs`, and `windows-fsgit-round1-mutants-fixround.txt` holds m1228, m1232, m1236, m1244, m1245 and m1227 run alone; the other chunks were recorded before the fix round and their scenarios did not change), `windows-fsgit-round1-chunk-<i>of24-first-run-*.txt` (chunks 1, 5, 7 and 18 were red on their first run because the shared host was low on memory or slow, a session-ready or idle timeout in a scenario of another family or in a fresh worker, each re-run green), `linux-fsgit-round1-chunk-<i>of24.txt` (the full WSL pass on a private clone, git 2.34, every chunk exits 0, but a chunk summary's PARTIAL scenarios are not Linux passes: the merge_batch landing needs git 2.38 and the daemon's verification of a union-merged branch needs git 2.40, so on git 2.34 the batch scenarios, row 13 of the table, the full-clone batch lines of row 11 and the union scenario of row 10 did not run their landing checks, which each row's note names as Windows only), `linux-fsgit-round1-chunk-15of24-first-run-*.txt` (the union scenario red on its first Linux runs, `expected [true,true] got [false,false]`; run again with the skip removed in a private clone and JUDGE_DEBUG, the daemon's own refusal reads 'could not verify (unknown option: --attr-source=...)' with and without a repository identity, so git 2.34's missing `--attr-source` is the whole cause; the scenario sets no identity and now skips visibly on a git without `--attr-source`; the first-run logs show the same failure and no identity error) and `windows-fsgit-round1-mutants-<k>.txt` (k = 1..11, each mutant run alone with no m00 control: the unmutated chunk passes stand in for it).");
w();
const fsgitRound2 = rows("b1-fsgit-round2.tsv");
for (const [test, , scs] of fsgitRound2) { if (!b1.some((x) => x.test === test && x.protocol === "fs-git")) { console.error(`b1-fsgit-round2.tsv row ${test} is not an fs-git B1 test`); process.exit(2); } unknown(`b1-fsgit-round2.tsv row ${test}`, scs === "-" ? [] : scs.split(",")); }
w(`fs-git mapping, round 2 (card 0676103d): ${fsgitRound2.length} more \`not yet\` fs-git rows, all pinned in part. This round stopped far short of the card's target of 25 to 40 rows: the rows it took are the ones whose route is a worker_merge_confirm, a human config PATCH or a manager's project_checkout_branch on a real project, and each needed a scenario of its own with a spawned-worker fixture that is slow (the taskless guard scenarios take about two minutes each). Selection rule, stated as it was applied: merge-path trust and refusal rows first (the taskless-landing path guard, the confirm retry and the no-gate warning), then the manager's branch-checkout trust refusals, which share the real-landing fixture. It was not a strict risk order, and every other fs-git row is untouched. Every note accounts for each assertion site of the TS test by line and is checked by \`tools/check-row-notes.mjs\`. The batch arm of the taskless guard, the Platform Lead surface and every DB-only or in-process site are listed as not asserted with the reason. The scenarios need no git newer than 2.34, so none of them skips on WSL. Mutants m1400-m1419 (the id m1405 is unused): each is killed by a scenario assertion; the Windows logs are \`judge/runs/windows-fsgit-round2-mutants-<k>.txt\` (k = 1, 2, 3, 4). The BAD m1408 line in -3.txt is a survivor: the retry's result carries a warning, which routes it through the first branch of the result builder, so m1408 was rewritten to target that branch and is killed in -3b.txt. The scenarios were extended (more checks, no removed ones) after the m1400-m1404 and m1406-m1408 runs, and those runs were not repeated. INCOMPLETE chunked pass: Windows chunks 0-19 of 40 (\`windows-fsgit-round2-chunk-<i>of40.txt\`, every one green on its last attempt; the -first-attempt and -with-empty-git-askpass logs beside them are red first runs of unrelated scenarios, four of which were transient null tool answers or the ambient empty GIT_ASKPASS variable) ran, chunks 20-39 did not, and no WSL chunk ran; only this round's scenarios were run on Windows (each in the mutant runs above and once each in a filtered run) and on WSL (\`judge/runs/linux-fsgit-round2-scenarios.txt\`, 8 of 8 green on git 2.34.1, none skipped). Not covered by a mutant: the human validator's rules, the manager's project_update refusal and the tag-shadowed tip (the solo path always passes its verified tip).`);
w();
w("| test | disposition | scenarios | mutants | note |");
w("|---|---|---|---|---|");
for (const [test, disposition, scs, mutantIds, note, method] of fsgitRound2) w(`| ${test} | ${disposition} | ${scs} | ${mutantIds} | method: ${method}. ${note} |`);
w();
const restRound1 = rows("b1-rest-round1.tsv");
for (const [test, , scs] of restRound1) { if (!b1.some((x) => x.test === test && ["REST", "WS", "CLI", "hook", "none"].includes(x.protocol))) { console.error(`b1-rest-round1.tsv row ${test} is not a REST, WS, CLI, hook or none B1 test`); process.exit(2); } unknown(`b1-rest-round1.tsv row ${test}`, scs === "-" ? [] : scs.split(",")); }
w(`REST, WS, CLI, hook and no-protocol mapping, round 1 (card df9ab64d): ${restRound1.length} of the \`not yet\` rows of those protocols. Selection rule, stated as it was applied: the \`external\` rows were read in the order of what a wrong port would expose or let through: the loopback listener's own guards (Origin, Host, Sec-Fetch-Site, upgrade refusals), the project sessionEnv secret boundary (refused keys, masked echo, masking on every response and read, the stored value read through the engine's environment), the human-only project switches and the operator surfaces that must refuse them, refusals at structural boundaries (operational-home git writes, host-shell input and stop, non-mintable roles), refusals that must leave state unchanged (stale card save, non-finite position, live-worker delete, board layout), the engine's hook posts, the CLI's credential handling, and the websocket frame, size and connection caps. Rows needing a packaged install, a real service manager, a real engine or a fault seam are reasoned, not faked. 33 rows are pinned (28 in part, each note accounting for every assertion of its TS test as TS line numbers under the row-notes check), 5 are covered by scenarios that already existed, 13 are reasoned and 2 are not yet (ws-term-slow-viewer and gateway-token-socket-ignore-close, reachable with raw sockets and left for round 2). Only the order of what was mapped is claimed for the selection above: the trust-boundary rows still not yet and so the FIRST batch of round 2 are trust-tier, remote-401-body (likely covered by e2e-gateway-token-gate-and-tiers), ssh-exec-loopback-tier, attachment-rest-redaction, agent-credential-grant-write, connections-api-key-header, connections-ssh-public-key-refusal, credential-provisioning, remote-bind, remote-trusted-proxy-real and dev-proxy-loopback-nonregression. The reasoned CLI, start-guard, supervisor and asset rows were re-read after the review and each names what its TS test imports or runs and why a black-box judge cannot drive it (cli-service, cli-update-no-pid-record scenario B, cli-stop-cmdshim-separator and the port-from-.env root cause of cli-supervisor-env-port-parity were pinned from them); decision-records was read by its header, spawn sites and check structure only. Left for round 2: the resize frames on a host shell terminal (observable only by reading a shell's size), the scenario A branch of cli-update-no-pid-record, and the two raw-socket rows ws-term-slow-viewer and gateway-token-socket-ignore-close. \`b1-tests.tsv\` is changed only for the pinned and covered rows; reasoned rows keep their status and note. 93 mutants (m1000-m1065 and m1068-m1095, m1053 being the identity control, and m1066 and m1067 being the two survivors named below, which are not in the registry), none an alias of an earlier one, each killed by a failed check of its own scenario (the first run of m1015, m1016, m1039 and m1040 was killed by a thrown timeout and the scenarios were changed so a check fails instead; m1032 first targeted the wrong function and was rebuilt). CLI mutants edit a copy of \`bin/\` through the new \`bin/\` file prefix of \`run-mutants.mjs\`, judged through \`JUDGE_CLI_CMD\`. Fixture changes: the fake engine's boot record gained \`probeEnv\` (variables starting JUDGE_PROBE_), \`HostFeed\` accepts a null header value to drop a default header, \`lib/raw-http.mjs\` and \`lib/cli.mjs\` are new. Every CLI run gets a judge-owned LOOM_HOME and LOOM_PORT: the host this was developed on has a real daemon on the default port.`);
w();
w("| test | disposition | scenarios | mutants | note |");
w("|---|---|---|---|---|");
for (const [test, disposition, scs, mutantIds, note, method] of restRound1) w(`| ${test} | ${disposition} | ${scs} | ${mutantIds} | method: ${method}. ${note} |`);
w();
w("Round 1 run logs, under `judge/runs/`: `windows-rest-round1-chunk-<i>of20.txt` (the full Windows pass), `linux-rest-round1-chunk-<i>of20.txt` (the full WSL pass), `windows-rest-round1-mutants-<k>of7.txt` (the mutants, each with a `-logs` directory of per-mutant output; `windows-rest-round1-mutants-2of2.txt`, `-5of5-m1032-rerun.txt` and `-6of6-rerun.txt` are re-runs after a scenario or mutant was changed), and `windows-rest-round1-identity-control.txt` (m1053, an identical copy run on this round's scenarios only: green). Results: the Windows pass is 381/381 scenarios green after one re-run (`windows-rest-round1-chunk-4of20.txt` has a red in the existing batch-merge-red-gate-conflict-drop-order-and-authorship, \"failed to resolve branch tip\", which passed when re-run alone: `windows-rest-round1-chunk-4of20-failed-scenario-rerun.txt`; cause not found; see the card 18a8b28d paragraph below). The WSL pass (git 2.34, `linux-rest-round1-chunk-<i>of20.txt`) ran on a private clone of the final tree, never the shared checkout another worker switches branches in: 381/381 scenarios green, with 9 scenarios PARTIAL (10 checks skipped) because that git has no merge-tree --write-tree, the usual batch, quarantine and gate-seed ones. Chunks 0, 9 and 17 were first run red because the driving script exported GIT_CONFIG_* variables that the daemon's git calls refuse (`linux-rest-round1-chunk-<i>of20-first-run-git-config-env-leak.txt`); their re-runs without the variables are the files without the suffix. The existing worker-worktree-is-provisioned-per-worktree-without-secrets passes on that clone in chunk 9, alone at the base commit 14f1f39e and alone at the final tip (`linux-rest-round1-worktree-scenario-at-base.txt`, `...-at-tip.txt`), so the red an earlier pass saw on the shared checkout is not reproduced and is not a judge Linux failure at base. A WSL VM stalls while no wsl session is attached, so the run was driven under an attached session. Review fix round (CLI scenarios made inert behind npm stand-ins, the workspace-auditor spawn and profile-seeding scenarios, the dotted-key rotation scenario, the service parse refusals): `windows-rest-round1-fixround-scenarios.txt` re-runs the 11 scenarios of the changed files (11/11 green) and `windows-rest-round1-fixround-mutants-1of3.txt` (m1054) and `...-2of3.txt` (m1055-m1060) the 7 new mutants (7/7 killed by assertion). The same 11 scenarios on the private WSL clone: `linux-rest-round1-fixround-scenarios.txt` (11/11 green). The second fix round added m1061-m1065 (all killed by assertion, the run output of m1061-m1065 in `windows-rest-round1-fixround-mutants-3of3.txt`) and ran two mutants that SURVIVED and are therefore not in the list: the string check on a /ws/term stdin frame (m1067, `windows-rest-round1-fixround-mutant-ws-typeof-guard-survivor.txt`, the pty write's own TypeError is swallowed by the backstop) and the route's own loopback check of /internal/update (m1066, `...-internal-update-route-check-survivor.txt`, the tier guard in front refuses the same callers). Full Windows pass of the final tree (389 scenarios, 20 chunks), `windows-rest-round1-fixround2-chunk-<i>of20.txt`: green except three explained reds. Chunks 5, 8 and 11 first ran red because the PowerShell session that drove them had GIT_ASKPASS set, which the daemon's git calls refuse (`...-first-run-git-askpass-env-leak.txt`); their re-runs with it unset are green. Chunk 4 is red in the existing batch-merge-red-gate-conflict-drop-order-and-authorship ('failed to resolve branch tip', the same red seen in the first pass), and chunk 17 in the existing platform-lead-recycle-guards-lineage-and-chain (a session-ready timeout while the host had 1.3 GB free); both pass alone (`windows-rest-round1-fixround2-chunk-4-and-17-red-scenarios-rerun-alone.txt`). All new mutants m1054-m1065 (minus the two survivors above) and the identity control m1053 are in `windows-rest-round1-fixround2-mutants.txt`: killed by assertion, control green. Full WSL pass of the same tree on the private clone (git 2.34), `linux-rest-round1-fixround2-chunk-<i>of20.txt`: 389/389 scenarios green, 10 PARTIAL (11 checks skipped) for the usual merge-tree --write-tree reason, driven one chunk at a time because daemon restarts of the host session killed longer runs. Third fix round (a re-audit of all 33 pinned rows line by line against the checks that assert them, after the second review): each line a row claimed as Asserted without a check that fails when its behaviour changes was driven by a new or changed check or moved to Not asserted with a corrected reason, and the reasons that said a companion cannot be enabled were removed, since `lib/companion.mjs` provisions one. The changes are in `b1-rest-round1.tsv`, the `b1-rest-r1-*.mjs` scenarios and `e2e-gateway.mjs`. New scenarios: ws-companion-survives-malformed-frames and rest-the-clone-guard-refuses-a-platform-or-auditor-rig-and-no-other-role. New lib behaviour: `runCli` resolves a run that outlasts its budget with `timedOut: true` instead of throwing, `homeEntries(home)` lists what a refused command left in its data directory, and `McpClient.call` takes `rawArgs` to send a number `JSON.stringify` cannot produce. 28 new mutants, m1068-m1095, each killed by assertion: `windows-rest-round1-fixround3-mutants-<k>.txt` for k = 1..4 with the per-mutant output in `windows-rest-round1-fixround3-mutants-logs` (m1074 and m1075 were re-run at the end of -4 against the final scenario, and one more mutant, an empty hook token, was dropped and its id reused because it only timed the session start out, which is no kill by assertion); nine of them were re-run on the private WSL clone, `linux-rest-round1-fixround3-mutants.txt` (9/9 killed, m1069 there by the opposite outcome: a mixed-case spelling accepted instead of refused). The survivors keep their old logs under distinct ids, m1066 and m1067. The scenarios of the changed files, 46 in all: Windows `windows-rest-round1-fixround3-scenarios-<k>.txt` (30/30 and 16/16 green) and WSL `linux-rest-round1-fixround3-scenarios-<k>.txt` (30/30 and 16/16 green, 1 check skipped: the Windows-only cmd shim), plus the identity control m1053 on this round's scenarios, green (`windows-rest-round1-fixround3-identity-control.txt`). No full chunked pass was run for this round: two other judge workers held the host's memory, so only the scenarios of the changed files were run.");
w();
w("`batch-merge-red-gate-conflict-drop-order-and-authorship` and \"failed to resolve branch tip\" (card 18a8b28d): NOT REPRODUCED, cause unknown. The message comes from the daemon reference copy, `packages/daemon/src/git/batch-merge.ts:402`, which fires when `resolveBranchTip` (`packages/daemon/src/git/worktrees.ts:573`) returns null; that function turns every thrown git error into null as well as a missing ref (`catch { return null }`, `worktrees.ts:595`). The scenario never reviews its branches, so `mergeBatchTracked` pins each candidate's tip by calling `resolveBranchTip` itself (`sessions/service.ts:24552`, via `reviewedTipVerdict` at `:24144`) and the landing re-reads only when that pin was null (`batch-merge.ts:401`): a candidate can only fail this way if BOTH reads returned null, which points at a condition that lasted the whole merge_batch, not an instant race. That a swallowed git failure is the cause is UNTESTED, a hypothesis only. Every archived red (`windows-rest-round1-chunk-4of20`, `windows-rest-round1-fixround2-chunk-4of20`, `windows-db-round3-chunk-2of20`) is a multi-scenario Windows chunk run; none came from a filtered run. Against a diagnostic commit that logs `resolveBranchTip`'s catch and no-match paths (never fired) the scenario ran 32 times under load with 0 failures: 24 on Linux (N=8, N=10 twice, and a 6-way run of the failing chunk's own preceding scenarios) and 8 on Windows (N=8); logs and per-run counts in `judge/runs/18a8b28d/README.md`.");
w();
w("Run logs for the follow-up pins (card 32a9dd9e), under `judge/runs/`:");
w();
w("- `windows-mutants-followup.txt`: the 32 mutants m192-m225 that survived retraction, each killed by assertion, run without m00. `windows-mutants-round3.txt`: the 17 mutants touched or added in the re-judgment-2 round (m188, m190, m192-m193, m200-m204, m207, m209, m214-m216, m226-m228), 17/17 killed, also without m00. `windows-scenarios-round3.txt`: each scenario touched in that round, run individually, all green.");
w("- Gap-closing round (card 0085e66c), run logs under `judge/runs/`: `windows-gap-round-chunks.txt` (the full Windows pass in 16 chunks of `run-chunk.mjs`, 307/307 scenarios green), `linux-gap-round-chunks.txt` (the full WSL pass, git 2.34, 16 chunks: 299 PASS and 8 PARTIAL of 307, because that git has no `merge-tree --write-tree` and the merge_batch landing parts skip; the 8 include both new batch scenarios, which are therefore verified on Windows only) and `windows-mutants-gap-round.txt` (each mutant of the round run alone, no control run of its own: the unmutated full pass is the control). The fix round after the review (m252 rebuilt as a multi-edit mutant, m268-m270, m472) is in `windows-mutants-gap-round-2.txt`, with the Windows chunks holding the changed scenarios in `windows-gap-round-2-chunks.txt` and the WSL ones in `linux-gap-round-2-chunks.txt`.");
w("- Retracted mutants: m195 inserted a flag after the --disallowedTools list, to prove an adjacency check that fails on the unmutated daemon (the real spawn puts -n <name> there), so it was killed only by my own wrong assertion. m206 removed the Loom-Worker-Branch trailer from the batch tip's message and the daemon's own post-commit trailer tripwire then failed the whole batch, so the kill came from the landed-ids check, not the trailer assertion. The m217 variant (a template_apply mutant on the setup tool, tried in two forms: marking the apply human-authorized, and skipping the tool's own profile pre-check) survived both times because a second layer inside applyWorkflowTemplate also refuses the field-carrying profile; equivalent, so dropped.");
w("- Merge-quarantine family mutants (`windows-mutants-quarantine.txt`, `windows-mutants-quarantine-2.txt`): m229, m231-m246 and m248, each killed by assertion, with the family identity control m247 (every `merge-quarantine-*` scenario, green). m230 (skip the confirm-start quarantine backstop in `sessions/service`) survived: a later check on the same path (the union-merge step) returns the identical refusal reason, flag and event, and the gate never starts either way, so nothing observable through the black box differs; recorded as equivalent, never entered in `mutants.mjs`. m248 and m233/m234/m241 pin wording only.");
w("- m224 (remove the optimistic busy set) trips the daemon's own M1 guard in enqueueStdin, so worker_message returns an error and the kill lands on the 'delivered at once' check; the 'queues at position 1' check is killed by m257 (a zero-based reported position).");
w("- `linux-full.txt`: the full WSL (Ubuntu-22.04) judge on the final tree, 228/228 scenarios green, 2 skipped (merge_batch needs git 2.38). Its last line reads `EXIT=128`, which the judge cannot return: a capture artifact of the inline `bash -lc` string through Git Bash (probes from a script file give correct exit codes, filtered chain 0). It is on tree b24d918d, before the re-judgment-2 round. `linux-full-partial.txt`: the re-run on the final tree, from a script file, killed for low memory after 206 PASS lines with no FAIL, so its real exit code was not obtained.");
w("- `windows-full-partial-1.txt` and `windows-full-partial-2.txt`: two full Windows runs (`--jobs 1`) killed for low memory: partial-1 after 66 PASS lines (tree c8a3fd1b) and partial-2 after 38 (tree 4adeebbb), no FAIL line in either. Neither is a control for any mutant batch. Those two were killed by the memory growth card a3deb23e fixed; the coverage of this tree is in the bullets below.");
w("- Memory leak (card a3deb23e): in the shared judge daemon every session a scenario started was never stopped, so its fake-claude engine and its `cmd`/`conhost` stayed alive (1 to 66 live engines over 66 scenarios, about 190 MB commit each; `windows-trace-jobs1-partial.txt`). The runner now hard-stops each scenario's new sessions, waits until the daemon no longer reports them live, and fails the scenario when an engine process survives (`lib/teardown.mjs`). After the fix peak process-tree commit over a whole `--jobs 1` run is about 1.2 GB (`windows-trace-jobs1-fixed.txt`, `windows-full-jobs1-229of230.txt`). `windows-trace-jobs1-fixed-subset.txt` is a 9-scenario smoke run.");
w("- Final-tree coverage is CHUNKED on both legs, because the host's memory reaper kills any long background run. `judge/tools/run-chunk.mjs <i>/<n>` runs scenarios k with k % n == i and prints the exact scenario ids at the top of its log. Windows (230/230 green, every exit 0): `windows-chunk-0of6.txt`, `windows-chunk-1of6.txt`, `windows-chunk-2of12.txt` with `windows-chunk-8of12.txt` (together chunk 2 of 6, re-run split after `windows-chunk-2of6-partial.txt` was reaped after 6 PASS, 0 FAIL), `windows-chunk-3of6.txt`, `windows-chunk-4of6.txt`, `windows-chunk-5of6.txt`. WSL Ubuntu-22.04, run through script files with the real exit code on the last line (230/230 green, every SCRIPT_EXIT=0, 2 checks skipped for the git 2.38 limit): `linux-chunk-0of6.txt`, `linux-chunk-1of12.txt` with `linux-chunk-7of12.txt` (together chunk 1 of 6, after `linux-chunk-1of6-partial.txt` was reaped after 6 PASS, 0 FAIL), `linux-chunk-2of6.txt`, `linux-chunk-3of6.txt`, `linux-chunk-4of6.txt`, `linux-chunk-5of6.txt`. The judge code is identical across all of these; later commits only add logs.");
w("- Last single-command run: `windows-full-jobs1-229of230.txt` (`--jobs 1`, 229/230; its one red, `setup-project-create-init-and-reads`, was fixed afterwards), one tree back. The single-command proof on the final tree is deferred to rust-port's next gated landing (daemon-spawned, outside the reaped harness). Not done: a default-jobs full Windows run (reaped twice: `windows-full-default-jobs-partial.txt`, `-partial-2.txt`) and a final-tree `--jobs 1` run (`windows-full-jobs1-final-partial.txt`, reaped after 50 PASS, 0 FAIL). There is no m00 control for the 32a9dd9e mutant batches beyond this chunked green coverage of the final tree.");
w("- Spill path: `setup-project-create-init-and-reads` now reads the `list_all_projects` spill file when one is returned (a long single-daemon run crosses the 48,000-character inline budget). No chunk log shows that it did, so that branch remains unexercised on the final tree.");
w();
w("Run logs for the contract goldens (card a6f61512, 256 scenarios, judge/ as committed in 7e421cb2; later commits add only run logs and this document), under `judge/runs/`:");
w();
w("- Windows leg: `windows-final-chunk-0of12.txt` to `windows-final-chunk-11of12.txt`, 12 chunks of `run-chunk.mjs <i>/12`, each EXIT=0, together the 256 scenarios once (256/256 green, no SKIP). The previous round's single-command Windows run (255 scenarios, before the review fixes) is `windows-mutants-m00-control-full.txt`; `windows-final-chunk-2of12-partial.txt` is a killed partial of that round's chunked pass.");
w("- WSL (Ubuntu-22.04) leg: `linux-final-chunk-0of12.txt` to `linux-final-chunk-11of12.txt`, 12 chunks, each EXIT=0, 256/256 scenarios once. Prompt line structure is only compared in full on this leg; the Windows leg compares prompt text without line breaks plus a length tripwire (see the README).");
w("- Mutants (`mutants/contract-mutants.mjs`, 34 of them, m300-m306 and m308-m334): `windows-mutants-contract-5.txt` (m300-m318), `-6.txt` (m319-m333), `-7.txt` (m334), each run filtered to the scenario of its mutant and counted as killed only when a golden comparison is the first failing check (the runner reports any other red as not killed by a golden): 34/34 killed by a golden. `windows-mutants-contract-1.txt` to `-4.txt` are the previous round's runs, kept: that round's m307 was killed by a landing check rather than a golden and was replaced by m317/m318.");
w("- Earlier reds kept as partials: `windows-chunk-4of8-partial.txt`, `windows-chunk-7of8-partial.txt`, `linux-chunk-4of8-partial.txt` to `linux-chunk-7of8-partial.txt` (real reds that led to fixes in `e6487e60` and `f3bdfb1b`/`3e6051a0`).");
w();
w("## Web e2e specs");
w();
w(`\`e2e.tsv\` classifies the ${e2e.length} Playwright specs of the frozen v0.32.0 \`packages/web/e2e\`: ${e2e.filter((r) => r.cls === "ui-only").length} ui-only (presentation or mocked responses), ${e2e.filter((r) => r.cls === "judge-covered").length} rely on daemon behaviour a scenario asserts, ${e2e.filter((r) => r.cls === "pruned").length} test a feature the owner pruned, and ${e2e.filter((r) => r.cls === "gap").length} rely on daemon behaviour no scenario asserts. A sample of 12 of the rows moved to judge-covered for the web-e2e epic was re-read independently: 7 matched, 5 were weaker than their row claimed, and each of those rows names in its note what it still lacks. The other rows were not independently re-read.`);
w();
w("| spec | daemon behaviour the judge does not assert |");
w("|---|---|");
for (const r of e2e.filter((x) => x.cls === "gap")) w(`| ${r.spec} | ${r.note} |`);
w();
w("## Scenarios");
w();
w("| id | title | routes reached | tools called |");
w("|---|---|---|---|");
for (const s of scenarios) {
  const d = coverage[s.id];
  const nr = d ? Object.entries(d.requests).filter(([k, st]) => !/^\w+ \/mcp/.test(k) && Object.keys(st).some((x) => x !== "401")).length : 0;
  const nt = d ? Object.keys(d.tools).length : 0;
  w(`| ${s.id} | ${s.title} | ${nr} | ${nt} |`);
}
w();
w("## REST and WS routes");
w();
w("| route | status | scenarios or reason |");
w("|---|---|---|");
for (const r of rv) w(`| ${r.method} ${r.path} | ${r.status} | ${r.detail || short(r.scenarios)} |`);
w();
w("## MCP tools");
w();
w("| server:tool | status | pinned in a tools/list golden | scenarios or reason |");
w("|---|---|---|---|");
for (const t of tv) w(`| ${t.key} | ${t.status} | ${t.listed ? "yes" : ""} | ${t.detail || short(t.scenarios)} |`);
w();
const text = out.join("\n") + "\n";
const file = path.join(root, "TRACEABILITY.md");
if (process.argv.includes("--check")) {
  const same = fs.existsSync(file) && fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n") === text;
  console.log(same ? "TRACEABILITY.md is current" : "TRACEABILITY.md is stale: re-run build-matrix.mjs");
  const roundRows = loadRoundRows(here);
  const roundProblems = [...roundRows.errors, ...checkRowValues(roundRows.rows, { tests: new Set(b1.map((r) => r.test)), scenarioIds }), ...[...roundRows.named].filter((n) => !b1.some((r) => r.test === n)).map((n) => `a round file names ${n}, which is not a B1 test`), ...roundRowDrift(read("b1-tests.tsv").trim().split("\n"), roundRows.rows).map((t) => `b1-tests.tsv row ${t} is not what its round file says: regenerate with map-b1.mjs`)];
  const reviewTests = read("b1-review.tsv").trim().split("\n").slice(1).map((l) => l.split("\t")[0]);
  roundProblems.push(...shadowedReviewRows(reviewTests, roundRows.rows));
  for (const p of roundProblems) console.log(p);
  for (const s of roundRows.superseded) console.log(`superseded (information): ${describeSuperseded(s)}`);
  console.log(roundProblems.length ? `round rows: ${roundProblems.length} problem(s)` : `round rows: ${roundRows.rows.size} rows reproduce in b1-tests.tsv`);
  const regen = spawnSync(process.execPath, [path.join(here, "map-b1.mjs"), "--check"], { encoding: "utf8" });
  process.stdout.write(regen.stdout);
  process.stderr.write(regen.stderr.split("\n").filter((l) => !/ExperimentalWarning|--trace-warnings/.test(l)).join("\n"));
  const { checkFiles, report, roundFiles, skippedFiles } = await import("../tools/check-row-notes.mjs");
  const unaccounted = report(checkFiles(roundFiles()), { skipped: skippedFiles() });
  process.exit(same && !unaccounted && !roundProblems.length && regen.status === 0 ? 0 : 1);
}
fs.writeFileSync(file, text);
console.log(`wrote ${path.relative(process.cwd(), file)}: routes ${done(rv)}/${rv.length}, tools ${done(tv)}/${tv.length}`);
