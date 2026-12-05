// fs-git B1 round 7: merge-quarantine latch files of a registered repository X that is missing while the daemon boots (so its key walks up to the enclosing repository R's key), beside the genuine latch of a plain folder T of R.
// Planted state, not a product route: the judge writes the latch files into the stopped daemon's home and moves X away. The daemon's answer is read over GET /internal/merge-quarantine/list, POST /internal/merge-quarantine/clear-by-path and the latch directory.
import fs from "node:fs";
import path from "node:path";
import { blockedText, clearId, clearPath, dbg, hashOf, itemOf, keyOf, latchFiles, list, newRepo, plantAndBoot, qdir } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

/** R is a repository, X a repository of its own inside it and T a plain folder inside it; the projects are registered in `order`. */
async function triple(c, order = ["repo", "subdir", "nested"]) {
  const repo = c.makeRepo();
  const nested = path.join(repo, "nested");
  newRepo(nested);
  const subdir = path.join(repo, "teamA");
  fs.mkdirSync(subdir, { recursive: true });
  fs.writeFileSync(path.join(subdir, "note.txt"), "teamA\n");
  const parked = `${repo}-parked`;
  c._cleanup.push(parked);
  const t = { repo, nested, subdir, parked, kr: keyOf(repo), xHash: hashOf(keyOf(nested)) };
  for (const name of order) await c.project(undefined, { repoPath: t[name] });
  return t;
}
const park = (t) => fs.renameSync(t.nested, t.parked);
const finalOf = (t, extra) => ({ repoPath: t.subdir, branch: "t-branch", reason: "T's own genuine final", enteredAt: Date.now(), tokens: ["t-token"], ...extra });
const read = (c, name) => { try { return fs.readFileSync(path.join(qdir(c), name), "utf8"); } catch { return null; } };

