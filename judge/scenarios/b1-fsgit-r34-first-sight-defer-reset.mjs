// fs-git B1 round 34 item 3: a settled default-branch read resets the first-sight defer streak, and a settled no-default read then seeds the watermark (TS test mainline-watch-race-guards, the (defer-reset) block L292-L306 and the (defer) seed line L278).
// Reference: firstSightSeedAllowed (service.ts:27490-27505): a failed read adds one to the streak row and files the event only at streak 3 (:27499); any settled read deletes the row (:27502) and, when the resolved default equals the checked-out branch or there is none, allows the seed.
// The TS test swaps the resolver in process. Here the resolver's input is planted in git: origin/HEAD holds garbage (a failed read), then names another branch (a settled decline), then is absent (a settled no-default).
// Anchors (never a sleep): after each boot the scenario waits for the daemon's own state of that boot: the streak row for a failed read, the declined event for the settled decline, the watermark row for the seed.
// PLANTED: the origin/HEAD file in the canonical repo's git directory, in its three states.
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { git } from "../lib/fsgit.mjs";
import { openRead } from "../lib/legacy-db.mjs";

const meta = (c, key) => {
  const db = openRead(c.daemon.loomHome);
  try { return db.prepare("SELECT value FROM app_meta WHERE key = ?").get(key)?.value ?? null; } finally { db.close(); }
};
const streakOf = (c, id) => { const v = meta(c, `mainline-defer-streak:${id}:primary`); return v === null ? null : Number(v); };
const events = async (c, id, evidence) => {
  const r = await c.api.get("/api/orchestration/events?kinds=mainline_moved_outside_loom");
  if (r.status !== 200 || !Array.isArray(r.json)) throw new Error(`the events read failed: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.filter((e) => e.detail?.projectId === id && e.detail?.evidence?.includes(evidence));
};
/** Waits for `cond`; a timeout does not throw, so the checks that follow fail by assertion with their own label. */
const until = async (cond, what) => { try { await waitFor(cond, { what, timeoutMs: 60000 }); } catch { /* read by the checks */ } };

export default [
  S("boot-first-sight-defer-streak-restarts-after-a-settled-read-and-a-settled-no-default-read-seeds", "after two deferred boots a boot whose default branch resolves to another branch declines and resets the streak, so two more deferred boots file nothing and the third files exactly one; a boot with no origin/HEAD then seeds the watermark and clears the streak", [], async (c) => {
    const repo = c.makeRepo();
    const head = path.join(repo, ".git", "refs", "remotes", "origin", "HEAD");
    fs.mkdirSync(path.dirname(head), { recursive: true });
    const plant = (text) => fs.writeFileSync(head, text);
    plant("garbage not a ref\n");
    const p = await c.project(undefined, { repoPath: repo });
    const checkedOut = git(repo, "symbolic-ref", "--short", "HEAD");
    const boot = async (n, cond, what) => { await c.daemon.restart(); await until(cond, `${what} (boot ${n})`); };
    const deferred = async () => (await events(c, p.id, "first-sight-resolve-deferred")).length;
    const declined = async () => (await events(c, p.id, "first-sight-declined")).length;

    await boot(1, () => streakOf(c, p.id) === 1, "the first deferred boot");
    await boot(2, () => streakOf(c, p.id) === 2, "the second deferred boot");
    c.eq("after two deferred boots the streak row is 2 and no event exists", [streakOf(c, p.id), await deferred(), await declined()], [2, 0, 0]);

    plant("ref: refs/remotes/origin/judge-other-default\n");
    c.eq("setup (PLANTED): origin/HEAD now reads as another branch than the checked-out one", [git(repo, "symbolic-ref", "refs/remotes/origin/HEAD"), checkedOut === "judge-other-default"], ["refs/remotes/origin/judge-other-default", false]);
    await boot(3, async () => (await declined()) === 1, "the settled declined boot");
    c.eq("the settled decline resets the streak row, files its own declined event, files no deferred event, and seeds nothing", [streakOf(c, p.id), await declined(), await deferred(), meta(c, `mainline-watermark:${p.id}:primary`)], [null, 1, 0, null]);

    plant("garbage not a ref\n");
    await boot(4, () => streakOf(c, p.id) === 1, "the first deferred boot of the new streak");
    await boot(5, () => streakOf(c, p.id) === 2, "the second deferred boot of the new streak");
    c.eq("two deferred boots after the reset restart the streak at 1 and 2 and file nothing", [streakOf(c, p.id), await deferred()], [2, 0]);
    await boot(6, () => streakOf(c, p.id) === 3, "the third deferred boot of the new streak");
    c.eq("the third deferred boot of the new streak files exactly one deferred event", [streakOf(c, p.id), await deferred()], [3, 1]);

    fs.rmSync(head, { force: true });
    await boot(7, () => meta(c, `mainline-watermark:${p.id}:primary`) !== null, "the settled no-default boot seeding the watermark");
    c.eq("a settled no-default read seeds the watermark, clears the streak row and files nothing more", [meta(c, `mainline-watermark:${p.id}:primary`) !== null, streakOf(c, p.id), await deferred(), await declined()], [true, null, 1, 1]);
  }),
];
