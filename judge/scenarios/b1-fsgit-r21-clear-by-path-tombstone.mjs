// fs-git B1 round 21: the durable record of a cleared token when the clear names the repository by its path, with a lingering temp file in a safety name (the clear-time half of the temp-file name rule of TS test merge-quarantine-008610d5-samehash-strict-tmp-name, case F for L165-L166, case E for L150-L151).
// Planted state, not a product route: the latch (of an existing registered repository, or of a missing one) and the lingering temp file are written into the daemon's home by the judge. The daemon's answer is read over POST /internal/merge-quarantine/clear-by-path with {repoPath}, GET /internal/merge-quarantine/list and the cleared-tokens file in its home.
import { NAMES, plantLingering } from "./b1-fsgit-r20-clear-by-id-tombstone.mjs";
import { ghost, literalKey, tombstoned } from "./b1-fsgit-r19-clear-tombstone.mjs";
import { clearPath, dbg, hashOf, itemSummary, keyOf, latchFiles, list, plantAndBoot } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const COVERS = ["POST /internal/merge-quarantine/clear-by-path", "GET /internal/merge-quarantine/list"];
const OTHER_NAMES = [["lax-other", "foo", true], ["strict-other", "80006-aaaa0006", false], ["safety-other", "safety-80005-ffff0005", false]];

/** One repository per name case, each cleared by its path; the cleared-tokens file must hold exactly the tokens of the cases whose lingering file no check of the clear counts. `otherToken`: the lingering file holds a token the clear does not remove. */
async function run(c, mk, tier, names, otherToken) {
  const cases = names.map(([tag, suffix, recorded]) => {
    const x = mk(tag);
    return { tag, suffix, recorded, x, token: `token-${tag}`, lingeringToken: otherToken ? `other-${tag}` : undefined, hash: hashOf(tier === "active" ? keyOf(x) : literalKey(x)) };
  });
  if (tier === "active") for (const k of cases) await c.project(undefined, { repoPath: k.x });
  const files = {};
  for (const k of cases) files[`${k.hash}.json`] = { repoPath: k.x, branch: `${k.tag}-branch`, reason: `planted latch of ${tier === "active" ? "an existing" : "a missing"} repository (${k.tag})`, enteredAt: Date.now() - 5000, tokens: [k.token] };
  await plantAndBoot(c, files);
  const before = await list(c);
  dbg("list", before);
  c.eq(`(setup, ${tier}) each repository is listed once, registered as PLANTED (project registration, not the tier), and the cleared-tokens file is absent`, [cases.map((k) => before.items.filter((i) => i.repoPath === k.x).map((i) => [i.registered, i.placeholder])), tombstoned(c)], [cases.map(() => [[tier === "active", false]]), null]);
  const expected = [];
  for (const k of cases) {
    const lingering = plantLingering(c, k);
    const cleared = await clearPath(c, k.x);
    dbg(`clear ${k.tag}`, cleared);
    const kept = tier === "active" && k.tag === "strict";
    c.eq(`(${k.tag}, clear) the clear by path lifts the repository, except that a same-token writer-shaped temp file is content-kept and not reported as lifted`, [cleared.ok, cleared.wasQuarantined, cleared.liftedRepoPaths, cleared.latchKept ?? false, cleared.contentKeptRepoPaths ?? []], [true, true, kept ? [] : [k.x], kept, kept ? [k.x] : []]);
    c.eq(`(${k.tag}, clear) the latch of the repository is gone and the lingering temp file of the other hash is left`, [latchFiles(c).includes(`${k.hash}.json`), latchFiles(c).includes(lingering)], [false, true]);
    if (tier === "active") {
      const after = await list(c);
      dbg(`list after ${k.tag}`, after);
      c.eq(`(${k.tag}, clear) the list route no longer names the repository: even a content-kept file leaves nothing of it armed in memory`, after.items.filter((i) => i.repoPath === k.x).map(itemSummary), []);
    }
    if (k.recorded) expected.push(k.token);
    c.eq(`(${k.tag}) the tokens recorded as cleared are exactly those of the repositories whose temp file no check of the clear counts`, tombstoned(c), expected.length > 0 ? [...expected].sort() : null);
    c.eq(`(${k.tag}) this repository's own token is ${k.recorded ? "recorded" : "not recorded"}`, (tombstoned(c) ?? []).includes(k.token), k.recorded);
  }
}

export default [
  own("merge-quarantine-clear-by-path-records-a-cleared-token-durably-unless-a-temp-file-in-a-strict-name-still-holds-it-active-tier", "a clear by path of an existing registered repository records the cleared token in the daemon's cleared-tokens file when the temp file left beside it, at another hash, has a name of no latch writer, and withholds it when the name is a writer's or a safety name", COVERS, async (c) => {
    await run(c, () => c.makeRepo(), "active", NAMES, false);
  }),
  own("merge-quarantine-clear-by-path-records-a-cleared-token-durably-unless-a-temp-file-of-the-same-repository-in-a-strict-name-holds-another-token-pending-tier", "a clear by path of a repository that does not exist records the cleared token when the temp file of that repository left beside it, at another hash, holds ANOTHER token and has no latch-writer name, and withholds it when the name is a writer's or a safety name", COVERS, async (c) => {
    await run(c, (tag) => ghost(c, `path-${tag}`), "pending", OTHER_NAMES, true);
  }),
];
