import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 091be55d — createWorktree sizes `git worktree add`'s bound from the repo's tracked-file count:
// clamp(60s, 30s + N*3ms, 600s). Proves (1) the pure formula at floor / mid-range / ceiling / bad input,
// (2) createWorktree hands the SCALED bound to the add call (fake factory reports N files for `ls-files -z`;
// no real checkout of a big repo, no sleep), (3) a count failure falls back to the 60s floor, (4) a timed-out
// (killed) add under a scaled bound still recovers its locked admin entry and rejects with the original error,
// (5) the test seam `addWorktreeTimeoutMs` still wins and skips the count.
// Run: 1) build daemon (pnpm build), 2) node test/worktree-add-timeout-scaling.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { gitSubSubcommand, argsAfterConfig } from "./_git-argv.mjs";

useOwnLoomHome("loom-wt-addscale-");

const wt = await import("../dist/git/worktrees.js");
const { createWorktree, worktreeAddTimeoutForFileCount, WORKTREE_ADD_TIMEOUT_MS, WORKTREE_ADD_MAX_TIMEOUT_MS } = wt;
const { simpleGit: realSimpleGit } = await import("simple-git");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// (1) formula
check("(1) floor value is 60s", WORKTREE_ADD_TIMEOUT_MS === 60_000);
check("(1) 0 files -> floor", worktreeAddTimeoutForFileCount(0) === 60_000);
check("(1) 5611 files (primary repo size) -> floor, byte-identical to today", worktreeAddTimeoutForFileCount(5611) === 60_000);
check("(1) 10000 files -> exactly 60s (boundary)", worktreeAddTimeoutForFileCount(10_000) === 60_000);
check("(1) 43895 files -> 30s + 43895*3ms = 161685ms", worktreeAddTimeoutForFileCount(43_895) === 161_685);
check("(1) 1e9 files -> ceiling 600s", worktreeAddTimeoutForFileCount(1e9) === WORKTREE_ADD_MAX_TIMEOUT_MS && WORKTREE_ADD_MAX_TIMEOUT_MS === 600_000);
check("(1) null/NaN/negative/undefined -> floor",
  [null, undefined, NaN, -5, Infinity].every((v) => worktreeAddTimeoutForFileCount(v) === 60_000));

const repo = path.join(os.tmpdir(), `loom-wt-addscale-repo-${Date.now()}-${process.pid}`);
const adminDirFor = (repoPath, worktreePath) => path.join(repoPath, ".git", "worktrees", path.basename(worktreePath));
try {
  fs.mkdirSync(repo, { recursive: true });
  execSync(`git init -q && git config user.email t@loom && git config user.name t && git commit -q --allow-empty -m init`, { cwd: repo });
  const nul = (n) => "a\0".repeat(n);

  /** Build a factory: `lsFiles` is a string to return, or an Error to throw. Records the ms each subcommand got. */
  const makeFactory = (lsFiles, seen, addBehavior) => (repoPathArg, ms) => {
    const real = realSimpleGit(repoPathArg);
    return {
      raw: async (args) => {
        const { sub, subSub } = gitSubSubcommand(args);
        const key = sub === "worktree" ? `worktree ${subSub}` : sub;
        seen[key] = ms;
        if (sub === "ls-files") {
          if (lsFiles instanceof Error) throw lsFiles;
          return lsFiles;
        }
        if (sub === "worktree" && subSub === "add" && addBehavior) return addBehavior(real, args, repoPathArg);
        return real.raw(args);
      },
    };
  };
  const cleanup = async (r) => { try { execSync(`git worktree remove --force "${r.worktreePath}"`, { cwd: repo }); execSync(`git branch -D ${r.branch}`, { cwd: repo }); } catch { /* best effort */ } };

  // (2) scaled bound reaches the add call
  {
    const seen = {};
    const r = await createWorktree(repo, "projScaleA", "task-scale-a", {}, undefined, undefined, { gitFactory: makeFactory(nul(43_895), seen) });
    check("(2) ls-files was consulted (not a silent skip)", "ls-files" in seen);
    check(`(2) worktree add got the scaled 161685ms bound (got ${seen["worktree add"]})`, seen["worktree add"] === 161_685);
    check("(2) ls-files itself stays on the 15s ref-op bound", seen["ls-files"] === 15_000);
    await cleanup(r);
  }

  // (2b) small repo -> floor
  {
    const seen = {};
    const r = await createWorktree(repo, "projScaleB", "task-scale-b", {}, undefined, undefined, { gitFactory: makeFactory(nul(5611), seen) });
    check(`(2b) 5611 files -> add keeps the 60s floor (got ${seen["worktree add"]})`, seen["worktree add"] === 60_000);
    await cleanup(r);
  }

  // (3) count failure -> floor + one log line without the repo path
  {
    const seen = {};
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => { warns.push(a.join(" ")); };
    let r;
    try {
      r = await createWorktree(repo, "projScaleC", "task-scale-c", {}, undefined, undefined, { gitFactory: makeFactory(new Error("git ls-files exceeded 15000ms (git child killed)"), seen) });
    } finally { console.warn = origWarn; }
    check(`(3) count failure falls back to the 60s floor (got ${seen["worktree add"]})`, seen["worktree add"] === 60_000);
    const line = warns.filter((w) => /tracked-file count failed/.test(w));
    check("(3) exactly one fallback log line, carrying no repo path", line.length === 1 && !line[0].includes(repo));
    await cleanup(r);
  }

  // (4) killed add under a scaled bound: original error, locked admin entry + dir recovered
  {
    const seen = {};
    let wtPath;
    const killingAdd = async (real, args, repoPathArg) => {
      wtPath = argsAfterConfig(args)[2];
      await real.raw(args);
      fs.writeFileSync(path.join(adminDirFor(repoPathArg, wtPath), "locked"), "initializing");
      throw new Error(`git worktree add exceeded ${seen["worktree add"]}ms (git child killed)`);
    };
    let msg = null;
    await createWorktree(repo, "projScaleD", "task-scale-d", {}, undefined, undefined, { gitFactory: makeFactory(nul(20_000), seen, killingAdd) })
      .catch((e) => { msg = e?.message ?? String(e); });
    check("(4) scaled 90000ms bound was in force for the killed add", seen["worktree add"] === 90_000);
    check(`(4) rejection is the original killed-add error (got: "${msg}")`, /exceeded 90000ms \(git child killed\)/.test(msg ?? ""));
    check("(4) locked admin record recovered", wtPath !== undefined && !fs.existsSync(adminDirFor(repo, wtPath)));
    check("(4) partial worktree dir gone", wtPath !== undefined && !fs.existsSync(wtPath));
  }

  // (5) test seam wins and skips the count
  {
    const seen = {};
    const r = await createWorktree(repo, "projScaleE", "task-scale-e", {}, undefined, undefined, { gitFactory: makeFactory(nul(43_895), seen), addWorktreeTimeoutMs: 7777 });
    check("(5) addWorktreeTimeoutMs override applied", seen["worktree add"] === 7777);
    check("(5) override skips the ls-files count", !("ls-files" in seen));
    await cleanup(r);
  }
} finally {
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
