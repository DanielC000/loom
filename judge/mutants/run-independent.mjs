#!/usr/bin/env node
// Grades the judge against the independent mutant set, unfiltered, one mutant at a time, in 12 serial chunks (low memory).
// Records per mutant the reason class and the killing scenario/check in independent-report.json (appended as it goes; finished ids are skipped).
//   node judge/mutants/run-independent.mjs [--only id-substr[,..]] [--control] [--verify] [--log-dir <dir>] [--chunks 12]
//     [--scenarios a,b | --scenario-id a,b | --scenario-groups file.json] [--report file] [--budget-secs N --state file] [--confirm=on|off]
// --scenarios / --scenario-groups pass run.mjs --filter, a SUBSTRING match on scenario id OR title (so a short id also runs the scenarios whose
// id contains it); a group file is a JSON array of arrays and each inner array is one resumable chunk. --scenario-id passes run.mjs --scenario-id (EXACT ids).
// Only an `assertion` kill counts (the shared rule in verdict.mjs, via classify.mjs). A run the OS reaps (no exit status) is retried once, then recorded as `other`.
// --confirm=on (default): a first-pass assertion kill is graded by rule 3 (confirm.mjs) and its row class is assertion only when confirmed, else unconfirmed /
// order-dependent / unmutated-red. --confirm=off records first-pass kills only and says so in the tally.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classify, scrubCheck, scrubText } from "./classify.mjs";
import { CONFIRMATION_OFF_BANNER, confirmKill, confirmMode, judgeCommit, runScenarioAlone, tallyText } from "./confirm.mjs";
import mutants from "./independent-mutants.mjs";
import { refuseUnknownFlags } from "./script-args.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const judgeRoot = path.resolve(here, "..");
const daemonPkg = path.resolve(judgeRoot, "..", "packages", "daemon");
const srcDist = path.join(daemonPkg, "dist");
const args = process.argv.slice(2);
refuseUnknownFlags(args, {
  value: ["--only", "--log-dir", "--chunks", "--scenarios", "--scenario-id", "--scenario-groups", "--report", "--budget-secs", "--state", "--confirm"],
  eq: ["--confirm"],
  bool: ["--control", "--verify"],
  usage: "usage: node judge/mutants/run-independent.mjs [--only id-substr[,..]] [--control] [--verify] [--log-dir <dir>] [--chunks N] [--scenarios a,b | --scenario-id a,b | --scenario-groups file.json] [--report file] [--budget-secs N --state file] [--confirm=on|off] [--help]\nflags are described in the header of this file",
});
const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : null);
const reportFile = opt("--report") ? path.resolve(opt("--report")) : path.join(here, "independent-report.json");
const only = opt("--only");
const logDir = opt("--log-dir");
const groupsFile = opt("--scenario-groups");
const exactIds = opt("--scenario-id"); // exact ids (run.mjs --scenario-id), unlike --scenarios, a substring match
if ([groupsFile, exactIds, opt("--scenarios")].filter(Boolean).length > 1) { console.error("--scenario-groups, --scenario-id and --scenarios are mutually exclusive"); process.exit(2); }
if (args.includes("--scenario-id") && (!exactIds || exactIds.startsWith("--"))) { console.error("--scenario-id needs a value"); process.exit(2); }
const groups = groupsFile ? JSON.parse(fs.readFileSync(groupsFile, "utf8")).map((g) => g.join(",")) : exactIds ? [exactIds] : opt("--scenarios") ? [opt("--scenarios")] : null;
const chunks = groups ? groups.length : Number(opt("--chunks") ?? 12);
const mode = confirmMode(args);
if (mode.error) { console.error(mode.error); process.exit(2); }

if (!fs.existsSync(path.join(srcDist, "index.js"))) { console.error("build the daemon first (packages/daemon/dist missing)"); process.exit(2); }

