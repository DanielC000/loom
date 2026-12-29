import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// The review diff asks for a patch only when the changed files are small enough, and sends one only when it is
// small enough (docs/decisions/037f646f). Real git on temp repos; small limits through the deps seam.
// Run: 1) build daemon, 2) node test/worker-diff-limits.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { commitAll } from "./_git-commit.mjs";

process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-wdl-home-${Date.now()}-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });

const W = await import("../dist/git/worktrees.js");
const B = await import("../dist/git/bounded.js");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
// A row whose call throws is a FAIL of that row, never the end of the file.
const row = async (name, fn) => { try { await fn(); } catch (e) { check(`${name} threw: ${e.message.slice(0, 200)}`, false); } };
const GIT_ID = "-c user.email=wdl@loom -c user.name=wdl";
const HUGE = { contentBytes: 1e12, patchBytes: 1e12 };

const sfx = `${Date.now()}-${process.pid}`;
const repo = path.join(os.tmpdir(), `loom-wdl-repo-${sfx}`);
const cleanup = [repo, process.env.LOOM_HOME];
let db;

/** A git seam that records every call, and can be made to fail one. */
function spy(fail = () => false) {
  const calls = [];
  const gitFactory = (p, ms) => {
    const g = B.boundedSimpleGit(p, ms);
    const wrap = (name) => async (a) => {
      calls.push([name, ...a]);
      if (fail(name, a)) throw new Error("made to fail");
      return g[name](a);
    };
    return { raw: wrap("raw"), diff: wrap("diff"), diffSummary: wrap("diffSummary") };
  };
  // The sizes are asked for on stdin, past the git seam.
  const asked = [];
  const objectSizes = async (cwd, names) => {
    asked.push(...names);
    if (fail("objectSizes", names)) throw new Error("made to fail");
    return B.readCanonicalObjectSizes(cwd, repo, names, 30_000);
  };
  // A patch call: `diff` itself, or a raw `diff` that asks for no listing.
  const patches = () => calls.filter(([name, ...a]) => isPatch(name, a));
  return { gitFactory, objectSizes, deps: { gitFactory, objectSizes }, calls, asked, patches };
}
const isPatch = (name, a) => name === "diff" || (name === "raw" && a.includes("diff") && !a.some((x) => ["--raw", "--numstat", "--name-status", "--name-only"].includes(x)));

const omitted = (d, reason) => !!d && d.patch === "" && d.patchOmitted?.reason === reason;
// What one changed file adds beside its content: 300 bytes and four times its old and new path.
const header = (from, to = from) => 300 + 4 * (from + to);
const counts = (d) => d && [d.filesChanged, d.insertions, d.deletions].join("/");

