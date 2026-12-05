// fs-git B1 round 9: corrupt safety-copy temp latches (`<hash>.json.tmp-safety-<pid>-<hex>`) of registered repositories, read at boot.
// Planted state, not a product route: the judge writes the files into the stopped daemon's home, puts a directory where a latch file would be written, and moves repositories away while the daemon is stopped.
// The daemon's answer is read over GET /internal/merge-quarantine/list, POST /internal/merge-quarantine/clear-by-path and the latch directory.
import fs from "node:fs";
import path from "node:path";
import { clearPath, dbg, hashOf, itemOf, keyOf, latchFiles, list, newRepo, plantAndBoot, qdir } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const RESIDUE = "tmp-safety-999999-abc123";
const residueName = (key) => `${hashOf(key)}.json.${RESIDUE}`;
const held = (l, repo) => itemOf(l, repo) !== undefined;

export default [
  own("merge-quarantine-boot-keeps-a-repository-held-and-its-corrupt-safety-copy-on-disk-when-the-latch-file-cannot-be-written", "a registered repository with a corrupt safety copy whose own latch file name is taken by a directory is held at boot although the latch cannot be written, the corrupt safety copy is left on disk and the directory is still a directory", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    const t = c.makeRepo();
    await c.project(undefined, { repoPath: t });
    const finalName = `${hashOf(keyOf(t))}.json`;
    const residue = residueName(keyOf(t));
    await plantAndBoot(c, { [residue]: "{ torn" }, { between: () => fs.mkdirSync(path.join(qdir(c), finalName)) });
    const l = await list(c);
    dbg("list", l);
    c.eq("(boot) T is held although its latch could not be written", held(l, t), true);
    c.eq("(boot) the corrupt safety copy is still on disk, byte for byte", fs.existsSync(path.join(qdir(c), residue)) ? fs.readFileSync(path.join(qdir(c), residue), "utf8") : undefined, "{ torn");
    c.eq("(boot) the name of the latch file is still a directory, so the write really could not happen", fs.statSync(path.join(qdir(c), finalName)).isDirectory(), true);
  }),

  own("merge-quarantine-boot-keeps-a-repository-held-after-clearing-the-unrelated-missing-entry-that-occupies-its-key-and-has-a-corrupt-safety-copy", "a registered repository sub whose key is held by the latch of a different missing repository X, and whose own corrupt safety copy sits beside it, is held at boot, is still held after X is cleared by its path, and is still held after a restart", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const repo = c.makeRepo();
    const sub = path.join(repo, "sub");
    newRepo(sub);
    const x = c.makeRepo();
    const parked = `${x}-parked`;
    c._cleanup.push(parked);
    for (const p of [repo, sub, x]) await c.project(undefined, { repoPath: p });
    const ksub = keyOf(sub);
    const xRecord = { repoPath: x, branch: "x-branch", reason: "X degraded-occupies sub's own key", enteredAt: Date.now() - 120000, tokens: ["token-x"], resolvedKey: ksub };
    await plantAndBoot(c, { [`${hashOf(ksub)}.json`]: xRecord, [residueName(ksub)]: "{ torn" }, { between: () => fs.renameSync(x, parked) });
    const l = await list(c);
    dbg("list", l);
    const subItem = (l) => l.items.find((i) => i.repoPath === sub);
    c.eq("(boot) X and sub are both held, sub as a placeholder that names the corrupt safety copy among the files it needs", [l.items.map((i) => i.repoPath).sort(), subItem(l)?.placeholder, subItem(l)?.orphanLatchFiles], [[x, sub].sort(), true, [residueName(ksub)]]);
    const cleared = await clearPath(c, x);
    dbg("clear x", cleared);
    const after = await list(c);
    dbg("after clear", after);
    c.eq("(clear X) only sub is held now, in the same process", [after.items.map((i) => i.repoPath), subItem(after)?.placeholder], [[sub], true]);
    await c.daemon.restart();
    const again = await list(c);
    dbg("restart", again);
    c.eq("(restart) sub is still held, as a placeholder: clearing the unrelated entry did not unblock it for good", [again.items.map((i) => i.repoPath), subItem(again)?.placeholder], [[sub], true]);
  }),

  own("merge-quarantine-boot-diverts-a-corrupt-safety-copy-at-an-unregistered-repository-s-key-to-each-of-its-two-missing-registered-folders-and-writes-nothing", "a corrupt safety copy named at the key of a real repository Y that is not registered, whose two registered folders a and b are both missing, is attributed at boot to each of them as a placeholder that is not armed under any walked-up key, and nothing else is written to the directory", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    const y = c.makeRepo();
    const [w1, w2] = ["a", "b"].map((n) => path.join(y, n));
    for (const w of [w1, w2]) { fs.mkdirSync(w, { recursive: true }); fs.writeFileSync(path.join(w, "note.txt"), "w\n"); await c.project(undefined, { repoPath: w }); }
    const residue = residueName(keyOf(y));
    await plantAndBoot(c, { [residue]: "{ torn" }, { between: () => { for (const w of [w1, w2]) fs.rmSync(w, { recursive: true, force: true }); } });
    const l = await list(c);
    dbg("list", l);
    for (const w of [w1, w2]) {
      c.eq(`(boot) ${path.basename(w)} is held as a placeholder with the whole reason that it is not armed under any walked-up key`, [itemOf(l, w)?.placeholder, itemOf(l, w)?.reason], [true, `boot found a CORRUPT/unreadable SAFETY-TMP residue (${residue}) matching this repo's hash, while ${w} did not currently resolve — fail-closed rather than risk discarding a real quarantine, but not armed under any walked-up key`]);
    }
    c.eq("(boot) no file was written: only the corrupt safety copy is in the directory", latchFiles(c), [residue]);
  }),
];
