// fs-git B1 round 36 item 1: a boot-filed first-sight defer notice reaches a manager that is LIVE at the moment the third deferred boot files it (TS test mainline-watch-race-guards, the (defer-deliver) block L448-L460: the TS test boots with a live manager).
// Reference: the first-sight defer branch of checkMainlineMove calls deliverPendingBootAlerts right after firstSightSeedAllowed filed the marker (service.ts:27245, c013e8a5 round 2), which enqueues the notice to every live manager and claims the marker (nudgedAt). Round 35 could not reach it: no manager was live at boot there.
// How it is made live: boot three is the restart-intent boot a daemon_restart leaves behind (as b1-pty-r2-restart), which resumes the manager; the git stand-in HOLDS the boot check's own `symbolic-ref refs/remotes/origin/HEAD` read (release mode: it records the held call, then waits for a release file) until the manager reads live through the API, then the file is written.
// Against the first-MCP-call fallback (service.ts:27470): the resumed fake engine calls MCP only on a FAKE:MCP prompt and none is sent, so nothing in this scenario makes that fallback run; no check asserts it (the fake logs no event for a call it never makes). That the notice comes from :27245 alone rests on the kill of m7225 (delete :27245).
// Anchors (never a sleep): the streak rows for boots one and two, the stand-in's own record of a held origin/HEAD read (the boot's Pass C read precedes the boot check's, so one held record does not name the boot check's), the manager's live process state and new engine boot, then the marker row (claimed) and the notice's arrival on the engine's stdin. The held reads are released by the file only (the records say by "file").
// Exactly-once: a second copy would be queued behind the first (one turn per message), so the count is read only after a human marker line, posted after the first copy arrived, has itself reached the engine's stdin: anything queued before the marker has arrived before it.
// PLANTED: the origin/HEAD file in the canonical repo's git directory (garbage, a failed read), the restart-intent file, the stand-in's hold.
import fs from "node:fs";
import path from "node:path";
import { shimOwn } from "../lib/runner.mjs";
import { gitShimAvailable } from "../lib/git-shim.mjs";
import { tempDir } from "../lib/daemon.mjs";
import { waitFor } from "../lib/client.mjs";
import { openRead } from "../lib/legacy-db.mjs";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { rawArrivalIndex, rawInputOf } from "../lib/engine-events.mjs";
import { git } from "../lib/fsgit.mjs";
import { deferNoticeOf } from "../lib/mainline.mjs";

const meta = (c, key) => {
  const db = openRead(c.daemon.loomHome);
  try { return db.prepare("SELECT value FROM app_meta WHERE key = ?").get(key)?.value ?? null; } finally { db.close(); }
};
const until = async (cond, what) => { try { await waitFor(cond, { what, timeoutMs: 60000 }); } catch { /* re-asserted by the checks */ } };

