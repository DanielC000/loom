// Card 6e50f704 — a folder or name that cannot be judged is never taken for Loom's own: over the scan limit,
// unreadable, an unknown kind of file, a name that is not UTF-8. Also an intent-to-add rename at a re-cut.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-pfu-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, put, read, setup, reuse, advanceMain } = f;
const { findInTheWay } = await import("../dist/git/forward-preflight.js");

const FOLDER = ".claude/skills/d";
const wt = mkdtempManaged("lm-pfuw-");
fs.mkdirSync(path.join(wt, FOLDER), { recursive: true });
/** A write that puts a file where the folder is; git ignores everything below the skills folder. */
const scan = (changePath = FOLDER) => findInTheWay({
  worktreePath: wt, changes: [{ path: changePath, oldMode: "000000", newMode: "100644" }], status: [],
  ignored: [".claude/skills/"], hidden: { assumeUnchanged: [], skipWorktree: new Set() }, refuseModified: true,
  loomOwned: (_p, kind) => kind !== "untracked",
});
const entry = (name, kind = "file") => ({ name, isFile: () => kind === "file", isDirectory: () => kind === "dir", isSymbolicLink: () => kind === "link" });
/** `scan()` while the folder's listing is `list()`. */
async function listing(list) {
  const real = fs.promises.readdir;
  let asked = 0;
  fs.promises.readdir = async () => { asked++; return list(); };
  try { return { found: await scan(), asked }; }
  finally { fs.promises.readdir = real; }
}
const unreadable = (r) => r.asked > 0 && r.found.length === 1 && r.found[0].path === FOLDER && r.found[0].kind === "unreadable";

{
  const r = await listing(() => [entry("a")]);
  check("(control) a folder of ignored files is Loom's to lose", r.asked > 0 && r.found.length === 0);
  const many = (n) => () => Array.from({ length: n }, (_, i) => entry(`f${i}`));
  check("(control) at the limit: still judged", (await listing(many(10_000))).found.length === 0);
  check("(over the limit) unreadable", unreadable(await listing(many(10_001))));
  check("(unreadable folder) unreadable", unreadable(await listing(() => { throw Object.assign(new Error("denied"), { code: "EACCES" }); })));
  check("(unknown kind of file) unreadable", unreadable(await listing(() => [entry("a"), entry("pipe", "other")])));
  check("(name not UTF-8) unreadable", unreadable(await listing(() => [entry("a"), entry("b\uFFFDc")])));
}
{
  // The lossy name cannot be looked up, so the folder it goes into is read instead.
  fs.mkdirSync(path.join(wt, ".claude/skills/odd"));
  const real = fs.promises.readdir;
  fs.promises.readdir = async () => [entry("x\uFFFDy")];
  let found;
  try { found = await scan(".claude/skills/odd/b\uFFFDc"); }
  finally { fs.promises.readdir = real; }
  check("(written name not UTF-8, another in the folder) blocks, never 'nothing there'", found.length === 1 && found[0].kind === "odd-name");
}
{
  const real = fs.lstatSync;
  fs.lstatSync = (p, ...rest) => {
    if (String(p).endsWith("locked")) throw Object.assign(new Error("denied"), { code: "EPERM" });
    return real(p, ...rest);
  };
  try {
    const found = await scan(".claude/skills/locked");
    check("(unreadable entry) unreadable", found.length === 1 && found[0].kind === "unreadable");
  } finally { fs.lstatSync = real; }
}
// An intent-to-add rename: `status` reports it in the second column, with the old path as one more field.
{
  const s = await setup({ ahead: false });
  fs.renameSync(path.join(s.wt, "a.txt"), path.join(s.wt, "c.txt"));
  git(s.wt, "add -N -- c.txt");
  put(s.wt, "b.txt", "EDIT\n"); advanceMain(s, "z.txt", "z\n");
  check("(precondition) git reports a rename in the second column", /R a\.txt -> c\.txt/.test(git(s.wt, "status --porcelain")));
  const r = await reuse(s);
  const named = (r.discardedOnRecut?.statusSummary ?? "").split("\n").sort();
  check(`(intent-to-add rename) re-cut, both names and the edit are listed: ${named.join(" ")}`, r.cutBaseAdvanced === true && named.join() === "a.txt,b.txt,c.txt" && read(s.wt, "a.txt") === "base-a\n");
}

process.exitCode = f.failureCount() ? 1 : 0;
f.finish();
