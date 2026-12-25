// Card 4c31cc0a — before a re-cut resets a retained worktree, Loom saves what the reset discards, byte for byte, and
// does not reset when it cannot. Real git, asserting bytes.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-rcc-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, put, read, commit, head, hasMain, advanceMain, setup, reuse, seedSubmodule } = f;
const { bash } = await import("./_follow-bash.mjs");
const { canonicalGit } = await import("../dist/git/bounded.js");
const { saveRecutCopy, listRecutCopies, RECUT_COPY_LIMITS } = await import("../dist/git/recut-copy.js");
const { PROJECTS_WORK_ROOT } = await import("../dist/paths.js");

const fresh = (opts = {}) => setup({ ...opts, ahead: false });
const whyOf = (r) => r.staleBase?.notForwarded?.why ?? r.recutBlocked?.why ?? "";
const remedyOf = (r) => r.staleBase?.notForwarded?.remedy ?? r.recutBlocked?.remedy ?? "";
const cardKey = (s) => path.basename(s.wt);
const cardDir = (s) => path.join(PROJECTS_WORK_ROOT, "pFWD", "recut-copies", cardKey(s));
const entries = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
const bytes = (file) => { try { return fs.readFileSync(file); } catch { return null; } };
const same = (a, b) => a !== null && b !== null && a.equals(b);
const blob = (s, rev) => execFileSync("git", ["cat-file", "blob", rev], { cwd: s.wt });
const reuseWith = (s, { intercept, limits } = {}) => {
  const gitFactory = intercept && ((p, ms) => {
    const real = canonicalGit(p, ms, undefined, undefined, undefined, s.repo);
    return { raw: (a) => intercept(a.join(" "), p) ?? real.raw(a) };
  });
  return f.createWorktree(s.repo, "pFWD", s.task, f.noProvision, undefined, undefined, { gitFactory, recutCopyLimits: limits });
};
const quiet = async (fn) => {
  const warn = console.warn;
  console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
};

