// Rows of git-unanswered-landing-refuses.mjs for the reads that decide what a landing protects, notes or takes back.
// Imports nothing from dist: the test file hands in what it imported after putting its own LOOM_HOME in force.
// @decision ba4a3a35 — every row asserts that the CONTENT is still there, not only that the call was refused.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commitAll } from "./_git-commit.mjs";
import { registerForCleanup, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { waitUntil } from "./_wait.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { check, git, GIT_ID, now, whileDying, write } from "./_landing-silent-git.mjs";

// The rows below call `mergeBranch(`, which writes under LOOM_HOME.
useOwnLoomHome("loom-unanswered-rows-");
requireHermeticEnv();

const read = (dir, file) => { try { return fs.readFileSync(path.join(dir, file), "utf8"); } catch { return null; } };
/** A read of HEAD: alone, or with the checked-out branch beside it. */
const headRead = (a) => a.includes("rev-parse") && a.at(-1) === "HEAD" && (a.at(-2) === "rev-parse" || a.at(-2) === "--symbolic-full-name");

const hook = (repo, name, body) => {
  write(repo, `.git/hooks/${name}`, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(path.join(repo, ".git", "hooks", name), 0o755);
};

export function protectRows({ fixture, NO_ANSWER, mergeBranch, mergeMainIntoWorktree, standingNoteIn, writeRecutMarker, readRecutMarker, canonicalGit, activeMergeQuarantineFor, clearMergeQuarantineByToken, enterMergeQuarantine, fastForwardCanonicalMain, WithTimeoutExpiry, RepoQuarantinedError }) {
  const eventsOf = (f, kind) => f.db.listEventsSince(0, 100000).filter((e) => e.kind === kind && e.managerSessionId === f.mgrId);
  const ffCall = (a) => a.includes("--ff-only") && a.includes("merge");
  /** A merge_batch whose fast-forward call fails; `dies(a)` picks which later calls die with it. */
  const failedForward = async (name, { dies = () => false, times = 1, runs = true, say, budget, names = ["a", "b"], ...setup } = {}) => {
    const f = await fixture(name, { names, budget, ...setup });
    const notices = [];
    const enqueue = f.sessions.enqueueDurableMessage.bind(f.sessions);
    f.sessions.enqueueDurableMessage = (to, text, ...rest) => { notices.push(String(text)); return enqueue(to, text, ...rest); };
    const notice = () => notices.find((t) => t.startsWith("[loom:merge-batch-"));
    await setup.after?.(f);
    let failed = false;
    const died = await whileDying({ match: (a) => (ffCall(a) ? (failed = true) : failed && dies(a)), times, code: 1, runs, say }, async () => {
      const r = await batch(f);
      for (const until = Date.now() + 120_000; budget && !notice() && Date.now() < until;) await new Promise((done) => setTimeout(done, 100));
      return r;
    });
    return { f, died, value: died.r.value, text: budget ? notice() ?? "" : textOf(died) };
  };
  const both = (f) => ["feat-a.txt", "feat-b.txt"].every((x) => fs.existsSync(path.join(f.repo, x)));
  const batch = (f) => f.sessions.mergeBatchTracked(f.mgrId, f.workers.map((w) => w.workerId));
  const textOf = (died) => JSON.stringify(died.r.value ?? died.r);
  const merge = (f) => mergeMainIntoWorktree(f.repo, f.w.worktreePath, {}, undefined, f.w.branch);
  /** Main tracks x.txt and the branch changes it; `hooked` makes the squash commit fail. */
  const failing = async (tag, hooked = true) => {
    const f = await fixture(tag, {
      gated: false,
      prepare: (repo) => { write(repo, "x.txt", "base\n"); commitAll(repo, "chore: x", GIT_ID); },
      files: () => [["x.txt", "the branch's\n"]],
    });
    if (hooked) hook(f.repo, "pre-commit", "echo refused >&2\nexit 1");
    return { ...f, land: (deps) => mergeBranch(f.repo, f.w.branch, "feat: a", deps) };
  };
  const asBefore = (f) => read(f.repo, "x.txt") === "base\n" && read(f.repo, "feat-a.txt") === null;
  const nothingMoved = (f) => !fs.existsSync(path.join(f.repo, ".git", "loom-undone"));
  /** A git stand-in: `before` answers in git's place, or returns undefined to let git run. */
  const standIn = (before) => ({ gitFactory: (p, ms) => { const real = canonicalGit(p, ms); return { raw: async (args) => (await before(args, () => real.raw(args))) ?? real.raw(args) }; } });

  return {
    async batchStaged() {
      const stagedList = (a) => a.includes("--cached") && a.includes("--no-renames") && a.includes("-z") && a.includes("HEAD") && !a.includes("--ignore-submodules=none") && !a.some((x) => x.startsWith("--diff-filter"));
      const cases = [
        ["C1 a staged edit put back on disk", "x.txt", "c1", (f) => { write(f.repo, "x.txt", "OWNER\n"); git(f.repo, "add", "x.txt"); write(f.repo, "x.txt", "base\n"); }],
        ["C1b a staged new file deleted from disk", "new.txt", "c1b", (f) => { write(f.repo, "new.txt", "OWNER\n"); git(f.repo, "add", "new.txt"); fs.rmSync(path.join(f.repo, "new.txt")); }],
      ];
      for (const [tag, file, name, stage] of cases) {
        console.log(`\n— ${tag}, the batch's staged list dead: merge_batch —`);
        const f = await fixture(name, {
          names: ["a", "b"],
          prepare: (repo) => { write(repo, "x.txt", "base\n"); commitAll(repo, "chore: x", GIT_ID); },
          files: (w) => (w === "a" ? [[file, "the branch's\n"]] : []),
        });
        stage(f);
        const entry = git(f.repo, "ls-files", "-s", "--", file);
        const before = f.mainHead();
        const died = await whileDying({ match: stagedList, times: 1, code: 1 }, () => batch(f));
        check(`${tag}: a call died`, died.hits > 0, died.hits);
        check(`${tag}: the owner's staged version is still in the index`, git(f.repo, "ls-files", "-s", "--", file) === entry, git(f.repo, "ls-files", "-s", "--", file));
        check(`${tag}: nothing landed`, f.mainHead() === before, textOf(died));
        check(`${tag}: says git gave no answer`, NO_ANSWER.test(textOf(died)), textOf(died));
      }
    },

    async soloStaged() {
      console.log("\n— C7 the gate stages X and puts the disk back, the entry's staged list dead: confirm —");
      const at = fs.mkdtempSync(path.join(os.tmpdir(), "loom-c7-"));
      registerForCleanup(at);
      const script = path.join(at, "gate.mjs").replaceAll("\\", "/"), ran = path.join(at, "ran");
      fs.writeFileSync(script, [
        'import { execFileSync } from "node:child_process";', 'import fs from "node:fs";', 'import path from "node:path";',
        'const repo = process.argv[2], x = path.join(repo, "x.txt");',
        'fs.writeFileSync(x, "OWNER\\n"); execFileSync("git", ["add", "x.txt"], { cwd: repo }); fs.writeFileSync(x, "base\\n");',
        `fs.writeFileSync(${JSON.stringify(ran)}, "");`,
      ].join("\n"));
      const f = await fixture("c7", {
        prepare: (repo) => { write(repo, "x.txt", "base\n"); commitAll(repo, "chore: x", GIT_ID); },
        files: () => [["x.txt", "the branch's\n"]],
        gate: (repo) => `node "${script}" "${repo.replaceAll("\\", "/")}"`,
      });
      const staged = () => git(f.repo, "show", ":x.txt");
      const before = f.mainHead();
      const entryList = (a) => fs.existsSync(ran) && a.includes("diff") && a.includes("--cached") && a.includes("--name-only") && !a.includes("-z");
      const died = await whileDying({ match: entryList, times: 1, code: 1 }, () => f.confirm());
      check("C7: a call died", died.hits > 0, died.hits);
      check("C7: the owner's staged version is still in the index", staged() === "OWNER", staged());
      check("C7: nothing landed", f.mainHead() === before, died.r);
      check("C7: says git gave no answer", NO_ANSWER.test(died.r?.reason ?? ""), died.r);

      console.log("\n— C7b X is staged after the entry check, the list read before the squash dies —");
      {
        const s = await failing("c7b", false);
        const main = s.mainHead();
        let done = false;
        const match = (a) => {
          if (!(a.includes("--cached") && a.includes("--name-only") && a.includes("-z") && !a.includes("--ignore-submodules=none"))) return false;
          if (!done) { done = true; write(s.repo, "x.txt", "OWNER\n"); git(s.repo, "add", "x.txt"); write(s.repo, "x.txt", "base\n"); }
          return true;
        };
        const dead = await whileDying({ match, times: 1, code: 1 }, () => s.land());
        check("C7b: a call died", dead.hits > 0, dead.hits);
        check("C7b: the owner's staged version is still in the index", git(s.repo, "show", ":x.txt") === "OWNER", git(s.repo, "show", ":x.txt"));
        check("C7b: nothing landed, saying git gave no answer", s.mainHead() === main && dead.r?.ok === false && NO_ANSWER.test(dead.r?.reason ?? ""), dead.r);
      }

      console.log("\n— N5 an unrelated file is staged between the two staged reads —");
      {
        const s = await failing("n5", false);
        const main = s.mainHead();
        let done = false, squashed = false;
        const r = await s.land(standIn(async (args, run) => {
          if (args.includes("--squash")) squashed = true;
          if (done || args.join(" ") !== "diff --cached --name-only") return undefined;
          const answer = await run();
          done = true;
          write(s.repo, "mine.txt", "OWNER\n"); git(s.repo, "add", "mine.txt");
          return answer;
        }));
        check("N5: the file was staged after the first read", done, r);
        check("N5: refused in the words of the entry check", r.ok === false && /^MERGE REFUSED — the canonical repo has STAGED/.test(r.reason ?? "") && /mine\.txt/.test(r.reason ?? ""), r);
        check("N5: no squash ran, main unmoved, the file still staged", !squashed && s.mainHead() === main && git(s.repo, "diff", "--cached", "--name-only") === "mine.txt", { squashed, r });
      }
    },

    async union() {
      /** A draft in a folder where a tracked file belongs, and an unstaged edit of a file main changes. */
      const drafted = async (name) => {
        const f = await fixture(name, { gated: false, prepare: (repo) => { write(repo, "keep/s.md", "tracked\n"); write(repo, "b.txt", "base\n"); commitAll(repo, "chore: base", GIT_ID); } });
        const wt = f.w.worktreePath;
        fs.rmSync(path.join(wt, "keep/s.md"));
        write(wt, "keep/s.md/d.md", "DRAFT\n");
        write(wt, "b.txt", "EDIT\n");
        write(f.repo, "b.txt", "main's\n");
        commitAll(f.repo, "chore: main side", GIT_ID);
        return f;
      };
      const status = (a) => a.includes("status") && a.includes("--porcelain") && a.includes("--untracked-files=normal");
      for (const [tag, name, code] of [["C2", "c2", 1], ["S1 nothing printed, exit 0", "s1", 0]]) {
        console.log(`\n— ${tag}: the union's status is not answered —`);
        const f = await drafted(name);
        const wt = f.w.worktreePath, head = git(wt, "rev-parse", "HEAD");
        const died = await whileDying({ match: status, times: 1, code }, () => merge(f));
        check(`${tag}: a call died`, died.hits > 0, died.hits);
        check(`${tag}: the draft is byte-equal`, read(wt, "keep/s.md/d.md") === "DRAFT\n", read(wt, "keep/s.md/d.md"));
        check(`${tag}: the edit is byte-equal`, read(wt, "b.txt") === "EDIT\n", read(wt, "b.txt"));
        check(`${tag}: HEAD did not move`, git(wt, "rev-parse", "HEAD") === head, died.r);
        check(`${tag}: momentary, saying git gave no answer`, died.r?.ok === false && died.r?.transient === true && NO_ANSWER.test(died.r?.reason ?? ""), died.r);
      }

      console.log("\n— C8 a hook adds a file and fails the merge, the list of what it staged is not answered —");
      {
        const f = await fixture("c8", { gated: false });
        write(f.repo, "main.txt", "m\n");
        commitAll(f.repo, "chore: main side", GIT_ID);
        hook(f.repo, "pre-merge-commit", "echo HOOKED > hooked.txt\ngit add hooked.txt\necho refused >&2\nexit 1");
        const died = await whileDying({ match: (a) => a.includes("--diff-filter=A"), times: 1, code: 1 }, () => merge(f));
        check("C8: a call died", died.hits > 0, died.hits);
        check("C8: the file the hook staged is still there", read(f.w.worktreePath, "hooked.txt")?.trim() === "HOOKED", died.r);
      }

      // The dying git prints a whole-looking start and exits 1.
      for (let [tag, name, match, print, file, text] of [
        ["C4a the hidden-edit marks are cut off", "c4a", (a) => a.includes("ls-files") && a.includes("-v"), "H README.md\0", "keep.txt", "HIDDEN EDIT\n"],
        ["C4b the planned changes are cut off", "c4b", (a) => a.includes("diff") && a.includes("--raw"), `:100644 100644 ${"1".repeat(40)} ${"2".repeat(40)} M\0README.md\0`, "added.txt", "DRAFT\n"],
      ]) {
        console.log(`\n— ${tag} —`);
        const f = await fixture(name, { gated: false, prepare: (repo) => { write(repo, "keep.txt", "base\n"); commitAll(repo, "chore: keep", GIT_ID); } });
        write(f.repo, "added.txt", "main's\n");
        commitAll(f.repo, "chore: main side", GIT_ID);
        const wt = f.w.worktreePath;
        if (file === "keep.txt") git(wt, "update-index", "--assume-unchanged", file);
        // An ignored folder where main adds a file: `status` says nothing, only the planned changes can see it.
        else fs.appendFileSync(path.join(f.repo, ".git", "info", "exclude"), "*.env\n");
        if (file !== "keep.txt") file = `${file}/d.env`;
        write(wt, file, text);
        const head = git(wt, "rev-parse", "HEAD");
        const died = await whileDying({ match, times: 1, code: 1, print }, () => merge(f));
        check(`${tag}: a call died`, died.hits > 0, died.hits);
        check(`${tag}: the content is still there`, read(wt, file) === text, died.r);
        check(`${tag}: nothing merged, momentary, saying git gave no answer`, git(wt, "rev-parse", "HEAD") === head && died.r?.transient === true && NO_ANSWER.test(died.r?.reason ?? ""), died.r);
      }

      console.log("\n— D1 control: a detached worktree HEAD, every git alive —");
      {
        const f = await fixture("d1u", { gated: false });
        git(f.w.worktreePath, "checkout", "-q", "--detach");
        write(f.repo, "main.txt", "m\n");
        commitAll(f.repo, "chore: main side", GIT_ID);
        const r = await merge(f);
        check("D1: says the HEAD is not the worker's own branch", r.ok === false && r.blocked?.cause === "other-branch", r);
      }

      console.log("\n— RM the recut note's status dies —");
      {
        const f = await fixture("rm", { gated: false });
        const wt = f.w.worktreePath, at = git(wt, "rev-parse", "HEAD");
        await writeRecutMarker({ worktree: wt, branch: f.w.branch, from: at, to: at, copy: null, at: now });
        const died = await whileDying({ match: (a) => a.includes("status") && a.includes("--untracked-files=no"), times: 1, code: 1 }, () => standingNoteIn(wt, f.w.branch));
        check("RM: a call died", died.hits > 0, died.hits);
        check("RM: the note is still there", (await readRecutMarker(wt, f.w.branch)) !== undefined, died.r);
        check("RM control: with git alive a finished note is removed", (await standingNoteIn(wt, f.w.branch)) === undefined);
      }
    },

    async cleanup() {
      console.log("\n— K0 control: the failing hook's landing is taken back —");
      {
        const f = await failing("k0");
        const r = await f.land();
        check("K0: refused and everything is as before", r.ok === false && asBefore(f), r);
      }

      for (const [tag, name, code] of [["C9 exit 1", "c9a", 1], ["C9 nothing printed, exit 0", "c9b", 0]]) {
        console.log(`\n— ${tag}: the common git dir is not answered to the clean-up —`);
        const f = await failing(name);
        let committing = false;
        const match = (a) => { if (a.includes("commit") && a.includes("-F")) committing = true; return committing && a.includes("--git-common-dir"); };
        const died = await whileDying({ match, times: 1, code }, () => f.land());
        check(`${tag}: a call died`, died.hits > 0, died.hits);
        check(`${tag}: no loom-undone in the owner's checkout`, !fs.existsSync(path.join(f.repo, "loom-undone")), died.r);
        check(`${tag}: nothing was moved, and it says so`, read(f.repo, "x.txt") === "the branch's\n" && /nothing was taken back/.test(died.r?.reason ?? ""), died.r);
      }

      const cleanupStaged = (a) => a.includes("--cached") && a.includes("--ignore-submodules=none");
      for (const [tag, name, dead] of [["U1 once", "u1a", [2]], ["U1 twice", "u1b", [2, 3]]]) {
        console.log(`\n— ${tag}: the clean-up's second staged list is not answered —`);
        const f = await failing(name);
        let n = 0;
        const died = await whileDying({ match: (a) => cleanupStaged(a) && dead.includes(++n), code: 1 }, () => f.land());
        check(`${tag}: ${dead.length} call(s) died`, died.hits === dead.length, died.hits);
        check(`${tag}: refused and every file is back on the disk`, died.r?.ok === false && asBefore(f), died.r);
      }

      console.log("\n— U2 the last staged list is not answered after an unconfirmed kill —");
      {
        const f = await failing("u2");
        let killed = false, r;
        try {
          r = await f.land(standIn((args) => {
            if (args.includes("reset")) { killed = true; throw new Error("git reset (git child killed): Abort signal received (process tree not fully confirmed dead)"); }
            if (killed && args.includes("--cached") && args.includes("--ignore-submodules=none")) throw new Error("dead");
            return undefined;
          }));
        } catch (e) { r = { threw: e.message }; }
        check("U2: the reset was killed", killed, r);
        check("U2: the repository is still quarantined", !!activeMergeQuarantineFor(f.repo) && r.quarantined === true, r);
      }

      for (const [tag, name, dead] of [["S3a twice", "s3b2", 2], ["S3a once", "s3a1", 1]]) {
        console.log(`\n— ${tag}: the commit's git fails after it committed, then HEAD is not answered —`);
        const f = await failing(name, false);
        let committed = false, asked = 0;
        const wrote = [];
        const r = await f.land(standIn(async (args, run) => {
          if (args[0] === "commit") { await run(); committed = true; throw new Error("the commit's git failed after committing"); }
          if (committed && args.join(" ") === "rev-parse HEAD" && ++asked <= dead) throw new Error("dead");
          if (committed && (args.includes("reset") || args.includes("checkout-index"))) wrote.push(args.join(" "));
          return undefined;
        }));
        check(`${tag}: main holds the commit`, git(f.repo, "show", "HEAD:x.txt") === "the branch's", r);
        check(`${tag}: nothing was moved aside or reset`, wrote.length === 0 && read(f.repo, "x.txt") === "the branch's\n" && nothingMoved(f), { wrote, r });
        if (dead === 1) check(`${tag}: reported as landed`, r.ok === true, r);
        else check(`${tag}: says it may have landed, with possible residue, momentary, no moved-HEAD flag`, r.ok === false && /may have landed/.test(r.reason ?? "") && /git log -1/.test(r.reason ?? "") && /git diff --cached/.test(r.reason ?? "") && r.residuePossible === true && r.transient === true && !r.headMovedUnverified, r);
      }

      console.log("\n— S3b git refuses the squash over a file of the owner's, then the unmerged probe dies —");
      {
        const f = await failing("s3c", false);
        let squashing = false;
        const r = await f.land(standIn((args) => {
          if (args[0] === "merge" && args.includes("--squash")) { squashing = true; write(f.repo, "x.txt", "OWNER\n"); }
          if (squashing && args.includes("--unmerged")) { squashing = false; throw new Error("dead"); }
          return undefined;
        }));
        check("S3b: the owner's file is untouched and not moved", read(f.repo, "x.txt") === "OWNER\n" && nothingMoved(f), r);
      }

      console.log("\n— B2 the squash ends with an unconfirmed kill, then the unmerged probe dies —");
      {
        const f = await failing("b2", false);
        let squashed = false, probed = false;
        const wrote = [];
        const r = await f.land(standIn(async (args, run) => {
          if (args.includes("--squash")) {
            await run();
            squashed = true;
            throw new Error("git merge (git child killed): Abort signal received (process tree not fully confirmed dead)");
          }
          // Once: a clean-up asks the same question again, and must be able to go on if it is reached.
          if (squashed && !probed && args.includes("--unmerged")) { probed = true; throw new Error("dead"); }
          if (squashed && (args.includes("reset") || args.includes("checkout-index"))) wrote.push(args.join(" "));
          return undefined;
        }));
        check("B2: the squash ran and was reported unconfirmed", squashed, r);
        check("B2: the repository is quarantined", r.ok === false && r.quarantined === true && !!activeMergeQuarantineFor(f.repo), r);
        check("B2: no file moved, nothing reset, the squash still staged", wrote.length === 0 && nothingMoved(f) && read(f.repo, "x.txt") === "the branch's\n" && git(f.repo, "show", ":x.txt") === "the branch's", { wrote, r });
      }

      console.log("\n— the squash is refused by a quarantine that already stands, and the unmerged probe would die —");
      {
        const f = await failing("sq", false);
        let squashing = false, probed = false;
        const r = await f.land(standIn((args) => {
          if (args.includes("--squash")) { squashing = true; throw new RepoQuarantinedError("an earlier kill"); }
          if (squashing && args.includes("--unmerged")) { probed = true; throw new Error("dead"); }
          return undefined;
        }));
        check("Q: refused as quarantined, without asking the checkout anything", r.ok === false && r.quarantined === true && !probed, r);
        check("Q: nothing moved", nothingMoved(f) && read(f.repo, "x.txt") === "base\n", r);
      }

      console.log("\n— N3 HEAD after a failed commit hangs: asked once —");
      {
        const f = await failing("n3h");
        let committed = false, asked = 0;
        // The read never answers, so the landing's own timer ends the wait and gives the error its class.
        const r = await f.land({ ...standIn((args) => {
          if (args[0] === "commit") committed = true;
          if (committed && args.join(" ") === "rev-parse HEAD") { asked++; return new Promise(() => {}); }
          return undefined;
        }), timeoutMs: 5_000 });
        check("N3 HEAD: exactly one call", asked === 1, asked);
        check("N3 HEAD: handled as unread", r.ok === false && /may have landed/.test(r.reason ?? ""), r);
      }

      console.log("\n— N3 the clean-up's later staged lists time out: each asked once —");
      {
        const f = await failing("n3s");
        let n = 0;
        const r = await f.land(standIn((args) => {
          if (args.includes("--cached") && args.includes("--ignore-submodules=none") && ++n >= 2) throw new WithTimeoutExpiry("diff exceeded its bound");
          return undefined;
        }));
        check("N3 staged: the first list, then one call for each of the two later ones", n === 3, n);
        check("N3 staged: refused and every file is back on the disk", r.ok === false && asBefore(f), r);
      }

      console.log("\n— U3 the second staged list is unread and a reset failed —");
      {
        const f = await failing("u3");
        let n = 0;
        const restored = [];
        const r = await f.land(standIn((args) => {
          if (args.includes("reset")) throw new Error("the reset failed");
          if (args.includes("checkout-index")) restored.push(args.join(" "));
          if (args.includes("--cached") && args.includes("--ignore-submodules=none") && ++n >= 2) throw new Error("dead");
          return undefined;
        }));
        check("U3: nothing was restored", restored.length === 0 && read(f.repo, "feat-a.txt") === null && read(f.repo, "x.txt") === null, { restored, r });
        check("U3: and it is said", r.ok === false && /no file was put back/.test(r.reason ?? ""), r);
      }
    },

    async batchAnswers() {
      // A gate that fails once on one file and passes its retry, so gate_status has a weaker-pass text to word.
      const flaky = () => { let calls = 0; return async () => (++calls === 1
        ? { passed: false, failedStep: "pnpm gate", failedStatus: 1, failedSignal: null, failedTimedOut: false, outputTail: "", failingTest: "FAIL  flaky", failingTestCount: 1, failTierTest: "FAIL  flaky", failTierTestCount: 1, failTierAll: ["FAIL  flaky"] }
        : { passed: true }); };
      // The retry is only taken for a file it can find, beside the runner's script.
      const planted = { gate: () => "pnpm gate", files: (w) => (w === "a" ? [["packages/daemon/test/flaky.mjs", "// fixture\n"], ["packages/daemon/scripts/test-daemon.mjs", "// fixture\n"]] : []) };
      const unread = headRead;
      const ALL = /ALL 2 land on the strength/, UNKNOWN = /not known whether the batch landed; if it did, all 2 rest on this ONE retry/;
      for (const [tag, name, want, setup] of [
        ["B1 landed", "b1y", true, null],
        ["B1 not landed", "b1n", false, { runs: false }],
        ["B1 not known", "b1u", undefined, { runs: false, dies: unread, times: 3 }],
      ]) {
        console.log(`\n— ${tag}: what gate_status says after a retried gate —`);
        let f, value;
        const options = { ...planted, runGate: flaky() };
        if (setup) ({ f, value } = await failedForward(name, { ...options, ...setup }));
        else {
          f = await fixture(name, { names: ["a", "b"], ...options });
          value = (await batch(f)).value;
        }
        const status = f.sessions.gateStatus(value.opId);
        const said = status.retryWarning ?? "";
        check(`${tag}: the gate was retried`, status.retriedFile === "flaky" && status.retryPassed === true, status);
        check(`${tag}: batchLanded is ${want}`, status.batchLanded === want, status.batchLanded);
        check(`${tag}: and the warning says just that`, ALL.test(said) === (want === true) && UNKNOWN.test(said) === (want === undefined), said);
        if (want !== true) check(`${tag}: the result's own warning agrees`, !ALL.test(value.retryWarning ?? "") && UNKNOWN.test(value.retryWarning ?? "") === (want === undefined), value.retryWarning);
        const events = eventsOf(f, "batch_merge_ff_unverified");
        check(`${tag}: the durable event is there exactly when not known, with its reason`, events.length === (want === undefined ? 1 : 0) && (want !== undefined || /fast-forward/.test(events[0]?.detail?.reason ?? "")), events);
      }

      const onTop = (repo) => hook(repo, "post-merge", "git commit -q --allow-empty -m on-top");
      // Back past BOTH of the batch's commits: none of it is left on the branch.
      const beside = (repo) => hook(repo, "post-merge", "git reset -q --hard HEAD~2\ngit commit -q --allow-empty -m beside");
      // Back past the batch's start: the branch holds neither the batch nor the commit it started from.
      const before = (repo) => hook(repo, "post-merge", "git reset -q --hard HEAD~3");
      // Every commit of the batch AND the one under it rewritten into one: the content, and neither sha.
      const folded = (repo) => hook(repo, "post-merge", "git reset -q --soft HEAD~3\ngit commit -q -m folded");
      for (const [tag, name, prepare, extra, unknown] of [
        ["D1 a commit on top of the landed batch", "d1a", onTop, {}, true],
        ["D1 a third commit that does not hold the batch", "d1b", beside, {}, true],
        ["D1 the branch reset to before the batch's start", "d1c", (repo) => { write(repo, "y.txt", "y\n"); commitAll(repo, "chore: y", GIT_ID); before(repo); }, {}, true],
        ["D1 every commit rewritten into one", "d1d", (repo) => { write(repo, "y.txt", "y\n"); commitAll(repo, "chore: y", GIT_ID); folded(repo); }, {}, true],
        ["D1 control: HEAD exactly where the fast-forward started", "d1e", () => {}, { runs: false }, false],
      ]) {
        console.log(`\n— ${tag}, then the fast-forward call fails —`);
        const { f, value, text } = await failedForward(name, { prepare, ...extra });
        const aborted = eventsOf(f, "merge_landing_aborted");
        if (unknown) {
          check(`${tag}: may have landed, and no solo landing`, value.mayHaveLanded === true && value.residuePossible === true && value.fallback.every((x) => x.started === false), value);
          check(`${tag}: no landing is recorded as aborted, and the gate record says unknown`, aborted.length === 0 && f.sessions.gateStatus(value.opId).batchLanded === undefined, aborted);
          check(`${tag}: never says nothing was landed`, !/nothing was landed|landed nothing/.test(text), text);
        } else {
          check(`${tag}: not landed, and each branch goes the solo way`, !value.mayHaveLanded && value.fallback.some((x) => x.started === true), value);
          check(`${tag}: recorded as aborted and not landed`, aborted.length === 2 && f.sessions.gateStatus(value.opId).batchLanded === false, aborted);
        }
      }

      for (const pending of [false, true]) {
        const tag = `N1 the fast-forward's kill is unconfirmed${pending ? " (notice)" : ""}`;
        console.log(`\n— ${tag} —`);
        // Only the words of the unconfirmed kill: no process is left, and none is ended.
        const say = "git merge (git child killed): Abort signal received (process tree not fully confirmed dead)";
        const { f, value, text } = await failedForward(`n1q${pending ? "n" : ""}`, { say, budget: pending ? 1 : undefined });
        check(`${tag}: the repository is quarantined`, !!activeMergeQuarantineFor(f.repo), text);
        check(`${tag}: says so, and that a person has to clear it first`, /QUARANTINED/i.test(text) && /after (that|a person has cleared)/i.test(text), text);
        if (!pending) check(`${tag}: every branch's reason says it too`, value.fallback.every((x) => /QUARANTINED/i.test(x.reason) && /after that/.test(x.reason)), value.fallback);
      }

      for (const [tag, name, back] of [["E without the batch", "e1", 1], ["E at the batch's base", "e2", 2]]) {
        console.log(`\n— ${tag}: a hook checks out another branch there, then the fast-forward call fails —`);
        const { f, value, text } = await failedForward(name, { prepare: (repo) => hook(repo, "post-merge", `git checkout -q -b aside HEAD~${back}`) });
        const at = () => [git(f.repo, "rev-parse", "--abbrev-ref", "HEAD"), git(f.repo, "rev-parse", "HEAD"), git(f.repo, "rev-parse", "main")];
        const [branch, head, main] = at();
        check(`${tag}: the mainline holds the batch and the checkout is elsewhere`, branch === "aside" && head !== main, at());
        check(`${tag}: not known, and no solo landing`, value.mayHaveLanded === true && value.residuePossible === true && value.fallback.every((x) => x.started === false), value);
        check(`${tag}: names the branch, cleans nothing`, /checked out on "aside"/.test(value.reason ?? "") && /nothing was cleaned there/.test(text) && !/nothing was landed|landed nothing/.test(text), text);
        check(`${tag}: no landing is recorded as aborted, and the gate record says unknown`, eventsOf(f, "merge_landing_aborted").length === 0 && f.sessions.gateStatus(value.opId).batchLanded === undefined, f.sessions.gateStatus(value.opId).batchLanded);
      }

      console.log("\n— T a step throws after the gate, before anyone knows whether the batch landed —");
      {
        let f, gated = false, looked = false;
        f = await fixture("tthrow", { names: ["a", "b"], runGate: async () => { gated = true; return { passed: true }; } });
        // The open-operation look takes its own handle first and keeps its errors; the next handle's failure escapes.
        f.sessions.batchFfGitFactory = (p, ms) => {
          if (gated && p === f.repo && looked) throw new Error("injected: no git handle");
          // The merge-rules look makes a repository of its own, which is its own trusted root.
          const real = /loom-rules-/.test(p) ? canonicalGit(p, ms) : canonicalGit(p, ms, undefined, undefined, undefined, f.repo);
          return { raw: async (a) => { const out = await real.raw(a); if (gated && p === f.repo && a.includes("--unmerged")) looked = true; return out; } };
        };
        const value = (await batch(f)).value;
        const status = f.sessions.gateStatus(value.opId);
        const events = eventsOf(f, "batch_merge_ff_unverified");
        check("T: the step threw after the gate", value.postGateThrow === true && /injected/.test(value.reason ?? ""), value);
        check("T: the gate record says unknown", status.batchLanded === undefined, status.batchLanded);
        check("T: and the durable event it points at is there, once, with the reason", events.length === 1 && /MAY have landed/.test(events[0]?.detail?.reason ?? ""), events);
      }

      console.log("\n— N2 a branch dropped at assembly, in a batch that may have landed —");
      {
        const { f, value } = await failedForward("n2", {
          names: ["a", "b", "c"], dies: unread, times: 3,
          prepare: (repo) => { write(repo, "x.txt", "base\n"); commitAll(repo, "chore: x", GIT_ID); },
          files: (w) => (w === "c" ? [["x.txt", "the branch's\n"]] : []),
          after: (x) => { write(x.repo, "x.txt", "main's\n"); commitAll(x.repo, "chore: main x", GIT_ID); },
        });
        const reasonOf = (i) => value.fallback.find((x) => x.workerSessionId === f.workers[i].workerId)?.reason ?? "";
        check("N2: the two in the fast-forward may be on main", [0, 1].every((i) => /may be on main/.test(reasonOf(i))), value.fallback);
        check("N2: the dropped one is not said to be", reasonOf(2) !== "" && !/may be on main|ALREADY_MERGED/.test(reasonOf(2)), reasonOf(2));
      }

      console.log("\n— R a hook moves the checkout to a new branch at the same commit, the fast-forward succeeds —");
      {
        const f = await fixture("rbranch", { names: ["a", "b"] });
        hook(f.repo, "post-merge", "git checkout -q -b elsewhere");
        const value = (await batch(f)).value;
        const tail = `canonical checkout is on "elsewhere", expected "main": restore it BEFORE any worker_merge_confirm; a solo confirm now would land off mainline)`;
        check("R: the mainline is at the batch's tip", git(f.repo, "rev-parse", "main") === git(f.repo, "rev-parse", "HEAD") && both(f), value);
        check("R: diverted, nothing started, the per-branch text whole and unchanged", value.branchDiverted === true && value.fallback.length === 2 && value.fallback.every((x) => x.started === false && x.reason.endsWith(tail) && !/may be on main|ALREADY_MERGED/.test(x.reason)), value.fallback);
        check("R: no aborted landing, and the gate record says unknown", eventsOf(f, "merge_landing_aborted").length === 0 && f.sessions.gateStatus(value.opId).batchLanded === undefined, f.sessions.gateStatus(value.opId).batchLanded);
      }

      console.log("\n— R (notice) the same: the diverted notice, with the look —");
      {
        const f = await fixture("rbranchn", { names: ["a", "b"], budget: 1 });
        hook(f.repo, "post-merge", "git checkout -q -b elsewhere");
        const notices = [];
        const enqueue = f.sessions.enqueueDurableMessage.bind(f.sessions);
        f.sessions.enqueueDurableMessage = (to, text, ...rest) => { notices.push(String(text)); return enqueue(to, text, ...rest); };
        const notice = () => notices.find((t) => t.startsWith("[loom:merge-batch-"));
        await batch(f);
        await waitUntil(notice, { timeoutMs: 120_000, intervalMs: 100, label: "the batch notice (R)" });
        check("R: the notice says to restore the checkout first, and nothing else to do", /^\[loom:merge-batch-diverted\]/.test(notice() ?? "") && /Restore the canonical checkout to the expected mainline branch BEFORE any worker_merge_confirm — a solo confirm now would land off mainline\. /.test(notice() ?? "") && /NOTHING was started/.test(notice() ?? "") && !/may be on main|MAY have landed|ALREADY_MERGED/.test(notice() ?? ""), notice());
        check("R: and where to look, as the answer's lookFor says", /Look first with `git log main` for [0-9a-f]{40} \(a revert/.test(notice() ?? ""), notice());
      }

      console.log("\n— R control: the checkout stood on another branch BEFORE the fast-forward —");
      {
        let repo;
        const f = await fixture("rbefore", { names: ["a", "b"], runGate: async () => { git(repo, "checkout", "-q", "-b", "elsewhere"); return { passed: true }; } });
        repo = f.repo;
        const value = (await batch(f)).value;
        check("R control: diverted and not landed, aborted and recorded so", value.branchDiverted === true && !value.mayHaveLanded && eventsOf(f, "merge_landing_aborted").length === 2 && f.sessions.gateStatus(value.opId).batchLanded === false, value);
      }

      console.log("\n— N5 a hook commits on top and the fast-forward call succeeds (notice) —");
      {
        const f = await fixture("n5h", { names: ["a", "b"], budget: 1 });
        onTop(f.repo);
        const notices = [];
        const enqueue = f.sessions.enqueueDurableMessage.bind(f.sessions);
        f.sessions.enqueueDurableMessage = (to, text, ...rest) => { notices.push(String(text)); return enqueue(to, text, ...rest); };
        const notice = () => notices.find((t) => t.startsWith("[loom:merge-batch-"));
        await batch(f);
        await waitUntil(notice, { timeoutMs: 120_000, intervalMs: 100, label: "the batch notice (N5)" });
        check("N5: the branches are on main", both(f), notice());
        check("N5: asks to look, not to restore a checkout that is right", /is not at the batch's commit/.test(notice() ?? "") && !/moved past/i.test(notice() ?? "") && !/Restore the canonical checkout/.test(notice() ?? ""), notice());
        check("N5: the notice says where to look", /Look first with `git log main` for [0-9a-f]{40} \(a revert/.test(notice() ?? ""), notice());
        check("N5: the durable event is there", eventsOf(f, "batch_merge_ff_unverified").length === 1, eventsOf(f, "batch_merge_ff_unverified"));
      }
    },

    async batchExits() {
      /** A worker's one commit and main under it: the fast-forward called on its own, with a stand-in for git. */
      const bare = async (name, before, deps = {}) => {
        const f = await fixture(name);
        const base = f.mainHead(), target = git(f.repo, "rev-parse", f.w.branch);
        return { f, base, target, r: await fastForwardCanonicalMain(f.repo, base, target, { ...deps, ...standIn(before) }) };
      };
      for (const [tag, name, answer, want] of [
        // Never answered: the reader's own timer must end the wait, and give the error the class that isn't repeated.
        ["B1 HEAD after a failed fast-forward hangs: asked once", "xb1t", () => new Promise(() => {}), 1],
        ["B1 HEAD after a failed fast-forward is silent: asked twice", "xb1s", () => "", 2],
      ]) {
        console.log(`\n— ${tag} —`);
        let failed = false, asked = 0;
        const { r } = await bare(name, (args) => {
          if (args.includes("--ff-only")) { failed = true; throw new Error("the fast-forward failed"); }
          if (failed && args.includes("rev-parse") && args.at(-1) === "HEAD") { asked++; return answer(); }
          return undefined;
        }, { expectedBaseBranch: "main", timeoutMs: 5_000 });
        check(`${tag}: ${want} call(s)`, asked === want, asked);
        check(`${tag}: not known`, r.mayHaveLanded === true && r.residuePossible === true, r);
      }

      for (const [tag, name, fails] of [["N2 no expected branch, a commit on top", "xn2o", false], ["N2 the same, the call failing", "xn2f", true]]) {
        console.log(`\n— ${tag} —`);
        const f = await fixture(name);
        const base = f.mainHead(), target = git(f.repo, "rev-parse", f.w.branch);
        hook(f.repo, "post-merge", "git commit -q --allow-empty -m on-top");
        const r = fails
          ? (await whileDying({ match: ffCall, times: 1, code: 1, runs: true }, () => fastForwardCanonicalMain(f.repo, base, target))).r
          : await fastForwardCanonicalMain(f.repo, base, target);
        check(`${tag}: hands back the branch it expected`, r.mainline === "main" && r.mayHaveLanded === true, r);
      }

      console.log("\n— C1 control: main moves while the gate runs, an ordinary forfeit —");
      {
        let repo, moved = false;
        // Main moves during the batch's gate only: each solo re-gate runs this too.
        const f = await fixture("xc1", { names: ["a", "b"], runGate: async () => { if (!moved) { moved = true; write(repo, "z.txt", "z\n"); commitAll(repo, "chore: z", GIT_ID); } return { passed: true }; } });
        repo = f.repo;
        const value = (await batch(f)).value;
        check("C1: not landed, and each branch goes the solo way", !value.mayHaveLanded && value.fallback.length === 2 && value.fallback.every((x) => x.started !== false), value);
        check("C1: the gate record says not landed", f.sessions.gateStatus(value.opId).batchLanded === false, f.sessions.gateStatus(value.opId));
      }

      console.log("\n— N4 the direct answer of a diverted batch that may have landed —");
      {
        const f = await fixture("xn4d", { names: ["a", "b"] });
        hook(f.repo, "post-merge", "git checkout -q -b elsewhere");
        const value = (await batch(f)).value;
        check("N4: it carries the look", value.branchDiverted === true && value.mayHaveLanded === true && /`git log main` for [0-9a-f]{40} \(a revert/.test(value.lookFor ?? ""), value);
        check("N1: the look names the trailer and the files too", /Loom-Worker-Branch/.test(value.lookFor ?? "") && /files/.test(value.lookFor ?? ""), value.lookFor);
      }

      console.log("\n— N4 the mainline goes back and the fast-forward call succeeds —");
      {
        const f = await fixture("xn4back", { names: ["a", "b"] });
        hook(f.repo, "post-merge", "git reset -q --hard HEAD~1");
        const value = (await batch(f)).value;
        check("N4 back: diverted on the expected branch", value.branchDiverted === true && value.mainlineMovedPast === true, value);
        check("N4 back: not said to have moved past", value.fallback.every((x) => /mainline is not at the batch's commit/.test(x.reason) && !/moved past/i.test(x.reason)), value.fallback);
      }

      console.log("\n— N5 a mainline name that is no plain branch name is kept out of the advised command —");
      {
        const f = await fixture("xplain", { names: ["a", "b"] });
        git(f.repo, "branch", "-m", "m;n");
        hook(f.repo, "post-merge", "git checkout -q -b elsewhere");
        const value = (await batch(f)).value;
        check("N5 name: the look does not carry it", value.mayHaveLanded === true && /^`git log <the mainline branch>` for [0-9a-f]{40} /.test(value.lookFor ?? "") && !(value.lookFor ?? "").includes("m;n"), value);
      }

      console.log("\n— N2 no watermark and no branch at the cut: the service words what the fast-forward read —");
      {
        let repo;
        const f = await fixture("xhanded", { names: ["a", "b"], runGate: async () => { git(repo, "checkout", "-q", "main"); return { passed: true }; } });
        repo = f.repo;
        git(repo, "checkout", "-q", "--detach");
        hook(repo, "post-merge", "git commit -q --allow-empty -m on-top");
        const value = (await batch(f)).value;
        check("N2 handed back: moved, not diverted to elsewhere", value.branchDiverted === true && value.mainlineMovedPast === true, value);
        check("N2 handed back: names main", value.fallback.every((x) => /expected branch "main"/.test(x.reason) && !/expected "\?"/.test(x.reason)) && /^`git log main` for /.test(value.lookFor ?? ""), value);
        check("N2 handed back: the events name it too", ["batch_merge_branch_diverted", "batch_merge_ff_unverified"].every((kind) => eventsOf(f, kind)[0]?.detail?.expectedBranch === "main"), eventsOf(f, "batch_merge_branch_diverted"));
      }

      console.log("\n— X no expected branch: a hook checks out another one, then the fast-forward call fails —");
      {
        const f = await fixture("xnone");
        const base = f.mainHead(), target = git(f.repo, "rev-parse", f.w.branch);
        hook(f.repo, "post-merge", "git checkout -q -b aside HEAD~1");
        const died = await whileDying({ match: ffCall, times: 1, code: 1, runs: true }, () => fastForwardCanonicalMain(f.repo, base, target));
        check("X: the branch read at the start is the expectation: not known", died.r.mayHaveLanded === true && /checked out on "aside"/.test(died.r.reason ?? ""), died.r);
      }

      for (const [tag, name, body] of [
        ["D1 the top commit of the batch is amended", "xd1a", "git commit -q --amend -m amended"],
        ["D1 the branch is reset to the batch's first commit", "xd1r", "git reset -q --hard HEAD~1"],
      ]) {
        console.log(`\n— ${tag}, then the fast-forward call fails —`);
        const { f, value, text } = await failedForward(name, { prepare: (repo) => hook(repo, "post-merge", body) });
        check(`${tag}: part of the batch is on main`, fs.existsSync(path.join(f.repo, "feat-a.txt")), git(f.repo, "log", "--oneline", "-3"));
        check(`${tag}: not known, and no solo landing`, value.mayHaveLanded === true && value.fallback.every((x) => x.started === false), value);
        check(`${tag}: nothing is recorded as aborted or said to be unlanded`, eventsOf(f, "merge_landing_aborted").length === 0 && !/nothing was landed|landed nothing/.test(text), text);
      }

      const unconfirmed = "git merge (git child killed): Abort signal received (process tree not fully confirmed dead)";
      for (const pending of [false, true]) {
        const tag = `N3 the quarantine is cleared before the texts are made${pending ? " (notice)" : ""}`;
        console.log(`\n— ${tag} —`);
        const { f, value, text } = await failedForward(`xn3${pending ? "n" : ""}`, {
          say: unconfirmed, budget: pending ? 1 : undefined,
          after: (x) => {
            // The repo guard is released right after the fast-forward returns, before any text is made.
            const end = x.sessions.gateSemaphore.endSquash.bind(x.sessions.gateSemaphore);
            x.sessions.gateSemaphore.endSquash = (...a) => {
              const q = activeMergeQuarantineFor(x.repo);
              for (const token of q?.tokens ?? []) clearMergeQuarantineByToken(x.repo, token);
              return end(...a);
            };
          },
        });
        check(`${tag}: it was cleared`, !activeMergeQuarantineFor(f.repo), activeMergeQuarantineFor(f.repo));
        check(`${tag}: no text waits for a person`, text !== "" && !/no confirm works|person (has )?clear/i.test(text), text);
        if (!pending) check(`${tag}: the answer is still the quarantined one`, value.quarantined === true && value.mayHaveLanded === true, value);
      }

      // A third branch lands and main takes it back: the batch holds it, so it is never in the fast-forward.
      const heldThird = async (name, budget) => failedForward(name, {
        names: ["a", "b", "c"], say: unconfirmed, budget,
        after: async (x) => {
          await mergeBranch(x.repo, x.workers[2].branch, "feat: c");
          git(x.repo, "-c", "user.email=t@t", "-c", "user.name=t", "revert", "--no-edit", "HEAD");
        },
      });
      console.log("\n— M a held candidate in a batch that may have landed —");
      {
        const { f, value } = await heldThird("xheld");
        const reasonOf = (i) => value.fallback.find((x) => x.workerSessionId === f.workers[i].workerId)?.reason ?? "";
        check("M held: the two in the fast-forward may be on main", value.mayHaveLanded === true && [0, 1].every((i) => /may be on main/.test(reasonOf(i))), value);
        check("M held: the held one is told why, never that it may be on main", /no longer holds landing/.test(reasonOf(2)) && !/may be on main|ALREADY_MERGED/.test(reasonOf(2)), reasonOf(2));
      }

      console.log("\n— M the notice's summary line of that batch —");
      {
        const { text } = await heldThird("xheldn", 1);
        check("M summary: the quarantine words and the held count both", /2 candidate\(s\) NOT started[^.]*only after the quarantine is gone/.test(text) && /1 candidate\(s\) held back over work they landed before/.test(text), text);
      }

      console.log("\n— N4 the durable event cannot be written —");
      {
        const { value, text } = await failedForward("xn4", {
          say: unconfirmed,
          after: (x) => {
            const write_ = x.db.appendEvent.bind(x.db);
            x.db.appendEvent = (e) => { if (e.kind === "batch_merge_ff_unverified") throw new Error("injected: no event"); return write_(e); };
          },
        });
        check("N4: the quarantine answer stands", value.quarantined === true && value.mayHaveLanded === true && !value.postGateThrow && /QUARANTINED/.test(text), value);
        check("N7: the quarantine's text stands once", (value.reason ?? "").split("QUARANTINED").length === 2, value.reason);
      }

      for (const [tag, name, fails] of [["N5 the call succeeds", "xn5o", false], ["N5 the call fails", "xn5f", true]]) {
        console.log(`\n— ${tag}, the hook having moved to another branch and staged a file —`);
        const prepare = (repo) => hook(repo, "post-merge", "git checkout -q -b elsewhere\necho H > hooked.txt\ngit add hooked.txt");
        let value;
        if (fails) ({ value } = await failedForward(name, { prepare }));
        else {
          const f = await fixture(name, { names: ["a", "b"] });
          prepare(f.repo);
          value = (await batch(f)).value;
        }
        check(`${tag}: names what was newly staged`, value.branchDiverted === true && /hooked\.txt/.test(value.reason ?? ""), value.reason);
      }
    },

    // @decision ba4a3a35 — main's door cannot ask under a quarantine: that must neither lose a verdict nor start anything.
    async batchRefire() {
      const unconfirmed = "git merge (git child killed): Abort signal received (process tree not fully confirmed dead)";
      const lift = (repo) => { for (const token of activeMergeQuarantineFor(repo)?.tokens ?? []) clearMergeQuarantineByToken(repo, token); };
      const call = async (f, workers = f.workers) => (await f.sessions.mergeBatchTracked(f.mgrId, workers.map((w) => w.workerId))).value;
      const nothingStarted = (v) => v?.fallback.length > 0 && v.fallback.every((x) => x.started === false);

      console.log("\n— F the same call again while the quarantine stands —");
      {
        const { f, value } = await failedForward("frefire", { say: unconfirmed });
        const main = git(f.repo, "rev-parse", "main");
        const again = await call(f);
        check("F again: the same op's verdict",again.opId === value.opId && again.quarantined === true && again.mayHaveLanded === true && !!again.lookFor, again);
        check("F again: nothing says not landed, and main stands", !/not landed/i.test(JSON.stringify(again)) && git(f.repo, "rev-parse", "main") === main && both(f), again);
        check("F again: a verdict that says it may have landed gets no second sentence", again.reason === value.reason, again.reason);

        console.log("\n— F and again after the quarantine is gone —");
        lift(f.repo);
        const after = await call(f);
        check("F after: nothing is landed a second time", git(f.repo, "rev-parse", "main") === main && both(f), after);
      }

      // A third branch lands and main takes it back; the quarantine is another batch's, over the other two.
      const othersQuarantine = async (name) => {
        const f = await fixture(name, { names: ["a", "b", "c"] });
        await mergeBranch(f.repo, f.workers[2].branch, "feat: c");
        git(f.repo, "-c", "user.email=t@t", "-c", "user.name=t", "revert", "--no-edit", "HEAD");
        await whileDying({ match: ffCall, times: 1, code: 1, runs: true, say: unconfirmed }, () => call(f, f.workers.slice(0, 2)));
        check(`${name}: (setup) quarantined, the third taken back`, !!activeMergeQuarantineFor(f.repo) && read(f.repo, "feat-c.txt") === null, git(f.repo, "log", "--oneline", "-4"));
        return f;
      };
      console.log("\n— F another set under a quarantine somebody else raised, a taken-back branch in it —");
      {
        const f = await othersQuarantine("fothers");
        const main = git(f.repo, "rev-parse", "main");
        const value = await call(f);
        check("F others: starts nothing, says nothing about main", nothingStarted(value) && !/not landed/i.test(JSON.stringify(value)), value);
        check("F others: the whole call is refused as quarantined", value.quarantined === true, value);
        check("F others: main stands, without the taken-back branch", git(f.repo, "rev-parse", "main") === main && read(f.repo, "feat-c.txt") === null, value);
        lift(f.repo);
        const after = await call(f);
        check("F others: the same call asks again once it is gone", after.opId !== value.opId && /no longer holds landing/.test(JSON.stringify(after)) && read(f.repo, "feat-c.txt") === null, after);
      }

      console.log("\n— F the first call held one and landed the others, then the same call again —");
      {
        const { f, value } = await failedForward("fheldfirst", {
          names: ["a", "b", "c"], say: unconfirmed,
          after: async (x) => {
            await mergeBranch(x.repo, x.workers[2].branch, "feat: c");
            git(x.repo, "-c", "user.email=t@t", "-c", "user.name=t", "revert", "--no-edit", "HEAD");
          },
        });
        const main = git(f.repo, "rev-parse", "main");
        const again = await call(f);
        check("F held first: the same op's verdict", again.opId === value.opId && again.mayHaveLanded === true, again);
        check("F held first: starts nothing, main stands", nothingStarted(again) && git(f.repo, "rev-parse", "main") === main, again);
      }

      console.log("\n— F one held for work main took back, one that could not be asked, in a quarantined batch —");
      {
        const { text } = await failedForward("fcount", {
          names: ["a", "b", "c", "d"], say: unconfirmed, budget: 1,
          after: async (x) => {
            await mergeBranch(x.repo, x.workers[2].branch, "feat: c");
            git(x.repo, "-c", "user.email=t@t", "-c", "user.name=t", "revert", "--no-edit", "HEAD");
            const kept = x.sessions.landingKept.bind(x.sessions);
            x.sessions.landingKept = (repo, branch, ...rest) => (branch === x.workers[3].branch ? Promise.resolve({ state: "unread", why: "injected", mainline: "main" }) : kept(repo, branch, ...rest));
          },
        });
        check("F count: each kind is counted apart", /2 candidate\(s\) NOT started/.test(text) && /1 candidate\(s\) held back over work they landed before/.test(text) && /1 candidate\(s\) held back because main could not be asked/.test(text), text);
        check("F count: the held ones are told to wait for the quarantine too", /held back over work[^.]*only after the quarantine is gone/.test(text) && /could not be asked[^.]*only after the quarantine is gone/.test(text), text);
        check("F count: a held one's own reason says it, in front", /Quarantined: no confirm until cleared\. [^\n]*?main no longer holds landing/.test(text), text);
      }

      for (const [tag, name, set] of [["F one candidate", "fone", (f) => [f.workers[2]]], ["F merge gate off", "foff", (f) => f.workers]]) {
        console.log(`\n— ${tag}: a return in front of the attach, under a quarantine —`);
        const f = await othersQuarantine(name);
        if (name === "foff") {
          const project = f.db.getProject(f.db.getSession(f.mgrId).projectId);
          f.db.setProjectConfig(project.id, { ...project.config, orchestration: { ...project.config.orchestration, mergeGate: "off" } });
        }
        const main = git(f.repo, "rev-parse", "main");
        const value = await call(f, set(f));
        check(`${tag}: no solo confirm is started, main stands`, nothingStarted(value) && git(f.repo, "rev-parse", "main") === main, value);
        check(`${tag}: the whole call is refused as quarantined`, value.quarantined === true, value);
      }

      const raise = (repo) => enterMergeQuarantine(repo, "other-branch", "injected: another operation's kill", "other-op");
      const refusedWhole = (v) => v?.quarantined === true && !v.opId && v.landed.length === 0 && nothingStarted(v);
      /** A look under a quarantine may add nothing to the registry and may never mint. */
      const watchRegistry = (f) => {
        const registry = f.sessions.pendingOps;
        const seen = { attaches: 0, before: registry.entries.size, size: () => registry.entries.size };
        const attach = registry.attach.bind(registry);
        registry.attach = (...args) => { seen.attaches++; return attach(...args); };
        return seen;
      };

      console.log("\n— F cleared, then raised again by another operation —");
      {
        const { f, value } = await failedForward("fagain", { say: unconfirmed });
        const main = git(f.repo, "rev-parse", "main");
        lift(f.repo);
        raise(f.repo);
        const seen = watchRegistry(f);
        const again = await call(f);
        check("F raised again: the old raiser's verdict is not served", refusedWhole(again) && !again.mayHaveLanded && value.opId !== undefined, again);
        check("F raised again: the look mints nothing and leaves the registry as it was", seen.attaches === 0 && seen.size() === seen.before, seen.attaches);
        check("F raised again: main stands", git(f.repo, "rev-parse", "main") === main && both(f), again);
      }

      console.log("\n— F a set no operation ran over: the look leaves nothing behind —");
      {
        const f = await fixture("fnone", { names: ["a", "b"] });
        raise(f.repo);
        const seen = watchRegistry(f);
        const value = await call(f);
        check("F none: refused whole", refusedWhole(value), value);
        check("F none: says to look at main first, with nothing remembered", /Look at main before/.test(value.reason ?? "") && !/earlier merge_batch/.test(value.reason ?? ""), value.reason);
        check("F none: the look mints nothing and leaves the registry as it was", seen.attaches === 0 && seen.size() === seen.before, seen.attaches);
        const nothing = f.sessions.pendingOps.joinOnly?.("merge-batch:none:none", "no-such-op", 1);
        check("F none: a join of an unknown op answers nothing and adds nothing", nothing === undefined && seen.size() === seen.before, nothing);
      }

      console.log("\n— F a main-side revert between the two calls —");
      {
        const { f, value } = await failedForward("freverted", { say: unconfirmed });
        git(f.repo, "-c", "user.email=t@t", "-c", "user.name=t", "revert", "--no-edit", "HEAD");
        const main = git(f.repo, "rev-parse", "main");
        const again = await call(f);
        check("F reverted: the same op's verdict, nothing assembled", again.opId === value.opId && git(f.repo, "rev-parse", "main") === main, again);
        lift(f.repo);
        const after = await call(f);
        check("F reverted: once lifted, the taken-back branch is held, not landed again", /no longer holds landing/.test(JSON.stringify(after)) && git(f.repo, "rev-parse", "main") === main, after);
      }

      console.log("\n— F a landed batch, asked again under another operation's quarantine —");
      {
        const f = await fixture("fcached", { names: ["a", "b"] });
        const value = await call(f);
        check("F cached: (setup) landed", value.ok === true && both(f), value);
        const main = git(f.repo, "rev-parse", "main");
        raise(f.repo);
        const again = await call(f);
        check("F cached: a landed verdict is not replayed under another's latch", refusedWhole(again) && git(f.repo, "rev-parse", "main") === main, again);
        check("F cached: says to look at main first, nothing about the branches", /Look at main before/.test(again.reason ?? "") && !/landed verdict|not landed|did not land/i.test(JSON.stringify(again)), again);
      }

      console.log("\n— F a landed card, confirmed as the refusal says: after the quarantine —");
      {
        const f = await fixture("fgone", { names: ["a", "b"] });
        await mergeBranch(f.repo, f.workers[0].branch, "feat: a");
        fs.rmSync(f.workers[0].worktreePath, { recursive: true, force: true });
        const main = git(f.repo, "rev-parse", "main");
        raise(f.repo);
        const said = (await call(f)).reason ?? "";
        check("F gone: the refusal says to confirm only afterwards, and promises no answer before", /only after the quarantine is gone, not before/.test(said) && !/answers merged|still finishes/.test(said), said);
        lift(f.repo);
        const confirmed = await f.confirm(f.workers[0]);
        const column = f.db.getTask(f.workers[0].taskId).columnKey;
        check("F gone: that confirm finishes the card", confirmed?.merged === true && column === "done" && git(f.repo, "rev-parse", "main") === main, { confirmed, column });
      }

      console.log("\n— F another landing commits while the raiser is assembling —");
      {
        const f = await fixture("fbeside", { names: ["a", "b"] });
        let landed = false;
        const pick = (a) => {
          if (!a.includes("cherry-pick") || a.includes("--abort")) return false;
          if (!landed) {
            landed = true;
            git(f.repo, "merge", "--squash", f.workers[0].branch);
            git(f.repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "feat: a");
          }
          return true;
        };
        const { r: value } = await whileDying({ match: pick, times: 1, code: 1, runs: true, say: unconfirmed }, () => call(f));
        check("F beside: (setup) raised in assembly, a on main", value.quarantined === true && !value.mayHaveLanded && read(f.repo, "feat-a.txt") !== null, value);
        const again = await call(f);
        check("F beside: the raiser's verdict, saying a branch may be on main", again.opId === value.opId && again.landed.length === 0 && !again.mayHaveLanded && /may have landed by another way/.test(again.reason ?? "") && /look at main/.test(again.reason ?? ""), again);
      }

      console.log("\n— F a latch raised between the first look and the attach —");
      {
        const f = await fixture("fwindow", { names: ["a", "b"] });
        const real = f.sessions.redSelfCheckFor.bind(f.sessions);
        let done = false;
        f.sessions.redSelfCheckFor = async (...args) => { if (!done) { done = true; raise(f.repo); } return real(...args); };
        const main = git(f.repo, "rev-parse", "main");
        const seen = watchRegistry(f);
        const value = await call(f);
        check("F window: refused whole, nothing minted", done && refusedWhole(value) && seen.attaches === 0 && seen.size() === seen.before && git(f.repo, "rev-parse", "main") === main, value);
        lift(f.repo);
        const after = await call(f);
        check("F window: nothing was left held, the batch starts and lands", after.ok === true && both(f), after);
      }

      console.log("\n— F the raiser, with a tip that cannot be read and one that has moved —");
      {
        const { f, value } = await failedForward("ftips", { say: unconfirmed });
        const refusedLooking = (v) => refusedWhole(v) && v.lookFor === value.lookFor && /earlier merge_batch.*Look at main before/.test(v.reason ?? "");
        const unread = await whileDying({ match: (a) => a.includes("for-each-ref"), times: 1, code: 1 }, () => call(f));
        check("F tips: one that could not be read refuses, with where to look", unread.hits > 0 && refusedLooking(unread.r), unread.r);
        const both2 = await call(f, [f.workers[0], f.workers[1], f.workers[0]]);
        const reversed = await call(f, [f.workers[1], f.workers[0]]);
        check("F set: an id twice and another order get the same verdict", both2.opId === value.opId && reversed.opId === value.opId, { both2, reversed });
        write(f.workers[0].worktreePath, "after.txt", "after\n");
        commitAll(f.workers[0].worktreePath, "feat: after", GIT_ID);
        const moved = await call(f);
        check("F tips: a moved one refuses", refusedLooking(moved), moved);
      }

      console.log("\n— F a commit between the review check and the attach —");
      {
        const { f, value } = await failedForward("flate", {
          say: unconfirmed,
          after: (x) => {
            const real = x.sessions.redSelfCheckFor.bind(x.sessions);
            let done = false;
            x.sessions.redSelfCheckFor = async (...args) => {
              if (!done) { done = true; write(x.workers[0].worktreePath, "late.txt", "late\n"); commitAll(x.workers[0].worktreePath, "feat: late", GIT_ID); }
              return real(...args);
            };
          },
        });
        check("F late: (setup) the late commit is not on main", value.mayHaveLanded === true && read(f.repo, "late.txt") === null, value);
        const again = await call(f);
        check("F late: the tip remembered is the one that was picked", refusedWhole(again), again);
      }

      console.log("\n— F a long mainline name: the command stays in the notice —");
      {
        const long = `release/${"x".repeat(75)}`;
        const { text } = await failedForward("flong", {
          names: ["a", "b", "c"], say: unconfirmed, budget: 1,
          prepare: (repo) => git(repo, "branch", "-m", long),
          // The door's answer for a taken-back branch with new work; the row is about where the text stands.
          after: (x) => {
            const kept = x.sessions.landingKept.bind(x.sessions);
            const gone = { state: "gone", tips: ["1".repeat(40)], landedSha: "2".repeat(40), newer: true, work: true, branchTip: "3".repeat(40), baseSha: "4".repeat(40), mainline: long };
            x.sessions.landingKept = (repo, branch, ...rest) => (branch === x.workers[2].branch ? Promise.resolve(gone) : kept(repo, branch, ...rest));
          },
        });
        check("F long: the whole cherry-pick command is in the notice", text.includes(long) && /`git cherry-pick --no-merges [0-9a-f]{8} --not [0-9a-f ]+`/.test(text), text);
        // The row above proves something only while this name is long enough: the command's end fits the notice's
        // 220 characters, and would not with the wait (38 characters and a blank) in front.
        const said = /worker [\w-]{8}: ((?:(?!; worker ).)*?`git cherry-pick --no-merges [0-9a-f]{8} --not [0-9a-f ]+`)/s.exec(text)?.[1] ?? "";
        check("F long: (setup) the command would be cut with the wait in front", said.length > 220 - 39 && said.length <= 220, said.length);
      }

      // A gate that is red while `red` exists.
      const redGate = (name) => {
        const at = fs.mkdtempSync(path.join(os.tmpdir(), `loom-${name}-`));
        registerForCleanup(at);
        const script = path.join(at, "gate.mjs").replaceAll("\\", "/"), red = path.join(at, "red").replaceAll("\\", "/");
        fs.writeFileSync(script, `import fs from "node:fs";\nprocess.exit(fs.existsSync(${JSON.stringify(red)}) ? 1 : 0);\n`);
        fs.writeFileSync(red, "");
        return { gate: () => `node "${script}"`, green: () => fs.rmSync(red) };
      };

      console.log("\n— F a red batch, then a direct confirm that lands unconfirmed —");
      {
        const g = redGate("fsolo");
        const f = await fixture("fsolo", { names: ["a", "b"], gate: g.gate });
        const value = await call(f);
        check("F solo: (setup) red, nothing landed", value.ok === false && !both(f), value);
        g.green();
        const commit = (a) => a.includes("commit") && !a.includes("commit-tree");
        const solo = await whileDying({ match: commit, times: 1, code: 1, runs: true, say: unconfirmed }, () => f.sessions.confirmWorkerMergeTracked(f.mgrId, f.workers[0].workerId, true));
        check("F solo: (setup) its kill unconfirmed, quarantined, a on main", solo.hits > 0 && !!activeMergeQuarantineFor(f.repo) && read(f.repo, "feat-a.txt") !== null, solo.r);
        const again = await call(f);
        check("F solo: refused, the red verdict is not replayed", refusedWhole(again) && !/gate failed|"gateFailed"/i.test(JSON.stringify(again)), again);
      }

      console.log("\n— F the newest run lands all, the older one was red —");
      {
        const g = redGate("folder");
        const f = await fixture("folder", { names: ["a", "b", "c"], gate: g.gate });
        const kept = f.sessions.landingKept.bind(f.sessions);
        f.sessions.landingKept = (repo, branch, ...rest) => (branch === f.workers[2].branch ? Promise.resolve({ state: "unread", why: "injected", mainline: "main" }) : kept(repo, branch, ...rest));
        const first = await call(f);
        f.sessions.landingKept = kept;
        g.green();
        const { r: second } = await whileDying({ match: ffCall, times: 1, code: 1, runs: true, say: unconfirmed }, () => call(f));
        check("F older: (setup) red, then all three may be on main", first.ok === false && second.mayHaveLanded === true && second.opId !== first.opId, { first, second });
        check("F older: its own latch serves it", (await call(f)).opId === second.opId, second);
        lift(f.repo);
        raise(f.repo);
        const again = await call(f);
        check("F older: under another's latch neither run is replayed", refusedWhole(again) && again.lookFor === second.lookFor && /Look at main before/.test(again.reason ?? ""), again);
      }

      console.log("\n— F an older run raises after a newer one over the same set was minted —");
      {
        const at = fs.mkdtempSync(path.join(os.tmpdir(), "loom-ftwo-"));
        registerForCleanup(at);
        const script = path.join(at, "gate.mjs").replaceAll("\\", "/"), dir = at.replaceAll("\\", "/");
        fs.writeFileSync(script, `import fs from "node:fs";\nconst id = process.env.LOOM_GATE_OP_ID, dir = ${JSON.stringify(dir)};\nfs.writeFileSync(dir + "/running-" + id, "");\nfor (const until = Date.now() + 90_000; !fs.existsSync(dir + "/release-" + id) && Date.now() < until;) await new Promise((done) => setTimeout(done, 50));\n`);
        const f = await fixture("ftwo", { names: ["a", "b", "c"], budget: 1, gate: () => `node "${script}"` });
        const project = f.db.getProject(f.db.getSession(f.mgrId).projectId);
        f.db.setProjectConfig(project.id, { ...project.config, orchestration: { ...project.config.orchestration, maxConcurrentWorkers: 2 } });
        const [a, b, c] = f.workers.map((w) => w.workerId);
        const older = (await f.sessions.mergeBatchTracked(f.mgrId, [a, b, c])).op?.opId;
        await waitUntil(() => fs.existsSync(path.join(at, `running-${older}`)), { timeoutMs: 90_000, intervalMs: 50, label: "the older batch's gate is running" });
        const newer = (await f.sessions.mergeBatchTracked(f.mgrId, [c, a, b])).op?.opId;
        check("F two: (setup) a second run over the set while the first runs", !!older && !!newer && older !== newer, { older, newer });
        await whileDying({ match: ffCall, times: 1, code: 1, runs: true, say: unconfirmed }, async () => {
          fs.writeFileSync(path.join(at, `release-${older}`), "");
          return f.sessions.pendingOps.awaitSettleByOpId(older, 90_000);
        });
        fs.writeFileSync(path.join(at, `release-${newer}`), "");
        await f.sessions.pendingOps.awaitSettleByOpId(newer, 90_000);
        const again = await call(f);
        check("F two: the older raiser is served", again.opId === older && again.mayHaveLanded === true, again);
      }

      console.log("\n— F a new run drops the older one's record —");
      {
        const g = redGate("fdrop");
        const f = await fixture("fdrop", { names: ["a", "b"], gate: g.gate });
        const first = await call(f);
        const [op] = [...f.sessions.batchOpsBySet.values()][0];
        write(f.workers[0].worktreePath, "fix.txt", "fix\n");
        commitAll(f.workers[0].worktreePath, "feat: fix", GIT_ID);
        const second = await call(f);
        const remembered = [...f.sessions.batchOpsBySet.values()][0];
        check("F drop: one op per set, the older one's record gone", second.opId !== first.opId && remembered.length === 1 && remembered[0].opId === second.opId && f.sessions.pendingOps.joinOnly(op.key, op.opId, 1) === undefined, { first, second, remembered: remembered.length });
      }

      console.log("\n— F the same call while the batch is still running, under another operation's quarantine —");
      {
        const at = fs.mkdtempSync(path.join(os.tmpdir(), "loom-frun-"));
        registerForCleanup(at);
        const script = path.join(at, "gate.mjs").replaceAll("\\", "/"), release = path.join(at, "release").replaceAll("\\", "/");
        const running = path.join(at, "running").replaceAll("\\", "/");
        fs.writeFileSync(script, `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(running)}, "");\nfor (const until = Date.now() + 90_000; !fs.existsSync(${JSON.stringify(release)}) && Date.now() < until;) await new Promise((done) => setTimeout(done, 50));\n`);
        const f = await fixture("frun", { names: ["a", "b"], budget: 1, gate: () => `node "${script}"` });
        const ids = f.workers.map((w) => w.workerId);
        const first = await f.sessions.mergeBatchTracked(f.mgrId, ids);
        await waitUntil(() => fs.existsSync(running), { timeoutMs: 90_000, intervalMs: 50, label: "the batch gate is running" });
        check("F running: (setup) the first call is pending, its gate running", first.settled === false, first);
        const main = git(f.repo, "rev-parse", "main");
        raise(f.repo);
        const second = await f.sessions.mergeBatchTracked(f.mgrId, ids);
        check("F running: joined, never refused beside it", second.settled === false && second.op.opId === first.op?.opId, second);
        fs.writeFileSync(release, "");
        await f.sessions.pendingOps.awaitSettleByOpId(first.op?.opId, 90_000);
        const third = await call(f);
        check("F running: it only met that quarantine, so its verdict is not served", refusedWhole(third) && git(f.repo, "rev-parse", "main") === main, third);
      }
    },

    async signal() {
      const tree = "1".repeat(40);
      {
        console.log("\n— N3 the preview ends by a signal after a warning: confirm —");
        const f = await fixture("n3w");
        write(f.repo, "main.txt", "m\n");
        commitAll(f.repo, "chore: main side", GIT_ID);
        const died = await whileDying({ match: (a) => a.includes("merge-tree"), times: 1, code: null, say: "warning: something\n" }, () => f.confirm());
        check("N3: a call died", died.hits > 0, died.hits);
        check("N3: no exit code is no answer, whatever was printed", died.r?.merged === false && died.r?.unionMergeTransient === true && NO_ANSWER.test(died.r?.reason ?? ""), died.r);
        check("N3: the second confirm asks again, and lands", (await f.confirm())?.merged === true, died.r);
      }
      for (const [tag, name, print] of [["B3 without a word", "b3a", undefined], ["B3 after its tree line", "b3b", `${tree}\n`]]) {
        console.log(`\n— ${tag}: the union's preview ends by a signal: confirm —`);
        const f = await fixture(name);
        write(f.repo, "main.txt", "m\n");
        commitAll(f.repo, "chore: main side", GIT_ID);
        const died = await whileDying({ match: (a) => a.includes("merge-tree"), times: 1, code: null, print }, () => f.confirm());
        check(`${tag}: a call died`, died.hits > 0, died.hits);
        check(`${tag}: not landed, momentary, saying git gave no answer`, died.r?.merged === false && died.r?.unionMergeTransient === true && NO_ANSWER.test(died.r?.reason ?? ""), died.r);
        const again = await f.confirm();
        check(`${tag}: the second confirm asks again, and lands`, again?.merged === true && fs.existsSync(path.join(f.repo, "feat-a.txt")), again);
      }
    },

    async batchHead() {
      for (const [tag, name, landed] of [["BF1 the fast-forward landed", "bf1", true], ["BF2 the fast-forward did not land", "bf2", false]]) {
        for (const pending of [false, true]) {
          const row = `${tag}${pending ? " (notice)" : ""}`;
          console.log(`\n— ${row}, then HEAD is not answered —`);
          const f = await fixture(`${name}${pending ? "n" : ""}`, { names: ["a", "b"], budget: pending ? 1 : undefined });
          const notices = [];
          const enqueue = f.sessions.enqueueDurableMessage.bind(f.sessions);
          f.sessions.enqueueDurableMessage = (to, text, ...rest) => { notices.push(String(text)); return enqueue(to, text, ...rest); };
          const notice = () => notices.find((t) => t.startsWith("[loom:merge-batch-"));
          const before = f.mainHead();
          let failed = false;
          const match = (a) => {
            if (a.includes("--ff-only") && a.includes("merge")) return (failed = true);
            return failed && headRead(a);
          };
          const died = await whileDying({ match, times: 3, code: 1, runs: landed }, async () => {
            const r = await batch(f);
            for (const until = Date.now() + 120_000; pending && !notice() && Date.now() < until;) await new Promise((done) => setTimeout(done, 100));
            return r;
          });
          check(`${row}: the calls died`, died.hits === 3, died.hits);
          check(`${row}: main ${landed ? "holds both branches" : "is unmoved"}`, landed ? fs.existsSync(path.join(f.repo, "feat-a.txt")) && fs.existsSync(path.join(f.repo, "feat-b.txt")) : f.mainHead() === before, git(f.repo, "log", "--oneline", "-3"));
          const text = pending ? notice() ?? "" : textOf(died);
          check(`${row}: says whether main moved could not be read, that it may have landed, and names both looks`, /whether the fast-forward moved main could not be read/.test(text) && (pending ? /MAY have landed/ : /may be on main/).test(text) && /git log main/.test(text) && /for [0-9a-f]{40} \(a revert may stand on top of it\)/.test(text) && /git diff --cached/.test(text), text);
          check(`${row}: never says nothing was landed`, !/nothing was landed|landed nothing/.test(text), text);
          if (pending) continue;
          const value = died.r.value;
          check(`${row}: no solo landing was started`, value.fallback?.length === 2 && value.fallback.every((x) => x.started === false), value.fallback);
          check(`${row}: the gate record says unknown, not "not landed"`, f.sessions.gateStatus(value.opId).batchLanded === undefined, f.sessions.gateStatus(value.opId).batchLanded);
          const aborted = f.db.listEventsSince(0, 100000).filter((e) => e.kind === "merge_landing_aborted" && e.managerSessionId === f.mgrId);
          check(`${row}: no landing is recorded as aborted`, aborted.length === 0, aborted);
        }
      }
    },

    async batchHooked() {
      console.log("\n— N1 a hook leaves something staged after the fast-forward, that list dies —");
      const f = await fixture("n1", { names: ["a", "b"] });
      hook(f.repo, "post-merge", "echo HOOKED > hooked.txt\ngit add hooked.txt");
      let forwarded = false;
      const match = (a) => {
        if (a.includes("--ff-only") && a.includes("merge")) { forwarded = true; return false; }
        return forwarded && a.includes("--cached") && a.includes("--no-renames");
      };
      const died = await whileDying({ match, times: 1, code: 1 }, () => batch(f));
      check("N1: a call died", died.hits > 0, died.hits);
      check("N1: the hook's file is staged", git(f.repo, "diff", "--cached", "--name-only") === "hooked.txt", git(f.repo, "status", "--porcelain"));
      check("N1: may have landed, could not be read", died.r.value?.unverified === true && /MAY have landed/.test(textOf(died)) && /could not be read/.test(textOf(died)), textOf(died));
    },

    async batchLooks() {
      console.log("\n— C4c the batch's list of what the landing writes is cut off —");
      const f = await fixture("c4c", { names: ["a", "b"] });
      const print = `:000000 100644 ${"0".repeat(40)} ${"1".repeat(40)} A\0zzz.txt\0`;
      const died = await whileDying({ match: (a) => a.includes("-C") && a.includes("--raw"), times: 1, code: 1, print }, () => batch(f));
      check("C4c: a call died", died.hits > 0, died.hits);
      // The batch itself lands nothing; its candidates then go the solo way, with every git alive.
      check("C4c: the batch landed nothing, saying git gave no answer", (died.r.value ?? died.r).landed?.length === 0 && NO_ANSWER.test(textOf(died)), textOf(died));
    },
  };
}
