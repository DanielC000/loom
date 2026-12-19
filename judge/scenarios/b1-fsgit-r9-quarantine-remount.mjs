// fs-git B1 round 9: torn latch files of a registered repository that is missing at boot, then mounted again, and of a folder whose key walks up to a repository that is not registered.
// Planted state, not a product route: the judge writes the latch files into the stopped daemon's home and moves repositories away and back while it is stopped. The daemon's answer is read over GET /internal/merge-quarantine/list and the latch directory.
import fs from "node:fs";
import path from "node:path";
import { dbg, hashOf, itemOf, keyOf, latchFiles, list, newRepo, plantAndBoot, qdir } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const read = (c, name) => { try { return fs.readFileSync(path.join(qdir(c), name), "utf8"); } catch { return undefined; } };
const json = (c, name) => { try { return JSON.parse(read(c, name)); } catch { return undefined; } };

/** R is a repository, X a repository of its own inside it and T a plain folder inside it, all registered; X is moved away while the daemon is stopped. */
async function triple(c) {
  const repo = c.makeRepo();
  const nested = path.join(repo, "nested");
  newRepo(nested);
  const subdir = path.join(repo, "teamA");
  fs.mkdirSync(subdir, { recursive: true });
  fs.writeFileSync(path.join(subdir, "note.txt"), "teamA\n");
  const parked = `${repo}-parked`;
  c._cleanup.push(parked);
  for (const p of [repo, subdir, nested]) await c.project(undefined, { repoPath: p });
  const tBytes = JSON.stringify({ repoPath: subdir, branch: "t-branch", reason: "T's own genuine final", enteredAt: Date.now(), tokens: ["t-token"] }, null, 2) + "\n";
  return { repo, nested, subdir, parked, xHash: hashOf(keyOf(nested)), tName: `${hashOf(keyOf(repo))}.json`, tBytes };
}
const mount = async (c, t) => { await c.daemon.stop({ keep: true }); fs.renameSync(t.parked, t.nested); await c.daemon.start(); };

