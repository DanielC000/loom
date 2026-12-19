// fs-git B1 round 37 item 1: a boot-filed first-sight defer notice still undelivered when the daemon restarts is delivered to a manager that boot RESUMES (resumeFleetOnBoot, the restart-intent file) on that manager's first orchestration-MCP call made BY THE ENGINE (TS test mainline-watch-race-guards, the (defer-deliver) block L456-L460).
// Reference: onOrchestrationMcpFirstSeen (service.ts:27466-27473) calls deliverPendingBootAlerts (:27358) on a manager session's first /mcp-orch request (gateway/server.ts:1090, markMcpSeen newly true); resumeFleetOnBoot itself delivers nothing (judge/runs/fsgit-r36/resume-fleet-delivery.txt).
// Why it is not r35: there the manager was started fresh and the judge's own client made its first call; here the manager is resumed by the boot and the call is the fake engine's (a FAKE:MCP prompt), and the boot check's own delivery (:27245) is held back so only :27470 can have delivered.
// How the other delivery is held back: the git stand-in HOLDS the boot's `symbolic-ref refs/remotes/origin/HEAD` reads (release mode, four armed once-rules: Pass C's read, service.ts:32515, is started before the boot check's own, :27491) until the notice has arrived. The streak row is the anchor that the boot check had not finished: boot four's check increments it to 4 before its :27245 call, so it must still read 3 when the notice arrives.
// Anchors (never a sleep): the streak row, the marker row, the stand-in's record of a held read, the engine's own mcp-result, the notice's arrival on stdin-raw, and after the release the streak row at 4 plus a human line posted behind everything (exactly-once).
// Limit: the daemon bounds each such read at 10 s (mainlineGitMs, service.ts:27196); the resumed manager's first call must land inside it, else the check ends by itself, delivers at :27245 and the streak check fails (never a false green).
// PLANTED: the origin/HEAD file in the canonical repo's git directory (garbage, a failed read), the restart-intent file, the stand-in's hold.
import fs from "node:fs";
import path from "node:path";
import { shimOwn } from "../lib/runner.mjs";
import { gitShimAvailable } from "../lib/git-shim.mjs";
import { tempDir } from "../lib/daemon.mjs";
import { waitFor } from "../lib/client.mjs";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { rawArrivalIndex, rawInputOf } from "../lib/engine-events.mjs";
import { git } from "../lib/fsgit.mjs";
import { aKey, deferNoticeOf, metaOf } from "../lib/mainline.mjs";

const until = async (cond, what) => { try { await waitFor(cond, { what, timeoutMs: 60000 }); } catch { /* re-asserted by the checks */ } };

