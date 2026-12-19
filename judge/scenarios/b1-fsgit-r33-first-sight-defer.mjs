// fs-git B1 round 33 item 5: the boot first-sight seed DEFERS while the default branch cannot be resolved, and the ONE addressed event fires at the third consecutive deferral (TS test mainline-watch-race-guards, the (c013e8a5) defer cases).
// Reference: firstSightSeedAllowed (service.ts:27490-27504): a failed default-branch read adds one to the per-(project, repo) streak row `mainline-defer-streak:<project>:<repoKey>` and files the event only at `streak === 3` (:27499), never past it.
// PLANTED: the origin/HEAD ref holds garbage (a git-level plant; the probe in runs/fsgit-r32 shows git reads that as a failed state, not as no-default).
// Boots are counted by an ANCHOR, never by time: after each boot the scenario waits until the daemon's own streak row (read through a read-only handle on the live database) equals the number of completed boots, and only then reads the events.
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { git } from "../lib/fsgit.mjs";
import { openRead } from "../lib/legacy-db.mjs";

const streakOf = (c, projectId) => {
  const db = openRead(c.daemon.loomHome);
  try {
    const row = db.prepare("SELECT value FROM app_meta WHERE key = ?").get(`mainline-defer-streak:${projectId}:primary`);
    return row ? Number(row.value) : null;
  } finally { db.close(); }
};
const deferredEvents = async (c, projectId) => {
  const r = await c.api.get("/api/orchestration/events?kinds=mainline_moved_outside_loom");
  if (r.status !== 200 || !Array.isArray(r.json)) throw new Error(`the events read failed: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.filter((e) => e.detail?.projectId === projectId && e.detail?.evidence?.includes("first-sight-resolve-deferred"));
};
/** Waits for the daemon's own streak row to reach `n` (the anchor of boot n's completed attempt) and returns what is read right after: the row and the events. A timeout does not throw, so the checks that follow fail by assertion with their own label. */
const afterBoot = async (c, projectId, n) => {
  try { await waitFor(() => streakOf(c, projectId) === n, { what: `the defer streak row of boot ${n}`, timeoutMs: 60000 }); } catch { /* the streak check reads the row */ }
  return { streak: streakOf(c, projectId), events: await deferredEvents(c, projectId) };
};

export default [
  S("boot-first-sight-defer-files-its-one-event-at-the-third-consecutive-deferred-boot-and-not-before-or-after", "with origin/HEAD holding garbage and no watermark row, boots one and two defer the seed without the event, boot three files exactly one, boot four adds none", [], async (c) => {
    const repo = c.makeRepo();
    fs.mkdirSync(path.join(repo, ".git", "refs", "remotes", "origin"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".git", "refs", "remotes", "origin", "HEAD"), "garbage not a ref\n");
    const p = await c.project(undefined, { repoPath: repo });
    c.eq("setup (PLANTED): origin/HEAD holds garbage and symbolic-ref cannot read it", [fs.readFileSync(path.join(repo, ".git", "refs", "remotes", "origin", "HEAD"), "utf8").trim(), (() => { try { git(repo, "symbolic-ref", "refs/remotes/origin/HEAD"); return "read"; } catch { return "refused"; } })()], ["garbage not a ref", "refused"]);
    c.eq("setup: before any restart the streak row is absent and no deferred event exists", [streakOf(c, p.id), (await deferredEvents(c, p.id)).length], [null, 0]);
    const seen = [];
    await c.daemon.restart();
    seen.push([1, await afterBoot(c, p.id, 1)]);
    await c.daemon.restart();
    seen.push([2, await afterBoot(c, p.id, 2)]);
    await c.daemon.restart();
    seen.push([3, await afterBoot(c, p.id, 3)]);
    await c.daemon.restart();
    seen.push([4, await afterBoot(c, p.id, 4)]);
    c.eq("the streak row read 1, 2, 3 and 4 after the four boots (the anchor: one deferred attempt per boot, none lost)", seen.map(([, r]) => r.streak), [1, 2, 3, 4]);
    c.eq("no event after completed boots one and two (the streak row had reached 1 and 2 first)", seen.slice(0, 2).map(([n, r]) => [n, r.events.length]), [[1, 0], [2, 0]]);
    c.eq("exactly one event after boot three: low severity, boot source, the checked-out branch", seen[2][1].events.map((e) => [e.detail.repoKey, e.detail.severity, e.detail.source, e.detail.evidence, e.detail.branch]), [["primary", "low", "boot", ["first-sight-resolve-deferred"], git(repo, "symbolic-ref", "--short", "HEAD")]]);
    c.eq("still one event after boot four (the streak row reached 4 first): it fires once, never past the threshold", [seen[3][1].events.length, seen[3][1].events[0]?.id === seen[2][1].events[0]?.id], [1, true]);
    c.eq("no watermark row was seeded while the seed was deferred", (() => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT COUNT(*) AS n FROM app_meta WHERE key = ?").get(`mainline-watermark:${p.id}:primary`).n; } finally { db.close(); } })(), 0);
  }),
];
