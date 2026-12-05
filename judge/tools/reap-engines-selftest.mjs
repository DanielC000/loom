#!/usr/bin/env node
// Negative controls for the runner's engine teardown: an engine still alive at the bound is stuck (it fails) and is then killed, an engine
// that exits within the bound is only counted, a pid whose readable command line is not this run's fake engine is left alone, and an
// unreadable or empty command line, or a kill that does not take, never lets an engine pass.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFakeClaude } from "../fixtures/install-fake-claude.mjs";
import { RECYCLED_MARGIN_MS, bootTimes, classifyCommandLineRead, createdAfterBoot, describePid, engineGone, namesOurEngine, pidReused, readCommandLine, readCommandLineDetailed, readCommandLineOnce, reapAfterStop, reapEngines, reuseVerdicts } from "../lib/teardown.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "reap-"));
const shim = writeFakeClaude(path.join(root, "bin"));
const OURS = [shim.entry];
const BOUND = { boundMs: 1500, killMs: 1500 };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const kids = [];
const mk = (lifeMs, ...marks) => { const k = spawn(process.execPath, ["-e", `setTimeout(() => {}, ${lifeMs})`, ...marks], { stdio: "ignore", windowsHide: true }); kids.push(k); return k.pid; };
const orphans = [];
/**
 * A live engine of the real shape, stdin held open. POSIX: the installed shebang shim itself. Windows: the installed claude.cmd run under cmd.exe,
 * so the engine is the node child with the real `bin\\node_modules\fake-claude\bin\fake-claude.mjs` command line; `wrapper` is the cmd.exe above it.
 */
const daemonHome = (pidFileContent) => {
  const dir = fs.mkdtempSync(path.join(root, "d-"));
  if (pidFileContent !== undefined) fs.writeFileSync(path.join(dir, "daemon.pid"), pidFileContent);
  return { dir, env: { ...process.env, JUDGE_FAKE_CLAUDE_LOG: path.join(dir, "fake-claude.log") } };
};
const followingThisProcess = daemonHome(String(process.pid)).env;
const claimed = new Map();
/** The pid of the engine a spawn started, from the next unclaimed boot record the fake engine writes itself (claimed by position, since a pid can be recycled between engines sharing one log; no process-table query, which load stretches past the fake's follow grace); null if the wrapper exits first or the bound passes. */
const bootedEngine = async (logFile, wrapper, boundMs = 90000) => {
  for (const t0 = Date.now(); Date.now() - t0 < boundMs && wrapper.exitCode === null; await new Promise((r) => setTimeout(r, 50))) {
    let text = "";
    try { text = fs.readFileSync(logFile, "utf8"); } catch { /* not written yet */ }
    const records = text.split(String.fromCharCode(10)).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
    const next = records.findIndex((e, i) => e.ev === "boot" && i >= (claimed.get(logFile) ?? 0));
    if (next >= 0) { claimed.set(logFile, next + 1); return records[next].pid; }
  }
  return null;
};
const realEngine = async (env = followingThisProcess) => {
  if (process.platform !== "win32") {
    const k = spawn(shim.bin, [], { stdio: ["pipe", "ignore", "ignore"], env });
    kids.push(k);
    return { engine: k.pid, wrapper: null };
  }
  const k = spawn("cmd.exe", ["/c", shim.bin], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true, env });
  kids.push(k);
  const engine = await bootedEngine(env.JUDGE_FAKE_CLAUDE_LOG, k);
  assert.ok(engine, "the cmd shim started a node engine");
  orphans.push(engine);
  return { engine, wrapper: k.pid };
};
const reap = async (pids, opts = {}) => { const { late, stuck, detail } = await reapEngines(pids, root, { ...BOUND, ...opts }); return Object.assign({ late, stuck }, { detail }); };
const verdict = (o) => ({ late: o.late, stuck: o.stuck });