export default [
  shimOwn("boot-filed-first-sight-defer-notice-reaches-a-manager-resumed-at-boot-on-its-first-engine-mcp-call-and-only-once", "a defer notice still undelivered at a restart-intent boot reaches the resumed manager through its engine's first orchestration-MCP call while the boot check is held", [], async (c) => {
    if (!gitShimAvailable()) { c.skip("holding a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const repo = c.makeRepo();
    const branch = git(repo, "symbolic-ref", "--short", "HEAD");
    const head = path.join(repo, ".git", "refs", "remotes", "origin", "HEAD");
    fs.mkdirSync(path.dirname(head), { recursive: true });
    fs.writeFileSync(head, "garbage not a ref\n");
    const p = await c.project(undefined, { repoPath: repo });
    const streak = () => metaOf(c, `mainline-defer-streak:${p.id}:primary`);
    const marker = () => { const v = metaOf(c, aKey(p.id)); return v === null ? null : JSON.parse(v); };

    for (const n of [1, 2, 3]) {
      await c.daemon.restart();
      await until(() => (n < 3 ? streak() === String(n) : marker() !== null), `the deferred boot ${n}`);
    }
    const filed = marker();
    c.eq("over the PLANTED garbage origin/HEAD the third deferred boot with no manager files one boot-sourced marker, undelivered (the daemon's own row)", [streak(), filed?.evidence, filed?.source, filed?.nudgedAt], ["3", ["first-sight-resolve-deferred"], "boot", null]);

    const agent = await c.agent(p.id, "mgr-resumed");
    const sess = await c.session(agent.id, "manager");
    await c.idle(sess.id);
    const text = deferNoticeOf(branch);
    const arrivedOf = () => c.eventsOfBoot(c.bootOf(sess.id));
    c.eq("a manager started after the marker has not been told: no notice on its stdin and the marker is still undelivered", [rawArrivalIndex(arrivedOf(), text) >= 0, marker()?.nudgedAt], [false, null]);

    const shim = c.daemon.gitShim;
    const dir = tempDir("ljr-");
    c._cleanup.push(dir);
    const releaseFile = path.join(dir, "release");
    const before = shim.calls().length;
    const bootsBefore = c.bootCount(sess.id);
    const hold = { sub: "symbolic-ref", has: ["refs/remotes/origin/HEAD"], cwdHas: repo.replaceAll("\\", "/"), mode: "release", releaseFile, once: true, holdMs: 120000 };
    shim.arm(hold, hold, hold, hold);
    const intent = { reason: "deploy merged daemon code", managerSessionId: sess.id, requestedAt: new Date().toISOString(), resume: [{ sessionId: sess.id, role: "manager", parentSessionId: null }] };
    await downgradeAndBoot(c, () => fs.writeFileSync(path.join(c.daemon.loomHome, "restart-intent.json"), JSON.stringify(intent)));

    let held = false;
    let called = false;
    let atArrival = null;
    try {
      await waitFor(() => shim.calls().slice(before).some((r) => r.mode === "release" && r.sub === "symbolic-ref"), { what: "the stand-in holding an origin/HEAD read at boot four", timeoutMs: 60000 });
      held = true;
      await c.bootAfter(sess.id, bootsBefore, { timeoutMs: 60000 });
      await waitFor(async () => (await c.sessionRow(sess.id))?.processState === "live", { what: "the manager live again at boot", timeoutMs: 60000 });
      await c.idle(sess.id);
      c.status("(setup) the resumed engine is told to call worker_list", await c.api.post(`/api/sessions/${sess.id}/input`, { text: "FAKE:MCP loom-orchestration worker_list {}" }), 200);
      await waitFor(() => arrivedOf().some((e) => e.ev === "mcp-result" && e.tool === "worker_list"), { what: "the engine's worker_list call returning", timeoutMs: 60000 });
      called = true;
      await waitFor(() => rawArrivalIndex(arrivedOf(), text) >= 0, { what: "the notice on the resumed manager's stdin", timeoutMs: 60000 });
      const evs = arrivedOf();
      const call = evs.findIndex((e) => e.ev === "mcp-result" && e.tool === "worker_list");
      atArrival = [streak(), typeof marker()?.nudgedAt, call >= 0 && rawArrivalIndex(evs, text) > call];
      console.log(`info (not a check): the engine's worker_list call returned ${evs[call].t - c.daemon.startedAt} ms after boot four's daemon started; the held read fails at the daemon's 10000 ms bound, started after that`);
    } catch { /* re-asserted by the checks */ } finally { fs.writeFileSync(releaseFile, ""); }
    c.eq("a read was held; the notice reached stdin AFTER the engine's worker_list result, boot four's check unfinished (streak 3), marker claimed", [held, called, atArrival], [true, true, ["3", "string", true]]);

    await until(() => streak() === "4", "the released boot check finishing its pass");
    shim.disarm();
    const line = "judge-marker-line-after-the-notice";
    c.status("(setup) a human line is queued behind everything the release delivered", await c.api.post(`/api/sessions/${sess.id}/input`, { text: line }), 200);
    await until(() => rawArrivalIndex(arrivedOf(), line) >= 0, "the marker line on the resumed manager's stdin");
    const arrived = arrivedOf();
    c.eq("after the boot check finished the full notice text appeared in the manager's stdin exactly once, read after a later marker line had arrived", [streak(), rawArrivalIndex(arrived, line) >= rawArrivalIndex(arrived, text), rawInputOf(arrived).split(text).length - 1], ["4", true, 1]);
    c.eq("read after that marker line, the manager's stdin holds neither the bypass framing nor the git log instruction (TS L466)", [/bypass of the merge gate/.test(rawInputOf(arrived)), /git log --oneline/.test(rawInputOf(arrived))], [false, false]);
    c.status("the manager is stopped", await c.api.post(`/api/sessions/${sess.id}/stop`, { mode: "hard" }), 200);
  }),
];