// ── everything a reset discards, saved byte for byte ────────────────────────────────────────────────
{
  const BIN = Buffer.from([0, 1, 2, 255, 254, 13, 10, 0]);
  const s = await fresh({ seed: (repo) => {
    for (const [n, body] of [["both.txt", "one\ntwo\n"], ["del.txt", "x\n"], ["ren.txt", "rename me\n"], ["mode.sh", "m\n"],["crlf.txt", "a\r\nb\r\n"], ["f.flt", "k\n"]]) put(repo, n, body);
    put(repo, "bin.dat", Buffer.from([0, 9, 9]));
    put(repo, ".gitattributes", "*.flt filter=strip\ncrlf.txt text\n");
    git(repo, "config filter.strip.clean \"grep -v SECRET\"");
    git(repo, "add -A"); git(repo, "commit -qm seed");
  } });
  git(s.repo, "config core.autocrlf true");
  put(s.wt, "both.txt", "one staged\ntwo\n"); git(s.wt, "add both.txt"); put(s.wt, "both.txt", "one staged\ntwo unstaged\n");
  put(s.wt, "bin.dat", BIN); git(s.wt, "add bin.dat"); put(s.wt, "bin.dat", Buffer.concat([BIN, BIN]));
  fs.rmSync(path.join(s.wt, "del.txt"));
  git(s.wt, "mv ren.txt sub-ren.txt");
  git(s.wt, "update-index --chmod=+x mode.sh");
  put(s.wt, "ita.txt", "intent to add\n"); git(s.wt, "add -N ita.txt");
  put(s.wt, "new/staged.txt", "staged new\n"); git(s.wt, "add new/staged.txt");
  put(s.wt, "crlf.txt", "a\r\nb edited\nc\r\n");
  put(s.wt, "f.flt", "k\nSECRET line\nedit\n");
  put(s.wt, "untracked.txt", "survives\n");
  const kept = ["both.txt", "bin.dat", "sub-ren.txt", "mode.sh", "ita.txt", "new/staged.txt", "crlf.txt", "f.flt"];
  const before = new Map(kept.map((n) => [n, bytes(path.join(s.wt, n))]));
  const staged = new Map(["both.txt", "bin.dat"].map((n) => [n, blob(s, `:${n}`)]));
  advanceMain(s);

  const r = await reuse(s);
  const dir = r.discardedOnRecut?.copy;
  check(`(all kinds) re-cut, with a copy: ${dir ?? whyOf(r)}`, r.cutBaseAdvanced === true && hasMain(s) && !!dir && path.dirname(dir) === cardDir(s));
  check("(all kinds) the reset did discard the edits", read(s.wt, "both.txt")?.startsWith("one\r\n") === true || read(s.wt, "both.txt") === "one\ntwo\n");
  for (const n of kept) check(`(all kinds) ${n} saved byte for byte`, !!dir && same(bytes(path.join(dir, "files", n)), before.get(n)));
  for (const [n, body] of staged) check(`(all kinds) staged ${n} saved byte for byte`, !!dir && same(bytes(path.join(dir, "index", n)), body));
  check("(all kinds) no staged file for `add -N`", !!dir && bytes(path.join(dir, "index", "ita.txt")) === null);
  const manifest = dir ? JSON.parse(read(dir, "manifest.json") ?? "{}") : {};
  const of = (n) => manifest.paths?.find((p) => p.path === n);
  check("(all kinds) deletion and the rename's old name are recorded", of("del.txt")?.kind === "deleted" && of("ren.txt")?.kind === "deleted");
  check("(all kinds) the mode change is recorded", of("mode.sh")?.index?.[0]?.mode === "100755");
  check("(all kinds) no incomplete mark, and the untracked file stays", !!dir && !entries(dir).includes("INCOMPLETE") && read(s.wt, "untracked.txt") === "survives\n");
  // Restore: copying files/ back gives the bytes that were there.
  if (dir) fs.cpSync(path.join(dir, "files"), s.wt, { recursive: true });
  check("(all kinds) copying files/ back restores every byte", kept.every((n) => same(bytes(path.join(s.wt, n)), before.get(n))));

  // Every later start names the copies, also with nothing to discard.
  git(s.wt, "reset -q --hard"); fs.rmSync(path.join(s.wt, "untracked.txt"));
  for (const n of ["ita.txt", "new/staged.txt", "sub-ren.txt"]) fs.rmSync(path.join(s.wt, n), { force: true });
  const again = await reuse(s);
  check(`(later start) names the one copy: ${JSON.stringify(again.recutCopies)}`, again.discardedOnRecut === undefined && again.recutCopies?.count === 1 && again.recutCopies.folder === path.dirname(dir ?? ""));
  put(s.wt, "a.txt", "SECOND\n");
  const third = await reuse(s);
  check("(second copy) counted, each in the folder named", third.recutCopies?.count === 2 && third.recutCopies.folder === path.dirname(third.discardedOnRecut?.copy ?? ""));
}

// ── a write that fails: nothing is reset ────────────────────────────────────────────────────────────
for (const how of ["a file in the way", "a link in the way"]) {
  const s = await fresh();
  put(s.wt, "a.txt", "EDIT\n"); advanceMain(s);
  const elsewhere = path.join(PROJECTS_WORK_ROOT, "..", `elsewhere-${cardKey(s)}`);
  fs.mkdirSync(elsewhere, { recursive: true });
  const at = cardDir(s);
  fs.mkdirSync(path.dirname(at), { recursive: true });
  if (how === "a file in the way") fs.writeFileSync(at, "x");
  else fs.symlinkSync(elsewhere, at, "junction");
  const before = head(s.wt);
  const r = await quiet(() => reuse(s));
  check(`(${how}) not reset: ${whyOf(r).slice(0, 160)}`, read(s.wt, "a.txt") === "EDIT\n" && head(s.wt) === before && r.cutBaseAdvanced === false && /could not save a copy/.test(whyOf(r)));
  check(`(${how}) nothing written through it`, entries(elsewhere).length === 0 && r.discardedOnRecut === undefined);
}

