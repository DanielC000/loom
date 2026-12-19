// Rule-3 confirmation: a first-pass kill counts only if its killing scenario, run ALONE (exact id), fails by an assertion on the SAME check
// label 2 of 2 times against the mutant AND passes 2 of 2 times unmutated. One implementation, shared by run-mutants, run-independent,
// confirm-kills and independent-summary.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classify } from "./classify.mjs";

const judgeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const label = (check) => (check ?? "").split(" -- ")[0].trim();

// Decides one kill from its first-pass row and the recorded alone-runs ({ class, check }), mutated then unmutated.
//   confirmed       mutated red 2/2 on the same label, unmutated green 2/2
//   unmutated-red   an unmutated run did not pass: the scenario is flaky or broken, so nothing it reports is a kill
//   order-dependent mutated runs both passed alone (the first-pass red may need run order), unmutated green: never silently survived
//   unconfirmed     anything else (a flaky kill, a different label, a non-assertion red, missing runs)
export function decide(first, mutated, clean) {
  const red = (r) => r.class === "assertion" && label(r.check) === label(first.check);
  const cleanGreen = clean.length >= 2 && clean.slice(0, 2).every((r) => r.class === "survived");
  if (clean.length >= 2 && !cleanGreen) return "unmutated-red";
  const m = mutated.slice(0, 2);
  if (m.length >= 2 && m.every(red) && cleanGreen) return "confirmed";
  if (m.length >= 2 && m.every((r) => r.class === "survived") && cleanGreen) return "order-dependent";
  return "unconfirmed";
}

// A recorded run's host; a run without a `host` field was recorded on win32 (the only host before linux-wsl runs carried one).
export const hostOf = (r) => r.host ?? "win32";

// decide() over a committed run list: the unmutated controls must come from the SAME host as the mutated runs, so a win32 green never validates a linux-wsl red.
export function decideFromRuns(row, runs) {
  const id = row.id.split("-")[0];
  const mutated = runs.filter((r) => r.kind === "mutated" && r.mutant === id && r.scenario === row.scenario);
  const host = mutated.length ? hostOf(mutated[0]) : null;
  const clean = runs.filter((r) => r.kind === "unmutated" && r.scenario === row.scenario && hostOf(r) === host);
  return decide(row, mutated.filter((r) => hostOf(r) === host), clean);
}

// One scenario alone against one daemon copy. The daemon cmd must name a .judge-mutant- copy (run.mjs --mutant-run).
export function runScenarioAlone({ daemonDir, scenario, env = {}, retries = 1 }) {
  const go = () => spawnSync(process.execPath, [path.join(judgeRoot, "run.mjs"), "--mutant-run", "--jobs", "1", "--scenario-id", scenario, "--bail"], {
    env: { ...process.env, ...env, JUDGE_DAEMON_CMD: JSON.stringify([process.execPath, path.join(daemonDir, "index.js")]) }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  let r = go();
  for (let i = 0; i < retries && (r.status === null || r.status === 2); i++) r = go(); // a run the OS reaped, or a harness error, is retried once
  if (r.status === 0) return { class: "survived", check: null, error: null };
  const c = r.status === 1 ? classify(r.stdout ?? "") : null;
  return c ? { class: c.class, check: c.check, error: c.error } : { class: "other", check: null, error: `exit ${r.status} ${r.signal ?? ""}`.trim() };
}

// Runs the confirmation serially (never in parallel: a load-sensitive red is what this rule filters). `runMutated(scenario)` and `runClean(scenario)`
// each take (scenario, run 1|2) and return { class, check, error }; the caller memoises runClean per scenario and run. All four runs always happen, so an unmutated red is never
// hidden behind an unconfirmed mutated one.
export function confirmKill({ first, runMutated, runClean }) {
  const runs = [];
  const mutated = [];
  for (const run of [1, 2]) { const r = runMutated(first.scenario, run); mutated.push(r); runs.push({ kind: "mutated", run, ...r }); }
  const clean = [];
  for (const run of [1, 2]) { const r = runClean(first.scenario, run); clean.push(r); runs.push({ kind: "unmutated", run, ...r }); }
  return { status: decide(first, mutated, clean), runs };
}

// --confirm=on|off (default on). Anything else is an error, so a typo can never silently turn the rule off.
export function confirmMode(args) {
  const a = args.find((x) => x === "--confirm" || x.startsWith("--confirm="));
  if (!a) return { on: true };
  const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[args.indexOf(a) + 1];
  if (v === "on") return { on: true };
  if (v === "off") return { on: false };
  return { error: `--confirm needs on or off, got ${JSON.stringify(v ?? null)}` };
}

export const CONFIRMATION_OFF_BANNER = "!!! CONFIRMATION OFF: these are FIRST-PASS kills, NOT rule-3 confirmed; do not report this as a kill tally !!!";

export function tallyText(statuses) {
  const n = (s) => statuses.filter((x) => x === s).length;
  return `${n("confirmed")} confirmed, ${n("unconfirmed")} unconfirmed, ${n("order-dependent")} order-dependent, ${n("unmutated-red")} unmutated-red`;
}

export function judgeCommit(repoRoot) {
  const git = (...a) => execFileSync("git", a, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  // dirty = uncommitted judge/ changes; packagesDirty = uncommitted packages/ changes; distBuiltAt = mtime of the daemon dist the run used (dist is untracked)
  const distIndex = path.join(repoRoot, "packages", "daemon", "dist", "index.js");
  const distBuiltAt = fs.existsSync(distIndex) ? fs.statSync(distIndex).mtime.toISOString() : null;
  try { return { sha: git("rev-parse", "HEAD"), dirty: git("status", "--porcelain", "--", "judge").length > 0, packagesDirty: git("status", "--porcelain", "--", "packages").length > 0, distBuiltAt }; } catch { return { sha: null, dirty: null, packagesDirty: null, distBuiltAt }; } // not a git checkout (a scratch copy): recorded as null, never invented
}
