// fs-git B1 round 8: leftover temp latch files (`<hash>.json.tmp-<pid>[-<hex>]`) the judge PLANTS in the daemon's own home while it is stopped, read back after the boot.
// Planted state, not a product route: the files are what a crashed older daemon left behind. The daemon's answer is read over GET /internal/merge-quarantine/list and the latch directory.
import fs from "node:fs";
import path from "node:path";
import { dbg, hashOf, itemOf, keyOf, latchFiles, list, plantAndBoot, qdir } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const record = (repo, reason, tokens, ageMs = 0) => ({ repoPath: repo, branch: "p", reason, enteredAt: Date.now() - ageMs, tokens });
const tokensOf = (c, name) => readTokens(path.join(qdir(c), name));
const readTokens = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")).tokens; } catch { return undefined; } };

export default [
  own("merge-quarantine-boot-unions-several-temp-latches-of-one-repository-whatever-order-they-are-read-in-and-ignores-a-temp-name-with-a-non-hex-suffix", "two leftover temp latches of one repository, one holding a shared and a foreign token and one holding only the shared token, are folded at boot into one final latch holding the union of their tokens with no temp left, whichever of the two sorts first, while a lone temp whose suffix is not hex is neither armed nor touched and a different repository's record under a hex suffix is armed", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    const variants = [["survivorFirst", "1111-aaaaaaaa", "9999-ffffffff", 0, 60000], ["survivorLast", "9999-ffffffff", "1111-aaaaaaaa", 60000, 0]].map(([tag, survivor, other, survivorAge, subsetAge]) => ({ tag, survivor, other, survivorAge, subsetAge, repo: c.makeRepo(), shared: `shared-${tag}`, foreign: `foreign-${tag}` }));
    const zzzz = c.makeRepo();
    const control = c.makeRepo();
    const zName = `${hashOf(keyOf(zzzz))}.json.tmp-9999-zzzz`;
    const zBytes = JSON.stringify(record(zzzz, "non-hex name", ["tok-zzzz"]));
    for (const r of [...variants.map((v) => v.repo), zzzz, control]) await c.project(undefined, { repoPath: r });
    const files = { [zName]: zBytes, [`${hashOf(keyOf(control))}.json.tmp-9999-ffffffff`]: record(control, "non-hex name", ["tok-zzzz"]) };
    for (const v of variants) {
      files[`${hashOf(keyOf(v.repo))}.json.tmp-${v.survivor}`] = record(v.repo, "survivor", [v.shared, v.foreign], v.survivorAge);
      files[`${hashOf(keyOf(v.repo))}.json.tmp-${v.other}`] = record(v.repo, "subset", [v.shared], v.subsetAge);
    }
    const order = {};
    await plantAndBoot(c, files, { between: () => { for (const v of variants) order[v.tag] = fs.readdirSync(qdir(c)).filter((f) => f.startsWith(hashOf(keyOf(v.repo)))).map((f) => f.slice(f.indexOf(".tmp-") + 5)); } });
    c.eq("(setup) the survivor sorts first for the first repository and last for the second, in the directory as planted", variants.map((v) => order[v.tag].indexOf(v.survivor)), [0, 1]);
    const l = await list(c);
    dbg("list", l);
    const names = latchFiles(c);
    for (const v of variants) {
      const mine = names.filter((f) => f.startsWith(hashOf(keyOf(v.repo))));
      c.eq(`(${v.tag}) the repository is listed once and its only file is one final latch, no temp left`, [l.items.filter((i) => i.repoPath === v.repo).length, mine], [1, [`${hashOf(keyOf(v.repo))}.json`]]);
      c.eq(`(${v.tag}) the final latch holds the union of both temp files' tokens`, [...(tokensOf(c, `${hashOf(keyOf(v.repo))}.json`) ?? [])].sort(), [v.shared, v.foreign].sort());
    }
    c.eq("(zzzz) a lone temp whose suffix is not hex is not armed: the repository is not listed", itemOf(l, zzzz), undefined);
    c.eq("(zzzz) and it is left on disk byte for byte, as the only file for that repository", [names.filter((f) => f.startsWith(hashOf(keyOf(zzzz)))), fs.existsSync(path.join(qdir(c), zName)) ? fs.readFileSync(path.join(qdir(c), zName), "utf8") : undefined], [[zName], zBytes]);
    c.eq("(control) the same record under a hex suffix IS armed: the repository is listed once", l.items.filter((i) => i.repoPath === control).length, 1);
  }),
];
