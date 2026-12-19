// Fixtures of the batch gate-retry scenarios (b1-fsgit-r29-*): the files a worker's branch carries so the daemon's single-file retry is eligible, and gate commands that print the harness's per-file failure line.
import fs from "node:fs";
import path from "node:path";
import { doneWorker, fixture, gitOk, scriptGate, setCfg } from "./fsgit.mjs";
import { batchSettleNote } from "./verdict-of-op.mjs";
import { batchValueOfNote } from "./settle-note.mjs";

/** A fixture folder inside the scenario's own daemon root, so it is removed with the daemon and never sits loose in the host temp (the root itself is the judge's shared temp convention). */
export function fixtureDir(c, prefix) {
  if (!c.daemon?.root) throw new Error("fixtureDir needs a started daemon: the folder lives in its root");
  return fs.mkdtempSync(path.join(c.daemon.root, prefix));
}

/** The per-file failure line the real test harness prints unindented, once per failing file (reference gate-runner.ts HARNESS_FAIL_WRAPPER_RE). */
export const wrapperLine = (name) => `FAIL  ${name}  (exit 1)`;

const batchPass = (n) => (n === undefined ? "" : ` This retry was for a BATCH of ${n} branch(es) — ALL ${n} land on the strength of this ONE retry, not just the retried file(s).`);
const batchLast = (n) => (n === undefined ? "" : ` This retry was the batch's last chance for ${n} branch(es) — NONE of them landed; all ${n} fall back to individual gating.`);
const WEAKER_TAIL = " The cause is not established by this signal alone — plausible explanations include a timeout kill, host contention, an order-dependent/cross-test-pollution bug, or a flake; read the retained gate output before attributing it to any one of them — treat this differently from an ordinary clean pass.";
const quoted = (names) => `'${names.join("', '")}'`;
/** The warning text for a retry that passed, written out whole (reference gate-runner.ts formatWeakerPassWarning, no timeout-kill line in the output); `count` is the batch's branch count, or undefined for no batch clause. */
export const weakerPass = (name, count) => `⚠ WEAKER PASS: the first gate attempt failed; passed only after retrying '${name}' in isolation once.${WEAKER_TAIL}${batchPass(count)}`;
/** The same for ONE retry of several files (the not-single wording, no timeout-kill lines). */
export const weakerPassMany = (names, count) => `⚠ WEAKER PASS: the first gate attempt failed; passed only after retrying ${names.length} files together in ONE isolated retry (${quoted(names)}).${WEAKER_TAIL}${batchPass(count)}`;
/** The same when attempt 1's tail shows the one retried file was killed on a timeout (the `- <name> (exit timeout` line, see `timeoutKillLines`). */
export const weakerPassTimeout = (name, count) => `⚠ WEAKER PASS: the first gate attempt killed '${name}' on a timeout, not an assertion failure — passed only after retrying it in isolation once. This is NOT evidence of an order-dependent/cross-test-pollution bug. The cause of the timeout is not established by this signal alone — read the retained gate output before attributing it.${batchPass(count)}`;
/** The warning text for a retry that failed too (formatRetryAlsoFailedWarning, one file). */
export const retryAlsoFailed = (name, count) => `⚠ RETRY ALSO FAILED: the first gate attempt failed, and retrying '${name}' in isolation once failed too. This means the failure reproduces in isolation — it is NOT an order-dependent/cross-test-pollution bug.${batchLast(count)}`;
/** The same for several files: the claim is scoped, it rules out pollution from the REST of the suite only. */
export const retryAlsoFailedMany = (names, count) => `⚠ RETRY ALSO FAILED: the first gate attempt failed, and retrying ${names.length} files together in ONE isolated retry (${quoted(names)}) failed too. This means the failure reproduces in isolation — it rules out pollution from the REST of the suite, but NOT pollution AMONG the ${names.length} retried files themselves — by default they ran concurrently in one pool, not isolated from each other (test-daemon.mjs's sequential isolation phase is opt-in, off unless LOOM_GATE_ISOLATED_REAL_SPAWN_PHASE=1).${batchLast(count)}`;
/** The same when attempt 1's tail shows the one retried file was killed on a timeout: the host-contention wording, never the pollution claim. */
export const retryAlsoFailedTimeout = (name, count) => `⚠ RETRY ALSO FAILED: both the first gate attempt and the retry killed '${name}' again on a timeout, not an assertion failure. This may be host contention under load rather than a reproducing bug — the cause is not established by this signal alone; read the retained gate output before attributing it.${batchLast(count)}`;
/** The two lines a timed-out file leaves in a gate's output: the harness's per-file failure line and its FAILURES entry (reference gate-runner.ts isTimeoutKillEntry anchors on the second). */
export const timeoutKillLines = (name) => `FAIL  ${name}  (exit timeout (SIGTERM after 900000ms))\n- ${name} (exit timeout (SIGTERM after 900000ms))`;
/** The warning text for a retry that passed before a resumed step failed (formatRetryRescuedButGateRejectedWarning, one file). */
export const rescuedThenRejected = (name, count) => `⚠ RESCUED, THEN REJECTED: the first gate attempt's own failure was rescued — retrying '${name}' in isolation passed — but the gate is REJECTED anyway: a step the original run's own '&&' chain never reached was resumed afterward and failed for real. This is a genuine rejection, never a masked pass. This retry was for a BATCH of ${count} branch(es) — NONE of them landed; all ${count} fall back to individual gating.`;

