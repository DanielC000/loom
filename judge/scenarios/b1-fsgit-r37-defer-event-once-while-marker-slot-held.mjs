// fs-git B1 round 37 item 2: the first-sight defer event fires exactly once at the threshold even while an UNRELATED undelivered marker holds the boot-alert slot (TS test mainline-watch-race-guards, (defer-unbounded) L442 and L443).
// Reference: firstSightSeedAllowed (service.ts:27490-27505) stores the streak row and then files the event only when the streak EQUALS the threshold (c013e8a5 round 2: a `>=` re-fired on every later attempt whenever the held slot kept the recorder's own dedupe marker from being written).
// Boot rounds 33 and 35 could not tell the two apart (m6838 survives there: the recorder's same-evidence early return hides it); a foreign undelivered marker on the slot removes that early return, which is what this scenario plants.
// Anchors (never a sleep): the streak row per boot. The row is written BEFORE the fire decision in the same synchronous tick (service.ts:27493-27499), so an event any boot filed exists once the row reads that boot's number; the events are read after the fifth boot's row.
// PLANTED: the origin/HEAD file in the canonical repo's git directory (garbage, a failed read), and the foreign marker row in the daemon's own database (a branch-diverted landing marker nobody read).
import fs from "node:fs";
import path from "node:path";
import { own } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { aKey, alertsOf, metaOf, plantMeta } from "../lib/mainline.mjs";

const until = async (cond, what) => { try { await waitFor(cond, { what, timeoutMs: 60000 }); } catch { /* re-asserted by the checks */ } };

export default [
  own("boot-first-sight-defer-event-fires-once-at-the-threshold-while-an-unrelated-undelivered-marker-holds-the-slot", "five deferred boots with a foreign undelivered marker on the boot-alert slot file exactly one defer event, at the third, and leave that marker exactly as planted", [], async (c) => {
    const repo = c.makeRepo();
    const head = path.join(repo, ".git", "refs", "remotes", "origin", "HEAD");
    fs.mkdirSync(path.dirname(head), { recursive: true });
    fs.writeFileSync(head, "garbage not a ref\n");
    const p = await c.project(undefined, { repoPath: repo });
    const streak = () => metaOf(c, `mainline-defer-streak:${p.id}:primary`);
    const foreign = { branch: "unrelated-branch", from: "a".repeat(40), to: "b".repeat(40), evidence: ["branch-diverted"], suspectShas: [], expectedBranch: "main", source: "landing", nudgedAt: null };
    editLive(c, (db) => plantMeta(db, aKey(p.id), foreign));
    const events = async () => (await alertsOf(c, p.id)).filter((e) => e.detail?.evidence?.includes("first-sight-resolve-deferred"));
    const counts = [];
    for (const n of [1, 2, 3, 4, 5]) {
      await c.daemon.restart();
      await until(() => streak() === String(n), `the deferred boot ${n}`);
      counts.push(streak() === String(n) ? (await events()).length : null);
    }
    c.eq("with a foreign undelivered marker (PLANTED) on the slot, the defer events after each of five deferred boots are 0, 0, 1, 1, 1", counts, [0, 0, 1, 1, 1]);
    const ev = await events();
    c.eq("exactly one defer event exists after five boots and it is the low-severity first-sight-resolve-deferred one", [ev.length, ev[0]?.detail?.severity, ev[0]?.detail?.evidence], [1, "low", ["first-sight-resolve-deferred"]]);
    c.eq("the foreign undelivered marker is exactly as planted after five boots (never overwritten, never claimed)", JSON.parse(metaOf(c, aKey(p.id))), foreign);
  }),
];