try {
  fs.mkdirSync(repo, { recursive: true });
  execSync(`git init -q && git config user.email wdl@loom && git config user.name wdl && git config core.autocrlf false`, { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "# v1\n");
  fs.writeFileSync(path.join(repo, "gone.txt"), "g".repeat(999) + "\n");
  fs.writeFileSync(path.join(repo, "old name.txt"), "r".repeat(499) + "\n");
  commitAll(repo, "init", GIT_ID);

  check("the two limits are 32 MiB of changed files and 8 MiB of patch",
    W.WORKER_DIFF_LIMITS?.contentBytes === 32 * 1024 * 1024 &&W.WORKER_DIFF_LIMITS?.patchBytes === 8 * 1024 * 1024);

  // One worker branch: a modified, a deleted, a renamed and an added file, committed.
  const { worktreePath, branch } = await W.createWorktree(repo, "projWDL", `limits-${sfx}`);
  cleanup.push(worktreePath);
  fs.writeFileSync(path.join(worktreePath, "README.md"), "# v2\n");
  fs.rmSync(path.join(worktreePath, "gone.txt"));
  fs.renameSync(path.join(worktreePath, "old name.txt"), path.join(worktreePath, "new name.txt"));
  fs.writeFileSync(path.join(worktreePath, "added é.txt"), "a".repeat(1999) + "\n");
  commitAll(worktreePath, "work", GIT_ID);
  // old + new: README 5+5, gone 1000+0, added 0+2000. The pure rename prints no content and counts 0. Headers, by
  // path length in bytes: README.md 9, gone.txt 8, old name.txt → new name.txt 12 and 12, "added é.txt" 12.
  const CONTENT = 5 + 5 + 1000 + 2000 + header(9) + header(8) + header(12, 12) + header(12); // 3010 + 1528 = 4538
  const MERGED = 3000 + header(10); // landed.txt: 3380

  const live = { branch, worktreePath };
  const committed = { branch, worktreePath: null };

  // ── A third stage: a branch already squash-merged and deleted.
  const m = await W.createWorktree(repo, "projWDL", `merged-${sfx}`);
  cleanup.push(m.worktreePath);
  fs.writeFileSync(path.join(m.worktreePath, "landed.txt"), "l".repeat(2999) + "\n");
  commitAll(m.worktreePath, "landed", GIT_ID);
  const merge = await W.mergeBranch(repo, m.branch, "Landed task");
  check("setup: squash merge", merge.ok === true);
  await W.removeWorktree(repo, m.worktreePath);
  await W.deleteBranch(repo, m.branch);
  const merged = { branch: m.branch, worktreePath: null };
  // The live worktree carries an uncommitted edit on top.
  fs.writeFileSync(path.join(worktreePath, "README.md"), "# v3\n");

  // ── Under both limits the answer is what git itself prints: nothing added, nothing changed.
  await row("same answer", async () => {
    const wt = B.boundedSimpleGit(worktreePath, 30_000);
    const main = B.boundedSimpleGit(repo, 30_000);
    const base = (await main.raw(["merge-base", "HEAD", `refs/heads/${branch}`])).trim();
    const want = async (g, range, patch, flag) => {
      const s = await g.diffSummary([range]);
      return JSON.stringify({ filesChanged: s.files.length, insertions: s.insertions, deletions: s.deletions, patch, ...flag });
    };
    const d1 = await W.workerDiff(repo, live);
    check("(same) live worktree", JSON.stringify(d1) === await want(wt, base, await wt.diff([base]), { uncommitted: true }));
    const d2 = await W.workerDiff(repo, committed);
    const b2 = await W.diffBranch(repo, branch, "HEAD", {});
    check("(same) committed branch", JSON.stringify(d2) === JSON.stringify(b2) && b2.patch.includes("added é.txt"));
    const d3 = await W.workerDiff(repo, merged);
    const range = `${merge.sha}^..${merge.sha}`;
    check("(same) merged branch", JSON.stringify({ ...d3 }) === await want(main, range, await main.diff([range]), { merged: true }));
  });

  // ── Changed files over the first limit: the patch is never asked for. All three stages.
  for (const [name, opts, flag, size] of [["live", live, "uncommitted", CONTENT], ["committed", committed, undefined, CONTENT], ["merged", merged, "merged", MERGED]]) {
    await row(`files limit, ${name}`, async () => {
      const full = await W.workerDiff(repo, opts, { limits: HUGE });
      const s = spy();
      const d = await W.workerDiff(repo, opts, { ...s.deps, limits: { contentBytes: size - 1, patchBytes: 1e12 } });
      check(`(files limit, ${name}) no patch, and it says which limit, how much and the limit`,
        omitted(d, "files-too-large") && d.patchOmitted.bytes === size && d.patchOmitted.limitBytes === size - 1);
      check(`(files limit, ${name}) git was never asked for a patch`, s.calls.length > 0 && s.patches().length === 0);
      check(`(files limit, ${name}) the counts are the full diff's`, counts(d) === counts(full) && full.patch.length > 0);
      check(`(files limit, ${name}) stays in its stage`, !!d && (!flag || d[flag] === true));
      const at = await W.workerDiff(repo, opts, { limits: { contentBytes: size, patchBytes: 1e12 } });
      check(`(files limit, ${name}) exactly at the limit is sent`, !!at && at.patch === full.patch && !at.patchOmitted);

      const bytes = Buffer.byteLength(full.patch, "utf8");
      const over = await W.workerDiff(repo, opts, { limits: { contentBytes: 1e12, patchBytes: bytes - 1 } });
      check(`(patch limit, ${name}) a patch over the limit is not sent`,
        omitted(over, "patch-too-large") && over.patchOmitted.bytes === bytes && over.patchOmitted.limitBytes === bytes - 1 && counts(over) === counts(full));
      const exact = await W.workerDiff(repo, opts, { limits: { contentBytes: 1e12, patchBytes: bytes } });
      check(`(patch limit, ${name}) exactly at the limit is sent`, !!exact && exact.patch === full.patch && !exact.patchOmitted);
    });

    // ── A size that could not be read is not "too large", and no patch is asked for.
    await row(`unread size, ${name}`, async () => {
      const listing = (flag) => (n, a) => n === "raw" && a.includes(flag);
      const reads = [["sizes", (n) => n === "objectSizes"],
        // The live stage names files (numstat, then ls-tree for a name with no object); the others take ids.
        ...(name === "live" ? [["ls-tree", listing("ls-tree")], ["numstat", listing("--numstat")]] : [["raw diff", listing("--raw")]]),
        ...(name === "committed" ? [["numstat", listing("--numstat")]] : [])];
      for (const [what, fail] of reads) {
        const s = spy(fail);
        let failed = 0;
        const d = await W.workerDiff(repo, opts, { ...s.deps, onReadFailure: () => failed++ });
        if (what === "numstat" && name === "committed") {
          // The committed stage's counts come from numstat too: with none there is nothing to show.
          check(`(unread, ${name}, ${what}) no answer, and the failure is reported`, d === null && failed > 0 && s.patches().length === 0);
          continue;
        }
        check(`(unread, ${name}, ${what}) says it could not be read`,
          omitted(d, "unreadable") && d.patchOmitted.bytes === undefined && failed > 0 && s.patches().length === 0 && d.filesChanged > 0);
      }
    });
  }

  // ── The cache: a real answer is kept, a failed read is not.
  await row("cache", async () => {
    const run = async (answer) => {
      W.__resetWorkerDiffCacheForTest();
      let computed = 0;
      const compute = async (r, o, deps) => { computed++; return answer(r, o, deps); };
      await W.getWorkerDiffCached(repo, committed, { compute });
      await W.getWorkerDiffCached(repo, committed, { compute });
      return computed;
    };
    check("(cache) 'too large' is an answer and is kept", await run((r, o, d) => W.workerDiff(r, o, { ...d, limits: { contentBytes: 1, patchBytes: 1 } })) === 1);
    check("(cache) an unread size is not kept", await run((r, o, d) => W.workerDiff(r, o, { ...d, ...spy((n) => n === "objectSizes").deps })) === 2);
    check("(cache) a null from a failed read is not kept", await run((r, o, d) => W.workerDiff(r, o, { ...d, gitFactory: spy(() => true).gitFactory })) === 2);
    check("(cache) a null with nothing to read is kept", await run((r, o, d) => W.workerDiff(r, { branch: "loom/never-was", worktreePath: null }, d)) === 1);
  });

  // ── A failed PATCH read in any one stage: what is answered instead of it is not kept.
  await row("cache, failed patch", async () => {
    for (const [name, opts] of [["live", live], ["committed", committed], ["merged", merged]]) {
      W.__resetWorkerDiffCacheForTest();
      let computed = 0;
      // Only the first patch call fails: a live worktree's run then falls back to the committed diff.
      const compute = async (r, o, d) => {
        computed++;
        let failed = false;
        return W.workerDiff(r, o, { ...d, gitFactory: spy((n, a) => !failed && isPatch(n, a) && (failed = true)).gitFactory });
      };
      await W.getWorkerDiffCached(repo, opts, { compute });
      await W.getWorkerDiffCached(repo, opts, { compute });
      check(`(cache, failed patch, ${name}) the answer is not kept`, computed === 2);
    }
  });

  // ── Sizes are read for the changed files only, whatever kind of change each one is.
  await row("changed files only", async () => {
    const repo2 = path.join(os.tmpdir(), `loom-wdl-kinds-${sfx}`);
    cleanup.push(repo2);
    fs.mkdirSync(repo2, { recursive: true });
    const git = (cwd, args) => execSync(`git ${args}`, { cwd }).toString().trim();
    git(repo2, "init -q"); git(repo2, "config user.email wdl@loom"); git(repo2, "config user.name wdl"); git(repo2, "config core.autocrlf false");
    const put = (dir, file, bytes, fill = "x") => fs.writeFileSync(path.join(dir, file), fill.repeat(bytes - 1) + "\n");
    for (const [file, bytes] of [["a.txt", 100], ["del.txt", 200], ["old.txt", 300], ["sp ace.txt", 400], ["g[a].txt", 500], ["ga.txt", 7000], ["na.txt", 9000], ["mode.sh", 50]]) put(repo2, file, bytes);
    // A file of many lines, to be renamed AND edited (800 bytes each way).
    const lines = (last) => "123456789\n".repeat(79) + `${last}\n`;
    fs.writeFileSync(path.join(repo2, "edit.txt"), lines("aaaaaaaaa"));
    commitAll(repo2, "init", GIT_ID);
    const sha1 = git(repo2, "rev-parse HEAD");
    git(repo2, `update-index --add --cacheinfo 160000,${sha1},sub`); git(repo2, `commit -qm sub`);
    const k = await W.createWorktree(repo2, "projWDL", `kinds-${sfx}`);
    cleanup.push(k.worktreePath);
    const wt = k.worktreePath;
    put(wt, "a.txt", 110);
    fs.rmSync(path.join(wt, "del.txt"));
    fs.renameSync(path.join(wt, "old.txt"), path.join(wt, "new.txt"));
    fs.rmSync(path.join(wt, "edit.txt"));
    fs.writeFileSync(path.join(wt, "edited.txt"), lines("bbbbbbbbb"));
    put(wt, "sp ace.txt", 410, "s"); put(wt, "g[a].txt", 510, "g");
    put(wt, "added.txt", 600, "d"); put(wt, "n[a].txt", 700, "n");
    // The file on disk needs the bit too where git reads modes from it (POSIX), or the live diff has no mode change.
    fs.chmodSync(path.join(wt, "mode.sh"), 0o755);
    git(wt, "add -A");
    git(wt, "update-index --chmod=+x mode.sh");
    const sha2 = git(repo2, "rev-parse HEAD");
    git(wt, `update-index --add --cacheinfo 160000,${sha2},sub`);
    git(wt, `update-index --add --cacheinfo 160000,${sha1},sub2`);
    git(wt, "commit -qm work");
    // old + new: a 100+110, del 200+0, "sp ace" 400+410, g[a] 500+510, added 0+600, n[a] 0+700, edit→edited
    // 800+800, the mode change 50+50 (0/0, but no rename), the two submodules 0. The pure rename counts 0.
    // Headers, by path: a 5, del 7, old→new 7 and 7, edit→edited 8 and 10, "sp ace" 10, g[a] 8, added 9, n[a] 8,
    // mode 7, sub 3, sub2 4: 340+356+356+372+380+364+372+364+356+324+332 = 3916.
    const total = 210 + 200 + 810 + 1010 + 600 + 700 + 1600 + 100 + 3916; // 9146
    // In the live stage git does not list sub2 at all (a new submodule with no folder on disk), so it has no header.
    const liveTotal = total - header(4); // 8814
    const changed = ["a.txt", "del.txt", "sp ace.txt", "g[a].txt", "added.txt", "n[a].txt", "edited.txt", "mode.sh", "sub", "sub2"];

    for (const [name, opts] of [["live", { branch: k.branch, worktreePath: wt }], ["committed", { branch: k.branch, worktreePath: null }]]) {
      const s = spy();
      const d = await W.workerDiff(repo2, opts, { gitFactory: s.gitFactory, objectSizes: (cwd, names) => { s.asked.push(...names); return B.readCanonicalObjectSizes(cwd, repo2, names, 30_000); }, limits: { contentBytes: 1, patchBytes: 1e12 } });
      check(`(kinds, ${name}) every kind of change is sized: ${d?.patchOmitted?.bytes}`, omitted(d, "files-too-large") && d.patchOmitted.bytes === (name === "live" ? liveTotal : total));
      check(`(kinds, ${name}) no size is asked for an unchanged file or a whole tree`,
        s.asked.length > 0 && s.asked.length <= 2 * changed.length && !s.asked.some((n) => n.includes("ga.txt") || n.endsWith(":na.txt"))
        && s.calls.every(([, ...a]) => !a.includes("ls-tree") || a.includes("--")));
    }

    // ── git 2.51 and later answer `<id> submodule` for a submodule entry: no file there, so size 0. Any other
    //    answer it may give stays "could not be read".
    {
      const answering = (answer) => async (cwd, names) =>
        (await B.readCanonicalObjectSizes(cwd, repo2, names, 30_000)).map((a, i) => (names[i].endsWith(":sub") ? answer : a));
      const opts = { branch: k.branch, worktreePath: wt };
      for (const id of [sha1, "a".repeat(64)]) {
        const d = await W.workerDiff(repo2, opts, { objectSizes: answering(`${id} submodule`) });
        check(`(submodule answer, ${id.length} hex) the patch is read`, !!d?.patch.includes("Subproject commit") && d.patch.includes("a.txt") && !d.patchOmitted);
        const sized = await W.workerDiff(repo2, opts, { objectSizes: answering(`${id} submodule`), limits: { contentBytes: 1, patchBytes: 1e12 } });
        check(`(submodule answer, ${id.length} hex) it counts as size 0`, sized?.patchOmitted?.bytes === liveTotal);
      }
      for (const odd of ["abc submodule", `${sha1} ambiguous`]) {
        const d = await W.workerDiff(repo2, opts, { objectSizes: answering(odd) });
        check(`(submodule answer) "${odd.slice(-16)}" stays unreadable`, omitted(d, "unreadable"));
      }
    }

    // ── An object that is gone is "could not be read", not a new file of size 0. git's own listings are taken
    //    first and replayed, because without the object git cannot make them either.
    const blob = git(repo2, "rev-parse HEAD:a.txt");
    for (const [name, opts] of [["live", { branch: k.branch, worktreePath: wt }], ["committed", { branch: k.branch, worktreePath: null }]]) {
      const taken = new Map();
      const replaying = (p, ms) => {
        const g = B.boundedSimpleGit(p, ms);
        const wrap = (n) => async (a) => {
          const key = JSON.stringify([p, n, a]);
          if (!taken.has(key)) taken.set(key, await g[n](a));
          return taken.get(key);
        };
        return { raw: wrap("raw"), diff: wrap("diff"), diffSummary: wrap("diffSummary") };
      };
      const sizes = (cwd, names) => B.readCanonicalObjectSizes(cwd, repo2, names, 30_000);
      const file = path.join(repo2, ".git", "objects", blob.slice(0, 2), blob.slice(2));
      const whole = await W.workerDiff(repo2, opts, { gitFactory: replaying, objectSizes: sizes });
      const kept = fs.readFileSync(file);
      fs.chmodSync(file, 0o666);
      fs.rmSync(file);
      let failed = 0;
      const d = await W.workerDiff(repo2, opts, { gitFactory: replaying, objectSizes: sizes, onReadFailure: () => failed++ }).finally(() => fs.writeFileSync(file, kept));
      check(`(gone object, ${name}) says it could not be read`, !!whole?.patch && omitted(d, "unreadable") && failed > 0);
    }

    // ── A name with a newline cannot be asked on a line of its own: "could not be read".
    {
      const s = spy();
      const gitFactory = (p, ms) => {
        const g = s.gitFactory(p, ms);
        return { ...g, raw: async (a) => (a.includes("--numstat") ? "1\t0\tline\nbreak.txt\0" : g.raw(a)) };
      };
      const d = await W.workerDiff(repo2, { branch: k.branch, worktreePath: wt }, { ...s.deps, gitFactory });
      check("(newline name) says it could not be read, and asks nothing", omitted(d, "unreadable") && s.asked.length === 0 && s.patches().length === 0);
    }

    // ── A name git would read as pathspec magic is asked as it stands (git fails on `:(nonsense)`). Such a name
    //    cannot be a file on Windows, so numstat's answer is given.
    {
      const s = spy();
      const gitFactory = (p, ms) => {
        const g = s.gitFactory(p, ms);
        return { ...g, raw: async (a) => (a.includes("--numstat") ? "1\t0\t:(nonsense)a.txt\0" : g.raw(a)) };
      };
      const objectSizes = (cwd, names) => { s.asked.push(...names); return B.readCanonicalObjectSizes(cwd, repo2, names, 30_000); };
      const d = await W.workerDiff(repo2, { branch: k.branch, worktreePath: wt }, { gitFactory, objectSizes });
      check("(magic name) a new file with such a name is not taken for another one", !!d?.patch && !d.patchOmitted && s.asked.some((n) => n.endsWith(":(nonsense)a.txt")));
    }

    // ── Many new files: what costs nothing (the disk, the one cat-file answer) is added up first, and ls-tree is
    //    only run below the limit, once: by path while the names fit a command line, else the whole tree without sizes.
    {
      const many = await W.createWorktree(repo2, "projWDL", `many-${sfx}`);
      cleanup.push(many.worktreePath);
      for (let i = 0; i < 300; i++) put(many.worktreePath, `n${String(i).padStart(3, "0")}-${"y".repeat(120)}.txt`, 10);
      put(many.worktreePath, "a.txt", 110);
      commitAll(many.worktreePath, "many", GIT_ID);
      // 300 names of 129 bytes and a.txt (5): 300 * 1332 + 340 of headers.
      const TOTAL = 3000 + 100 + 110 + 399_940; // 403150
      const run = async (contentBytes, gitFactory, s = spy()) => {
        const d = await W.workerDiff(repo2, { branch: many.branch, worktreePath: many.worktreePath },
          { gitFactory: gitFactory ?? s.gitFactory, objectSizes: (cwd, names) => B.readCanonicalObjectSizes(cwd, repo2, names, 30_000), limits: { contentBytes, patchBytes: 1e12 } });
        return { d, listings: s.calls.filter(([, ...a]) => a.includes("ls-tree")).map(([, ...a]) => a) };
      };
      const over = await run(TOTAL - 1);
      check("(many new files) over the limit: said without any ls-tree",
        omitted(over.d, "files-too-large") && over.d.patchOmitted.bytes === TOTAL && over.listings.length === 0);
      const under = await run(TOTAL);
      check(`(many new files) under it: one listing of the whole tree, without sizes: ${under.listings.length}`,
        !!under.d?.patch && !under.d.patchOmitted && under.listings.length === 1
        && under.listings[0].includes("-r") && !under.listings[0].includes("-l") && !under.listings[0].includes("--"));
      const few = spy();
      await W.workerDiff(repo2, { branch: k.branch, worktreePath: wt }, { gitFactory: few.gitFactory, objectSizes: (cwd, names) => B.readCanonicalObjectSizes(cwd, repo2, names, 30_000) });
      const byPath = few.calls.filter(([, ...a]) => a.includes("ls-tree")).map(([, ...a]) => a);
      check("(few new files) one ls-tree, by path", byPath.length === 1 && byPath[0].includes("--") && !byPath[0].includes("-r") && !byPath[0].includes("-l"));

      // A gone object among many names is found in the whole-tree listing too.
      const taken = new Map();
      const replaying = (p, ms) => {
        const g = B.boundedSimpleGit(p, ms);
        const wrap = (n) => async (a) => {
          const key = JSON.stringify([p, n, a]);
          if (!taken.has(key)) taken.set(key, await g[n](a));
          return taken.get(key);
        };
        return { raw: wrap("raw"), diff: wrap("diff"), diffSummary: wrap("diffSummary") };
      };
      await run(TOTAL, replaying);
      const file = path.join(repo2, ".git", "objects", blob.slice(0, 2), blob.slice(2));
      const kept = fs.readFileSync(file);
      fs.chmodSync(file, 0o666);
      fs.rmSync(file);
      const gone = await run(1e9, replaying).finally(() => fs.writeFileSync(file, kept));
      check("(many new files) a gone object is still \"could not be read\"", omitted(gone.d, "unreadable"));
    }
  });

  // ── Binaries and pure renames print no content, so they count 0 (any other 0/0 counts its size); the patch is never converted
  //    content, which numstat would not have counted.
  await row("what counts", async () => {
    const repo3 = path.join(os.tmpdir(), `loom-wdl-zero-${sfx}`);
    cleanup.push(repo3);
    fs.mkdirSync(repo3, { recursive: true });
    const git = (cwd, args) => execSync(`git ${args}`, { cwd }).toString().trim();
    git(repo3, "init -q"); git(repo3, "config user.email wdl@loom"); git(repo3, "config user.name wdl"); git(repo3, "config core.autocrlf false");
    const bin = (dir, file, bytes) => fs.writeFileSync(path.join(dir, file), Buffer.alloc(bytes, 0));
    const text = (dir, file, lines, l = "x") => fs.writeFileSync(path.join(dir, file), `${l}\n`.repeat(lines));
    bin(repo3, "blob.bin", 5000); text(repo3, "moved.txt", 2000); text(repo3, "mode.sh", 3000); text(repo3, "one.txt", 5);
    text(repo3, "typed.txt", 10_000);
    git(repo3, "config core.symlinks false");
    fs.writeFileSync(path.join(repo3, ".gitattributes"), "*.bin diff=conv\n");
    commitAll(repo3, "init", GIT_ID);
    // A converter that would turn the binary into a lot of text, were the patch allowed to use it.
    git(repo3, `config diff.conv.textconv "node -e \\"process.stdout.write('converted\\\\n'.repeat(1000))\\""`);
    const make = async (name) => {
      const w = await W.createWorktree(repo3, "projWDL", `${name}-${sfx}`);
      cleanup.push(w.worktreePath);
      return w;
    };
    const change = (dir) => {
      bin(dir, "blob.bin", 6000);
      fs.renameSync(path.join(dir, "moved.txt"), path.join(dir, "renamed.txt"));
      text(dir, "one.txt", 6);
      fs.chmodSync(path.join(dir, "mode.sh"), 0o755);
      git(dir, "add -A");
      git(dir, "update-index --chmod=+x mode.sh");
      git(dir, "commit -qm change");
    };
    const k = await make("zero");
    change(k.worktreePath);
    const squashed = await make("zero-merged");
    change(squashed.worktreePath);
    const merge = await W.mergeBranch(repo3, squashed.branch, "Landed");
    check("setup: second squash merge", merge.ok === true);
    await W.removeWorktree(repo3, squashed.worktreePath);
    await W.deleteBranch(repo3, squashed.branch);
    const sizes = (cwd, names) => B.readCanonicalObjectSizes(cwd, repo3, names, 30_000);
    // A regular file turned into a link to the same blob: numstat says 0/0, the patch holds the file twice. The
    // link is only in the index and the commit; the file on disk stays.
    const typed = await make("typed");
    git(typed.worktreePath, `update-index --cacheinfo 120000,${git(repo3, "rev-parse HEAD:typed.txt")},typed.txt`);
    git(typed.worktreePath, "commit -qm typed");
    for (const [name, opts] of [["committed", { branch: typed.branch, worktreePath: null }], ["live", { branch: typed.branch, worktreePath: typed.worktreePath }]]) {
      const full = await W.workerDiff(repo3, opts, { objectSizes: sizes, limits: HUGE });
      check(`(type change, ${name}, setup) 0/0 in numstat, the whole file twice in the patch`, full?.insertions === 0 && full.deletions === 0 && full.patch.length > 40_000);
      const d = await W.workerDiff(repo3, opts, { objectSizes: sizes, limits: { contentBytes: 20_000, patchBytes: 1e12 } });
      check(`(type change, ${name}) over the limit it is left out: ${d?.patchOmitted?.bytes ?? "sent"}`, omitted(d, "files-too-large") && d.patchOmitted.bytes === 40_000 + header(9));
    }
    // old + new: one.txt 10+12, and the mode change of mode.sh (no rename, so counted) 6000+6000. Headers for all
    // four, by path: blob.bin 8, moved.txt→renamed.txt 9 and 11, one.txt 7, mode.sh 7: 364+380+356+356 = 1456.
    const ONLY_ONE = 10 + 12 + 12_000 + 1456; // 13478
    const stages = [["merged", { branch: squashed.branch, worktreePath: null }]];
    const measureAll = async () => {
      for (const [name, opts] of stages) {
        const d = await W.workerDiff(repo3, opts, { objectSizes: sizes, limits: { contentBytes: ONLY_ONE, patchBytes: 1e12 } });
        check(`(counts 0, ${name}) only the changed text is counted: ${d?.patchOmitted?.bytes ?? "sent"}`,
          !!d?.patch.includes("one.txt") && d.patch.includes("renamed.txt") && !d.patchOmitted);
        check(`(no textconv, ${name}) the patch holds the content itself, never a conversion`, !!d?.patch && !d.patch.includes("converted") && /Binary files/.test(d.patch));
      }
    };
    await measureAll();
    // Committed and live stages: before the squash moved main, so ask them against the unmerged branch.
    stages.splice(0, 1, ["committed", { branch: k.branch, worktreePath: null }], ["live", { branch: k.branch, worktreePath: k.worktreePath }]);
    git(repo3, "reset -q --hard HEAD^");
    await measureAll();
    // With renames switched off numstat gives real line counts, and both sides of the move count.
    git(repo3, "config diff.renames false");
    for (const [name, opts] of stages) {
      const d = await W.workerDiff(repo3, opts, { objectSizes: sizes, limits: { contentBytes: ONLY_ONE, patchBytes: 1e12 } });
      check(`(renames off, ${name}) the moved file counts on both sides`, omitted(d, "files-too-large") && d.patchOmitted.bytes === ONLY_ONE + 4000 + 4000 + header(9) + header(11) - header(9, 11)); // 21858
    }
    const review = await W.diffBranch(repo3, k.branch, "HEAD", {});
    check("(no textconv) worker_merge's full patch shows the content itself too", !review.patch.includes("converted"));
  });

  // ── `diff.submodule=diff` would put a submodule's whole diff into the patch, past what numstat counted.
  await row("submodule form", async () => {
    const sub = path.join(os.tmpdir(), `loom-wdl-sub-${sfx}`), top = path.join(os.tmpdir(), `loom-wdl-top-${sfx}`);
    cleanup.push(sub, top);
    const git = (cwd, args) => execSync(`git ${args}`, { cwd }).toString().trim();
    for (const dir of [sub, top]) {
      fs.mkdirSync(dir, { recursive: true });
      git(dir, "init -q"); git(dir, "config user.email wdl@loom"); git(dir, "config user.name wdl"); git(dir, "config core.autocrlf false");
    }
    fs.writeFileSync(path.join(sub, "f.txt"), "one\n");
    commitAll(sub, "1", GIT_ID);
    const s1 = git(sub, "rev-parse HEAD");
    fs.writeFileSync(path.join(sub, "f.txt"), "bulk\n".repeat(20_000));
    commitAll(sub, "2", GIT_ID);
    const s2 = git(sub, "rev-parse HEAD");
    git(top, `-c protocol.file.allow=always submodule add -q "${sub.replace(/\\/g, "/")}" m`);
    git(path.join(top, "m"), `checkout -q ${s1}`);
    git(top, "add m"); git(top, "commit -qm base");
    const base = git(top, "rev-parse HEAD");
    git(top, `update-index --cacheinfo 160000,${s2},m`); git(top, "commit -qm bump");
    git(top, "branch loom/bump"); git(top, `reset -q --hard ${base}`);
    git(top, "config diff.submodule diff");
    check("(submodule form, setup) the setting puts the submodule's content into git's patch", git(top, "diff HEAD...loom/bump").includes("+bulk"));
    const d = await W.workerDiff(top, { branch: "loom/bump", worktreePath: null }, { limits: { contentBytes: 1e12, patchBytes: 10_000 } });
    check("(submodule form) the patch keeps the short form and is not left out",
      !!d?.patch.includes("Subproject commit") && !d.patch.includes("+bulk") && !d.patchOmitted);
  });

  // ── A lookup of a merged branch whose read FAILED says so; a clean "not landed" does not.
  await row("landed lookup", async () => {
    const failOnce = (match) => {
      let done = false;
      return spy((n, a) => !done && n === "raw" && match(a) && (done = true));
    };
    for (const [what, match] of [["cat-file -t", (a) => a.includes("cat-file")], ["diff --name-only", (a) => a.includes("--name-only")], ["rev-list --ignore-missing", (a) => a.includes("--ignore-missing")], ["log", (a) => a.includes("log")], ["branch --list", (a) => a.includes("branch")]]) {
      const s = failOnce(match);
      let failed = 0;
      const got = await W.findProvenLandedSquash(repo, merged.branch, "HEAD", { gitFactory: s.gitFactory, onReadFailure: () => failed++ });
      check(`(landed lookup) a failed ${what} is reported: ${failed}`, got === null && failed > 0 && s.calls.some(([, ...a]) => match(a)));
      W.__resetWorkerDiffCacheForTest();
      let computed = 0;
      const compute = (r, o, d) => { computed++; return W.workerDiff(r, o, { ...d, gitFactory: failOnce(match).gitFactory }); };
      await W.getWorkerDiffCached(repo, merged, { compute });
      await W.getWorkerDiffCached(repo, merged, { compute });
      check(`(landed lookup) and that answer is not kept (${what})`, computed === 2);
    }
    // workerDiff's own branch check: when it fails, the landed diff is still found, so only its report says so.
    {
      let failed = 0;
      const s = failOnce((a) => a.includes("branch"));
      const d = await W.workerDiff(repo, merged, { gitFactory: s.gitFactory, onReadFailure: () => failed++ });
      check(`(branch check) a failed one is reported: ${failed}`, d?.merged === true && failed === 1);
    }
    let failed = 0;
    await W.findProvenLandedSquash(repo, "loom/never-was", "HEAD", { onReadFailure: () => failed++ });
    check("(landed lookup) nothing to find is not a failure", failed === 0);
    // The worker-tip ledger behind the walk: a branch that is gone is a clean no; a failed merge-base is not.
    const ledger = (sha) => ({ hasAnyForBranch: () => true, lookupByWorkerTip: () => sha });
    failed = 0;
    await W.findProvenLandedSquash(repo, "loom/never-was", "HEAD", { workerTipLedger: ledger(null), onReadFailure: () => failed++ });
    check("(landed lookup, ledger) a branch with no ref is a clean no", failed === 0);
    failed = 0;
    await W.findProvenLandedSquash(repo, branch, "HEAD", { workerTipLedger: ledger("0".repeat(40)), onReadFailure: () => failed++ });
    check("(landed lookup, ledger) a failed merge-base is reported", failed === 1);
  });

  // ── Requests for one branch at the same moment share one git run.
  await row("shared run", async () => {
    W.__resetWorkerDiffCacheForTest();
    let computed = 0, release;
    const held = new Promise((r) => { release = r; });
    const compute = async () => { computed++; await held; return { filesChanged: 1, insertions: 0, deletions: 0, patch: "p" }; };
    const all = [1, 2, 3].map(() => W.getWorkerDiffCached(repo, committed, { compute }));
    // Hold the run open until a later request for another branch has been through the same steps: by then all
    // three have asked the cache, so without sharing each of them would have started its own run.
    await W.getWorkerDiffCached(repo, { branch: "loom/other", worktreePath: null }, { compute: async () => null });
    release();
    const got = await Promise.all(all);
    check("(shared) three requests at once, one run, one answer", computed === 1 && got.every((g) => g === got[0] && g.patch === "p"));
    W.__resetWorkerDiffCacheForTest();
    let tries = 0;
    const bad = async () => { tries++; throw new Error("boom"); };
    const two = await Promise.allSettled([1, 2].map(() => W.getWorkerDiffCached(repo, committed, { compute: bad })));
    check("(shared) a failed run fails every waiter", tries === 1 && two.every((x) => x.status === "rejected"));
    await W.getWorkerDiffCached(repo, committed, { compute: bad }).catch(() => {});
    check("(shared) and the next request runs again", tries === 2);
  });

  // ── Only the same repository, branch and worktree share a run.
  await row("shared run, other places", async () => {
    W.__resetWorkerDiffCacheForTest();
    let computed = 0, release;
    const held = new Promise((r) => { release = r; });
    const compute = async (r, o) => { computed++; await held; return { filesChanged: 1, insertions: 0, deletions: 0, patch: `${r}|${o.worktreePath}` }; };
    const asks = [[repo, null], [repo, worktreePath], [path.join(repo, "elsewhere"), null]];
    const all = asks.map(([r, w]) => W.getWorkerDiffCached(r, { branch, worktreePath: w }, { compute }));
    release();
    const got = await Promise.all(all);
    check(`(shared) another repository or worktree gets its own run: ${computed}`,
      computed === 3 && got.every((g, i) => g.patch === `${asks[i][0]}|${asks[i][1]}`));
  });

  // ── Reads that cannot be trusted or made whole.
  await row("size reader", async () => {
    const at = path.join(os.tmpdir(), `loom-wdl-trust-${sfx}`), decoy = path.join(os.tmpdir(), `loom-wdl-decoy-${sfx}`);
    cleanup.push(at, decoy);
    for (const dir of [at, decoy]) {
      fs.mkdirSync(dir, { recursive: true });
      execSync("git init -q", { cwd: dir });
      fs.writeFileSync(path.join(dir, "f.txt"), "f\n");
      commitAll(dir, "init", GIT_ID);
    }
    const blob = execSync("git rev-parse HEAD:f.txt", { cwd: at }).toString().trim();
    const reads = [["sizes", () => B.readCanonicalObjectSizes(at, at, [blob], 30_000)], ["blobs", () => B.readCanonicalBlobs(at, at, [blob], 100, 30_000)]];
    for (const [what, read] of reads) check(`(trust, ${what}, control) an untouched repository is read`, (await read()).length === 1);
    fs.writeFileSync(path.join(at, ".git", "commondir"), `${path.join(decoy, ".git")}\n`);
    for (const [what, read] of reads) {
      const err = await read().then(() => null, (e) => e);
      check(`(trust, ${what}) a redirected commondir is refused`, err instanceof B.CanonicalGitCommondirRefusal);
    }
    fs.rmSync(path.join(at, ".git", "commondir"));

    // git answers one line per name; a stand-in child that does not is not believed.
    const cp = createRequire(import.meta.url)("node:child_process");
    const real = cp.spawn;
    for (const [what, answer] of [["too few lines", "blob 2\n"], ["a cut last line", "blob 2\nblob 2"]]) {
      let stoodIn = 0;
      cp.spawn = (cmd, args, options) => {
        if (!args.includes("cat-file")) return real(cmd, args, options);
        stoodIn++;
        return real(process.execPath, ["-e", `process.stdin.resume();process.stdin.on("end",()=>process.stdout.write(${JSON.stringify(answer)}))`], options);
      };
      syncBuiltinESMExports();
      try {
        const err = await B.readCanonicalObjectSizes(at, at, [blob, blob], 30_000).then(() => null, (e) => e);
        check(`(answers) ${what} is an error`, stoodIn === 1 && /did not answer every name/.test(err?.message));
      } finally { cp.spawn = real; syncBuiltinESMExports(); }
    }
  });

  await row("size check refusals", async () => {
    for (const [name, opts] of [["live", live], ["committed", committed], ["merged", merged]]) {
      const objectSizes = async () => { throw new B.CanonicalGitWorkTreeRefusal("a", "b"); };
      const got = await W.workerDiff(repo, opts, { objectSizes }).then((d) => d, (e) => e);
      check(`(refused work tree, ${name}) is thrown, never "could not be read"`, got instanceof B.CanonicalGitWorkTreeRefusal);
    }
    // A name that was not UTF-8, and a rename to a name with a newline: nothing is asked.
    for (const [what, numstat] of [["a name holding U+FFFD", "1\t0\tx\uFFFD.txt\0"], ["a newline in a rename's new name", "1\t0\t\0README.md\0line\nbreak.txt\0"]]) {
      const s = spy();
      const gitFactory = (p, ms) => {
        const g = s.gitFactory(p, ms);
        return { ...g, raw: async (a) => (a.includes("--numstat") ? numstat : g.raw(a)) };
      };
      const d = await W.workerDiff(repo, live, { ...s.deps, gitFactory });
      check(`(odd name) ${what}: could not be read, and nothing is asked`, omitted(d, "unreadable") && s.asked.length === 0 && s.patches().length === 0);
    }
  });

  // ── A link whose object is gone is "could not be read", like a file (the listings are taken first and replayed).
  await row("gone link", async () => {
    const dir = path.join(os.tmpdir(), `loom-wdl-link-${sfx}`);
    cleanup.push(dir);
    fs.mkdirSync(dir, { recursive: true });
    const git = (cwd, args) => execSync(`git ${args}`, { cwd }).toString().trim();
    git(dir, "init -q"); git(dir, "config user.email wdl@loom"); git(dir, "config user.name wdl");
    git(dir, "config core.autocrlf false"); git(dir, "config core.symlinks false");
    fs.writeFileSync(path.join(dir, "link"), "target-one");
    const blob = git(dir, "hash-object -w link");
    git(dir, `update-index --add --cacheinfo 120000,${blob},link`);
    git(dir, "commit -qm link");
    const w = await W.createWorktree(dir, "projWDL", `link-${sfx}`);
    cleanup.push(w.worktreePath);
    fs.writeFileSync(path.join(w.worktreePath, "link"), "target-two");
    git(w.worktreePath, "commit -qam retarget");
    const taken = new Map();
    const gitFactory = (p, ms) => {
      const g = B.boundedSimpleGit(p, ms);
      const wrap = (n) => async (a) => {
        const key = JSON.stringify([p, n, a]);
        if (!taken.has(key)) taken.set(key, await g[n](a));
        return taken.get(key);
      };
      return { raw: wrap("raw"), diff: wrap("diff"), diffSummary: wrap("diffSummary") };
    };
    const deps = { gitFactory, objectSizes: (cwd, names) => B.readCanonicalObjectSizes(cwd, dir, names, 30_000) };
    const opts = { branch: w.branch, worktreePath: w.worktreePath };
    const whole = await W.workerDiff(dir, opts, deps);
    const file = path.join(dir, ".git", "objects", blob.slice(0, 2), blob.slice(2));
    const kept = fs.readFileSync(file);
    fs.chmodSync(file, 0o666);
    fs.rmSync(file);
    const d = await W.workerDiff(dir, opts, deps).finally(() => fs.writeFileSync(file, kept));
    check("(gone object, link) says it could not be read", !!whole?.patch.includes("target-two") && omitted(d, "unreadable"));
  });

  // ── Two names that are not UTF-8 decode to the same text: the binary among them must not make the text file
  //    count nothing. The names are written to the index as bytes, which needs no file system that can hold them.
  await row("names that are not UTF-8", async () => {
    const dir = path.join(os.tmpdir(), `loom-wdl-odd-${sfx}`);
    cleanup.push(dir);
    fs.mkdirSync(dir, { recursive: true });
    const git = (args, input) => execSync(`git ${args}`, { cwd: dir, input }).toString().trim();
    git("init -q"); git("config user.email wdl@loom"); git("config user.name wdl"); git("config core.autocrlf false");
    fs.writeFileSync(path.join(dir, "README.md"), "# odd\n");
    commitAll(dir, "init", GIT_ID);
    const base = git("rev-parse HEAD");
    const binary = git("hash-object -w --stdin", Buffer.alloc(100, 0));
    const text = git("hash-object -w --stdin", "x".repeat(99).concat("\n").repeat(1000));
    const entry = (sha, byte) => Buffer.concat([Buffer.from(`100644 ${sha}\tn`), Buffer.from([byte]), Buffer.from(".t\n")]);
    git("update-index --add --index-info", Buffer.concat([entry(binary, 0xff), entry(text, 0xfe)]));
    const tree = git("write-tree");
    git(`branch loom/odd ${git(`commit-tree ${tree} -p ${base} -m odd`)}`);
    const landed = git(`commit-tree ${tree} -p ${base} -F -`, "landed\n\nLoom-Worker-Branch: loom/odd-landed\n");
    // old + new: the text 0+100000 and the binary 0+100; each name is 6 bytes once decoded.
    const total = 100_000 + 100 + 2 * header(6);
    const read = (branch) => W.workerDiff(dir, { branch, worktreePath: null }, { limits: { contentBytes: 5000, patchBytes: 1e12 } });
    const committed = await read("loom/odd");
    check(`(not UTF-8, committed) both count: ${committed?.patchOmitted?.bytes ?? "sent"}`, omitted(committed, "files-too-large") && committed.patchOmitted.bytes === total);
    git(`update-ref HEAD ${landed}`);
    const merged = await read("loom/odd-landed");
    check(`(not UTF-8, merged) both count: ${merged?.patchOmitted?.bytes ?? "sent"}`, merged?.merged === true && omitted(merged, "files-too-large") && merged.patchOmitted.bytes === total);
  });

  // ── Colour codes would make the patch many times the files' size, and would reach the reader.
  await row("no colour", async () => {
    execSync("git config color.ui always", { cwd: repo });
    try {
      check("(colour, setup) the setting colours git's patch", execSync(`git diff HEAD...${branch}`, { cwd: repo }).includes(0x1b));
      const plain = (p) => !!p && p.includes("diff --git") && !p.includes("\u001b");
      for (const [name, opts] of [["live", live], ["committed", committed], ["merged", merged]]) {
        check(`(colour, ${name}) the patch has no colour codes`, plain((await W.workerDiff(repo, opts))?.patch));
      }
      check("(colour) nor has worker_merge's full patch", plain((await W.diffBranch(repo, branch, "HEAD", {})).patch));
      check("(colour) nor its filtered one", plain((await W.diffBranch(repo, branch, "HEAD", { files: ["README.md"] })).patch));
    } finally { execSync("git config --unset color.ui", { cwd: repo }); }
  });

  // ── The manager's full diff, when git's output is over the limit: the error says the way out.
  await row("fullDiff error", async () => {
    db = new Db();
    const now = new Date().toISOString();
    const sessions = new SessionService(db, { stop() {}, isAlive: () => false, enqueueStdin() {} }, new OrchestrationControl());
    db.insertProject({ id: "p", name: "p", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
    db.insertAgent({ id: "a", projectId: "p", name: "t", startupPrompt: "", position: 0 });
    db.insertTask({ id: "t", projectId: "p", title: "T", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    const base = { projectId: "p", agentId: "a", engineSessionId: null, title: null, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null };
    db.insertSession({ ...base, id: "mgr", cwd: repo, role: "manager" });
    db.insertSession({ ...base, id: "wkr", cwd: worktreePath, role: "worker", parentSessionId: "mgr", taskId: "t", worktreePath, branch });
    const big = await W.createWorktree(repo, "projWDL", `full-${sfx}`);
    cleanup.push(big.worktreePath);
    fs.writeFileSync(path.join(big.worktreePath, "big.txt"), "x".repeat(79).concat("\n").repeat(4000));
    commitAll(big.worktreePath, "big", GIT_ID);
    db.insertSession({ ...base, id: "wkr2", cwd: big.worktreePath, role: "worker", parentSessionId: "mgr", taskId: "t", worktreePath: big.worktreePath, branch: big.branch });
    B.setGitOutputBoundsForTest({ limitBytes: 100_000, logBytes: 1e12 });
    try {
      const err = await sessions.reviewWorkerMerge("mgr", "wkr2", { includePatch: true }).then(() => null, (e) => e);
      check("(fullDiff) over the output limit, the error says to leave out fullDiff or pass files",
        !!err && /larger than/.test(err.message) && /leave out fullDiff or pass files/i.test(err.message));
    } finally { B.setGitOutputBoundsForTest(); }
  });
} finally {
  db?.close();
  for (const p of cleanup) { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ } }
}

console.log(failures === 0 ? "\n✅ ALL PASS — the review diff's two limits, its shared run and its cache." : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
