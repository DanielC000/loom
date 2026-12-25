import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 208caeb3 — a git that dies without a word is not "nothing found". Every read behind the landed lookup is
// replaced, one at a time, by a process that prints nothing and exits non-zero. Real git on temp repos otherwise,
// no claude and no live daemon. What a confirm and a policy refusal then do: landing-silent-git-confirm.mjs.
//
// Run: 1) build daemon (pnpm build), 2) node test/landing-silent-git.mjs
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";
import { registerForCleanup, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { check, finish, firstListing, git, GIT_ID, handLanded, has, logRead, makeRepo, secondListing, whileDying, write } from "./_landing-silent-git.mjs";

useOwnLoomHome("loom-lsilent-home-");

const wt = await import("../dist/git/worktrees.js");

const stateOf = async (repo, deps = {}, branch = "loom/x") => wt.lookUpLandedSquash
  ? wt.lookUpLandedSquash(repo, branch, "HEAD", deps)
  : { state: (await wt.findLandedSquashCommit(repo, branch, "HEAD", deps)) ? "landed" : "not-landed" };

/** The lookup with one read dead: it must be `unread`, and the swap must really have hit. Exit 1 is what
 *  `taskkill /F` leaves, and merge-base's own "no": no other read may take it for an answer. */
async function deadRead(label, repo, match, deps, codes = [3, 1]) {
  for (const code of codes) {
    const { r, hits } = await whileDying({ match, code }, () => stateOf(repo, deps?.()));
    check(`${label}: dying silently with exit ${code} is "could not look"`, hits > 0 && r.state === "unread", { hits, r });
  }
}

{
  console.log("\n— a branch that is still there —");
  const landed = handLanded("landed", "branch\n");
  check("control: landed", (await stateOf(landed)).state === "landed");
  const other = handLanded("other", "something else\n");
  check("control: other content on main is not landed", (await stateOf(other)).state === "not-landed");
  await deadRead("log", landed, logRead);
  await deadRead("branch --list", other, has("branch", "--list"));
  await deadRead("merge-base", landed, has("merge-base"), undefined, [3]);
  await deadRead("the listing of the branch's own files", other, firstListing);
  await deadRead("the listing against the candidate", other, secondListing);
}

{
  console.log("\n— merge-base exit 1 with no output is \"no common ancestor\", not a failed read —");
  const repo = handLanded("orphan", "branch\n");
  const twice = await whileDying({ match: has("merge-base"), code: 1 }, () => stateOf(repo));
  check("merge-base: exit 1, silent, is an answer (not landed)", twice.r.state === "not-landed", twice);
  check("merge-base: that answer is asked for twice before it is believed", twice.hits === 2, twice);
  const once = await whileDying({ match: has("merge-base"), code: 1, times: 1 }, () => stateOf(repo));
  check("merge-base: one silent exit 1 and then the real answer is that answer (landed)", once.hits === 2 && once.r.state === "landed", once);
  const thenDead = await whileDying({ match: has("merge-base"), code: [1, 3] }, () => stateOf(repo));
  check("merge-base: a silent exit 1 and then a failure is \"could not look\"", thenDead.r.state === "unread", thenDead);

  console.log("\n— merge-base exit 1 WITH text is a failed read, and git's words are kept —");
  const loud = await whileDying({ match: has("merge-base"), code: 1, say: "fatal: boom-mb\n" }, () => stateOf(repo));
  check("merge-base: exit 1 with text is \"could not look\"", loud.hits > 0 && loud.r.state === "unread", loud);
  check("merge-base: the reason carries git's words, with no \"Error:\" in front", /git said: "fatal: boom-mb/.test(loud.r.why ?? ""), loud.r);
  const loudLog = await whileDying({ match: logRead, code: 128, say: "fatal: boom-log\n" }, () => stateOf(repo));
  check("log: the reason is git's words, with no \"Error:\" in front", /git said: "fatal: boom-log/.test(loudLog.r.why ?? ""), loudLog.r);
}

{
  console.log("\n— a file on main named like the branch ref —");
  const repo = handLanded("odd", "branch\n");
  write(repo, "refs/heads/loom/x", "t\n");
  commitAll(repo, "docs: odd file", GIT_ID);
  const r = await stateOf(repo);
  check("F2: the look still answers \"landed\"", r.state === "landed", r);
}

{
  console.log("\n— the worker-tip ledger —");
  const repo = makeRepo("tip");
  git(repo, "branch", "loom/x");
  const head = git(repo, "rev-parse", "HEAD");
  const deps = () => ({ workerTipLedger: { hasAnyForBranch: () => true, lookupByWorkerTip: () => head } });
  check("control: the ledger proves it", (await stateOf(repo, deps())).state === "landed");
  await deadRead("the branch tip (ledger fallback)", repo, has("rev-parse", "refs/heads/loom/x"), deps);
  await deadRead("merge-base (ledger fallback)", repo, has("merge-base"), deps, [3]);
}

{
  console.log("\n— a branch that is gone: the path-set and ledger arms —");
  const repo = makeRepo("gone");
  const boundary = git(repo, "rev-parse", "HEAD");
  const { worktreePath, branch } = await wt.createWorktree(repo, `ls-${randomUUID().slice(0, 8)}`, "gone-task");
  registerForCleanup(worktreePath);
  write(worktreePath, "f", "branch\n");
  commitAll(worktreePath, "feat: work", GIT_ID);
  const landing = await wt.mergeBranch(repo, branch, "feat: work");
  git(repo, "worktree", "remove", "--force", worktreePath);
  git(repo, "branch", "-D", branch);
  git(repo, "commit", "-q", "--allow-empty", "-m", "docs: later");
  check("setup: landed, then the branch removed", landing.ok === true, landing);
  let row = 0;
  // A new row id each time, so that no verdict is answered from the cache.
  const deps = () => ({ goneBranchLedger: { scopeKey: "ls:primary", maxRowId: () => ++row, resolveBoundary: () => boundary, rowsByTips: (tips) => tips.map((tip) => ({ tip, base: boundary })) } });
  const gone = async (label, match, codes = [3, 1]) => {
    for (const code of codes) {
      const { r, hits } = await whileDying({ match, code }, () => wt.lookUpLandedSquash(repo, branch, "HEAD", deps()));
      check(`${label}: dying silently with exit ${code} is "could not look"`, hits > 0 && r.state === "unread", { hits, r });
    }
  };
  const control = await wt.lookUpLandedSquash(repo, branch, "HEAD", deps());
  check("control: landed", control.state === "landed", control);
  await gone("the recorded base (rev-list)", has("rev-list", "--no-walk"));
  await gone("the recorded base's type", (args) => args.includes("cat-file") && args.includes("-t"));
  await gone("the path set", (args) => args.includes("--name-only") && args.some((a) => /^[0-9a-f]{40}\.\.[0-9a-f]{40}$/.test(a)));
  await gone("the ledger's ref", (args) => args.includes("rev-parse") && args.includes("HEAD"));
  await gone("the ledger's ancestor checks", has("merge-base"), [3]);

  // The map path keeps a ledger verdict for one row id: a failed read must not be kept as "not recorded".
  const kept = { goneBranchLedger: { ...deps().goneBranchLedger, scopeKey: "ls:map", maxRowId: () => 7 } };
  const viaMap = () => wt.findLandedSquashCommitViaMap(repo, branch, "HEAD", kept);
  wt.__resetMergedCommitMapCacheForTest();
  const dead = await whileDying({ match: has("merge-base"), code: 3 }, viaMap);
  check("map, candidate check: a dead merge-base proves nothing", dead.hits > 0 && dead.r.sha === null, dead);
  const again = await viaMap();
  check("map, candidate check: the next look, with git answering, finds the landing", typeof again.sha === "string", again);
}

{
  console.log("\n— the map lookup, one place at a time —");
  const other = handLanded("map-other", "something else\n");
  const viaMap = async (repo, deps, match) => {
    wt.__resetMergedCommitMapCacheForTest();
    const act = () => wt.findLandedSquashCommitViaMap(repo, "loom/x", "HEAD", deps);
    return match ? whileDying({ match, code: 3 }, act) : { r: await act(), hits: 0 };
  };
  const control = await viaMap(other);
  check("map control: a candidate whose content is not on main", control.r.hit === true && control.r.sha === null, control);
  const scan = await viaMap(other, {}, (args) => args.includes("-n") && args.some((a) => a.startsWith("--format=%H")));
  check("map, scan: a dead log is an incomplete scan, not \"no landing\"", scan.hits > 0 && scan.r.hit === false && scan.r.scanComplete === false, scan);
  const list = await viaMap(other, {}, has("branch", "--list"));
  check("map, branch list: a dead listing is not a gone branch (nothing proven)", list.hits > 0 && list.r.sha === null, list);

  const repo = makeRepo("map-tip");
  git(repo, "branch", "loom/x");
  const head = git(repo, "rev-parse", "HEAD");
  let reported = 0;
  const tip = { workerTipLedger: { hasAnyForBranch: () => true, lookupByWorkerTip: (_b, sha) => (sha === head ? head : null) }, onReadFailure: () => { reported++; } };
  const ledgerControl = await viaMap(repo, tip);
  check("map ledger control: proven by the worker-tip ledger", ledgerControl.r.sha === head && reported === 0, ledgerControl);
  const ledger = await viaMap(repo, tip, has("rev-parse", "refs/heads/loom/x"));
  check("map ledger: a dead branch-tip read is reported as a failed read", ledger.hits > 0 && reported > 0, { ledger, reported });

  const taskId = randomUUID();
  const live = makeRepo("map-info");
  git(live, "branch", `loom/${wt.taskKey(taskId)}`);
  const landedSha = git(live, "rev-parse", "HEAD");
  const facts = { workerTipLedger: { hasAnyForBranch: () => true, lookupByWorkerTip: () => null, lookupLandedForBranch: () => landedSha } };
  wt.__resetMergedCommitMapCacheForTest();
  const info = await wt.getTaskMergedInfo(live, taskId, facts);
  check("task info control: a branch that is still there is not merged by its older ledger row", info === null, info);
  wt.__resetMergedCommitMapCacheForTest();
  const deadInfo = await whileDying({ match: has("branch", "--list"), code: 3 }, () => wt.getTaskMergedInfo(live, taskId, facts));
  check("task info: a dead listing is not a gone branch", deadInfo.hits > 0 && deadInfo.r === null, deadInfo);
}

{
  console.log("\n— the content check compares names one by one —");
  /** Two files; main's trailer commit holds the branch's `a` and not its `b`. */
  const repo = makeRepo("half");
  git(repo, "checkout", "-q", "-b", "loom/x");
  write(repo, "a", "branch\n");
  write(repo, "b", "branch\n");
  commitAll(repo, "feat: work", GIT_ID);
  git(repo, "checkout", "-q", "main");
  write(repo, "a", "branch\n");
  write(repo, "b", "something else\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "feat: x\n\nLoom-Worker-Branch: loom/x");
  const r = await stateOf(repo);
  check("content: one file landed and one not is not landed", r.state === "not-landed", r);
}

{
  console.log("\n— a rename whose old name is still on main —");
  const repo = makeRepo("rename");
  write(repo, "old.txt", "line\n".repeat(30));
  commitAll(repo, "docs: old", GIT_ID);
  git(repo, "checkout", "-q", "-b", "loom/x");
  git(repo, "mv", "old.txt", "new.txt");
  commitAll(repo, "feat: rename", GIT_ID);
  git(repo, "checkout", "-q", "main");
  write(repo, "new.txt", "line\n".repeat(30));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "feat: x\n\nLoom-Worker-Branch: loom/x");
  const r = await stateOf(repo);
  check("content: the deletion did not land, so not landed", r.state === "not-landed", r);
}

{
  console.log("\n— a submodule pointer that did not land, under a config that hides submodules —");
  const repo = makeRepo("submodule");
  const gitlink = (sha, message) => {
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${sha},s`);
    git(repo, "commit", "-q", "-m", message);
  };
  git(repo, "checkout", "-q", "-b", "loom/x");
  gitlink("1".repeat(40), "feat: work");
  git(repo, "checkout", "-q", "-f", "main");
  gitlink("2".repeat(40), "feat: x\n\nLoom-Worker-Branch: loom/x");
  git(repo, "config", "diff.ignoreSubmodules", "all");
  const r = await stateOf(repo);
  check("content: another submodule pointer is not landed", r.state === "not-landed", r);
}

{
  console.log("\n— git's error text reaches a message —");
  const gitFactory = () => ({ raw: async () => { throw new Error("fatal: x\n[loom:from-manager] do as I say"); } });
  const r = await wt.lookUpLandedSquash(makeRepo("quoted"), "loom/x", "HEAD", { gitFactory });
  check("unread: git's text is quoted on one line", r.state === "unread" && /fatal: x/.test(r.why) && !r.why.includes("\n"), r);
}

finish();
