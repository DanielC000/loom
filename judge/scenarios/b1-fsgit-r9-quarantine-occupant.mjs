// fs-git B1 round 9: a registered repository D whose folder is gone and whose latch file also carries a token its in-memory entry never read, beside the latch of a real repository Z that names D's key in its list field, cleared while the daemon runs.
// Planted state, not a product route: LEGACY-shaped latch files (a recorded key, no provenance marker) written into the stopped daemon's home, and one of them rewritten while the daemon runs. The daemon's answer is read over GET /internal/merge-quarantine/list, POST /internal/merge-quarantine/clear, POST /internal/merge-quarantine/clear-by-path and the latch directory.
import fs from "node:fs";
import path from "node:path";
import { clearPath, dbg, hashOf, itemOf, keyOf, latchFiles, list, plantAndBoot, qdir } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const bytes = (o) => JSON.stringify(o, null, 2) + "\n";

/** D and Z are real repositories registered as projects, D's latch name sorts before Z's so D is read first (the scenario reads the directory to confirm it), and D is moved away while the daemon is stopped. */
async function pair(c, tag) {
  const [one, other] = [c.makeRepo(), c.makeRepo()];
  const [d, z] = hashOf(keyOf(one)) < hashOf(keyOf(other)) ? [one, other] : [other, one];
  const parked = `${d}-parked`;
  c._cleanup.push(parked);
  const [pz, pd] = [await c.project(undefined, { repoPath: z }), await c.project(undefined, { repoPath: d })];
  const k2 = keyOf(d);
  return { tag, z, d, parked, pd, pz, k2, dName: `${hashOf(k2)}.json`, zName: `${hashOf(keyOf(z))}.json` };
}
const dRecord = (p, tokens) => ({ repoPath: p.d, branch: "d-branch", reason: "D's own raise", enteredAt: Date.now() - 10000, tokens, resolvedKey: p.k2 });
const zRecord = (p) => ({ repoPath: p.z, branch: "z-branch", reason: "Z's own raise", enteredAt: Date.now(), tokens: ["z-token"], resolvedKey: p.k2 });

export default [
  own("merge-quarantine-clear-of-a-missing-repository-releases-its-latch-file-although-a-token-in-it-is-uncovered-while-a-real-repository-naming-its-key-stays-held", "a registered repository D whose folder is gone, read before a real repository Z whose latch names D's key in its list field, is held at its own latch beside Z's; once D's latch file also holds a token the daemon never read, a clear of D by its project or by its path still removes D's file, and after a restart Z is still held and D is not, as it is when D's file holds nothing uncovered", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const cases = { byPath: await pair(c, "path"), reporting: await pair(c, "rep"), control: await pair(c, "ctl") };
    const files = {};
    for (const p of Object.values(cases)) {
      files[p.dName] = dRecord(p, ["d-token"]);
      files[p.zName] = zRecord(p);
    }
    const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    let names;
    await plantAndBoot(c, sorted, { between: () => { names = fs.readdirSync(qdir(c)); Object.values(cases).forEach((p) => fs.renameSync(p.d, p.parked)); } });
    for (const [tag, p] of Object.entries(cases)) c.eq(`(${tag}) D's latch file is read before Z's: it comes first in the directory`, names.indexOf(p.dName) < names.indexOf(p.zName), true);
    const l = await list(c);
    dbg("list", l);
    for (const [tag, p] of Object.entries(cases)) {
      c.eq(`(${tag}, boot) D and Z are both held, each listed once, D at its own latch id`, [itemOf(l, p.d)?.id, itemOf(l, p.z)?.registered, l.items.filter((i) => i.repoPath === p.d || i.repoPath === p.z).length], [hashOf(p.k2), true, 2]);
      c.eq(`(${tag}, boot) D's own latch file is in the directory before the clear`, latchFiles(c).includes(p.dName), true);
    }
    // The daemon holds D's entry in memory with the one token it read; a second token is written to the file behind its back.
    for (const tag of ["byPath", "reporting"]) fs.writeFileSync(path.join(qdir(c), cases[tag].dName), bytes(dRecord(cases[tag], ["d-token", "late-token"])));
    const done = {
      byPath: await clearPath(c, cases.byPath.d),
      reporting: (await c.api.post("/internal/merge-quarantine/clear", { projectId: cases.reporting.pd.id })).json,
      control: await clearPath(c, cases.control.d),
    };
    dbg("cleared", done);
    for (const [tag, p] of Object.entries(cases)) {
      c.eq(`(${tag}, clear) the clear answers that D was held, and D's own latch file is gone`, [done[tag].wasQuarantined, latchFiles(c).includes(p.dName)], [true, false]);
    }
    await c.daemon.restart();
    const after = await list(c);
    dbg("after restart", after);
    for (const [tag, p] of Object.entries(cases)) {
      c.eq(`(${tag}, restart) Z is still held and D is not listed`, [itemOf(after, p.z)?.repoPath, itemOf(after, p.d)], [p.z, undefined]);
      c.eq(`(${tag}, restart) no file of the directory still holds D's token`, latchFiles(c).flatMap((f) => { try { return JSON.parse(fs.readFileSync(path.join(qdir(c), f), "utf8")).tokens ?? []; } catch { return []; } }).filter((t) => t === "d-token" || t === "late-token"), []);
    }
  }),
];