// ── each limit blocks, names its numbers, and the remedy leads out ──────────────────────────────────
for (const [label, limits, says] of [
  ["files", { ...RECUT_COPY_LIMITS, files: 1 }, /2 files would be discarded, over the limit of 1 files/],
  ["bytes", { ...RECUT_COPY_LIMITS, bytes: 8 }, /over the limit of 0\.0 MB/],
  ["copies", { ...RECUT_COPY_LIMITS, copies: 0 }, /already has 0 copies, the limit is 0; they are in .*recut-copies/],
]) {
  const s = await fresh();
  put(s.wt, "a.txt", "EDIT of a\n"); put(s.wt, "b.txt", "EDIT of b\n"); advanceMain(s, "c.txt", "MAIN-c\n");
  const before = head(s.wt);
  const r = await quiet(() => reuseWith(s, { limits }));
  check(`(limit ${label}) not reset, no copy left: ${whyOf(r).slice(0, 200)}`, read(s.wt, "a.txt") === "EDIT of a\n" && head(s.wt) === before && says.test(whyOf(r)) && entries(cardDir(s)).length === 0);
  const command = /run `([^`]+)`/.exec(remedyOf(r))?.[1];
  const ran = command ? bash(s.wt, command) : { status: 99, stderr: "no command" };
  const after = await reuseWith(s, { limits });
  check(`(limit ${label}) following the remedy leads out: ${ran.status} ${ran.stderr ?? ""}${whyOf(after)}`,
    ran.status === 0 && whyOf(after) === "" && hasMain(s) && read(s.wt, "a.txt") === "EDIT of a\n" && read(s.wt, "b.txt") === "EDIT of b\n");
}

// ── a read that fails is never "nothing to save"; a change under the copy stops the reset ───────────
for (const [label, act] of [
  ["the index listing fails", () => Promise.reject(new Error("simulated listing timeout"))],
  ["a file is saved meanwhile", (s) => { put(s.wt, "a.txt", "SAVED MEANWHILE\n"); return null; }],
]) {
  const s = await fresh();
  put(s.wt, "a.txt", "EDIT\n"); advanceMain(s);
  const before = head(s.wt);
  let copying = false;
  let listings = 0;
  // `rev-parse HEAD` in the worktree is the copy's first call; it then lists the index to copy and to read back.
  const at = label === "a file is saved meanwhile" ? 2 : 1;
  const intercept = (a, p) => {
    if (a === "rev-parse HEAD" && path.resolve(p) === path.resolve(s.wt)) copying = true;
    return copying && a === "ls-files -s -z" && ++listings === at ? act(s) : null;
  };
  const r = await quiet(() => reuseWith(s, { intercept }));
  check(`(${label}) not reset: ${whyOf(r).slice(0, 160)}`, listings >= at && head(s.wt) === before && r.cutBaseAdvanced === false && /could not save a copy/.test(whyOf(r)));
  check(`(${label}) the edit stands, no copy left`, read(s.wt, "a.txt") === (at === 2 ? "SAVED MEANWHILE\n" : "EDIT\n") && entries(cardDir(s)).length === 0);
}

// ── a reset that stops half way names the folder ────────────────────────────────────────────────────
{
  const s = await fresh();
  put(s.wt, "a.txt", "EDIT\n"); advanceMain(s);
  let threw = null;
  await quiet(async () => {
    try { await reuseWith(s, { intercept: (a) => (a.startsWith("read-tree ") ? Promise.reject(new Error("simulated half reset")) : null) }); }
    catch (e) { threw = e; }
  });
  check(`(reset fails) the error names the folder: ${threw?.message}`, (threw?.message ?? "").includes(path.join(cardDir(s), path.sep)));
  const after = await reuse(s);
  // The second start had the same content to save, so it named the first copy again.
  check("(reset fails) the next start still names the copy, and made no second one", after.recutCopies?.count === 1 && path.dirname(after.discardedOnRecut?.copy ?? "") === after.recutCopies.folder);
}

// ── an unfinished copy is never named or counted ────────────────────────────────────────────────────
{
  const place = { root: PROJECTS_WORK_ROOT, projectId: "pFWD", cardKey: "unfinished" };
  const dir = path.join(PROJECTS_WORK_ROOT, "pFWD", "recut-copies", "unfinished");
  // Names of the form Loom makes, so that only what the folders hold keeps them out.
  const [marked, noManifest, done] = ["20260101T000000000Z-aaaaaa", "20260102T000000000Z-bbbbbb", "20260103T000000000Z-cccccc"];
  put(dir, `${marked}/INCOMPLETE`, "x"); put(dir, `${marked}/manifest.json`, "{}"); put(dir, `${noManifest}/files/a.txt`, "a");
  check("(unfinished) neither is listed", (await listRecutCopies(place)) === undefined);
  put(dir, `${done}/manifest.json`, "{}");
  check("(unfinished) a finished one beside them is", (await listRecutCopies(place))?.count === 1);
}

// ── what is not an ordinary file is never opened ────────────────────────────────────────────────────
{
  const s = await fresh();
  const raw = (a) => canonicalGit(s.wt, 30_000, undefined, undefined, undefined, s.repo).raw(a);
  const save = async (paths, status = []) => {
    try {
      return (await saveRecutCopy({ root: PROJECTS_WORK_ROOT, projectId: "pFWD", cardKey: cardKey(s), worktreePath: s.wt, branch: s.branch,
        head: "h", mainSha: "m", paths, raw, readStatus: async () => status, readBlobs: async () => [] })).dir;
    } catch (e) { return `refused: ${e.message}`; }
  };
  fs.rmSync(path.join(s.wt, "a.txt")); put(s.wt, "a.txt/inside.txt", "x\n");
  check("(folder at a file) refused", /not an ordinary file \(a folder\)/.test(await save(["a.txt"])));
  fs.rmSync(path.join(s.wt, "a.txt"), { recursive: true }); fs.symlinkSync(path.join(s.wt, "..", "nowhere"), path.join(s.wt, "a.txt"), "junction");
  check("(link at a file) refused", /not an ordinary file \(a link\)/.test(await save(["a.txt"])));
  check("(link as a parent folder) refused", /stands where a folder belongs/.test(await save(["a.txt/inside.txt"])));
  check("(missing, not reported deleted) refused", /was not found, though git does not report it deleted/.test(await save(["nothing.txt"])));
  check("(name not valid UTF-8) refused", /cannot be read as it is on disk/.test(await save(["bad\uFFFD.txt"])));
  if (process.platform === "win32") {
    check("(two names that differ only in case) refused", /EEXIST/.test(await save(["b.txt", "B.TXT"])));
  } else {
    execFileSync("mkfifo", [path.join(s.wt, "pipe")]);
    check("(FIFO at a file) refused at once", /not an ordinary file \(a special file\)/.test(await save(["pipe"])));
  }
  check("(refused) no copy left", entries(cardDir(s)).length === 0);
}

// ── a staged submodule pointer ──────────────────────────────────────────────────────────────────────
{
  const s = await fresh({ seed: seedSubmodule });
  const moved = head(s.repo);
  git(s.wt, `update-index --cacheinfo 160000,${moved},sub`);
  advanceMain(s);
  const r = await reuse(s);
  const manifest = r.discardedOnRecut?.copy ? JSON.parse(read(r.discardedOnRecut.copy, "manifest.json") ?? "{}") : {};
  check(`(submodule pointer) its sha is recorded: ${whyOf(r)}`, manifest.paths?.find((p) => p.path === "sub")?.index?.[0]?.sha === moved);
}

process.exitCode = f.failureCount() ? 1 : 0;
f.finish();
