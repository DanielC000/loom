#!/usr/bin/env node
// Legacy/offline confirmer for reports recorded with --confirm=off (the default run-independent now confirms inline). Confirms every recorded assertion kill by re-running its killing scenario ALONE: twice against the mutant (must fail by assertion)
// and twice unmutated (must pass). Every run is appended to independent-confirmations.json; finished runs are skipped on resume.
//   node judge/mutants/confirm-kills.mjs [--budget-secs N] [--scratch <dir>] [--only i01,i02]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { refuseUnknownFlags } from "./script-args.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
refuseUnknownFlags(args, { value: ["--budget-secs", "--scratch", "--only"], usage: "usage: node judge/mutants/confirm-kills.mjs [--budget-secs N] [--scratch <dir>] [--only i01,i02] [--help]\nexit: 0 all planned runs recorded; 2 bad arguments; 3 paused at the time budget; 9 low memory" });
const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : null);
const budget = Number(opt("--budget-secs") ?? 0);
const scratch = path.resolve(opt("--scratch") ?? os.tmpdir());
const only = opt("--only")?.split(",");
const MIN_FREE_GB = Number(process.env.JUDGE_CONFIRM_MIN_FREE_GB ?? 2.5); // test-only override: the CLI selftest sets 0 so its spawn control does not depend on host memory
const outFile =path.join(here, "independent-confirmations.json");
const kills = JSON.parse(fs.readFileSync(path.join(here, "independent-report.json"), "utf8")).filter((r) => r.class === "assertion" && (!only || only.some((o) => r.id.startsWith(o))));
const done = () => (fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, "utf8")) : []);
const deadline = budget ? Date.now() + budget * 1000 : Infinity;

function once(mutantId, scenario) {
  const report = path.join(scratch, `confirm-${Date.now()}.json`);
  const a = [path.join(here, "run-independent.mjs"), "--scenario-id", scenario, "--confirm=off", "--report", report, "--log-dir", path.join(scratch, "confirm-logs")];
  a.push(...(mutantId ? ["--only", `${mutantId}-`] : ["--control"]));
  spawnSync(process.execPath, a, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const row = fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, "utf8"))[0] : null;
  fs.rmSync(report, { force: true });
  return row ? { class: row.class, check: row.check, error: row.error, secs: row.secs } : { class: "no-result" };
}

const plan = [];
for (const k of kills) {
  const id = k.id.split("-")[0];
  for (const run of [1, 2]) plan.push({ kind: "mutated", mutant: id, scenario: k.scenario, run });
  for (const run of [1, 2]) plan.push({ kind: "unmutated", mutant: null, scenario: k.scenario, run });
}
const seen = (p) => done().some((d) => d.kind === p.kind && d.mutant === p.mutant && d.scenario === p.scenario && d.run === p.run);
for (const p of plan) {
  if (seen(p)) continue;
  if (Date.now() > deadline) { console.log("PAUSED at the time budget; run the same command again"); process.exit(3); }
  if (os.freemem() / 2 ** 30 < MIN_FREE_GB) { console.log(`LOW MEMORY (${(os.freemem() / 2 ** 30).toFixed(2)} GB free), not running`); process.exit(9); }
  const res = once(p.mutant, p.scenario);
  const rows = done();
  rows.push({ ...p, ...res, freeGb: Math.round((os.freemem() / 2 ** 30) * 10) / 10 });
  fs.writeFileSync(outFile, `${JSON.stringify(rows, null, 1)}\n`);
  console.log(`${p.kind.padEnd(9)} ${String(p.mutant ?? "-").padEnd(4)} run${p.run} ${p.scenario} -> ${res.class}`);
}
console.log("all planned runs recorded");