export default [
  own("merge-quarantine-boot-keeps-the-latch-of-a-plain-folder-untouched-when-a-missing-sibling-repository-of-the-same-enclosing-repository-has-a-torn-latch", "a genuine latch of a plain folder T, filed at its enclosing repository's key, stays byte for byte as it was, listed with its own fields and tokens' owner, on the boot and on a later boot, when a registered repository X inside the same enclosing repository is missing and has a torn final latch or a torn temp latch of its own, which are left untouched on disk and listed separately as a placeholder for X", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    const final = await triple(c);
    const temp = await triple(c);
    const tFinal = finalOf(final);
    const tTemp = finalOf(temp);
    const xFinalName = `${final.xHash}.json`;
    const xTmpName = `${temp.xHash}.json.tmp-999-feedbead`;
    await plantAndBoot(c, { [`${hashOf(final.kr)}.json`]: tFinal, [`${hashOf(temp.kr)}.json`]: tTemp, [xFinalName]: "{", [xTmpName]: "" }, { between: () => { park(final); park(temp); } });
    const asWritten = (entry) => JSON.stringify(entry, null, 2) + "\n";
    const planted = { final: asWritten(tFinal), temp: asWritten(tTemp) };
    for (const boot of ["boot", "restart"]) {
      if (boot === "restart") await c.daemon.restart();
      const l = await list(c);
      dbg(boot, l);
      for (const [tag, t, tEntry, xName] of [["final", final, tFinal, xFinalName], ["temp", temp, tTemp, xTmpName]]) {
        c.eq(`(${boot}, ${tag}) T's latch is byte for byte as planted`, read(c, `${hashOf(t.kr)}.json`), planted[tag]);
        const tItem = itemOf(l, t.subdir);
        c.eq(`(${boot}, ${tag}) T is listed with its own branch and reason, armed at the enclosing repository's key, bound to its project`, [tItem?.id, tItem?.ids, tItem?.branch, tItem?.reason, tItem?.placeholder, tItem?.registered], [hashOf(t.kr), [hashOf(t.kr)], tEntry.branch, tEntry.reason, false, true]);
        const xItem = itemOf(l, t.nested);
        const what = xName === xFinalName ? `quarantine latch (${xName})` : `torn-write quarantine latch (${xName})`;
        c.eq(`(${boot}, ${tag}) X's torn file is left as written and X is listed as a placeholder at its own hash with the whole not-walked-up reason`, [read(c, xName), xItem?.id, xItem?.ids, xItem?.branch, xItem?.placeholder, xItem?.registered, xItem?.reason], [xName === xFinalName ? "{" : "", t.xHash, [t.xHash], "(unknown — corrupt boot-time latch)", true, true, `boot found a CORRUPT/unparsable ${what} matching this repo's hash, while ${t.nested} did not currently resolve — fail-closed rather than risk discarding a real quarantine, but not armed under any walked-up key`]);
      }
    }
    for (const [tag, t] of [["final", final], ["temp", temp]]) {
      const held = await clearPath(c, t.repo);
      dbg(`${tag} held`, held);
      c.eq(`(${tag}) the enclosing repository is held by T's latch alone: a clear of it lifts nothing and names T's latch`, [held.ok, held.wasQuarantined, held.stillQuarantined, held.liftedRepoPaths, held.reason], [true, false, true, [], blockedText(t.subdir, hashOf(t.kr))]);
    }
  }),

  own("merge-quarantine-clear-of-a-missing-repository-s-torn-latch-lifts-it-and-its-file-for-good-by-path-or-by-id", "a torn latch of a registered repository that is missing at boot is listed as a placeholder for it and is lifted by a clear by the repository's path or by the latch id, the torn file is swept, and a later boot lists nothing for it", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const cases = {};
    for (const how of ["path", "id"]) {
      const repo = c.makeRepo();
      const nested = path.join(repo, "nested");
      newRepo(nested);
      await c.project(undefined, { repoPath: repo });
      await c.project(undefined, { repoPath: nested });
      const parked = `${repo}-parked`;
      c._cleanup.push(parked);
      cases[how] = { repo, nested, parked, xHash: hashOf(keyOf(nested)) };
    }
    await plantAndBoot(c, Object.fromEntries(Object.values(cases).map((t) => [`${t.xHash}.json`, "{"])), { between: () => Object.values(cases).forEach(park) });
    const l = await list(c);
    dbg("list", l);
    c.eq("(boot) a placeholder is listed for each missing repository", l.items.map((i) => [i.repoPath, i.placeholder]).sort(), Object.values(cases).map((t) => [t.nested, true]).sort());
    for (const [how, t] of Object.entries(cases)) {
      const cleared = how === "path" ? await clearPath(c, t.nested) : (await clearId(c, t.xHash)).json;
      dbg(`cleared by ${how}`, cleared);
      c.eq(`(by ${how}) the clear lifts the placeholder`, [cleared.ok, cleared.wasQuarantined, cleared.liftedRepoPaths], [true, true, [t.nested]]);
      c.eq(`(by ${how}) the repository is no longer listed and its torn file is gone`, [itemOf(await list(c), t.nested), latchFiles(c).includes(`${t.xHash}.json`)], [undefined, false]);
    }
    await c.daemon.restart();
    c.eq("(restart) nothing is listed and the latch directory is empty", [(await list(c)).items, latchFiles(c)], [[], []]);
  }),

  own("merge-quarantine-boot-attributes-a-torn-latch-at-the-enclosing-repository-s-key-to-the-plain-folder-whichever-order-the-projects-were-registered-in", "a torn latch file filed at the key of a repository R is attributed at boot to the registered plain folder T of R, and never to the registered repository X inside R that is missing, whether X was registered before or after T", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    const cases = { "T then X": await triple(c, ["repo", "subdir", "nested"]), "X then T": await triple(c, ["repo", "nested", "subdir"]) };
    const listed = (await c.api.get("/api/projects")).json.map((p) => p.repoPath);
    for (const [order, t, want] of [["T then X", cases["T then X"], ["repo", "subdir", "nested"]], ["X then T", cases["X then T"], ["repo", "nested", "subdir"]]]) {
      c.eq(`(setup, ${order}) the project list gives the three projects in the order they were registered, so X really is read ${order === "T then X" ? "after" : "before"} T`, listed.filter((p) => want.some((k) => t[k] === p)), want.map((k) => t[k]));
    }
    await plantAndBoot(c, Object.fromEntries(Object.values(cases).map((t) => [`${hashOf(t.kr)}.json`, "not json"])), { between: () => Object.values(cases).forEach(park) });
    const l = await list(c);
    dbg("list", l);
    for (const [order, t] of Object.entries(cases)) {
      const item = itemOf(l, t.subdir);
      c.eq(`(${order}) the torn latch is a placeholder of the plain folder at the enclosing key and the missing repository is not listed`, [l.items.length, item?.id, item?.ids, item?.branch, item?.placeholder, item?.registered, item?.reason, itemOf(l, t.nested)], [2, hashOf(t.kr), [hashOf(t.kr)], "(unknown — corrupt boot-time latch)", true, true, `boot found a CORRUPT/unparsable quarantine latch (${hashOf(t.kr)}.json) matching this repo's hash — fail-closed rather than risk discarding a real quarantine`, undefined]);
    }
  }),
];
