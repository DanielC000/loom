// fs-git B1 round 34 item 4: the third consecutive deferred first-sight seed on the LANDING path delivers one addressed nudge to the manager, with its own wording, and still seeds nothing (TS test mainline-watch-race-guards, the (defer-land) block L313-L329).
// Reference: firstSightSeedAllowed (service.ts:27490-27505) files the event at streak 3 (:27499) with the manager id the landing carries.
// The TS test calls advanceMainlineWatermark three times with a failing resolver. Here three workers land through the merge route with origin/HEAD holding garbage (a failed read), and the manager's delivered prompts are read.
// Anchors (never a sleep): each landing's own settled merge result; the nudge is awaited as a prompt reaching the manager; "below threshold" is read after the second landing's result, from the daemon's own streak row.
// PLANTED: the origin/HEAD file in the canonical repo's git directory.
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { confirm, doneWorker, fixture } from "../lib/fsgit.mjs";
import { openRead } from "../lib/legacy-db.mjs";

const meta = (c, key) => {
  const db = openRead(c.daemon.loomHome);
  try { return db.prepare("SELECT value FROM app_meta WHERE key = ?").get(key)?.value ?? null; } finally { db.close(); }
};
const TEXT = "first-sight-resolve-deferred";

export default [
  S("landing-first-sight-defer-delivers-its-nudge-to-the-manager-at-the-third-deferred-landing", "with origin/HEAD holding garbage, the first two landings of a project with no watermark defer the seed without a nudge, the third delivers one nudge with its own wording to the manager, and nothing is seeded", ["worker_merge_confirm"], async (c) => {
    const { repo, p, mgr } = await fixture(c);
    const head = path.join(repo, ".git", "refs", "remotes", "origin", "HEAD");
    fs.mkdirSync(path.dirname(head), { recursive: true });
    fs.writeFileSync(head, "garbage not a ref\n");
    const streak = () => meta(c, `mainline-defer-streak:${p.id}:primary`);
    const watermark = () => meta(c, `mainline-watermark:${p.id}:primary`);
    const nudges = () => c.promptsOf(mgr.sess.id).filter((t) => t.includes(TEXT));
    const occurrences = () => c.promptsOf(mgr.sess.id).reduce((n, t) => n + t.split(TEXT).length - 1, 0);
    const deferredEvents = async () => {
      const r = await c.api.get("/api/orchestration/events?kinds=mainline_moved_outside_loom");
      if (r.status !== 200 || !Array.isArray(r.json)) throw new Error(`the events read failed: ${r.status} ${JSON.stringify(r.json)}`);
      return r.json.filter((e) => e.detail?.projectId === p.id && e.detail?.evidence?.includes(TEXT)).length;
    };
    const untilStreak = async (n) => { try { await waitFor(() => streak() === n, { what: `the defer streak row reading ${n}`, timeoutMs: 60000 }); } catch { /* read by the checks */ } };
    const land = async (n) => {
      const w = await doneWorker(c, mgr, { [`land-${n}.txt`]: `landing ${n}\n` }, `feat(judge): deferred landing ${n}`);
      return (await confirm(mgr, w)).merged;
    };
    c.eq("setup (PLANTED): before any landing the streak row, the watermark row, the event and the nudge are absent", [streak(), watermark(), await deferredEvents(), occurrences()], [null, null, 0, 0]);
    c.eq("the first two landings merge", [await land(1), await land(2)], [true, true]);
    await untilStreak("2");
    c.eq("below the threshold (streak row 2): no deferred event, no nudge text reached the manager, and nothing is seeded", [streak(), await deferredEvents(), occurrences(), watermark()], ["2", 0, 0, null]);
    c.eq("the third landing merges", await land(3), true);
    await untilStreak("3");
    try { await waitFor(() => occurrences() > 0, { what: "the deferred-seed nudge reaching the manager", timeoutMs: 60000 }); } catch { /* read by the checks */ }
    const got = nudges();
    c.eq("the third deferred landing files exactly one event and delivers one nudge that names it once, with its own wording and not the bypass framing", [await deferredEvents(), got.length, occurrences(), /bypass of the merge gate/.test(got[0] ?? ""), /git remote set-head origin -a/.test(got[0] ?? "")], [1, 1, 1, false, true]);
    c.eq("a deferred first sight still seeds nothing, and the streak row reads 3", [watermark(), streak()], [null, "3"]);
  }),
];
