// fs-git B1 round 8: the merge-quarantine safety-copy residue stays bounded and no token is lost across reboots, for latch files the judge PLANTS in the daemon's own home.
// Planted state, not a product route: two registered folders X and Y of one repository W are missing at boot (so both walk up to W's key K), X has its latch at K's file and Y a leftover temp file of it,
// and W has a stale-named latch of its own. What is on disk after each boot is read from the latch directory.
import fs from "node:fs";
import path from "node:path";
import { dbg, hashOf, keyOf, latchFiles, list, plantAndBoot, qdir } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const BOOTS = 6;
const SAFETY_TMP = /\.json\.tmp-safety-\d+-[0-9a-f]+$/;
const TOKENS = ["X-tok", "Y-tok", "W-tok"];

const tokensOnDisk = (c) => {
  const found = new Set();
  for (const f of latchFiles(c)) {
    try { for (const t of JSON.parse(fs.readFileSync(path.join(qdir(c), f), "utf8"))?.tokens ?? []) found.add(t); } catch { /* an unparsable file holds no token the judge can read */ }
  }
  return found;
};

function bounded(id, registered) {
  const withW = registered.includes("W");
  return own(id, `${withW ? "with" : "without"} the enclosing repository registered, two missing registered folders sharing its key and a stale-named latch of the repository itself keep every planted token on disk and at most one safety copy through ${BOOTS} boots, with the planted files' layout and the listed repositories unchanged`, ["daemon boot (merge quarantine)"], async (c) => {
    const w = c.makeRepo();
    const paths = { W: w, X: path.join(w, "gone-subdir"), Y: path.join(w, "gone-two") };
    for (const k of ["X", "Y"]) fs.mkdirSync(paths[k], { recursive: true });
    for (const k of registered) await c.project(undefined, { repoPath: paths[k] });
    const K = keyOf(w);
    const rec = (repoPath, token, extra = {}) => ({ repoPath, branch: `b-${token}`, reason: "planted latch", enteredAt: Date.now(), tokens: [token], ...extra });
    const planted = { [`${hashOf(K)}.json`]: rec(paths.X, "X-tok", { resolvedKey: K }), [`${hashOf(K)}.json.tmp-99999`]: rec(paths.Y, "Y-tok", { resolvedKey: K }), [`${"f".repeat(24)}.json`]: rec(paths.W, "W-tok") };
    const counts = [];
    const listed = [];
    const layout = [];
    for (let boot = 1; boot <= BOOTS; boot++) {
      if (boot === 1) {
        let before;
        await plantAndBoot(c, planted, { between: () => { for (const k of ["X", "Y"]) fs.rmSync(paths[k], { recursive: true, force: true }); before = [TOKENS.filter((t) => !tokensOnDisk(c).has(t)), fs.existsSync(paths.X), fs.existsSync(paths.Y)]; } });
        c.eq("(setup) before the first boot all three planted tokens are on disk and the two folders are gone", before, [[], false, false]);
      } else await c.daemon.restart();
      const names = latchFiles(c);
      const safety = names.filter((f) => SAFETY_TMP.test(f)).length;
      counts.push(safety);
      layout.push([safety, names.includes(`${"f".repeat(24)}.json`)]);
      dbg(`boot ${boot}`, names.map((f) => [f, JSON.parse(fs.readFileSync(path.join(qdir(c), f), "utf8")).tokens]));
      c.eq(`(boot ${boot}) every planted token is still in some file`, TOKENS.filter((t) => !tokensOnDisk(c).has(t)), []);
      const l = await list(c);
      dbg(`list ${boot}`, l.items.map((i) => [i.repoPath, i.ids.length, i.placeholder, i.registered]));
      listed.push(l.items.map((i) => i.repoPath).sort());
    }
    dbg("safety counts", counts);
    c.eq("(bounded) there is never more than one safety copy after a boot", counts.filter((n) => n > 1), []);
    const expectedListed = (withW ? [paths.X, paths.Y] : [paths.W, paths.X, paths.Y]).sort();
    c.eq("(listed) the same repositories are listed after every boot: the missing folders, and the enclosing repository too when it is not registered", listed.map((l) => JSON.stringify(l)), listed.map(() => JSON.stringify(expectedListed)));
    c.eq(`(layout) after every boot ${withW ? "no safety copy exists and the stale-named latch of the registered repository is left where it was" : "exactly one safety copy exists and the stale-named latch has been moved away"}`, layout.filter(([n, stale]) => n !== (withW ? 0 : 1) || stale !== withW), []);
  });
}

export default [
  bounded("merge-quarantine-boot-keeps-every-token-and-at-most-one-safety-copy-over-six-boots-when-two-missing-folders-share-the-key-of-an-unregistered-repository", ["X", "Y"]),
  bounded("merge-quarantine-boot-keeps-every-token-and-at-most-one-safety-copy-over-six-boots-when-two-missing-folders-share-the-key-of-a-registered-repository", ["W", "X", "Y"]),
];