/**
 * A retry stand-in: `dir` is a temp folder this call makes. `retryFiles(name, {exit, advanceRepo})` returns the two files the retry needs on a worker's branch
 * (a script at the path the daemon runs, and the named test file). The script records its argv in `dir/retry-args`, optionally commits a file to `advanceRepo`
 * (a canonical checkout) and exits with `exit`. `args()` is what the retries were run with, one line each.
 */
export function retryStand(c) {
  const dir = fixtureDir(c, "ljr-");
  c._cleanup.push(dir);
  const d = dir.replaceAll("\\", "/");
  return {
    dir: d,
    args: () => (fs.existsSync(path.join(dir, "retry-args")) ? fs.readFileSync(path.join(dir, "retry-args"), "utf8").split("\n").filter(Boolean) : []),
    /** One line per retry: "1" when `probe` (a path) existed at that moment, else "0". */
    saw: () => (fs.existsSync(path.join(dir, "retry-saw")) ? fs.readFileSync(path.join(dir, "retry-saw"), "utf8").split("\n").filter(Boolean) : []),
    /** Lets a retry that was told to `hold` finish. */
    go: () => fs.writeFileSync(path.join(dir, "retry-go"), ""),
    /** `name` is one test file name or an array of them; `probe` is a path whose existence the script records in `dir/retry-saw`; `hold` keeps the script running (bounded) until `go()`. */
    retryFiles: (name, { exit = 0, advanceRepo, probe, hold } = {}) => ({
      ...Object.fromEntries([name].flat().map((n) => [`packages/daemon/test/${n}.mjs`, "// the named test file\n"])),
      "packages/daemon/scripts/test-daemon.mjs": `import fs from "node:fs";\nimport cp from "node:child_process";\nfs.appendFileSync(${JSON.stringify(`${d}/retry-args`)}, process.argv.slice(2).join(" ") + "\\n");\n${probe ? `fs.appendFileSync(${JSON.stringify(`${d}/retry-saw`)}, (fs.existsSync(${JSON.stringify(probe)}) ? "1" : "0") + "\\n");\n` : ""}${hold ? `const t = Date.now();\nwhile (!fs.existsSync(${JSON.stringify(`${d}/retry-go`)}) && Date.now() - t < 120000) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);\n` : ""}${advanceRepo ? `fs.writeFileSync(${JSON.stringify(`${advanceRepo.replaceAll("\\", "/")}/concurrent-main-advance.txt`)}, "someone else landed\\n");\nfor (const a of [["add", "-A"], ["commit", "-q", "-m", "chore(judge): concurrent main advance"]]) cp.execFileSync("git", ["-C", ${JSON.stringify(advanceRepo.replaceAll("\\", "/"))}, "-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a]);\n` : ""}process.exit(${exit});\n`,
    }),
  };
}

const SLOW_SCRIPT = `const fs=require("fs"),p=require("path");
const d=process.argv[2],ms=+process.argv[3],hold=process.argv[4]==="hold";
const n=(fs.existsSync(p.join(d,"n"))?+fs.readFileSync(p.join(d,"n"),"utf8"):0)+1;
fs.writeFileSync(p.join(d,"n"),String(n));
if(n>1)process.exit(0);
fs.writeFileSync(p.join(d,"started"),"");
const t=Date.now();
while(Date.now()-t<ms||(hold&&!fs.existsSync(p.join(d,"go"))&&Date.now()-t<120000))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
console.log(fs.readFileSync(p.join(d,"say.txt"),"utf8"));
process.exit(1);
`;

/**
 * A batch gate command whose FIRST run writes `dir/started`, then stays running for at least `ms` and (with `hold`) until `go()` is called, then prints `say` and fails;
 * every later run passes. `runs()` counts the runs begun. A first run longer than the daemon's 12 s inline wait (pending-ops.ts SYNC_ATTACH_BUDGET_MS) makes the merge_batch call answer pending.
 */
export function slowFailOnceGate(c, say, { ms = 0, hold = false } = {}) {
  const dir = fixtureDir(c, "ljw-");
  c._cleanup.push(dir);
  const d = dir.replaceAll("\\", "/");
  fs.writeFileSync(path.join(dir, "slow.cjs"), SLOW_SCRIPT);
  fs.writeFileSync(path.join(dir, "say.txt"), say);
  return {
    dir: d,
    command: `node "${d}/slow.cjs" "${d}" ${ms}${hold ? " hold" : ""}`,
    started: () => fs.existsSync(path.join(dir, "started")),
    go: () => fs.writeFileSync(path.join(dir, "go"), ""),
    runs: () => (fs.existsSync(path.join(dir, "n")) ? Number(fs.readFileSync(path.join(dir, "n"), "utf8")) : 0),
  };
}

const STEP_SCRIPT = `const fs=require("fs");
const d=process.argv[2],n=process.argv[3];
fs.appendFileSync(d+"/order",n+"\\n");
if(n==="2"){console.log(fs.readFileSync(d+"/say.txt","utf8"));process.exit(1);}
if(n==="3"&&fs.existsSync(d+"/step3-fails"))process.exit(1);
process.exit(0);
`;

/** A three-step gate command (`a && b && c`) whose second step fails with `failLine` printed (a file the step reads, so a several-line value needs no quoting), whose third fails only while `step3Fails` is on; `order()` lists the steps that ran, in order. */
export function threeStepGate(c, failLine) {
  const dir = fixtureDir(c, "lj3-");
  c._cleanup.push(dir);
  const d = dir.replaceAll("\\", "/");
  fs.writeFileSync(path.join(dir, "step.cjs"), STEP_SCRIPT);
  fs.writeFileSync(path.join(dir, "say.txt"), failLine);
  const step = (n) => `node "${d}/step.cjs" "${d}" ${n}`;
  return {
    dir: d,
    steps: [1, 2, 3].map(step),
    command: [1, 2, 3].map(step).join(" && "),
    order: () => (fs.existsSync(path.join(dir, "order")) ? fs.readFileSync(path.join(dir, "order"), "utf8").split("\n").filter(Boolean) : []),
    step3Fails: (on) => (on ? fs.writeFileSync(path.join(dir, "step3-fails"), "") : fs.rmSync(path.join(dir, "step3-fails"), { force: true })),
  };
}

export const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");
/** The settled op's gate status, whether the call answered inline or went pending. */
export const statusOf = async (f, v) => (v.pending ? v.status : (await f.mgr.orch.call("gate_status", { opId: v.opId })).data);
/** The history row of one op. */
export const rowOf = async (f, opId) => (await f.mgr.orch.call("gate_history", {})).data.items.find((r) => r.opId === opId);

/**
 * The batch answer's fields: the inline answer when the call had one, else ok and the landed count from the manager's settle note for that op and the retry fields from the settled op
 * (a call that outlasts the daemon's inline wait answers pending, and which one happens depends on host speed). `x.ids` are the worker session ids of the batch.
 */
export const answerOf = async (c, x, v) => {
  if (!v.pending) return v.verdict;
  const n = batchValueOfNote(await batchSettleNote(c, x.f.mgr, v.opId), v.opId, "batch-retry", x.ids);
  return { opId: v.opId, ok: n.ok, landedCount: n.landedCount, retriedFile: v.status.retriedFile ?? undefined, retryPassed: v.status.retryPassed ?? undefined, retryWarning: v.status.retryWarning };
};

/** The forfeit's answer: inline, the call's own verdict; pending, the settle note (ok, landed and the reason; the retry warning is carried by the inline answer only, so it is read from the settled op there). */
export const forfeitOf = async (c, x, v) => {
  if (!v.pending) return { inline: true, ok: v.verdict.ok, landed: v.verdict.landed, reason: v.verdict.reason, retryWarning: v.verdict.retryWarning };
  const n = batchValueOfNote(await batchSettleNote(c, x.f.mgr, v.opId), v.opId, "batch-forfeit", x.ids);
  return { inline: false, ok: n.ok, landed: n.landed, reason: n.reason };
};

/**
 * A project with the gate `mk(f)` returns (a `{command}` object) and two done workers: the first carries the retry stand-in for `name` (one name or an array; and `a.txt`), the second `b.txt`.
 * Null when this host cannot batch. `retry(f)` gives the stand-in's options.
 */
export async function batchOf(c, name, { mk, retry = () => ({}) }) {
  const f = await fixture(c, undefined, { gate: false });
  if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return null; }
  const rs = retryStand(c);
  const g = mk(f);
  await setCfg(c, f.p, { gateCommand: g.command, maxConcurrentWorkers: 50 });
  const a = await doneWorker(c, f.mgr, { ...rs.retryFiles(name, retry(f)), "a.txt": "a\n" }, "feat(judge): batch a");
  const b = await doneWorker(c, f.mgr, { "b.txt": "b\n" }, "feat(judge): batch b");
  return { f, rs, g, a, b, ids: [a.id, b.id] };
}

/** A script gate whose first run prints `say` (the failure line(s)) and fails, and whose later runs do `later`. */
export const failOnce = (c, say, later = {}) => () => { const g = scriptGate(c); g.plan([{ say, exit: 1 }, later]); return g; };