export default [
  shimOwn("boot-filed-first-sight-defer-notice-reaches-a-manager-that-is-live-at-boot-without-any-mcp-call-and-only-once", "the third deferred boot, a restart-intent boot that resumes the manager while the boot check's origin/HEAD read is held, delivers the notice to the live manager at once", [], async (c) => {
    if (!gitShimAvailable()) { c.skip("holding a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const repo = c.makeRepo();
    const branch = git(repo, "symbolic-ref", "--short", "HEAD");
    const head = path.join(repo, ".git", "refs", "remotes", "origin", "HEAD");
    fs.mkdirSync(path.dirname(head), { recursive: true });
    fs.writeFileSync(head, "garbage not a ref\n");
    const p = await c.project(undefined, { repoPath: repo });
    const streak = () => meta(c, `mainline-defer-streak:${p.id}:primary`);
    const marker = () => { const v = meta(c, `mainline-boot-alerted:${p.id}:primary`); return v === null ? null : JSON.parse(v); };

    for (const n of [1, 2]) {
      await c.daemon.restart();
      await until(() => streak() === String(n), `the deferred boot ${n}`);
    }
    const mgr = await c.manager(p);
    await c.idle(mgr.sess.id);
    c.eq("setup (PLANTED): after two deferred boots and a manager started since, the streak row reads 2 and no marker exists", [streak(), marker()], ["2", null]);

    const shim = c.daemon.gitShim;
    const dir = tempDir("ljr-");
    c._cleanup.push(dir);
    const releaseFile = path.join(dir, "release");
    const before = shim.calls().length;
    const bootsBefore = c.bootCount(mgr.sess.id);
    const hold = { sub: "symbolic-ref", has: ["refs/remotes/origin/HEAD"], cwdHas: repo.replaceAll("\\", "/"), mode: "release", releaseFile, once: true, holdMs: 120000 };
    shim.arm(hold, hold, hold, hold);
    const intent = { reason: "deploy merged daemon code", managerSessionId: mgr.sess.id, requestedAt: new Date().toISOString(), resume: [{ sessionId: mgr.sess.id, role: "manager", parentSessionId: null }] };
    await downgradeAndBoot(c, () => fs.writeFileSync(path.join(c.daemon.loomHome, "restart-intent.json"), JSON.stringify(intent)));

    let held = false;
    let live = false;
    let atRelease = null;
    try {
      await waitFor(() => shim.calls().slice(before).some((r) => r.mode === "release" && r.sub === "symbolic-ref"), { what: "the stand-in holding the boot check's origin/HEAD read", timeoutMs: 60000 });
      held = true;
      await c.bootAfter(mgr.sess.id, bootsBefore, { timeoutMs: 60000 });
      await waitFor(async () => (await c.sessionRow(mgr.sess.id))?.processState === "live", { what: "the manager live again at boot", timeoutMs: 60000 });
      live = true;
      atRelease = [streak(), marker()];
    } catch { /* re-asserted by the checks */ } finally { fs.writeFileSync(releaseFile, ""); }
    c.eq("an origin/HEAD read of the repo was held while the resumed manager was live, with the streak at 2 and no marker yet", [held, live, atRelease], [true, true, ["2", null]]);
    await until(() => marker()?.nudgedAt, "the held read released and the marker filed and claimed");
    shim.disarm();

    const released = shim.calls().slice(before).filter((r) => r.mode === "released");
    c.eq("every held read that was released ended by the release file, not by the stand-in's expiry, and at least one was", [released.length > 0, released.every((r) => r.by === "file")], [true, true]);
    const filed = marker();
    c.eq("the third deferred boot filed one boot-sourced marker for this notice and it is claimed", [streak(), filed?.evidence, filed?.source, typeof filed?.nudgedAt], ["3", ["first-sight-resolve-deferred"], "boot", "string"]);
    const text = deferNoticeOf(branch);
    await until(() => rawArrivalIndex(c.eventsOfBoot(c.bootOf(mgr.sess.id)), text) >= 0, "the notice on the resumed manager's stdin");
    const line = "judge-marker-line-after-the-notice";
    c.status("(setup) a human line is queued behind the notice", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: line }), 200);
    await until(() => rawArrivalIndex(c.eventsOfBoot(c.bootOf(mgr.sess.id)), line) >= 0, "the marker line on the resumed manager's stdin");
    const arrived = c.eventsOfBoot(c.bootOf(mgr.sess.id));
    c.eq("the full notice text appeared in the live manager's stdin exactly once, read after a later marker line had itself arrived", [rawArrivalIndex(arrived, text) >= 0, rawArrivalIndex(arrived, line) >= rawArrivalIndex(arrived, text), rawInputOf(arrived).split(text).length - 1], [true, true, 1]);
    c.eq("read after that marker line, the live manager's stdin holds neither the bypass framing nor the git log instruction (TS L466)", [/bypass of the merge gate/.test(rawInputOf(arrived)), /git log --oneline/.test(rawInputOf(arrived))], [false, false]);
    c.status("the manager is stopped", await c.api.post(`/api/sessions/${mgr.sess.id}/stop`, { mode: "hard" }), 200);
  }),
];
