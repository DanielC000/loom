// fs-git B1 round 10: the latch of a registered repository D that is missing and whose recorded key is the key of a registered repository E, beside E's own torn latch.
// Planted state, not a product route: the judge writes the latch files into the stopped daemon's home and moves D away while it is stopped. The daemon's answer is read over GET /internal/merge-quarantine/list and the latch directory.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { dbg, hashOf, itemOf, keyOf, latchFiles, list, plantAndBoot, qdir } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

export default [
  own("merge-quarantine-boot-keeps-a-missing-repository-s-latch-and-a-registered-repository-s-torn-latch-as-written-when-the-first-claims-the-key-of-the-second", "the latch of a registered repository D that is missing, filed under a name that is not its key and recording the key of a registered repository E, is left byte for byte, E's torn latch at its own key is left as written and not healed, and E is still held with D's token through the list", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    const e = c.makeRepo();
    const d = c.makeRepo();
    for (const r of [e, d]) await c.project(undefined, { repoPath: r });
    const [kE, kD] = [keyOf(e), keyOf(d)];
    const dName = `${createHash("sha256").update(`${d}\u0000manufactured-stale-key`).digest("hex").slice(0, 24)}.json`;
    const eName = `${hashOf(kE)}.json`;
    const parked = `${d}-parked`;
    c._cleanup.push(parked);
    const dContent = JSON.stringify({ repoPath: d, branch: "d-branch", reason: "D's own prior raise, resolvedKey manufactured to collide with E", enteredAt: Date.now() - 60000, tokens: ["d-token"], resolvedKey: kE }, null, 2) + "\n";
    c.eq("(setup) D's file is not named at D's own key and is not named at E's key", [dName !== `${hashOf(kD)}.json`, dName !== eName], [true, true]);
    await plantAndBoot(c, { [dName]: dContent, [eName]: "{" }, { between: () => fs.renameSync(d, parked) });
    const l = await list(c);
    dbg("boot", l);
    const read = (n) => { try { return fs.readFileSync(path.join(qdir(c), n), "utf8"); } catch { return undefined; } };
    c.eq("(boot) D's own file is byte for byte as planted", read(dName), dContent);
    c.eq("(boot) E's torn file is left as written", read(eName), "{");
    c.eq("(boot) no other file appeared", latchFiles(c), [dName, eName].sort());
    const [di, ei] = [itemOf(l, d), itemOf(l, e)];
    c.eq("(boot) two items are listed at E's key: D with its own branch and not a placeholder, and E as a placeholder for its torn latch", [l.items.length, [di?.id, di?.ids, di?.branch, di?.placeholder], [ei?.id, ei?.ids, ei?.branch, ei?.placeholder]], [2, [hashOf(kE), [hashOf(kE)], "d-branch", false],[hashOf(kE), [hashOf(kE)], "(unknown — corrupt boot-time latch)", true]]);
  }),
];
