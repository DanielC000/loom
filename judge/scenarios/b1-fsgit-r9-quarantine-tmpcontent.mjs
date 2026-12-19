// fs-git B1 round 9: a leftover temp latch beside a final latch that already parses cleanly, read at boot.
// Planted state, not a product route: the judge writes the final and the temp files into the stopped daemon's home. The daemon's answer is read over GET /internal/merge-quarantine/list and the latch directory.
import fs from "node:fs";
import path from "node:path";
import { dbg, hashOf, itemOf, keyOf, latchFiles, list, plantAndBoot, qdir } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const record = (repo, branch, reason, tokens, ageMs = 0) => ({ repoPath: repo, branch, reason, enteredAt: Date.now() - ageMs, tokens });
const bytes = (o) => JSON.stringify(o, null, 2) + "\n";
const fileOf = (c, name) => { try { return fs.readFileSync(path.join(qdir(c), name), "utf8"); } catch { return undefined; } };
/** Every token held by any file of the repository's hash, the final, a temp or a safety copy. */
const heldTokens = (c, repo) => [...new Set(latchFiles(c).filter((f) => f.startsWith(hashOf(keyOf(repo)))).flatMap((f) => { try { return JSON.parse(fileOf(c, f)).tokens ?? []; } catch { return []; } }))].sort();

export default [
  own("merge-quarantine-boot-keeps-the-token-of-a-temp-latch-that-sits-beside-a-clean-final-latch-and-sweeps-one-the-final-already-covers", "a leftover temp latch of a repository whose final latch already parses cleanly is swept at boot only when every token it holds is already in the final: a temp holding a token the final never received keeps that token (registered or not), a temp whose tokens the final already holds is removed and the final is left as written", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    const reg = c.makeRepo();
    const unreg = c.makeRepo();
    const sub = c.makeRepo();
    await c.project(undefined, { repoPath: reg });
    await c.project(undefined, { repoPath: sub });
    const tmpName = (r, sfx) => `${hashOf(keyOf(r))}.json.tmp-${sfx}`;
    const finalOf = (r) => `${hashOf(keyOf(r))}.json`;
    const subFinal = bytes(record(sub, "real-branch", "the REAL current reason", ["sub-t1"]));
    await plantAndBoot(c, {
      [finalOf(reg)]: record(reg, "branch-1", "first raise", ["reg-t1"]),
      [tmpName(reg, "999-feedbead")]: record(reg, "branch-2", "second raise, its rename failed", ["reg-t1", "reg-t2"], -1000),
      [finalOf(unreg)]: record(unreg, "branch-1", "first raise", ["unreg-t1"]),
      [tmpName(unreg, "999-feedbead")]: record(unreg, "branch-2", "second raise, its rename failed", ["unreg-t1", "unreg-t2"], -1000),
      [finalOf(sub)]: subFinal,
      [tmpName(sub, "111111")]: record(sub, "STALE-EARLIER-ATTEMPT", "an earlier, now-superseded attempt", ["sub-t1"], 60000),
    });
    const l = await list(c);
    dbg("list", l);
    dbg("files", latchFiles(c));
    for (const [tag, r, want] of [["registered", reg, ["reg-t1", "reg-t2"]], ["unregistered", unreg, ["unreg-t1", "unreg-t2"]]]) {
      c.eq(`(${tag}) both tokens survive the boot in some file of the repository's hash`, heldTokens(c, r), want);
      c.eq(`(${tag}) the repository is listed once`, l.items.filter((i) => i.repoPath === r).length, 1);
    }
    c.eq("(subset) the temp the final already covers is gone and the final is byte for byte as planted", [latchFiles(c).filter((f) => f.startsWith(hashOf(keyOf(sub)))), fileOf(c, finalOf(sub))], [[finalOf(sub)], subFinal]);
    c.eq("(subset) the repository is listed once with the real reason", [l.items.filter((i) => i.repoPath === sub).length, itemOf(l, sub)?.reason], [1, "the REAL current reason"]);
  }),
];
