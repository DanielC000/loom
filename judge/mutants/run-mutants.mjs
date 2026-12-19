#!/usr/bin/env node
// Runs the judge against a mutated copy of the TS dist: each mutant must go red, the control green.
// Flags and exit codes: see USAGE in ./cli.mjs (`--help`). Default per mutant: --bail.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mutants from "./mutants.mjs";
import { scrubHome, scrubOwnOutput, scrubText as scrubCapturedLog } from "../lib/scrub.mjs";
import { mutantVerdict } from "./verdict.mjs";
import { scrubCheck, scrubText } from "./classify.mjs";
import { CONFIRMATION_OFF_BANNER, confirmKill, judgeCommit, runScenarioAlone, tallyText } from "./confirm.mjs";
import { applyEdits, describeFindProblem, finalExit, findMatchProblems, hostGitVersion, parseArgs, requirementProblem, scenarioFilterOf, runsOn, summarizeRows, unmetRequirement, USAGE } from "./cli.mjs";

scrubOwnOutput();

const here = path.dirname(fileURLToPath(import.meta.url));
const judgeRoot = path.resolve(here, "..");
const repoRoot = path.resolve(judgeRoot, "..");
const daemonPkg = path.resolve(judgeRoot, "..", "packages", "daemon");
const srcDist = path.join(daemonPkg, "dist");
// a mutant log must never carry the host's home path: every output line and log file is scrubbed at the source
const parsed = parseArgs(process.argv.slice(2));
if (parsed.help) { console.log(USAGE); process.exit(0); }
if (parsed.error) { console.error(`${parsed.error}\n${USAGE}`); process.exit(2); }
const { only, full, logDir, checkFinds, confirm } = parsed;
const scenarioFilter = (m) => scenarioFilterOf(m, parsed.controlFilter);
const reportFile = parsed.report ?? (logDir ? path.join(logDir, "mutant-report.json") : null);

const selftest = spawnSync(process.execPath, [path.join(judgeRoot, "tools", "mutant-verdict-selftest.mjs")], { encoding: "utf8" });
if (selftest.status !== 0) { console.error(`mutant-verdict-selftest failed (exit ${selftest.status}): the kill rule is broken, no mutant was run\n${selftest.stdout}`); process.exit(2); }
if (!fs.existsSync(path.join(srcDist, "index.js"))) { console.error("build the daemon first (packages/daemon/dist missing)"); process.exit(2); }

