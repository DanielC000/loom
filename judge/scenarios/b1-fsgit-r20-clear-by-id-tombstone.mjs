// fs-git B1 round 20: the durable record of a cleared token when the clear names the latch by its id (the clear-time half of the temp-file name rule of TS test merge-quarantine-008610d5-samehash-strict-tmp-name, case F, through the {id} form).
// Planted state, not a product route: the latch and the lingering temp file are written into the daemon's home by the judge. The daemon's answer is read over POST /internal/merge-quarantine/clear-by-path with {id}, GET /internal/merge-quarantine/list and the cleared-tokens file in its home.
import fs from "node:fs";
import path from "node:path";
import { LINGERING_HASH, ghost, literalKey, tombstoned } from "./b1-fsgit-r19-clear-tombstone.mjs";
import { clearId, dbg, hashOf, keyOf, latchFiles, list, plantAndBoot, qdir } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const COVERS = ["POST /internal/merge-quarantine/clear-by-path", "GET /internal/merge-quarantine/list"];
export const NAMES = [["lax", "foo", true], ["nested", "1-ab.tmp-2-cd", true], ["strict", "80006-aaaa0006", false], ["safety", "safety-80005-ffff0005", false]];

/** Plants the lingering file for one case, and reads it back from disk: it must parse, name the repository and hold its token (`lingeringToken` when the case gives one), or it is no hit for any check of the clear. */
export function plantLingering(c, k) {
  const name = `${LINGERING_HASH}.json.tmp-${k.suffix}`;
  const held = k.lingeringToken ?? k.token;
  fs.writeFileSync(path.join(qdir(c), name), JSON.stringify({ repoPath: k.x, branch: `${k.tag}-lingering`, reason: "PLANTED lingering temp file", enteredAt: Date.now(), tokens: [held] }));
  const back = JSON.parse(fs.readFileSync(path.join(qdir(c), name), "utf8"));
  c.eq(`(${k.tag}, setup) the planted temp file is in the latch directory, at another hash, and names the repository and holds the planted token`, [latchFiles(c).includes(name), name.startsWith(k.hash), back.repoPath, back.tokens], [true, false, k.x, [held]]);
  return name;
}

/** One repository per name case, each cleared by the id of its own latch; the cleared-tokens file must hold exactly the tokens of the cases whose lingering file has no latch-writer name. */
async function run(c, mk, tier) {
  const cases = NAMES.map(([tag, suffix, recorded]) => {
    const x = mk(tag);
    return { tag, suffix, recorded, x, token: `token-${tag}`, hash: hashOf(tier === "active" ? keyOf(x) : literalKey(x)) };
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
    const cleared = await clearId(c, k.hash);
    dbg(`clear ${k.tag}`, cleared.json);
    c.eq(`(${k.tag}, clear) the clear by id lifts the repository`, [cleared.json.ok, cleared.json.wasQuarantined, cleared.json.liftedRepoPaths], [true, true, [k.x]]);
    c.eq(`(${k.tag}, clear) the latch of the repository is gone and the lingering temp file of the other hash is left`, [latchFiles(c).includes(`${k.hash}.json`), latchFiles(c).includes(lingering)], [false, true]);
    if (k.recorded) expected.push(k.token);
    c.eq(`(${k.tag}) the tokens recorded as cleared are exactly those of the repositories whose temp file had a non-writer name`, tombstoned(c), expected.length > 0 ? [...expected].sort() : null);
    c.eq(`(${k.tag}) this repository's own token is ${k.recorded ? "recorded" : "not recorded"}`, (tombstoned(c) ?? []).includes(k.token), k.recorded);
  }
}

export default [
  own("merge-quarantine-clear-by-id-records-a-cleared-token-durably-unless-a-temp-file-in-a-strict-name-still-holds-it-pending-tier", "a clear by the id of the latch of a repository that does not exist records the cleared token in the daemon's cleared-tokens file when the temp file left beside it, at another hash, has a name of no latch writer, and withholds it when the name is a writer's", COVERS, async (c) => {
    await run(c, (tag) => ghost(c, `id-${tag}`), "pending");
  }),
  own("merge-quarantine-clear-by-id-records-a-cleared-token-durably-unless-a-temp-file-in-a-strict-name-still-holds-it-active-tier", "a clear by the id of the latch of an existing registered repository records the cleared token in the daemon's cleared-tokens file when the temp file left beside it, at another hash, has a name of no latch writer, and withholds it when the name is a writer's", COVERS, async (c) => {
    await run(c, () => c.makeRepo(), "active");
  }),
];
