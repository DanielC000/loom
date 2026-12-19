// fs-git B1 round 25: the 7d767b90 shapes the earlier rounds left unbuilt (TS test merge-quarantine-7d767b90-pending-clear-kept-latch-disclosure L66-L112): 3 claimants, the two-file shapes (json+tmp, json+safety-tmp) and the clear by project for every shape.
// Planted state, not a product route: the torn latch files are written into the stopped daemon's home and the registered folders of Y are removed while it is down; Y is a real repository that is not registered. The daemon's answer is read over POST /internal/merge-quarantine/clear-by-path and /clear, GET /internal/merge-quarantine/list and the latch directory.
// The TS test clears paths[0] (w1); this scenario clears the LAST folder (the claimants are symmetric, but it is an action difference). The TS in-process activeMergeQuarantineFor reads (L99, L105) are answered by the list read (STAND-IN: the list shows what is quarantined, not a refused merge).
import { cleared, clearPath, dbg, latchFiles, list, read, setupMissingFolders, sharedLatchKeptReason, TORN_SHAPES } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const fileOfKind = Object.fromEntries(TORN_SHAPES.map(([kind, fileOf]) => [kind, fileOf]));
const SHAPES = [
  ...TORN_SHAPES.map(([kind]) => [kind, (hash) => [fileOfKind[kind](hash)]]),
  ["json-and-tmp", (hash) => [fileOfKind.json(hash), fileOfKind.tmp(hash)]],
  ["json-and-safety-tmp", (hash) => [fileOfKind.json(hash), fileOfKind["safety-tmp"](hash)]],
];
const BUILT = new Set(["by-path:json:2", "by-path:tmp:2", "by-path:safety-tmp:2", "by-project:json:2"]);
const ROUTES = {
  "by-path": { covers: ["POST /internal/merge-quarantine/clear-by-path", "GET /internal/merge-quarantine/list"], clear: (c, t, w) => clearPath(c, w) },
  "by-project": { covers: ["POST /internal/merge-quarantine/clear", "GET /internal/merge-quarantine/list"], clear: async (c, t, w) => (await c.api.post("/internal/merge-quarantine/clear", { projectId: t.projects[`w${t.ws.indexOf(w) + 1}`].id })).json },
};
const FOLDERS = ["w1", "w2", "w3"];

const scenario = (route, [kind, filesOf], count) => own(
  `merge-quarantine-clear-${route}-of-the-last-of-${count}-missing-folders-sharing-torn-${kind}-latch-files-keeps-them-and-all-return-on-a-restart`,
  `a clear ${route.replace("-", " ")} of the last of ${count} missing folders sharing torn ${kind} latch file(s) keeps every file, lists only that folder as lifted and all return after a restart`,
  ROUTES[route].covers,
  async (c) => {
    const t = await setupMissingFolders(c, count, [...FOLDERS.slice(0, count), "z"], filesOf);
    const last = t.ws[count - 1];
    const others = t.ws.slice(0, count - 1);
    const files = [...t.files].sort();
    const listed = t.files.map(() => [true, true]);
    const boot = await list(c);
    dbg("boot", boot);
    c.eq(`(boot, PLANTED ${kind}) every missing folder is listed once per torn file as a placeholder; the enclosing and the unrelated repository are not`, [...t.ws.map((w) => cleared(boot, w)), cleared(boot, t.y), cleared(boot, t.z)], [...t.ws.map(() => listed), [], []]);
    c.eq("(boot) every torn file is left as written and they are the only files in the latch directory", [files.map((f) => read(c, f)), latchFiles(c)], [files.map(() => "{"), files]);

    const one = await ROUTES[route].clear(c, t, last);
    dbg("clear last", one);
    c.eq("(clear last alone) the answer says the shared file is kept and names every other folder as still referencing it", [one.ok, one.latchKept, one.referencingRepoPaths], [true, true, others]);
    c.eq("(clear last alone) the whole liftedRepoPaths is the cleared folder alone", one.liftedRepoPaths, [last]);
    c.eq("(clear last alone) the whole reason says the cleared folder shares the file and MAY RE-DIVERT, naming every other folder", one.reason, sharedLatchKeptReason(...others));
    const after = await list(c);
    c.eq("(clear last alone) every file survives unchanged, every other folder is still listed and the cleared one is not", [files.map((f) => read(c, f)), latchFiles(c), ...t.ws.map((w) => cleared(after, w))], [files.map(() => "{"), files, ...others.map(() => listed), []]);

    await c.daemon.restart();
    const back = await list(c);
    dbg("restart", back);
    c.eq("(after a restart) every folder is listed again, once per torn file: one clear of one claimant does not outlive a restart", t.ws.map((w) => cleared(back, w)), t.ws.map(() => listed));
    c.eq("(after a restart) the files are unchanged and are the only files in the latch directory", [files.map((f) => read(c, f)), latchFiles(c)], [files.map(() => "{"), files]);
  },
);

export default Object.keys(ROUTES).flatMap((route) => SHAPES.flatMap((shape) => [2, 3].filter((count) => !BUILT.has(`${route}:${shape[0]}:${count}`)).map((count) => scenario(route, shape, count))));
