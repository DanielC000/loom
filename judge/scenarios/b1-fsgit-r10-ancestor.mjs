// fs-git B1 round 10: a torn latch filed at the key of a repository Y that is not registered, claimed by registered folders inside Y that are missing at the first boot and are mounted as repositories of their own for the next two.
// Planted state, not a product route: the judge writes the torn file into the stopped daemon's home and removes and re-creates the folders while it is stopped. The daemon's answer is read over GET /internal/merge-quarantine/list and the latch directory;
// a graduation of an entry needs a query of the repository, which no route does, so the judge never queries the folders.
import fs from "node:fs";
import path from "node:path";
import { dbg, hashOf, itemOf, keyOf, latchFiles, list, newRepo, plantAndBoot, qdir } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const CASES = {
  json: { id: "merge-quarantine-boot-keeps-a-torn-latch-at-an-unregistered-repository-s-key-held-for-the-missing-folder-inside-it-through-two-more-boots-after-the-folder-became-a-repository", title: "a torn final latch at the key of an unregistered repository Y is held for the registered folder inside Y that is missing at the first boot, and still after it is mounted as a repository of its own, for two more boots; an unrelated repository is never held and the torn file stays as written", names: ["a"], tmp: false },
  tmp: { id: "merge-quarantine-boot-keeps-a-torn-temp-latch-at-an-unregistered-repository-s-key-held-for-the-missing-folder-inside-it-and-leaves-the-file-as-written", title: "a torn temp latch at the key of an unregistered repository Y is held for the registered folder inside Y that is missing at the first boot, and still after it is mounted as a repository of its own; an unrelated repository is never held and the temp file stays as written", names: ["a"], tmp: true },
  twoUp: { id: "merge-quarantine-boot-keeps-a-torn-latch-at-an-unregistered-repository-s-key-held-for-a-folder-two-levels-below-it-once-its-parent-is-a-repository-of-its-own", title: "a torn final latch at the key of an unregistered repository Y is held for the registered folder two levels below Y that is missing at the first boot, and still after its parent is mounted as a repository of its own; an unrelated repository is never held", names: ["a", "b"], nested: true, tmp: false },
  multi: { id: "merge-quarantine-boot-holds-every-registered-folder-that-claims-a-torn-latch-at-an-unregistered-repository-s-key-and-not-just-the-first", title: "a torn final latch at the key of an unregistered repository Y is held for BOTH registered folders inside Y that are missing at the first boot, and for both after they are mounted as repositories of their own; an unrelated repository is never held", names: ["a", "b"], tmp: false },
};

const scenario = ({ id, title, names, nested, tmp }) => own(id, title, ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
  const y = c.makeRepo();
  const z = c.makeRepo();
  const dirs = nested ? [path.join(y, "a", "b")] : names.map((n) => path.join(y, n));
  for (const d of dirs) fs.mkdirSync(d, { recursive: true });
  for (const d of [...dirs, z]) await c.project(undefined, { repoPath: d });
  const file = tmp ? `${hashOf(keyOf(y))}.json.tmp-999-feedbead` : `${hashOf(keyOf(y))}.json`;
  const content = tmp ? "" : "{";
  const read = () => { try { return fs.readFileSync(path.join(qdir(c), file), "utf8"); } catch { return undefined; } };
  await plantAndBoot(c, { [file]: content }, { between: () => { for (const d of nested ? [path.join(y, "a")] : dirs) fs.rmSync(d, { recursive: true, force: true }); } });
  const state = async (label) => {
    const l = await list(c);
    dbg(label, l);
    const items = dirs.map((d) => itemOf(l, d));
    c.eq(`(${label}) every claiming folder is listed once as a placeholder bound to its project, the unrelated repository is not held, and nothing else is listed`, [l.items.length, items.map((i) => [i?.placeholder, i?.registered]), itemOf(l, z)], [dirs.length, dirs.map(() => [true, true]), undefined]);
    c.eq(`(${label}) the torn file is left as written and is the only file`, [read(), latchFiles(c)], [content, [file]]);
  };
  c.eq("(setup) the claiming folders are gone before the first boot's answer is read", dirs.map((d) => fs.existsSync(d)), dirs.map(() => false));
  await state("boot 1, folders missing");
  await c.daemon.stop({ keep: true });
  const mounted = nested ? [path.join(y, "a")] : dirs;
  for (const d of mounted) newRepo(d);
  if (nested) fs.mkdirSync(dirs[0], { recursive: true });
  await c.daemon.start();
  c.eq("(setup) the folder that became a repository has its own key different from Y's, and a claiming folder is a plain subfolder of it when the claim is two levels below Y", [mounted.map((d) => keyOf(d) !== keyOf(y) && fs.existsSync(path.join(d, ".git"))), dirs.map((d) => fs.existsSync(d) && (mounted.includes(d) || !fs.existsSync(path.join(d, ".git"))))], [mounted.map(() => true), dirs.map(() => true)]);
  await state("boot 2, folders mounted");
  await c.daemon.restart();
  await state("boot 3, folders mounted");
});

export default Object.values(CASES).map(scenario);