const rows = [];
const report = [];
const commit = judgeCommit(repoRoot);
const cleanDir = path.join(daemonPkg, ".judge-mutant-confirm-clean"); // one unmutated copy serves every confirmation
const cleanRuns = new Map(); // `${scenario}#${run}` -> its unmutated run, shared by every mutant a scenario confirms
function runClean(scenario, run) {
  const key = `${scenario}#${run}`;
  if (!cleanRuns.has(key)) {
    if (!fs.existsSync(cleanDir)) fs.cpSync(srcDist, cleanDir, { recursive: true });
    cleanRuns.set(key, runScenarioAlone({ daemonDir: cleanDir, scenario }));
  }
  return cleanRuns.get(key);
}
const reportRow = (m, v, c) => ({
  id: m.id, firstPass: v.class, scenario: v.scenario, check: scrubCheck(v.check), error: scrubText(v.error),
  confirmation: c ? { status: c.status, runs: c.runs.map((x) => ({ ...x, check: scrubCheck(x.check), error: scrubText(x.error) })) } : null,
  judgeSha: commit.sha, judgeDirty: commit.dirty, packagesDirty: commit.packagesDirty, distBuiltAt: commit.distBuiltAt,
});
const selected = mutants.filter((x) => !only || only.split(",").some((o) => x.id.includes(o)));
const unpaired = selected.filter((m) => m.noop && !mutants.some((p) => p.id.startsWith(`${m.pairsWith}-`) && !p.noop && !p.control));
if (unpaired.length) { console.error(`noop mutant(s) without a real paired mutant (pairsWith must name a killing mutant's id prefix): ${unpaired.map((m) => `${m.id} -> ${m.pairsWith}`).join(", ")}`); process.exit(2); }
const problems = selected.map(requirementProblem).filter(Boolean);
if (problems.length) { console.error(problems.join("\n")); process.exit(2); }
const unhandedFixtures = selected.flatMap((m) => (m.edits ?? [m]).map((e) => e.file ?? m.file).filter((f) => f.startsWith("fixtures/") && f !== "fixtures/fake-claude.mjs").map((f) => `${m.id}: ${f}`));
if (unhandedFixtures.length) { console.error(`only fixtures/fake-claude.mjs is handed to the scenario (JUDGE_FAKE_CLAUDE_SRC); a mutant of any other fixture would run unmutated: ${unhandedFixtures.join(", ")}`); process.exit(2); }
const readTarget = (rel) => fs.readFileSync(rel.startsWith("bin/") ? path.join(repoRoot, rel) : rel.startsWith("fixtures/") ? path.join(judgeRoot, rel) : path.join(srcDist, rel), "utf8");
const findProblems = selected.flatMap((m) => findMatchProblems(m, readTarget));
if (findProblems.length) { console.error(`${findProblems.map(describeFindProblem).join("\n")}\nrefusing to run: a find that is not unique mutates the wrong site`); process.exit(2); }
if (checkFinds) { console.log(`${selected.length} mutant(s): every find matches exactly once`); process.exit(0); }
fs.rmSync(cleanDir, { recursive: true, force: true }); // never reuse a baseline from an earlier (paused, then rebuilt) run; after the --check-finds exit so that pre-run check has no side effect
if (!confirm) console.log(CONFIRMATION_OFF_BANNER);
let host = null;
if (process.env.JUDGE_HOST_GIT !== undefined || selected.some((m) => m.requires)) {
  try { host = hostGitVersion(); } catch (e) { console.error(e.message); process.exit(2); }
}
let skippedPlatform = 0, skippedRequirement = 0;
for (const m of selected) {
  if (!runsOn(m)) { skippedPlatform++; console.log(`SKIP ${m.id}  SKIPPED (platform): only killable on ${m.platforms.join(",")}, this host is ${process.platform}${m.platformReason ? ` — ${m.platformReason}` : ""}`); continue; }
  const unmet = m.requires ? unmetRequirement(m, host.version) : null;
  if (unmet) { skippedRequirement++; console.log(`SKIP ${m.id}  SKIPPED (requirement): ${unmet}`); continue; }
  if (host?.simulated) { console.error(`JUDGE_HOST_GIT simulates a host; refusing to run a real mutant (${m.id})`); process.exit(2); }
  const dir = path.join(daemonPkg, `.judge-mutant-${m.id}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.cpSync(srcDist, dir, { recursive: true });
  const binDir = path.join(repoRoot, `.judge-mutant-bin-${m.id}`); // an edit whose file starts with "bin/" mutates a copy of the management CLI, judged through JUDGE_CLI_CMD
  fs.rmSync(binDir, { recursive: true, force: true });
  const fixtureDir = path.join(daemonPkg, `.judge-mutant-fixtures-${m.id}`); // an edit whose file starts with "fixtures/" mutates a copy of the judge's fake engine, handed over through JUDGE_FAKE_CLAUDE_SRC
  fs.rmSync(fixtureDir, { recursive: true, force: true });
  try {
    if (!m.control) {
      const absOf = (rel) => rel.startsWith("bin/") ? path.join(binDir, rel.slice(4)) : rel.startsWith("fixtures/") ? path.join(fixtureDir, rel.slice(9)) : path.join(dir, rel);
      if ((m.edits ?? [m]).some((e) => (e.file ?? m.file).startsWith("bin/"))) fs.cpSync(path.join(repoRoot, "bin"), binDir, { recursive: true });
      if ((m.edits ?? [m]).some((e) => (e.file ?? m.file).startsWith("fixtures/"))) fs.cpSync(path.join(judgeRoot, "fixtures"), fixtureDir, { recursive: true });
      const { texts, problems: applied } = applyEdits(m, (rel) => fs.readFileSync(absOf(rel), "utf8")); // an edit may name its own file (a defence held in several layers needs one edit per layer)
      if (applied.length) { console.error(applied.map(describeFindProblem).join("\n")); process.exit(2); }
      for (const [rel, text] of texts) fs.writeFileSync(absOf(rel), text);
    }
    const cmd = JSON.stringify([process.execPath, path.join(dir, "index.js")]);
    const fixtureEnv = fs.existsSync(fixtureDir) ? { JUDGE_FAKE_CLAUDE_SRC: path.join(fixtureDir, "fake-claude.mjs") } : {};
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [path.join(judgeRoot, "run.mjs"), "--mutant-run", ...(scenarioFilter(m) ? ["--filter", scenarioFilter(m)] : ["--jobs", "2"]), ...(full ? [] : ["--bail"])], {
      env: { ...process.env, JUDGE_DAEMON_CMD: cmd, ...(fs.existsSync(binDir) ? { JUDGE_CLI_CMD: JSON.stringify([process.execPath, path.join(binDir, "loom.mjs")]) } : {}), ...fixtureEnv }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    });
    if (logDir) { fs.mkdirSync(logDir, { recursive: true }); fs.writeFileSync(path.join(logDir, `mutant-${m.id}.txt`), scrubCapturedLog(`${r.stdout ?? ""}
--- stderr ---
${r.stderr ?? ""}
EXIT=${r.status}
`)); }
    const v = mutantVerdict({ status: r.status, stdout: scrubHome(r.stdout ?? ""), mutant: m });
    const { class: cls, killed, notGolden, firstRed, why } = v;
    let confirmation = null;
    if (confirm && killed && !notGolden && !m.control && !m.noop) {
      const cliEnv = { ...(fs.existsSync(binDir) ? { JUDGE_CLI_CMD: JSON.stringify([process.execPath, path.join(binDir, "loom.mjs")]) } : {}), ...fixtureEnv };
      confirmation = confirmKill({ first: v, runMutated: (scenario) => runScenarioAlone({ daemonDir: dir, scenario, env: cliEnv }), runClean });
    }
    const ok = v.ok && (!confirmation || confirmation.status === "confirmed");
    const confirmStatus = confirmation?.status ?? null;
    rows.push({ id: m.id, control: !!m.control, noop: !!m.noop, pairsWith: m.pairsWith, what: m.what, exit: r.status, killedBy: firstRed?.split("  ")[1] ?? null, ok, notGolden, confirmation: confirmStatus, secs: Math.round((Date.now() - t0) / 1000) });
    if (!m.control && !m.noop) report.push(reportRow(m, v, confirmation));
    console.log(`${ok ? "OK  " : "BAD "} ${m.id}  exit=${r.status}  ${m.control ? "(control: must be green)" : m.noop ? "(no-op rewrite: must stay green)" : notGolden ? `KILLED, BUT NOT BY A GOLDEN (${firstRed?.split("  ")[1]}: ${why})` : confirmStatus && confirmStatus !== "confirmed" ? `${confirmStatus.toUpperCase()} (first pass killed by ${firstRed?.split("  ")[1]}: ${why})` : killed ? `killed${confirmStatus ? " (rule-3 confirmed)" : " (FIRST-PASS, unconfirmed)"} by ${firstRed?.split("  ")[1]}: ${why}` : cls === "crash-or-error-only" ? `NOT KILLED (crash/error only): ${why}` : cls === "inconclusive-teardown" ? `INCONCLUSIVE: teardown (not a kill, not a survivor): ${why}` : cls === "no-scenario-result" ? "NOT KILLED: exit 1 with no scenario result" : "SURVIVED"}  ${Math.round((Date.now() - t0) / 1000)}s`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
}
fs.rmSync(cleanDir, { recursive: true, force: true });
if (reportFile) { fs.mkdirSync(path.dirname(path.resolve(reportFile)), { recursive: true }); fs.writeFileSync(reportFile, `${JSON.stringify(report, null, 1)}\n`); }
const { real, killedCount, controlText } = summarizeRows(rows);
const notGolden = real.filter((r) => r.notGolden);
if (notGolden.length) console.log(`\nkilled but not by a golden: ${notGolden.map((r) => r.id).join(", ")}`);
// a no-op rewrite only means something beside the mutant it mirrors: that mutant must have run in this invocation and been killed
const noopRows = rows.filter((r) => r.noop);
const pairBad = noopRows.filter((r) => !rows.some((p) => !p.noop && p.id.startsWith(`${r.pairsWith}-`) && p.ok));
if (pairBad.length) console.log(`\nno-op mutant(s) whose paired mutant did not run and get killed: ${pairBad.map((r) => `${r.id} -> ${r.pairsWith}`).join(", ")}`);
const graded = real.filter((r) => r.confirmation).map((r) => r.confirmation);
console.log(`\n${killedCount}/${real.length} mutants ${confirm ? "killed (rule-3 confirmed)" : "killed FIRST-PASS ONLY (NOT confirmed)"}${graded.length ? ` [${tallyText(graded)}]` : ""}; ${noopRows.length} no-op rewrite(s) ${noopRows.filter((r) => r.ok).length} green; control ${controlText}; ${skippedPlatform} skipped (platform), ${skippedRequirement} skipped (requirement)`);
if (!confirm) console.log(CONFIRMATION_OFF_BANNER);
if (!rows.length) console.error(`NOTHING RAN: ${selected.length ? "every selected mutant was skipped for platform or a host requirement" : "no mutant matched the selection"} (exit 3)`);
process.exit(finalExit({ ran: rows.length, allOk: rows.every((r) => r.ok) && !pairBad.length }));