const readReport = () => (fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, "utf8")) : []);
const saveReport = (rows) => fs.writeFileSync(reportFile, `${JSON.stringify(rows, null, 1)}\n`);

function applyMutant(m, dir) {
  const file = path.join(dir, m.file);
  const text = fs.readFileSync(file, "utf8");
  if (!text.includes(m.find)) throw new Error(`STALE MUTANT ${m.id}: pattern not found in ${m.file}`);
  fs.writeFileSync(file, text.replace(m.find, () => m.replace));
}

if (args.includes("--verify")) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jm-"));
  let bad = 0;
  for (const m of mutants) {
    const text = fs.readFileSync(path.join(srcDist, m.file), "utf8");
    const count = text.split(m.find).length - 1;
    const mutated = text.replace(m.find, () => m.replace);
    const probe = path.join(tmp, "p.mjs");
    fs.writeFileSync(probe, mutated);
    const syntax = spawnSync(process.execPath, ["--check", probe], { encoding: "utf8" });
    const ok = count >= 1 && mutated !== text && syntax.status === 0;
    if (!ok) bad++;
    console.log(`${ok ? "ok " : "BAD"} ${m.id} occurrences=${count}${syntax.status === 0 ? "" : ` syntax: ${syntax.stderr.split("\n").find((l) => /Error/.test(l))}`}`);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`${mutants.length - bad}/${mutants.length} mutants apply and parse`);
  process.exit(bad ? 1 : 0);
}

const pick = (i) => ["--mutant-run", ...(groups ? [exactIds ? "--scenario-id" : "--filter", groups[i]] : ["--shard", `${i}/${chunks}`])];
const runChunk = (cmd, i) => spawnSync(process.execPath, [path.join(judgeRoot, "run.mjs"), "--jobs", "1", ...pick(i), "--bail"], {
  env: { ...process.env, JUDGE_DAEMON_CMD: cmd }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
});

const budgetSecs = Number(opt("--budget-secs") ?? 0); // stop between chunks once exceeded; the next call resumes this mutant
const stateFile = opt("--state"); // required with --budget-secs: { id, next, log, retried, freeGbAtStart }
const deadline = budgetSecs ? Date.now() + budgetSecs * 1000 : Infinity;
const readState = (id) => { try { const s = JSON.parse(fs.readFileSync(stateFile, "utf8")); return s.id === id ? s : null; } catch { return null; } };

const cleanDir = path.join(daemonPkg, ".judge-mutant-confirm-clean");
fs.rmSync(cleanDir, { recursive: true, force: true }); // never reuse a baseline from an earlier (paused, then rebuilt) run
const cleanRuns = new Map(); // `${scenario}#${run}` -> its unmutated run (one scenario is confirmed against several mutants)
const commit = judgeCommit(path.resolve(judgeRoot, ".."));
function runClean(scenario, run) {
  const key = `${scenario}#${run}`;
  if (!cleanRuns.has(key)) {
    if (!fs.existsSync(cleanDir)) fs.cpSync(srcDist, cleanDir, { recursive: true });
    cleanRuns.set(key, runScenarioAlone({ daemonDir: cleanDir, scenario }));
  }
  return cleanRuns.get(key);
}

function confirmation(first, dir) {
  const c = confirmKill({ first, runMutated: (scenario) => runScenarioAlone({ daemonDir: dir, scenario }), runClean });
  const clean = (r) => ({ ...r, check: scrubCheck(r.check), error: scrubText(r.error) });
  return { status: c.status, runs: c.runs.map(clean), judgeSha: commit.sha, judgeDirty: commit.dirty, packagesDirty: commit.packagesDirty, distBuiltAt: commit.distBuiltAt };
}