export default [
  own("merge-quarantine-boot-converges-a-torn-latch-of-a-repository-once-it-is-mounted-again-and-leaves-the-genuine-latch-of-its-plain-folder-untouched", "a torn final latch of a registered repository X that is missing at boot is left as written beside the byte-identical genuine latch of a plain folder T of the enclosing repository; once X is mounted again the same file is consumed in place into a valid latch naming X, no second file for X appears, X is held at its own key, T's file is still byte for byte as planted, and a further boot changes no file", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    const t = await triple(c);
    const xName = `${t.xHash}.json`;
    await plantAndBoot(c, { [t.tName]: t.tBytes, [xName]: "{" }, { between: () => fs.renameSync(t.nested, t.parked) });
    c.eq("(boot 1, X parked) T's file is byte for byte as planted and X's torn file is left as written", [read(c, t.tName), read(c, xName)], [t.tBytes, "{"]);
    await mount(c, t);
    const l2 = await list(c);
    dbg("boot 2", l2);
    c.eq("(boot 2, X mounted) X's torn file is consumed in place: the same single file, now valid and naming X", [json(c, xName)?.repoPath, latchFiles(c).filter((f) => f.startsWith(t.xHash))], [t.nested, [xName]]);
    c.eq("(boot 2) X is held at its own key and listed once, and T's file is still byte for byte as planted", [l2.items.filter((i) => i.repoPath === t.nested).length, itemOf(l2, t.nested)?.id, read(c, t.tName)], [1, t.xHash, t.tBytes]);
    const filesAfter2 = latchFiles(c);
    await c.daemon.restart();
    c.eq("(boot 3) no file appears or goes and T's file is still byte for byte as planted", [latchFiles(c), read(c, t.tName)], [filesAfter2, t.tBytes]);
  }),

  own("merge-quarantine-boot-leaves-a-torn-temp-latch-of-a-repository-that-stays-missing-and-the-genuine-latch-of-its-plain-folder-as-they-are-over-three-boots", "a torn temp latch of a registered repository X that stays missing, beside the genuine latch of a plain folder T of the enclosing repository, is left as written and the directory does not change over three boots, T's file staying byte for byte as planted", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    const t = await triple(c);
    const xTmp = `${t.xHash}.json.tmp-999-feedbead`;
    await plantAndBoot(c, { [t.tName]: t.tBytes, [xTmp]: "" }, { between: () => fs.renameSync(t.nested, t.parked) });
    const after1 = latchFiles(c);
    c.eq("(boot 1) T's file is byte for byte as planted and X's torn temp file is still there", [read(c, t.tName), after1.includes(xTmp)], [t.tBytes, true]);
    const held = async (label) => {
      const l = await list(c);
      dbg(label, l);
      const x = itemOf(l, t.nested);
      c.eq(`(${label}) X is listed as one placeholder at its own hash and T as its own genuine latch, nothing else`, [x?.id, x?.ids, x?.placeholder, x?.registered, itemOf(l, t.subdir)?.id, itemOf(l, t.subdir)?.placeholder, l.items.length], [t.xHash, [t.xHash], true, true, hashOf(keyOf(t.repo)), false, 2]);
    };
    await c.daemon.restart();
    const after2 = latchFiles(c);
    await c.daemon.restart();
    c.eq("(boots 2 and 3, X still missing) the directory is the same after each boot", [after2, latchFiles(c)], [after1, after1]);
    c.eq("(boot 3) T's file is still byte for byte as planted and X's torn temp file is unchanged", [read(c, t.tName), read(c, xTmp)], [t.tBytes, ""]);
    await held("boot 3 list");
  }),

  own("merge-quarantine-boot-heals-a-torn-final-latch-named-at-its-own-repository-s-key-in-place-without-leaving-a-second-file", "a torn final latch file named at the key of a registered repository that is present is rewritten in place at boot into a placeholder latch naming that repository, the repository is held, and after a restart there is still exactly one file for its key", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    const repo = c.makeRepo();
    await c.project(undefined, { repoPath: repo });
    const name = `${hashOf(keyOf(repo))}.json`;
    await plantAndBoot(c, { [name]: "{" });
    const l = await list(c);
    dbg("boot", l);
    c.eq("(boot) the file still exists, now valid and naming the repository as a placeholder, and the repository is held as one", [json(c, name)?.repoPath, json(c, name)?.placeholder, itemOf(l, repo)?.placeholder], [repo, true, true]);
    await c.daemon.restart();
    c.eq("(restart) there is still exactly one file for that key", latchFiles(c).filter((f) => f.startsWith(hashOf(keyOf(repo)))), [name]);
  }),

  own("merge-quarantine-boot-attributes-a-torn-latch-at-the-key-of-a-repository-that-is-not-registered-to-the-missing-folder-inside-it-and-holds-no-unrelated-repository", "a torn latch file named at the key of a real repository Y that is not registered is attributed at boot to the registered folder X of Y that is missing, listed as a placeholder for X, and an unrelated registered repository Z is not held", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    const y = c.makeRepo();
    const x = path.join(y, "sub");
    fs.mkdirSync(x, { recursive: true });
    fs.writeFileSync(path.join(x, "note.txt"), "sub\n");
    const z = c.makeRepo();
    await c.project(undefined, { repoPath: x });
    await c.project(undefined, { repoPath: z });
    const name = `${hashOf(keyOf(y))}.json`;
    await plantAndBoot(c, { [name]: "{" }, { between: () => fs.rmSync(x, { recursive: true, force: true }) });
    const l = await list(c);
    dbg("boot", l);
    c.eq("(setup) X is gone and Y, the repository its key walks up to, is not a registered project", [fs.existsSync(x), (await c.api.get("/api/projects")).json.some((p) => p.repoPath === y)], [false, false]);
    c.eq("(boot) the torn latch is attributed to X, listed as a placeholder for it, and Z is not held", [itemOf(l, x)?.placeholder, itemOf(l, x)?.registered, itemOf(l, z), l.items.length], [true, true, undefined, 1]);
  }),
];
