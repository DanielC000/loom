// fs-git B1 round 19: the durable record of a cleared token (the clear-time half of the temp-file name rule of TS test merge-quarantine-008610d5-samehash-strict-tmp-name, case F).
// Planted state, not a product route: the latch of a repository that does not exist and the lingering temp file beside it are written into the daemon's home by the judge. The daemon's answer is read over POST /internal/merge-quarantine/clear-by-path and the cleared-tokens file in its home.
import fs from "node:fs";
import path from "node:path";
import { realTmpdir } from "../lib/daemon.mjs";
import { clearPath, dbg, hashOf, latchFiles, list, plantAndBoot, qdir } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

export const ghost = (c, tag) => path.join(realTmpdir(), `judge-r19-ghost-${tag}-${path.basename(c.daemon.loomHome)}`);
export const literalKey = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
const tombstoneFile = (c) => path.join(c.daemon.loomHome, "merge-quarantine-cleared-tokens.dat");
export const tombstoned = (c) => (fs.existsSync(tombstoneFile(c)) ? Object.keys(JSON.parse(fs.readFileSync(tombstoneFile(c), "utf8"))).sort() : null);
export const LINGERING_HASH = "b".repeat(24);

export default [
  own("merge-quarantine-clear-records-a-cleared-token-durably-unless-a-temp-file-in-a-strict-name-still-holds-it", "a clear by path of a repository that does not exist records the cleared token in the daemon's cleared-tokens file when the temp file left beside it has a name of no latch writer (`.tmp-foo`, or two temp suffixes joined), and does not record it when the same temp file has a writer-shaped name", ["POST /internal/merge-quarantine/clear-by-path", "GET /internal/merge-quarantine/list"], async (c) => {
    const cases = [["lax", "foo", true], ["nested", "1-ab.tmp-2-cd", true], ["strict", "80006-aaaa0006", false]].map(([tag, suffix, recorded]) => ({ tag, suffix, recorded, x: ghost(c, tag), token: `token-${tag}` }));
    const files = {};
    for (const k of cases) files[`${hashOf(literalKey(k.x))}.json`] = { repoPath: k.x, branch: `${k.tag}-branch`, reason: `planted latch of a missing repository (${k.tag})`, enteredAt: Date.now() - 5000, tokens: [k.token] };
    await plantAndBoot(c, files);
    const before = await list(c);
    dbg("list", before);
    c.eq("(setup) all three missing repositories are listed, and the cleared-tokens file does not exist yet", [cases.map((k) => before.items.filter((i) => i.repoPath === k.x).length), tombstoned(c)], [[1, 1, 1], null]);
    const expected = [];
    for (const k of cases) {
      const lingering = `${LINGERING_HASH}.json.tmp-${k.suffix}`;
      fs.writeFileSync(path.join(qdir(c), lingering), JSON.stringify({ repoPath: k.x, branch: `${k.tag}-lingering`, reason: "PLANTED lingering temp file", enteredAt: Date.now(), tokens: [k.token] }));
      c.eq(`(${k.tag}, setup) the planted temp file is in the latch directory before the clear`, latchFiles(c).includes(lingering), true);
      const cleared = await clearPath(c, k.x);
      dbg(`clear ${k.tag}`, cleared);
      c.eq(`(${k.tag}, clear) the clear lifts the missing repository`, [cleared.ok, cleared.wasQuarantined, cleared.liftedRepoPaths], [true, true, [k.x]]);
      if (k.recorded) expected.push(k.token);
      c.eq(`(${k.tag}) the tokens recorded as cleared are exactly those of the repositories whose temp file had a non-writer name`, tombstoned(c), expected.length > 0 ? [...expected].sort() : null);
      c.eq(`(${k.tag}) this repository's own token is ${k.recorded ? "recorded" : "not recorded"}`, (tombstoned(c) ?? []).includes(k.token), k.recorded);
    }
  }),
];