function judge(m) {
  const dir = path.join(daemonPkg, `.judge-mutant-${m.id}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.cpSync(srcDist, dir, { recursive: true });
  const st = stateFile ? readState(m.id) : null;
  const out = { class: "survived", scenario: null, check: null, error: null, chunk: null, retried: st?.retried ?? false, freeGbAtStart: st?.freeGbAtStart ?? Math.round((os.freemem() / 2 ** 30) * 10) / 10 };
  const log = st?.log ?? [];
  try {
    if (!m.control) applyMutant(m, dir);
    const cmd = JSON.stringify([process.execPath, path.join(dir, "index.js")]);
    for (let i = st?.next ?? 0; i < chunks; i++) {
      if (Date.now() > deadline) {
        fs.writeFileSync(stateFile, JSON.stringify({ id: m.id, next: i, log, retried: out.retried, freeGbAtStart: out.freeGbAtStart }));
        return null;
      }
      let r = runChunk(cmd, i);
      if (r.status === null || r.status === 2) { out.retried = true; r = runChunk(cmd, i); }
      log.push(`=== chunk ${i}/${chunks} EXIT=${r.status} ${r.signal ?? ""}\n${r.stdout ?? ""}\n--- stderr ---\n${(r.stderr ?? "").slice(-2000)}`);
      if (r.status === 0) continue;
      const c = r.status === 1 ? classify(r.stdout ?? "") : null;
      Object.assign(out, c ?? { class: "other", error: `chunk exit ${r.status} ${r.signal ?? ""}`.trim() }, { chunk: i });
      if (out.class === "assertion") {
        if (mode.on && !m.control) {
          out.firstPass = "assertion";
          out.confirmation = confirmation(out, dir);
          out.class = out.confirmation.status === "confirmed" ? "assertion" : out.confirmation.status;
        }
        break;
      }
      out.class = out.class === "survived" ? "other" : out.class;
      break; // a non-assertion red is recorded as it is; never counted as a kill
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    if (logDir) { fs.mkdirSync(logDir, { recursive: true }); fs.writeFileSync(path.join(logDir, `${m.id}.txt`), log.join("\n")); }
  }
  return out;
}

const targets = args.includes("--control")
  ? [{ id: "i00-control-identity", control: true, subsystem: "control", what: "no change; must stay green" }]
  : mutants.filter((m) => !only || only.split(",").some((o) => m.id.includes(o)));
const rows = readReport();
for (const m of targets) {
  if (rows.some((r) => r.id === m.id)) { console.log(`skip ${m.id} (already in the report)`); continue; }
  const t0 = Date.now();
  const res = judge(m);
  if (!res) { console.log(`PAUSED ${m.id} before chunk ${readState(m.id)?.next}/${chunks} at the time budget; run the same command again to resume`); process.exit(3); }
  const row = { id: m.id, subsystem: m.subsystem, what: m.what, ...res, secs: Math.round((Date.now() - t0) / 1000) };
  rows.push(row);
  saveReport(rows);
  console.log(`${row.class.toUpperCase().padEnd(12)} ${m.id}  ${row.scenario ? `${row.scenario} :: ${row.check ?? row.error}` : ""}  ${row.secs}s`);
}
const real = rows.filter((r) => !r.id.includes("control"));
fs.rmSync(cleanDir, { recursive: true, force: true });
const kills = real.filter((r) => r.class === "assertion").length;
const byClass = Object.fromEntries(["assertion", "unconfirmed", "order-dependent", "unmutated-red", "timeout", "boot-failure", "inconclusive-teardown", "other", "survived"].map((c) => [c, real.filter((r) => r.class === c).length]));
const graded = real.filter((r) => r.confirmation).map((r) => r.confirmation.status);
console.log(`\n${kills}/${real.length} ${mode.on ? "rule-3 CONFIRMED kills" : "FIRST-PASS assertion kills (NOT confirmed)"} ${JSON.stringify(byClass)}${graded.length ? ` | this report's graded kills: ${tallyText(graded)}` : ""}`);
if (!mode.on) console.log(CONFIRMATION_OFF_BANNER);
