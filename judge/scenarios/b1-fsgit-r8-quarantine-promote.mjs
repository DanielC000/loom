// fs-git B1 round 8: a latch of a repository Y that records the key of a second, missing repository W stays armed at W's key after the boot promotes a leftover temp file of it to the repository's own latch file.
// Planted state, not a product route: the judge writes the temp and final files into the stopped daemon's home (LEGACY-shaped: a scalar recorded key, no provenance marker, as an older build wrote them)
// and reads what is armed from GET /internal/merge-quarantine/list (the `ids` of an item are the file ids of every key it is armed at), POST /internal/merge-quarantine/clear-by-path and the latch directory.
import fs from "node:fs";
import path from "node:path";
import { blockedText, clearPath, dbg, hashOf, keyOf, latchFiles, list, plantAndBoot, readLatch } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

/** The key of a path that does not exist: the real path of the scenario's own temp root with the name appended (the daemon's own key for it is proven by the ids the scenario reads). */
const ghostKey = (root, name) => {
  const k = path.join(fs.realpathSync.native(root), name);
  return process.platform === "win32" ? k.toLowerCase() : k;
};
const idsOf = (l, repoPath) => [...(l.items.find((i) => i.repoPath === repoPath)?.ids ?? [])].sort();
const sorted = (...keys) => keys.map(hashOf).sort();