try {
  const exited = spawn(process.execPath, ["-e", "0", ...OURS], { stdio: "ignore", windowsHide: true });
  await new Promise((r) => exited.on("exit", r));
  assert.deepEqual(verdict(await reap([exited.pid])), { late: [], stuck: [] }, "a pid that was already dead before the reap is neither late nor stuck");

  const { engine: ours } = await realEngine();
  const bootT = Date.now();
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(await pidReused(ours, root), false, "a live engine of the real shape (its command line carries only the shim path) is this run's, on every OS");
  assert.equal(await engineGone(ours, root), false, "and it is not gone");
  let out = await reap([ours], { bootAt: new Map([[ours, bootT]]) });
  assert.deepEqual(verdict(out), { late: [], stuck: [ours] }, "an engine of this run alive at the bound fails, it does not pass as reaped");
  assert.equal(out.detail.length, 1, "a stuck engine carries one diagnostic line");
  assert.ok(out.detail[0].includes(`pid ${ours} `) && /image=\S+/.test(out.detail[0]) && /ppid=\d+/.test(out.detail[0]) && /created=\d{4}-/.test(out.detail[0]) && out.detail[0].includes(`engineBoot=${new Date(bootT).toISOString()}`) && out.detail[0].includes(`${path.sep}bin${path.sep}`), `the diagnostic names image, parent, creation, boot and command line: ${out.detail[0]}`);
  assert.equal(alive(ours), false, "and it is killed as cleanup");

  const early = mk(600, ...OURS);
  out = await reap([early], { boundMs: 5000 });
  assert.deepEqual(verdict(out), { late: [early], stuck: [] }, "an engine that exits on its own within the bound is counted late and does not fail");

  const unrelated = mk(600000, "something-else"); // read again at the very end of a ~65 s run: it must outlive the whole selftest (the finally kills it)
  const otherRoot = mk(60000, path.join("another-root", "bin", "fake-claude.mjs"));
  const rootOnly = mk(60000, root);
  out = await reap([unrelated, otherRoot, rootOnly]);
  assert.deepEqual(verdict(out), { late: [], stuck: [] }, "a pid whose readable command line is not this run's fake engine is a reused pid: neither late nor stuck");
  assert.deepEqual([unrelated, otherRoot, rootOnly].map(alive), [true, true, true], "and it is not killed");

  const t0 = Date.now();
  await reap([unrelated], { boundMs: 8000 });
  assert.ok(Date.now() - t0 < 6000, "a live pid that is provably not ours is dropped at once, not waited on for the whole bound");

  const unreadable = mk(60000, ...OURS);
  out = await reap([unreadable], { command: async () => null });
  assert.deepEqual(out.stuck, [unreadable], "an unreadable command line counts as ours and stuck");
  const inspected = await reap([mk(60000, ...OURS)], { command: async () => null, inspect: async () => ({ name: null, ppid: null, created: null, cmd: null, why: "timed out" }) });
  assert.ok(/image=unreadable.*created=unreadable \(timed out\).*cmd=unreadable \(timed out\)/.test(inspected.detail[0]), `an unreadable field says why: ${inspected.detail[0]}`);

  const recycled = mk(60000, ...OURS);
  out = await reap([recycled], { command: async () => null, bootAt: new Map([[recycled, Date.now() - 10000]]) });
  assert.deepEqual(verdict(out), { late: [], stuck: [] }, "a live pid created well after the engine's boot event (command line unreadable) is a recycled pid, neither late nor stuck");
  assert.equal(alive(recycled), true, "and it is not killed");

  const withinMargin = mk(60000, ...OURS);
  out = await reap([withinMargin], { command: async () => null, bootAt: new Map([[withinMargin, Date.now() - 1000]]) });
  assert.deepEqual(out.stuck, [withinMargin], "a live engine created inside the margin after its boot time is still ours and stuck");

  const unreadableCreated = mk(60000, ...OURS);
  out = await reap([unreadableCreated], { command: async () => null, inspect: async () => ({ name: null, ppid: null, created: null, cmd: null, why: "timed out" }), bootAt: new Map([[unreadableCreated, Date.now() - 10000]]) });
  assert.deepEqual(out.stuck, [unreadableCreated], "when both the command line and the creation time time out, the pid is ours and stuck");

  const noBoot = mk(60000, ...OURS);
  out = await reap([noBoot], { command: async () => null });
  assert.deepEqual(out.stuck, [noBoot], "with no boot time on record the creation time proves nothing: ours and stuck");
  assert.deepEqual([[100, 50], [2051, 50], [NaN, 50], [100, NaN], [null, 50], [100, undefined]].map(([c, b]) => createdAfterBoot(c, b)), [false, true, false, false, false, false], "createdAfterBoot is strictly later than boot plus the margin and false on any unknown time");

  const readableOurs = mk(60000, ...OURS);
  out = await reap([readableOurs], { bootAt: new Map([[readableOurs, Date.now() - 10000]]) });
  assert.deepEqual(verdict(out), { late: [], stuck: [readableOurs] }, "a readable command line naming this run's engine stays ours even when its boot time is older than its creation");
  assert.equal(alive(readableOurs), false, "and it is killed as cleanup");

  const logFile = path.join(root, "boots.log");
  const reread = () => { try { return fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const staleBoot = mk(60000, ...OURS);
  fs.writeFileSync(logFile, `${JSON.stringify({ t: Date.now() - 10000, pid: staleBoot, ev: "boot" })}\n`);
  const deleteRoot = async () => fs.rmSync(logFile, { force: true });
  const freshBoot = mk(60000, ...OURS);
  fs.appendFileSync(logFile, `${JSON.stringify({ t: Date.now(), pid: freshBoot, ev: "boot" })}\n`);
  out = await reapAfterStop(reread, 0, deleteRoot, root, { ...BOUND, command: async () => null });
  assert.deepEqual(verdict(out), { late: [], stuck: [freshBoot] }, "pids and boot times read before the stop deleted the log: the recycled pid is dropped and the engine with a fresh boot is stuck");
  assert.equal(alive(staleBoot), true, "and the recycled pid is not killed");
  const judged = new Map(reuseVerdicts().map((v) => [v.pid, v]));
  assert.deepEqual([judged.get(staleBoot)?.via, judged.get(staleBoot)?.reused, judged.get(freshBoot)?.reused], ["created", true, false], "both pids were actually judged (a stop that ran before the read would judge neither)");

  const rebooted = mk(60000, ...OURS);
  fs.writeFileSync(logFile, `${JSON.stringify({ t: Date.now() - 10000, pid: rebooted, ev: "boot" })}\n`);
  const bootsDuringStop = async () => fs.appendFileSync(logFile, `${JSON.stringify({ t: Date.now(), pid: rebooted, ev: "boot" })}\n`);
  out = await reapAfterStop(reread, 0, bootsDuringStop, root, { ...BOUND, command: async () => null });
  assert.deepEqual(out.stuck, [rebooted], "a pid reused by an engine that booted during the stop is judged against that later boot: ours and stuck");
  fs.writeFileSync(logFile, `${JSON.stringify({ t: Date.now() - 10000, pid: staleBoot, ev: "boot" })}\n`);
  await deleteRoot();
  out = await reapEngines([staleBoot], root, { ...BOUND, command: async () => null, bootAt: bootTimes(reread()) });
  assert.deepEqual(out.stuck, [staleBoot], "(control) the old ordering, boot times read after the stop deleted the log, cannot tell it is recycled and fails it as stuck");

  const quoted = path.join(root, "bin", "node_modules", "fake-claude", "bin", "fake-claude.mjs");
  assert.equal(namesOurEngine(`"${process.execPath}" "${quoted}"`, root), true, "(control) a node image with this run's entry path is ours");
  assert.equal(namesOurEngine(`/usr/bin/python3 ${quoted}`, root), false, "an entry path run by a non-node image is not our engine");
  assert.equal(namesOurEngine(`C:\\Windows\\System32\\cmd.exe /c ${quoted}`, root), false, "an entry path run by cmd.exe is not our engine");
  assert.equal(namesOurEngine(`"C:\\Program Files\\PowerShell\\7\\pwsh.exe" ${quoted}`, root), false, "an entry path run by pwsh is not our engine");
  assert.equal(namesOurEngine(`/bin/bash ${quoted}`, root), false, "an entry path run by bash is not our engine");
  assert.equal(namesOurEngine(`C:\\Program Files\\nodejs\\node.exe ${quoted}`, root), true, "an unquoted image path with spaces cannot be parsed and reads ours");
  assert.equal(namesOurEngine(`C:\\tools\\unknown.exe ${quoted}`, root), true, "an unrecognised image reads ours");
  assert.equal(namesOurEngine(`node ${path.join(root, "bin", "claude.cmd")}`, root), false, "(control) no entry path and no shim: not ours");
  assert.equal(namesOurEngine(`node ${path.join(root, "bin", "claude")}`, root), process.platform !== "win32", "the POSIX shim path names our engine on POSIX only");

  const home = os.homedir();
  const userName = path.basename(home);
  const pad = 200 - 1 - (home.length - userName.length + 3);
  const described = describePid(1, { name: "n", ppid: 1, created: 1, cmd: `${"x".repeat(pad)} ${home}${path.sep}file`, why: null }, 1);
  assert.ok(`${"x".repeat(pad)} ${home}`.slice(0, 200).toLowerCase().endsWith(userName.slice(0, 3).toLowerCase()), "(control) the 200-character cut falls inside the user name");
  assert.ok(!described.toLowerCase().includes(userName.slice(0, 3).toLowerCase()), `a home path straddling the 200-character cut is scrubbed before the cut, never half-printed: ${described.slice(-40)}`);

  const emptyRead = mk(60000, ...OURS);
  out = await reap([emptyRead], { command: async () => "" });
  assert.deepEqual(out.stuck, [emptyRead], "an empty command line is not evidence of a reused pid either");

  const unkillable = mk(60000, ...OURS);
  out = await reap([unkillable], { kill: () => {} });
  assert.deepEqual(out.stuck, [unkillable], "an engine the kill does not take is stuck");
  assert.equal(alive(unkillable), true, "(control) the no-op kill left it running");

  const EXIT_BOUND_MS = 8000;
  const exitsWithin = async (pid, ms) => { const t0 = Date.now(); while (alive(pid) && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 100)); return !alive(pid); };
  const noFile = await realEngine(daemonHome().env);
  const noFileUp = alive(noFile.engine);
  const garbage = await realEngine(daemonHome("not-a-pid").env);
  const garbageUp = alive(garbage.engine);
  assert.deepEqual([noFileUp, garbageUp], [true, true], "(control) each engine with no followable daemon is running when its own boot record is first seen, so the exit below is a real exit");
  assert.equal(await exitsWithin(noFile.engine, EXIT_BOUND_MS), true, "a real-shim engine started with no daemon.pid exits within the bound");
  assert.equal(await exitsWithin(garbage.engine, EXIT_BOUND_MS), true, "a real-shim engine whose daemon.pid is unparsable exits within the bound");

  const followed = mk(60000);
  const live = daemonHome(String(followed));
  const liveEngine = await realEngine(live.env);
  await new Promise((r) => setTimeout(r, 5000));
  assert.equal(alive(liveEngine.engine), true, "an engine whose daemon.pid names a live daemon outlives the start grace");
  process.kill(followed);
  assert.equal(await exitsWithin(liveEngine.engine, EXIT_BOUND_MS), true, "and exits once that daemon is gone");

  const removable = daemonHome(String(process.pid));
  const removableEngine = await realEngine(removable.env);
  await new Promise((r) => setTimeout(r, 4000));
  assert.equal(alive(removableEngine.engine), true, "(control) an engine following this live process is still running past the grace");
  fs.rmSync(path.join(removable.dir, "daemon.pid"));
  assert.equal(await exitsWithin(removableEngine.engine, EXIT_BOUND_MS), true, "an engine exits when its daemon.pid is removed, even though the pid it followed is alive (a reused daemon pid)");

  const successor = mk(60000);
  const swapped = daemonHome(String(process.pid));
  const swappedEngine = await realEngine(swapped.env);
  await new Promise((r) => setTimeout(r, 1000));
  fs.writeFileSync(path.join(swapped.dir, "daemon.pid"), String(successor));
  assert.equal(await exitsWithin(swappedEngine.engine, EXIT_BOUND_MS), true, "an engine exits when daemon.pid is rewritten with a different LIVE pid");

  const crashed = daemonHome(String(process.pid));
  const crashedEngine = await realEngine(crashed.env);
  await new Promise((r) => setTimeout(r, 1000));
  fs.rmSync(path.join(crashed.dir, "daemon.pid"));
  await new Promise((r) => setTimeout(r, 1500));
  fs.writeFileSync(path.join(crashed.dir, "daemon.pid"), String(successor));
  assert.equal(await exitsWithin(crashedEngine.engine, EXIT_BOUND_MS), true, "a young engine does not latch onto the restarted daemon whose pid file appears 1.5 s after its own daemon's was removed");

  const late = daemonHome();
  const lateEngine = await realEngine(late.env);
  fs.writeFileSync(path.join(late.dir, "daemon.pid"), String(process.pid));
  await new Promise((r) => setTimeout(r, 5000));
  assert.equal(alive(lateEngine.engine), true, "an engine that started with no daemon.pid adopts one that appears inside the grace and outlives it");

  const { engine, wrapper } = await realEngine();
  const launcher = wrapper ?? mk(60000, path.join(root, "bin", "claude.cmd"), "--settings");
  assert.equal(await pidReused(launcher, root), true, "the run's own launcher (the cmd.exe /c claude.cmd wrapper, or any process naming only the shim directory) is not the engine: a pid that now runs it is another session's");
  assert.equal(await engineGone(launcher, root), true, "and so the engine behind it counts as gone");
  assert.equal(await pidReused(unrelated, root), true, "a live pid running something else is a reused pid");
  assert.equal(await pidReused(engine, root), false, "(control) a live pid running this run's fake engine is not");
  assert.equal(await pidReused(engine, root, { command: async () => null }), false, "an unreadable command line is not evidence of reuse");
  assert.equal(await engineGone(unrelated, root), true, "an engine whose pid now runs something else is gone");
  assert.equal(await engineGone(engine, root), false, "a live engine is not gone");
  assert.equal(await engineGone(exited.pid, root), true, "a dead pid is gone");
  assert.equal(await engineGone(undefined, root), true, "no pid is gone");

  assert.equal(await readCommandLine(ours), null, "a pid that has exited has no command line");
  const liveRead = await readCommandLineDetailed(unrelated);
  assert.ok(liveRead.cmd?.toLowerCase().includes("something-else"), `a running pid's command line carries its arguments (read: ${liveRead.cmd ?? "none"}, ${liveRead.why})`);

  const quiet = () => {};
  const timedOut = { cmd: null, why: "timed out" };
  assert.equal((await readCommandLineOnce(unrelated, 1)).why, "timed out", "a read that outruns its bound reports a timeout, not an empty command line (1 ms cannot start the tool)");
  let calls = 0;
  assert.equal((await readCommandLineDetailed(1, { log: quiet, once: async () => (++calls < 3 ? timedOut : { cmd: "x --arg", why: null }) })).cmd, "x --arg", "a read that times out twice and then succeeds returns its command line");
  calls = 0;
  const hopeless = await readCommandLineDetailed(1, { log: quiet, once: async () => (calls++, timedOut) });
  assert.deepEqual([hopeless.cmd, hopeless.why, calls], [null, "timed out", 3], "a read that always times out is retried a bounded number of times and says why it failed");
  calls = 0;
  assert.deepEqual(await readCommandLineDetailed(1, { log: quiet, once: async () => (calls++, { cmd: null, why: "gone or empty" }) }), { cmd: null, why: "gone or empty" }, "a pid the OS reports as gone is not retried");
  assert.equal(calls, 1, "(one read)");
  const nonZero = Object.assign(new Error("exit 1"), { code: 1 });
  assert.deepEqual(classifyCommandLineRead(nonZero, "", "win32"), { cmd: null, why: "query failed" }, "win32: a PowerShell run that exits non-zero is a failed query, not a gone pid");
  assert.deepEqual(classifyCommandLineRead(null, "  ", "win32"), { cmd: null, why: "gone or empty" }, "(control) win32: exit 0 with empty output is the OS's no-command-line answer");
  assert.deepEqual(classifyCommandLineRead(nonZero, "", "linux"), { cmd: null, why: "gone or empty" }, "linux: ps exiting non-zero with no output means the pid is gone");
  calls = 0;
  const win32Failed = classifyCommandLineRead(nonZero, "", "win32");
  assert.equal((await readCommandLineDetailed(1, { log: quiet, once: async () => (++calls < 2 ? win32Failed : { cmd: "x --arg", why: null }) })).cmd, "x --arg", "a win32 non-zero exit is retried until it reads");
  const logged = [];
  await readCommandLineDetailed(7, { log: (m) => logged.push(m), once: async () => timedOut });
  assert.equal(logged.length, 3, "every failed attempt is logged with its reason");
  assert.ok(logged[0].includes("pid 7") && logged[0].includes("timed out"), logged[0]);

  const unverified = mk(60000, ...OURS);
  out = await reap([unverified], { command: async () => null, inspect: async () => ({ name: null, ppid: null, created: null, cmd: null, why: "timed out" }) });
  assert.deepEqual(out.stuck, [unverified], "an engine whose command line cannot be read still fails the scenario");
  assert.equal(alive(unverified), true, "but is not killed when neither the command line nor the creation time could be read: it may be a stranger's pid");
  assert.ok(out.detail[0].includes("NOT KILLED"), out.detail[0]);
  const BOOT = Date.now() - 10000;
  const proof = async (info, boot = BOOT, platform = "win32") => {
    const pid = mk(60000, ...OURS);
    const o = await reap([pid], { platform, command: async () => null, inspect: async () => ({ name: "node", ppid: 1, created: null, cmd: null, why: null, ...info }), bootAt: boot === null ? new Map() : new Map([[pid, boot]]) });
    return { stuck: o.stuck.includes(pid), killed: !alive(pid), detail: o.detail[0] };
  };
  const named = await proof({ cmd: `node ${shim.entry}` }, null);
  assert.deepEqual([named.stuck, named.killed], [true, true], "an unread command line whose inspected command line names this run's engine is stuck and killed");
  const foreign = await proof({ cmd: "node something-else", created: BOOT - 1 });
  assert.deepEqual([foreign.stuck, foreign.killed], [true, false], "an inspected command line that is not this run's engine is not killed even when its creation time precedes the boot");
  const before = await proof({ created: BOOT - 1 });
  assert.deepEqual([before.stuck, before.killed], [true, true], "an unread pid created before its engine's logged boot is stuck and killed");
  const equal = await proof({ created: BOOT });
  assert.deepEqual([equal.stuck, equal.killed], [true, true], "an unread pid created at exactly the logged boot time is killed (strict at-or-before, no margin)");
  for (const after of [1, RECYCLED_MARGIN_MS - 1, RECYCLED_MARGIN_MS, RECYCLED_MARGIN_MS + 1]) {
    const late = await proof({ created: BOOT + after });
    assert.deepEqual([late.stuck, late.killed], [after <= RECYCLED_MARGIN_MS, false], `an unread pid created ${after} ms after the boot is never killed (stuck inside the margin, dropped as recycled beyond it)`);
  }
  const posixBefore = await proof({ created: BOOT - 1 }, BOOT, "linux");
  assert.deepEqual([posixBefore.stuck, posixBefore.killed], [true, false], "on POSIX an unread pid created before the logged boot is NOT killed (its start time reads early, so time proves nothing)");
  assert.ok(posixBefore.detail.includes("NOT KILLED"), posixBefore.detail);
  const posixNamed = await proof({ cmd: `node ${shim.entry}` }, null, "linux");
  assert.deepEqual([posixNamed.stuck, posixNamed.killed], [true, true], "on POSIX an inspected command line naming this run's engine is still killed");
  const unknownCreated = await proof({ created: null });
  assert.deepEqual([unknownCreated.stuck, unknownCreated.killed], [true, false], "an unread pid with an unknown creation time is not killed");
  const unknownBoot = await proof({ created: BOOT - 1 }, null);
  assert.deepEqual([unknownBoot.stuck, unknownBoot.killed], [true, false], "an unread pid with no logged boot is not killed");
  assert.ok(named.detail.length > 0 && !named.detail.includes("NOT KILLED") && before.detail.length > 0 && !before.detail.includes("NOT KILLED") && unknownCreated.detail.includes("NOT KILLED"), "the detail line says NOT KILLED exactly when no proof held");
  console.log("reap-engines-selftest OK");
} finally {
  for (const k of kids) { try { k.kill("SIGKILL"); } catch { /* gone */ } }
  for (const pid of orphans) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}
