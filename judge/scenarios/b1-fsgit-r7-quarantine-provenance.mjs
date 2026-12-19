// fs-git B1 round 7: merge-quarantine latches whose provenance is unknown, planted in the daemon's own home while it is stopped and read back over the clear-by-id refusal after the boot.
// Planted state, not a product route: the files are what an older daemon left behind (several tokens, a recorded key that is another repository's, no provenance marker).
import fs from "node:fs";
import path from "node:path";
import { realTmpdir } from "../lib/daemon.mjs";
import { clearId as clearById, dbg, hashOf, keyOf, latchFiles, list, plantAndBoot, qdir, unknownProvenanceRefusal as refusalText } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const foreignKey = (c, tag) => path.join(realTmpdir(), `judge-r7-foreign-${tag}-${path.basename(c.daemon.loomHome)}`);
const idOf = (repo) => hashOf(keyOf(repo));
const base = (repo, tag) => ({ repoPath: repo, branch: `${tag}-branch`, reason: `planted latch ${tag}`, enteredAt: Date.now(), tokens: ["tok-1", "tok-2"] });

export default [
  own("merge-quarantine-boot-refuses-a-clear-by-id-of-a-multi-token-latch-whose-recorded-key-is-another-repository-whether-the-key-is-one-field-or-a-list", "a latch with two tokens, no provenance marker and a recorded key that hashes to another repository is armed at boot and a clear by its bare id is refused naming that key, for a scalar key, a list-only key, a scalar equal to the repository's own key beside a foreign list entry, a leftover temp file and a safety temp file, while the same latch with a provenance marker or with one token is cleared by its id", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const repos = Object.fromEntries(["scalar", "bogusList", "list", "selfref", "tracked", "single", "tmp", "safety"].map((tag) => [tag, c.makeRepo()]));
    const foreign = Object.fromEntries(Object.keys(repos).map((tag) => [tag, foreignKey(c, tag)]));
    const files = {
      [`${idOf(repos.scalar)}.json`]: { ...base(repos.scalar, "scalar"), resolvedKey: "bogus-secondary-key-that-is-not-a-path" },
      [`${idOf(repos.bogusList)}.json`]: { ...base(repos.bogusList, "bogusList"), resolvedKeys: ["bogus-list-key-that-is-not-a-path"] },
      [`${idOf(repos.list)}.json`]: { ...base(repos.list, "list"), resolvedKeys: [foreign.list] },
      [`${idOf(repos.selfref)}.json`]: { ...base(repos.selfref, "selfref"), resolvedKey: keyOf(repos.selfref), resolvedKeys: [keyOf(repos.selfref), foreign.selfref] },
      [`${idOf(repos.tracked)}.json`]: { ...base(repos.tracked, "tracked"), resolvedKeys: [foreign.tracked], provenanceTracked: true },
      [`${idOf(repos.single)}.json`]: { ...base(repos.single, "single"), tokens: ["tok-1"], resolvedKeys: [foreign.single] },
      [`${idOf(repos.tmp)}.json.tmp-999`]: { ...base(repos.tmp, "tmp"), resolvedKeys: [foreign.tmp] },
      [`${idOf(repos.safety)}.json.tmp-safety-1-abcdef123456`]: { ...base(repos.safety, "safety"), resolvedKeys: [foreign.safety] },
    };
    await plantAndBoot(c, files);
    const l = await list(c);
    dbg("list", l);
    c.eq("(boot) every planted repository is listed once, each under its own id", l.items.map((i) => [i.repoPath, i.id]).sort(), Object.entries(repos).map(([, r]) => [r, idOf(r)]).sort());
    c.eq("(setup) the tracked and the single-token latches are in the directory as planted", [fs.existsSync(path.join(qdir(c), `${idOf(repos.tracked)}.json`)), fs.existsSync(path.join(qdir(c), `${idOf(repos.single)}.json`))], [true, true]);

    for (const [tag, keyPaths] of [["scalar", []], ["bogusList", []], ["list", [foreign.list]], ["selfref", [foreign.selfref]], ["tmp", [foreign.tmp]], ["safety", [foreign.safety]]]) {
      const r = await clearById(c, idOf(repos[tag]));
      dbg(tag, r.json);
      c.eq(`(${tag}) the bare-id clear is refused with the whole text that names the recorded key paths and nothing was cleared`, [r.status, r.json?.error, (await list(c)).items.some((i) => i.repoPath === repos[tag])], [400, refusalText(idOf(repos[tag]), repos[tag], keyPaths), true]);
    }
    for (const tag of ["tracked", "single"]) {
      const r = await clearById(c, idOf(repos[tag]));
      dbg(tag, r.json);
      c.eq(`(${tag}, control) the same latch is cleared by its bare id: lifted and gone from the list and the directory`, [r.status, r.json?.ok, r.json?.wasQuarantined, r.json?.liftedRepoPaths, (await list(c)).items.some((i) => i.repoPath === repos[tag]), latchFiles(c).includes(`${idOf(repos[tag])}.json`)], [200, true, true, [repos[tag]], false, false]);
    }
  }),
];