export default [
  own("merge-quarantine-boot-keeps-a-latch-armed-at-the-key-of-a-missing-repository-it-records-after-promoting-a-leftover-temp-file-of-it-over-three-boots", "a latch of a repository that records the key of a missing repository W stays armed at W's key, listed under the same ids, on the boot and on two later boots, whether the record sits in a leftover temp file alone, in a temp file of a registered repository, in two sibling temp files recording two different missing repositories, or in a final file beside an unrelated temp file, and a clear of W is answered as held by the repository's latch", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const tag = path.basename(c.daemon.loomHome);
    const mk = (label) => {
      const y = c.makeRepo();
      return { label, y, ky: keyOf(y), hash: hashOf(keyOf(y)), w1: ghostKey(c.daemon.root, `judge-r8-w1-${label}-${tag}`), w2: ghostKey(c.daemon.root, `judge-r8-w2-${label}-${tag}`) };
    };
    const cases = Object.fromEntries(["control", "oneTmp", "registered", "twoTmps", "jsonPlusTmp", "oneTmpTwoKeys"].map((l) => [l, mk(l)]));
    const rec = (x, tokens, extra) => ({ repoPath: x.y, branch: "y-branch", reason: `planted latch of ${x.label}`, enteredAt: Date.now(), tokens, ...extra });
    await c.project(undefined, { repoPath: cases.registered.y });
    const f = c.makeRepo();
    await c.project(undefined, { repoPath: f });
    const declined = { ...mk("declined"), f, kf: keyOf(f) };
    await c.project(undefined, { repoPath: declined.y });
    const files = {
      [`${cases.control.hash}.json`]: rec(cases.control, ["a1"], { resolvedKey: cases.control.w1 }),
      [`${cases.oneTmp.hash}.json.tmp-111111`]: rec(cases.oneTmp, ["a1"], { resolvedKey: cases.oneTmp.w1 }),
      [`${cases.registered.hash}.json.tmp-111111`]: rec(cases.registered, ["a1"], { resolvedKey: cases.registered.w1 }),
      [`${cases.twoTmps.hash}.json.tmp-111111`]: rec(cases.twoTmps, ["a1"], { enteredAt: Date.now() - 1000, resolvedKey: cases.twoTmps.w1 }),
      [`${cases.twoTmps.hash}.json.tmp-222222`]: rec(cases.twoTmps, ["a2"], { resolvedKey: cases.twoTmps.w2 }),
      [`${cases.oneTmpTwoKeys.hash}.json.tmp-444444`]: rec(cases.oneTmpTwoKeys, ["a1"], { resolvedKey: cases.oneTmpTwoKeys.w1, resolvedKeys: [cases.oneTmpTwoKeys.w1, cases.oneTmpTwoKeys.w2] }),
      [`${hashOf(declined.kf)}.json`]: { repoPath: f, branch: "f-branch", reason: "genuine latch of a registered repository", enteredAt: Date.now(), tokens: ["f1"] },
      [`${declined.hash}.json.tmp-555555`]: rec(declined, ["a1"], { resolvedKey: declined.kf }),
      [`${cases.jsonPlusTmp.hash}.json`]: rec(cases.jsonPlusTmp, ["a1"], { enteredAt: Date.now() - 120000, resolvedKey: cases.jsonPlusTmp.w1 }),
      [`${cases.jsonPlusTmp.hash}.json.tmp-333333`]: { ...rec(cases.jsonPlusTmp, ["stale-token"], { enteredAt: Date.now() - 60000 }), branch: "y-branch-STALE", reason: "harmless leftover residue, no recorded key of its own" },
    };
    const expected = { control: sorted(cases.control.ky, cases.control.w1), oneTmp: sorted(cases.oneTmp.ky, cases.oneTmp.w1), registered: sorted(cases.registered.ky, cases.registered.w1), twoTmps: sorted(cases.twoTmps.ky, cases.twoTmps.w1, cases.twoTmps.w2), jsonPlusTmp: sorted(cases.jsonPlusTmp.ky, cases.jsonPlusTmp.w1), oneTmpTwoKeys: sorted(cases.oneTmpTwoKeys.ky, cases.oneTmpTwoKeys.w1, cases.oneTmpTwoKeys.w2) };
    await plantAndBoot(c, files);
    for (const boot of ["boot", "reboot 1", "reboot 2"]) {
      if (boot !== "boot") await c.daemon.restart();
      const l = await list(c);
      dbg(boot, l);
      for (const x of Object.values(cases)) c.eq(`(${boot}, ${x.label}) the latch is listed once, armed at its own key and at the key of each missing repository it records`, [l.items.filter((i) => i.repoPath === x.y).length, idsOf(l, x.y)], [1, expected[x.label]]);
    }
    dbg("declinedLatch", readLatch(c, `${declined.hash}.json`));
    c.eq("(promoted, declined) a temp file of a registered repository whose own latch declines the claim keeps its key as the scalar", [readLatch(c, `${declined.hash}.json`)?.resolvedKey, readLatch(c, `${declined.hash}.json`)?.resolvedKeys], [declined.kf, undefined]);
    dbg("files", latchFiles(c).map((f) => [f, readLatch(c, f)]));
    c.eq("(promoted) the single temp file's promoted final still records the missing repository's key, not its own, in the scalar and the list field", [readLatch(c, `${cases.oneTmp.hash}.json`)?.resolvedKey, readLatch(c, `${cases.oneTmp.hash}.json`)?.resolvedKeys], [cases.oneTmp.w1, [cases.oneTmp.w1]]);
    c.eq("(promoted, two keys) the promoted final of a temp file recording two missing folders still lists both of them", [...(readLatch(c, `${cases.oneTmpTwoKeys.hash}.json`)?.resolvedKeys ?? [])].sort(), [cases.oneTmpTwoKeys.w1, cases.oneTmpTwoKeys.w2].sort());
    c.eq("(promoted, registered) the same holds for the registered repository", [readLatch(c, `${cases.registered.hash}.json`)?.resolvedKey, readLatch(c, `${cases.registered.hash}.json`)?.resolvedKeys], [cases.registered.w1, [cases.registered.w1]]);
    const l = await list(c);
    for (const [x, w, which] of [[cases.twoTmps, cases.twoTmps.w1, "W1"], [cases.twoTmps, cases.twoTmps.w2, "W2"], [cases.oneTmp, cases.oneTmp.w1, "W1"]]) {
      const held = await clearPath(c, w);
      dbg(`clear ${x.label} ${which}`, held);
      c.eq(`(${x.label}) a clear of the missing repository ${which} is answered as quarantined by the repository's latch and lifts nothing`, [held.ok, held.wasQuarantined, held.stillQuarantined, held.liftedRepoPaths, held.reason], [true, false, true, [], blockedText(x.y, l.items.find((i) => i.repoPath === x.y)?.id)]);
    }
    c.eq("(setup) the missing repositories do not exist", Object.values(cases).flatMap((x) => [x.w1, x.w2]).filter((k) => fs.existsSync(k)), []);
  }),
];
