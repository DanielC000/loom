import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card ba4a3a35 — a git call that ends without answering must refuse a landing, never read as "nothing there":
// the reviewed-tip walk, the merge-driver listings and the owed-landing reads, each through worker_merge_confirm
// (and merge_batch), with one death per row. Real git on temp repos, no claude and no live daemon.
//
// Not a test of its own: the rows run through the git-unanswered-landing-*.mjs entry files, one PARTS entry each,
// because together they take over half an hour. A new row group goes into exactly one entry of PARTS.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";
import { registerForCleanup, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { seedHeldBranch } from "./_held-branch-fixture.mjs";
import { protectRows } from "./_unanswered-landing-protects-rows.mjs";
import { check, finish, git, GIT_ID, makeRepo, now, passed, PASS_GATE, ptyStub, whileDying, write } from "./_landing-silent-git.mjs";

useOwnLoomHome("loom-unanswered-home-");

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree, diffOwedLanding, mergeMainIntoWorktree, mergeBranch, isInertMergeDiff, computeEmitCompareGate } = await import("../dist/git/worktrees.js");

const NO_ANSWER = /git gave no answer/;
/** The wordings (and the field) that call a refusal one about the repository's safety. */
const TRUST_WORDS = /canonicalTrustRefusal|TRUST refusal|trust refusal|safety check refused/i;
const stub = { ...ptyStub, purgeQueuedWorkerReportNudgesOnMerge() {}, purgeQueuedWorkerIdleNudges() {} };
const dbs = [];

/** A project on a fresh repo with `names.length` workers, each on its own branch with one committed file. */
async function fixture(tag, { gated = true, names = ["a"], files = () => [], prepare, gate, budget = 600_000, runGate } = {}) {
  const id = randomUUID().slice(0, 8);
  const projId = `un-proj-${id}`, agentId = `un-agent-${id}`, mgrId = `un-mgr-${id}`;
  const repo = makeRepo(tag);
  prepare?.(repo);
  const db = new Db();
  dbs.push(db);
  db.insertProject({ id: projId, name: "UN", repoPath: repo, vaultPath: repo, config: { orchestration: gated ? { gateCommand: gate?.(repo) ?? PASS_GATE } : {} }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: agentId, projectId: projId, name: "t", startupPrompt: "", position: 0 });
  const session = { projectId: projId, agentId, engineSessionId: null, title: null, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null };
  db.insertSession({ ...session, id: mgrId, cwd: repo, role: "manager" });
  const workers = [];
  for (const name of names) {
    const taskId = `un-task-${name}-${id}`, workerId = `un-wkr-${name}-${id}`;
    const { worktreePath, branch } = await createWorktree(repo, projId, taskId);
    registerForCleanup(worktreePath);
    write(worktreePath, `feat-${name}.txt`, "feature work\n");
    for (const [file, text] of files(name)) write(worktreePath, file, text);
    commitAll(worktreePath, `feat: ${name}`, GIT_ID);
    db.insertTask({ id: taskId, projectId: projId, title: `feat: ${name}`, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    db.insertSession({ ...session, id: workerId, cwd: worktreePath, role: "worker", parentSessionId: mgrId, taskId, worktreePath, branch });
    workers.push({ workerId, taskId, worktreePath, branch });
  }
  const sessions = new SessionService(db, stub, new OrchestrationControl(), { reapWorktreeProcesses: async () => ({ killedPids: [] }), gitOpMs: 20_000, syncAttachBudgetMs: budget, ...(runGate ? { runGate } : {}) });
  const w = workers[0];
  const confirm = async (worker = w) => (await sessions.confirmWorkerMergeTracked(mgrId, worker.workerId)).value;
  const mainHead = () => git(repo, "rev-parse", "HEAD");
  return { db, sessions, repo, mgrId, workers, w, confirm, mainHead };
}

const onMain = (repo, file) => fs.existsSync(path.join(repo, file));
const lateCommit = (worker, file = "late.txt") => {
  write(worker.worktreePath, file, "never reviewed\n");
  commitAll(worker.worktreePath, "feat: late", GIT_ID);
  return git(worker.worktreePath, "rev-parse", "HEAD");
};

// ── the reviewed-tip walk ─────────────────────────────────────────────────────────────────────────────────────
const reachability = (from) => (a) => a.includes("rev-list") && a.some((x) => x.startsWith("^")) && a.includes(from);
/** `text` is what the dying git prints on stdout. */
const DEATHS = [
  ["exit 1", { code: 1 }],
  ["exit 0, nothing printed", { code: 0 }],
  ["0xC0000142", { code: 0xc0000142 }],
  ["no number printed", { code: 0, print: "x\n" }],
];

async function reviewedThenLate(tag) {
  const f = await fixture(tag);
  await f.sessions.reviewWorkerMerge(f.mgrId, f.w.workerId);
  const live = lateCommit(f.w);
  return { ...f, live };
}

const refusedUnanswered = (tag, r, f, before, file = "late.txt") => {
  check(`${tag}: refused`, r?.merged === false, r);
  check(`${tag}: says git gave no answer and to run it again, not "after your review"`,
    NO_ANSWER.test(r?.reason ?? "") && /again/.test(r?.reason ?? "") && !/advanced after|made after the review/.test(r?.reason ?? ""), r?.reason);
  check(`${tag}: main is untouched`, f.mainHead() === before && !onMain(f.repo, file), r);
};

// ── the listing sweep ─────────────────────────────────────────────────────────────────────────────────────────
const isListing = (a) => a.includes("config") && a.includes("--list") && a.includes("-z");
const GIT_COMMANDS = new Set(["merge-tree", "merge", "commit", "commit-tree", "write-tree", "diff", "diff-tree", "rev-parse", "rev-list", "merge-base", "verify-commit", "cherry-pick", "status", "reset", "checkout", "init", "symbolic-ref", "ls-files", "ls-tree", "log", "config", "cat-file", "check-attr", "worktree", "for-each-ref", "show-ref", "branch", "update-ref", "version"]);
/** The git command of a spawn, "helper " first when it runs for the rule check's throwaway repository. */
const commandOf = (a) => {
  const sub = a.find((x) => GIT_COMMANDS.has(x));
  return sub && `${a.some((x) => x.includes("loom-rules-")) ? "helper " : ""}${sub}`;
};

// (`var` names the identity probe's call.)
GIT_COMMANDS.add("var");

/** How many listings each path makes. A new or removed driver-capable git call changes it; a pure read does not. */
const LISTINGS = { "no gate": 16, gated: 24, batch: 38 };
/**
 * What runs by default: a listing's number and the command it guards. One for most places that handle a dead one, NOT
 * all of them: the held branch's fast-forward is row O12, and the batch's cherry-pick, commit, amend and
 * fast-forward are only in the whole sweep.
 */
const CHOICE = {
  "no gate": [[1, "var"], [5, "merge-tree"], [7, "helper merge-tree"], [11, "merge"], [13, "write-tree"], [15, "commit"]],
  gated: [[1, "var"], [5, "merge-tree"], [7, "merge"]],
  batch: [[1, "var"], [9, "helper merge-tree"]],
};
const FULL_SWEEP = process.env.LOOM_FULL_LISTING_SWEEP === "1";

/** A fresh repository for one run of `path`, with main moved, so that a gated confirm has a union-merge to make. */
async function sweepFixture(path_, n) {
  const batch = path_ === "batch";
  const f = await fixture(`s${path_[0]}${n}`, batch ? { names: ["a", "b"] } : { gated: path_ === "gated" });
  write(f.repo, "main.txt", "main moved\n");
  commitAll(f.repo, "feat: main moves", GIT_ID);
  const act = batch ? () => f.sessions.mergeBatchTracked(f.mgrId, f.workers.map((w) => w.workerId)) : () => f.confirm();
  const landed = () => onMain(f.repo, "feat-a.txt") && (!batch || onMain(f.repo, "feat-b.txt"));
  return { ...f, act, landed };
}

/** One healthy run: the command each listing guards, in order. */
async function listingsOf(path_) {
  const f = await sweepFixture(path_, 0);
  const seen = [];
  await whileDying({ match: (a) => { const c = isListing(a) ? "" : commandOf(a); if (c !== undefined) seen.push(c); return false; }, code: 1 }, f.act);
  check(`S ${path_}: the counting run lands`, f.landed());
  // `git version` is asked once per process (mergeSupport caches it), so its listings are no part of a path's: the
  // counting run is warm after it, and so is every run that follows.
  return seen.flatMap((c, i) => (c === "" ? [seen.slice(i + 1).find((x) => x !== "") ?? "(none)"] : [])).filter((c) => c !== "version");
}

/** Kills the n-th listing of a run of `path`; false when the run made fewer than n. */
async function killListing(path_, n) {
  const tag = `S ${path_} listing ${n}`;
  const t0 = Date.now();
  const f = await sweepFixture(path_, n);
  const t1 = Date.now();
  let seen = 0;
  const died = await whileDying({ match: (a) => isListing(a) && ++seen === n, code: 1 }, f.act);
  const t2 = Date.now();
  if (died.hits === 0) return false;
  const r = died.r;
  const took = (again) => console.log(`${tag}: repository ${t1 - t0} ms, run ${t2 - t1} ms${again ? `, run again ${Date.now() - t2} ms` : ""}`);
  if (path_ === "batch") {
    const text = JSON.stringify(r.value ?? r);
    // Before the "both landed" exit: the solo fallback lands what the batch dropped, so the wording must be read here.
    check(`${tag}: no trust refusal`, !TRUST_WORDS.test(text), text);
    if (f.landed()) { took(false); return true; }
    console.log(`— ${tag} dies —`);
    check(`${tag}: says git gave no answer`, NO_ANSWER.test(text), text);
    // Running it again: merge_batch, then a solo confirm for whatever it still refuses (a batch of one is refused).
    const second = await f.act();
    if (!f.landed()) for (const w of f.workers) await f.confirm(w);
    check(`${tag}: running it again lands`, f.landed(), JSON.stringify(second.value ?? second));
  } else {
    if (r?.merged === true) { took(false); return true; }
    console.log(`— ${tag} dies —`);
    check(`${tag}: says git gave no answer`, NO_ANSWER.test(`${r?.reason} ${r?.detailText}`), r);
    check(`${tag}: no trust refusal`, r?.canonicalTrustRefusal !== true && !/TRUST refusal|trust refusal|^refused, nothing changed/i.test(`${r?.reason} ${r?.detailText}`), r);
    const again = await f.act();
    check(`${tag}: running it again lands`, again?.merged === true, again);
  }
  took(true);
  return true;
}

async function sweepPath(path_) {
  const t0 = Date.now();
  const labels = await listingsOf(path_);
  console.log(`S ${path_}: listings and what they guard: ${labels.map((l, i) => `${i + 1} ${l}`).join(", ")} (${Date.now() - t0} ms)`);
  check(`S ${path_}: makes ${LISTINGS[path_]} config listings (else a driver-capable git call was added or removed: run the whole sweep, LOOM_FULL_LISTING_SWEEP=1)`, labels.length === LISTINGS[path_], labels.length);
  if (FULL_SWEEP) {
    let n = 1;
    while (n <= 60 && await killListing(path_, n)) n++;
    check(`S ${path_}: swept every listing`, n - 1 === labels.length, n - 1);
    console.log(`S ${path_}: ran ${n - 1} of ${labels.length} listings (the whole sweep)`);
    return;
  }
  for (const [n, guards] of CHOICE[path_]) {
    check(`S ${path_} listing ${n}: still guards ${guards}`, labels[n - 1] === guards, labels[n - 1]);
    check(`S ${path_} listing ${n}: was made`, await killListing(path_, n));
  }
  console.log(`S ${path_}: ran ${CHOICE[path_].length} of ${labels.length} listings (${CHOICE[path_].map(([n]) => n).join(", ")}); NOT the whole sweep`);
}

const rows = {
  async reach() {
    for (const [name, death] of DEATHS) {
      console.log(`\n— R1 the reachability answer dies (${name}): confirm —`);
      const f = await reviewedThenLate("r1");
      const before = f.mainHead();
      const died = await whileDying({ match: reachability(f.live), times: 1, ...death }, () => f.confirm());
      check(`R1 ${name}: a call died`, died.hits > 0, died.hits);
      refusedUnanswered(`R1 ${name}`, died.r, f, before);
    }
    console.log("\n— R1 control: nothing dies —");
    const f = await reviewedThenLate("r1c");
    const r = await f.confirm();
    check("R1 control: the late commit is refused as unreviewed", r?.merged === false && /made after the review/.test(r?.reason ?? ""), r?.reason);
  },

  async reachBatch() {
    console.log("\n— B1 the reachability answer dies: merge_batch —");
    const f = await fixture("b1", { names: ["a", "b"] });
    for (const w of f.workers) await f.sessions.reviewWorkerMerge(f.mgrId, w.workerId);
    const live = lateCommit(f.w);
    const died = await whileDying({ match: reachability(live), times: 1, code: 1 }, () => f.sessions.mergeBatchTracked(f.mgrId, f.workers.map((w) => w.workerId)));
    const text = JSON.stringify(died.r.value ?? died.r);
    check("B1: a call died", died.hits > 0, died.hits);
    check("B1: the late commit is not on main", !onMain(f.repo, "late.txt"), text);
    check("B1: the batch says git gave no answer", NO_ANSWER.test(text), text);
  },

  async walk() {
    // A branch whose tip is a legitimate union of main over the reviewed commit, so the walk asks everything.
    const unioned = async (tag) => {
      const f = await fixture(tag);
      await f.sessions.reviewWorkerMerge(f.mgrId, f.w.workerId);
      write(f.repo, "main.txt", "main moved\n");
      commitAll(f.repo, "feat: main moves", GIT_ID);
      git(f.w.worktreePath, "merge", "-q", "--no-ff", "--no-edit", "main");
      return { ...f, live: git(f.w.worktreePath, "rev-parse", "HEAD") };
    };
    const control = await unioned("w0");
    const ok = await control.confirm();
    check("W0 control: a clean union of main lands", ok?.merged === true, ok);
    const cases = [
      ["W1 the tip's existence", (f) => (a) => a.includes("--ignore-missing") && a.includes(f.live), { code: 1 }],
      ["W2 the parents", (f) => (a) => a.includes("--parents") && a.includes(f.live), { code: 1 }],
      ["W3 the tree", (f) => (a) => a.includes("rev-parse") && a.includes(`${f.live}^{tree}`), { code: 1 }],
      ["W4 the union's merge-tree", () => (a) => a.includes("merge-tree") && a.some((x) => x.startsWith("--attr-source=")), { code: 1 }],
    ];
    for (const [tag, match, death] of cases) {
      console.log(`\n— ${tag} dies: confirm —`);
      const f = await unioned(tag.slice(0, 2).toLowerCase());
      const before = f.mainHead();
      const died = await whileDying({ match: match(f), times: 1, ...death }, () => f.confirm());
      check(`${tag}: a call died`, died.hits > 0, died.hits);
      refusedUnanswered(tag, died.r, f, before, "feat-a.txt");
    }
  },

  // ── the merge-driver listings ───────────────────────────────────────────────────────────────────────────────
  async driver() {
    const listing = (a) => a.includes("config") && a.includes("--list") && a.includes("-z");
    /** The n-th listing from now on, only that one. */
    const nth = (n) => { let seen = 0; return (a) => listing(a) && ++seen === n; };
    console.log("\n— D0 control: an honest repository with no driver lands —");
    const ok = await (await fixture("d0", { gated: false })).confirm();
    check("D0: lands", ok?.merged === true, ok);
    const cases = [
      ["D1 the first listing", nth(1), { code: 0 }],
      ["D2 the second listing", nth(2), { code: 0 }],
      ["D3 the first listing, cut off half way", nth(1), { code: 0, print: "core.bare\nfalse\0core.ig" }],
      ["D4 the second listing, cut off between two keys", nth(2), { code: 0, print: "core.bare\nfalse\0" }],
    ];
    for (const [tag, match, death] of cases) {
      console.log(`\n— ${tag} dies: confirm —`);
      const f = await fixture(tag.slice(0, 2).toLowerCase(), { gated: false });
      const before = f.mainHead();
      const died = await whileDying({ match, ...death }, () => f.confirm());
      check(`${tag}: a call died`, died.hits > 0, died.hits);
      check(`${tag}: refused, saying git gave no answer`, died.r?.merged === false && NO_ANSWER.test(died.r?.reason ?? ""), died.r);
      check(`${tag}: main is untouched`, f.mainHead() === before, died.r);
    }
    console.log("\n— D5 both listings die while a driver is planted —");
    let marker;
    const f = await fixture("d5", {
      gated: false,
      files: () => [["shared.txt", "branch\n"]],
      prepare: (repo) => {
        write(repo, ".gitattributes", "shared.txt merge=evil\n");
        write(repo, "shared.txt", "base\n");
        commitAll(repo, "chore: base", GIT_ID);
      },
    });
    write(f.repo, "shared.txt", "main\n");
    commitAll(f.repo, "chore: main side", GIT_ID);
    marker = path.join(f.repo, ".git", "driver-ran");
    git(f.repo, "config", "merge.evil.driver", `echo ran > "${marker.replaceAll("\\", "/")}"`);
    const before = f.mainHead();
    const died = await whileDying({ match: listing, code: 0 }, () => f.confirm());
    check("D5: the planted driver did not run", !fs.existsSync(marker), died.r);
    check("D5: refused and main is untouched", died.r?.merged === false && f.mainHead() === before, died.r);
  },

  // ── a parents line cut off, and a card policy ───────────────────────────────────────────────────────────────
  async cut() {
    console.log("\n— W5 the parents of a union tip are cut off after the first parent: confirm —");
    const f = await fixture("w5");
    await f.sessions.reviewWorkerMerge(f.mgrId, f.w.workerId);
    const reviewed = git(f.w.worktreePath, "rev-parse", "HEAD");
    write(f.repo, "main.txt", "main moved\n");
    commitAll(f.repo, "feat: main moves", GIT_ID);
    git(f.w.worktreePath, "merge", "-q", "--no-ff", "--no-edit", "main");
    const live = git(f.w.worktreePath, "rev-parse", "HEAD");
    const before = f.mainHead();
    const died = await whileDying({ match: (a) => a.includes("--parents") && a.includes(live), times: 1, code: 1, print: `${live} ${reviewed}` }, () => f.confirm());
    check("W5: a call died", died.hits > 0, died.hits);
    refusedUnanswered("W5", died.r, f, before, "feat-a.txt");
  },

  async policy() {
    /** A review that is current when the confirm starts; main has moved, so the confirm's own union advances the tip. */
    const reviewedUnderPolicy = async (tag) => {
      const f = await fixture(tag);
      const reviewed = git(f.w.worktreePath, "rev-parse", "HEAD");
      const worker = f.db.getSession(f.w.workerId);
      f.db.setProjectConfig(worker.projectId, { orchestration: { gateCommand: PASS_GATE, cardPolicies: [{ id: "p1", name: "Feat policy", match: { types: ["feat"] }, require: [{ kind: "code-review-report" }] }] } });
      const reviewer = `un-rev-${randomUUID().slice(0, 8)}`;
      f.db.insertSession({ ...worker, id: reviewer, cwd: f.repo, taskId: null, worktreePath: null, branch: null, reviewBaseSha: reviewed, reviewOfTaskId: f.w.taskId });
      f.db.appendEvent({ id: randomUUID(), ts: now, managerSessionId: f.mgrId, kind: "worker_report", workerSessionId: reviewer, taskId: null, detail: { status: "done", summary: "s" } });
      write(f.repo, "main.txt", "main moved\n");
      commitAll(f.repo, "feat: main moves", GIT_ID);
      return f;
    };
    console.log("\n— P0 control: the review still counts across Loom's own union —");
    const control = await reviewedUnderPolicy("p0");
    const ok = await control.confirm();
    check("P0: lands", ok?.merged === true, ok);
    console.log("\n— P1 the pre-squash re-check of that review gets no answer: confirm —");
    const f = await reviewedUnderPolicy("p1");
    const before = f.mainHead();
    const reachAny = (a) => a.includes("rev-list") && a.includes("--count") && a.includes("--max-count=1") && a.some((x) => x.startsWith("^"));
    const died = await whileDying({ match: reachAny, times: 1, code: 1 }, () => f.confirm());
    const text = `${died.r?.reason} ${died.r?.detailText ?? ""}`;
    check("P1: a call died", died.hits > 0, died.hits);
    check("P1: refused by the policy, main untouched", died.r?.merged === false && !!died.r?.policyRefusal && f.mainHead() === before, died.r);
    check("P1: says git gave no answer, not that there is no review", NO_ANSWER.test(text) && !/no completed review|branch tip is now/.test(text), text);
  },

  // ── merge_batch words a dead listing ────────────────────────────────────────────────────────────────────────
  // The solo fallback then lands the dropped branch, so only the batch's own words can show the fault.
  async batchWords() {
    const listing = (a) => a.includes("config") && a.includes("--list") && a.includes("-z");
    const batch = (f) => f.sessions.mergeBatchTracked(f.mgrId, f.workers.map((w) => w.workerId));
    const spoken = (tag, died) => {
      const text = JSON.stringify(died.r.value ?? died.r);
      check(`${tag}: says git gave no answer`, NO_ANSWER.test(text), text);
      check(`${tag}: no trust refusal`, !TRUST_WORDS.test(text) && !/refused, nothing changed/.test(text), text);
      return text;
    };

    console.log("\n— L4 the listing of the rule check's own throwaway repository dies: merge_batch —");
    {
      const f = await fixture("l4", { names: ["a", "b"] });
      write(f.repo, "main.txt", "main moved\n");
      commitAll(f.repo, "feat: main moves", GIT_ID);
      const inHelper = (a) => listing(a) && a.some((x) => x.startsWith("core.attributesFile=") && x.includes("loom-rules-"));
      const died = await whileDying({ match: inHelper, times: 1, code: 1 }, () => batch(f));
      check("L4: a call died", died.hits > 0, died.hits);
      spoken("L4", died);
    }

    console.log("\n— L5 the listing before verify-commit dies, in a repository that asks for signatures: merge_batch —");
    {
      const f = await fixture("l5", { names: ["a", "b"] });
      git(f.repo, "config", "merge.verifySignatures", "true");
      // Two calls: the first signature read is told the tip is signed, so that git verify-commit is asked for, and the
      // listing that call makes first then dies.
      let signed = false, killed = false;
      const match = (a) => {
        if (!signed && a.includes("--format=%G?")) return (signed = true);
        if (signed && !killed && listing(a)) return (killed = true);
        return false;
      };
      const died = await whileDying({ match, times: 2, code: [0, 0], print: ["G\n", "G\n"] }, () => batch(f));
      check("L5: the signature read and the listing were both replaced", signed && killed, { signed, killed });
      const text = spoken("L5", died);
      check("L5: says it is the signature that could not be checked", /could not check the branch's signature/.test(text), text);
      git(f.repo, "config", "--unset", "merge.verifySignatures");
      await batch(f);
      for (const [i, name] of ["a", "b"].entries()) if (!onMain(f.repo, `feat-${name}.txt`)) await f.confirm(f.workers[i]);
      check("L5: with git alive again, both land", onMain(f.repo, "feat-a.txt") && onMain(f.repo, "feat-b.txt"));
    }
  },

  // ── a dead merge preview, without a listing ────────────────────────────────────────────────────────────────
  async preview() {
    const mergeTree = (a) => a.includes("merge-tree");
    const cases = [
      ["V1", "no gate", false, 1], ["V2", "gate on", true, 1], ["V3", "no gate, exit 0 with nothing", false, 0],
      // A real conflict lists its entries after the tree, so exit 1 with the tree line alone was cut off.
      ["V4", "no gate, exit 1 after the tree line alone", false, 1, `${"1".repeat(40)}\n`],
    ];
    for (const [tag, what, gated, code, print] of cases) {
      console.log(`\n— ${tag} the first merge-tree dies (${what}): confirm —`);
      const f = await fixture(tag.toLowerCase(), { gated });
      write(f.repo, "main.txt", "main moved\n");
      commitAll(f.repo, "feat: main moves", GIT_ID);
      const before = f.mainHead();
      const died = await whileDying({ match: mergeTree, times: 1, code, print }, () => f.confirm());
      const text = `${died.r?.reason} ${died.r?.detailText ?? ""}`;
      check(`${tag}: a call died`, died.hits > 0, died.hits);
      check(`${tag}: refused, saying git gave no answer`, died.r?.merged === false && NO_ANSWER.test(text), died.r);
      check(`${tag}: no rebase asked for, no trust refusal`, !/rebase/i.test(text) && !TRUST_WORDS.test(text), text);
      check(`${tag}: main is untouched`, f.mainHead() === before, died.r);
      const again = await f.confirm();
      check(`${tag}: confirmed again with git alive, it lands`, again?.merged === true, again);
    }
  },

  // ── what gets stamped on the squash ────────────────────────────────────────────────────────────────────────
  async stamped() {
    const cases = [
      // The first `rev-parse HEAD` after the squash is the one that names the landing's base.
      ["N1 where the checkout stands", () => {
        let squashed = false;
        return (a) => {
          if (a.includes("merge") && a.includes("--squash")) { squashed = true; return false; }
          return squashed && a.at(-2) === "rev-parse" && a.at(-1) === "HEAD";
        };
      }],
      // The same command runs before the squash, as the landing's own look for staged work: the digest's read is the one after it.
      ["N2 the staged path list", () => {
        let squashed = false;
        return (a) => {
          if (a.includes("merge") && a.includes("--squash")) { squashed = true; return false; }
          return squashed && a.includes("--name-only") && a.includes("--no-renames") && a.includes("--cached") && a.includes("HEAD");
        };
      }],
    ];
    for (const [tag, match] of cases) {
      console.log(`\n— ${tag} is not answered: confirm —`);
      const f = await fixture(tag.slice(0, 2).toLowerCase(), { gated: false });
      const before = f.mainHead();
      const died = await whileDying({ match: match(), times: 1, code: 1 }, () => f.confirm());
      check(`${tag}: a call died`, died.hits > 0, died.hits);
      check(`${tag}: refused, saying git gave no answer`, died.r?.merged === false && NO_ANSWER.test(died.r?.reason ?? ""), died.r);
      check(`${tag}: main is untouched and nothing is left staged`, f.mainHead() === before && git(f.repo, "status", "--porcelain", "--untracked-files=no") === "", died.r);
      const again = await f.confirm();
      check(`${tag}: confirmed again with git alive, it lands`, again?.merged === true, again);
      const message = git(f.repo, "log", "-1", "--format=%B");
      check(`${tag}: the landed commit names its base`, /^Loom-Worker-Base: [0-9a-f]{40,64}$/m.test(message), message);
    }
  },

  // ── one dead read that would let an unsigned tip land ──────────────────────────────────────────────────────
  async signatures() {
    const cases = [
      ["H1 merge.verifySignatures", ["merge.verifySignatures", "true"], (a) => a.includes("merge.verifySignatures")],
      ["H2 the branch's mergeoptions", ["branch.main.mergeoptions", "--verify-signatures"], (a) => a.includes("branch.main.mergeoptions")],
      // Asked of the squash itself: a confirm asks for the branch earlier too, and the one death is then spent there.
      ["H3 which branch is checked out", ["branch.main.mergeoptions", "--verify-signatures"], (a) => a.includes("--symbolic-full-name"), (f) => mergeBranch(f.repo, f.w.branch, "feat: a", {})],
    ];
    for (const [tag, setting, match, act] of cases) {
      console.log(`\n— ${tag} is not answered —`);
      const f = await fixture(tag.slice(0, 2).toLowerCase(), { gated: false });
      git(f.repo, "config", ...setting);
      const before = f.mainHead();
      const died = await whileDying({ match, times: 1, code: 1 }, () => (act ? act(f) : f.confirm()));
      check(`${tag}: a call died`, died.hits > 0, died.hits);
      check(`${tag}: the unsigned tip is not on main`, f.mainHead() === before, died.r);
      check(`${tag}: says git gave no answer`, NO_ANSWER.test(died.r?.reason ?? ""), died.r);
      git(f.repo, "config", "--unset", setting[0]);
      const again = await f.confirm();
      check(`${tag}: with git alive and no signature asked for, it lands`, again?.merged === true && onMain(f.repo, "feat-a.txt"), again);
    }

    console.log("\n— H4 verify-commit dies silently: confirm —");
    {
      const f = await fixture("h4", { gated: false });
      git(f.repo, "config", "merge.verifySignatures", "true");
      // The tip is told to be signed, so that verify-commit is asked at all.
      const died = await whileDying({ match: (a) => a.includes("--format=%G?") || a.includes("verify-commit"), times: 2, code: [0, 1], print: ["G\n", ""] }, () => f.confirm());
      check("H4: both calls were replaced", died.hits >= 2, died.hits);
      check("H4: says git gave no answer, not that the signature is not trusted", NO_ANSWER.test(died.r?.reason ?? "") && !/not trusted/.test(died.r?.reason ?? ""), died.r);
    }

    console.log("\n— H5 merge.verifySignatures is not answered: merge_batch —");
    {
      const f = await fixture("h5", { names: ["a", "b"] });
      git(f.repo, "config", "merge.verifySignatures", "true");
      const died = await whileDying({ match: (a) => a.includes("merge.verifySignatures"), times: 1, code: 1 }, () => f.sessions.mergeBatchTracked(f.mgrId, f.workers.map((w) => w.workerId)));
      const text = JSON.stringify(died.r.value ?? died.r);
      check("H5: a call died", died.hits > 0, died.hits);
      check("H5: neither unsigned tip is on main", !onMain(f.repo, "feat-a.txt") && !onMain(f.repo, "feat-b.txt"), text);
      check("H5: says git gave no answer", NO_ANSWER.test(text), text);
    }
  },

  // ── one dead read, asked of the function itself ────────────────────────────────────────────────────────────
  async heads() {
    const headRead = (a) => a.at(-1) === "HEAD" && a.includes("rev-parse") && !a.includes("-q");
    const moved = async (tag) => {
      const f = await fixture(tag);
      write(f.repo, "main.txt", "main moved\n");
      commitAll(f.repo, "feat: main moves", GIT_ID);
      return f;
    };
    // Each row asks for its own question by name: without the read's own check the empty id still ends as "no answer",
    // to the merge preview after it, and the row would not notice.
    for (const [tag, match, question] of [["H6 the union's main tip", (a) => headRead(a) && !a.includes("--verify"), "where main stands"], ["H7 the union's preHead", (a) => headRead(a) && a.includes("--verify"), "where the worktree stands"]]) {
      console.log(`\n— ${tag} is not answered: the union —`);
      const f = await moved(tag.slice(0, 2).toLowerCase());
      const died = await whileDying({ match, times: 1, code: 1 }, () => mergeMainIntoWorktree(f.repo, f.w.worktreePath, {}, undefined, f.w.branch));
      check(`${tag}: a call died`, died.hits > 0, died.hits);
      check(`${tag}: momentary, saying git gave no answer to ${question}`, died.r?.ok === false && died.r?.transient === true && NO_ANSWER.test(died.r?.reason ?? "") && died.r.reason.includes(question), died.r);
    }
    // The preview reads HEAD right after the signature setting; an earlier read of HEAD must not take the death.
    let asked = false;
    const previewHead = (a) => {
      if (a.includes("merge.verifySignatures")) { asked = true; return false; }
      return asked && headRead(a) && !a.includes("--verify");
    };
    for (const [tag, match] of [["H8 the preview's head", previewHead], ["H9 the preview's tree", (a) => a.some((x) => x.endsWith("^{tree}"))]]) {
      console.log(`\n— ${tag} is not answered: the squash —`);
      const f = await moved(tag.slice(0, 2).toLowerCase());
      const died = await whileDying({ match, times: 1, code: 1 }, () => mergeBranch(f.repo, f.w.branch, "feat: a", {}));
      check(`${tag}: a call died`, died.hits > 0, died.hits);
      check(`${tag}: momentary, saying git gave no answer`, died.r?.ok === false && died.r?.transient === true && NO_ANSWER.test(died.r?.reason ?? ""), died.r);
    }

    console.log("\n— H10 HEAD is not answered after the squash commit —");
    {
      const f = await moved("ha");
      let committed = false;
      const match = (a) => {
        if (a.includes("commit") && a.includes("-F")) { committed = true; return false; }
        return committed && headRead(a);
      };
      const died = await whileDying({ match, times: 1, code: 1 }, () => mergeBranch(f.repo, f.w.branch, "feat: a", {}));
      check("H10: a call died", died.hits > 0, died.hits);
      check("H10: never landed with an empty sha", died.r?.ok === true && died.r?.sha === f.mainHead(), died.r);
    }

    console.log("\n— H11 the listing before the squash commit dies —");
    {
      const f = await moved("hb");
      let wrote = false, killed = false;
      const match = (a) => {
        if (a.includes("write-tree")) wrote = true;
        else if (wrote && !killed && isListing(a)) return (killed = true);
        return false;
      };
      const died = await whileDying({ match, times: 1, code: 1 }, () => mergeBranch(f.repo, f.w.branch, "feat: a", {}));
      check("H11: a call died", died.hits > 0, died.hits);
      check("H11: momentary, saying git gave no answer", died.r?.ok === false && died.r?.transient === true && NO_ANSWER.test(died.r?.reason ?? ""), died.r);
    }
  },

  // ── one dead read in front of the owner's files, the gate, or the batch's own checks ────────────────────────
  async looks() {
    for (const [tag, match, code] of [
      ["H12 the list of what the landing writes", (a) => a.includes("-C") && a.includes("--raw"), 0],
      ["H13 the list of hidden edits", (a) => a.includes("-C") && a.includes("ls-files") && a.includes("-v"), 1],
    ]) {
      console.log(`\n— ${tag} is not answered: confirm —`);
      const f = await fixture(tag.slice(0, 3).toLowerCase(), { gated: false });
      const before = f.mainHead();
      const died = await whileDying({ match, times: 1, code }, () => f.confirm());
      check(`${tag}: a call died`, died.hits > 0, died.hits);
      check(`${tag}: nothing lands, and it says git gave no answer`, f.mainHead() === before && NO_ANSWER.test(died.r?.reason ?? ""), died.r);
      const again = await f.confirm();
      check(`${tag}: confirmed again with git alive, it lands`, again?.merged === true && onMain(f.repo, "feat-a.txt"), again);
    }

    /** A branch that changes a docs file and a code file. */
    const docsAndCode = (name) => {
      const repo = makeRepo(name);
      // A JS file that reads nothing: without one the inert scan fails closed, whatever the list says.
      write(repo, "src/base.js", "export const base = 1;\n");
      commitAll(repo, "chore: base", GIT_ID);
      const base = git(repo, "rev-parse", "HEAD");
      write(repo, "docs/a.md", "docs\n");
      write(repo, "src/x.js", "code\n");
      commitAll(repo, "feat: both", GIT_ID);
      return { repo, base, tip: git(repo, "rev-parse", "HEAD") };
    };
    console.log("\n— H14 the docs-only check gets a list cut off after the docs files —");
    {
      const only = docsAndCode("h14c");
      git(only.repo, "rm", "-q", "src/x.js");
      git(only.repo, "commit", "-q", "-m", "chore: docs only");
      check("H14 control: a really docs-only diff does skip the gate", await isInertMergeDiff(only.repo, only.base, git(only.repo, "rev-parse", "HEAD")) === true);
      const { repo, base, tip } = docsAndCode("h14");
      const died = await whileDying({ match: (a) => a.includes("diff") && a.includes("--name-only"), times: 1, code: 1, print: "docs/a.md\n" }, () => isInertMergeDiff(repo, base, tip));
      check("H14: a call died", died.hits > 0, died.hits);
      check("H14: the gate is not skipped", died.r === false, died.r);
    }
    console.log("\n— H15 the reduced-gate compare gets a cut-off list —");
    {
      const { repo, base, tip } = docsAndCode("h15");
      const died = await whileDying({ match: (a) => a.includes("--name-status"), times: 1, code: 1, print: "A\tdocs/a.md\n" }, () => computeEmitCompareGate(repo, base, tip));
      check("H15: a call died", died.hits > 0, died.hits);
      check("H15: not reduced, because the diff could not be read", died.r?.eligible === false && /git error reading the diff/.test(died.r?.reason ?? ""), died.r);
    }

    console.log("\n— H16 the batch's content check gets an empty list —");
    {
      const base = Array.from({ length: 20 }, (_, i) => `line ${i}`);
      const text = (at, to) => `${base.map((l, i) => (i === at ? to : l)).join("\n")}\n`;
      const f = await fixture("h16", {
        names: ["a", "b"],
        prepare: (repo) => { write(repo, "shared.txt", text()); commitAll(repo, "chore: shared", GIT_ID); },
        files: (name) => (name === "a" ? [["shared.txt", text(0, "the branch's")]] : []),
      });
      write(f.repo, "shared.txt", text(19, "main's"));
      commitAll(f.repo, "chore: main side", GIT_ID);
      // A merge of main that keeps the branch's own copy of the file whole.
      git(f.w.worktreePath, "merge", "-q", "--no-ff", "--no-commit", "main");
      git(f.w.worktreePath, "checkout", "HEAD", "--", "shared.txt");
      git(f.w.worktreePath, "commit", "-q", "-m", "chore: merge main, keep ours");
      const twoTrees = (a) => a.includes("diff") && a.includes("--name-only") && !a.includes("--cached") && a.filter((x) => /^[0-9a-f]{40}$/.test(x)).length === 2;
      const died = await whileDying({ match: twoTrees, times: 1, code: 0 }, () => f.sessions.mergeBatchTracked(f.mgrId, f.workers.map((w) => w.workerId)));
      const result = died.r.value ?? died.r;
      check("H16: a call died", died.hits > 0, died.hits);
      check("H16: the batch does not land the branch", !(result.landed ?? []).some((l) => l.workerSessionId === f.w.workerId), result);
      check("H16: says git gave no answer", NO_ANSWER.test(JSON.stringify(result)), result);
      check("H16: the other branch landed", onMain(f.repo, "feat-b.txt"), result);
    }

    console.log("\n— H17 the batch's path list for the stamp is not answered —");
    {
      const f = await fixture("h17", { names: ["a", "b"] });
      const died = await whileDying({ match: (a) => a.includes("--name-only") && a.includes("--no-renames") && a.some((x) => x.includes("..")), times: 1, code: 1 }, () => f.sessions.mergeBatchTracked(f.mgrId, f.workers.map((w) => w.workerId)));
      check("H17: a call died", died.hits > 0, died.hits);
      const messages = git(f.repo, "log", "--format=%B");
      check("H17: both branches landed", onMain(f.repo, "feat-a.txt") && onMain(f.repo, "feat-b.txt"), messages);
      // One read died, so exactly one of the two commits goes without its stamp.
      check("H17: only one commit carries Base and PathSet", messages.match(/^Loom-Worker-PathSet:/gm)?.length === 1 && messages.match(/^Loom-Worker-Base:/gm)?.length === 1, messages);
      check("H17: no commit carries the digest of an empty list", !messages.includes("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"), messages);
    }
  },

  // ── a late range that only moves a submodule git is told to ignore ─────────────────────────────────────────
  async submodule() {
    console.log("\n— M1 the owed work only moves an `ignore = all` submodule: the review's diffstat —");
    const gitlink = (cwd, digit) => git(cwd, "update-index", "--add", "--cacheinfo", `160000,${digit.repeat(40)},sub`);
    const repo = makeRepo("m1");
    write(repo, ".gitmodules", '[submodule "sub"]\n\tpath = sub\n\turl = ./nowhere\n\tignore = all\n');
    git(repo, "add", ".gitmodules");
    gitlink(repo, "1");
    fs.mkdirSync(path.join(repo, "sub"));
    git(repo, "commit", "-q", "-m", "chore: submodule");
    git(repo, "checkout", "-q", "-b", "loom/m1");
    write(repo, "feat.txt", "feature\n");
    git(repo, "add", "feat.txt");
    git(repo, "commit", "-q", "-m", "feat: work");
    const landedTip = git(repo, "rev-parse", "HEAD");
    gitlink(repo, "2");
    git(repo, "commit", "-q", "-m", "feat: move the submodule");
    const tip = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "-f", "main");
    write(repo, "feat.txt", "feature\n");
    git(repo, "add", "feat.txt");
    git(repo, "commit", "-q", "-m", "feat: work landed");
    let shown;
    try { shown = await diffOwedLanding(repo, tip, landedTip); } catch (e) { shown = { threw: e.message }; }
    check("M1: the one changed path is listed", shown?.filesChanged === 1, shown);
  },

  // ── the config listings a confirm and a merge_batch make, killed one at a time ──────────────────────────────
  // @decision ba4a3a35 — by default a named choice runs; the whole sweep is LOOM_FULL_LISTING_SWEEP=1. Run it whole
  // whenever a driver-capable git call on either path is added or changed.
  async sweep() {
    await sweepPath("no gate");
    await sweepPath("gated");
  },

  async sweepBatch() {
    await sweepPath("batch");
  },

  // ── a merge commit's own content ────────────────────────────────────────────────────────────────────────────
  async linear() {
    const diffTree = (a) => a.includes("diff-tree") && a.includes("--cc");
    /** A branch holding a merge of main with content of its own, plus a clean branch to batch it with. */
    const merged = async (tag, own) => {
      const f = await fixture(tag, { names: ["a", "b"] });
      write(f.repo, "main.txt", "m\n");
      commitAll(f.repo, "chore: main", GIT_ID);
      git(f.w.worktreePath, "merge", "-q", "--no-ff", "--no-commit", "main");
      if (own) write(f.w.worktreePath, "own.txt", "content only the merge has\n");
      commitAll(f.w.worktreePath, "feat: merge", GIT_ID);
      return f;
    };
    const lost = (f) => onMain(f.repo, "feat-a.txt") && !onMain(f.repo, "own.txt");
    const batch = (f) => f.sessions.mergeBatchTracked(f.mgrId, f.workers.map((w) => w.workerId));

    console.log("\n— L0 control: merge_batch with a merge that carries content —");
    const control = await merged("l0", true);
    const ran = await batch(control);
    check("L0: the merge's content is never lost", !lost(control), ran.value);
    check("L0: says the merge carries content of its own", /content of its own|carries conflict-resolution/.test(JSON.stringify(ran.value)), ran.value);

    for (const [tag, match, death] of [["L1 diff-tree", diffTree, { code: 1 }], ["L2 diff-tree, nothing printed", diffTree, { code: 0 }]]) {
      console.log(`\n— ${tag} dies: merge_batch —`);
      const f = await merged(tag.slice(0, 2).toLowerCase(), true);
      const died = await whileDying({ match, times: 1, ...death }, () => batch(f));
      const text = JSON.stringify(died.r.value ?? died.r);
      check(`${tag}: a call died`, died.hits > 0, died.hits);
      check(`${tag}: the merge's content is not dropped`, !lost(f), text);
      check(`${tag}: the batch says git gave no answer`, NO_ANSWER.test(text), text);
    }
    console.log("\n— L3 the parent-on-main question dies: merge_batch —");
    {
      const f = await merged("l3", false);
      // Main moves once more, and only calls that name the merge's second parent count: a looser match dies in an
      // earlier merge-base of the batch, and the row then proves nothing.
      write(f.repo, "main3.txt", "m\n");
      commitAll(f.repo, "chore: main once more", GIT_ID);
      const parent = git(f.w.worktreePath, "rev-parse", "HEAD^2");
      const parentOnMain = (a) => a.includes(parent) && (a.includes("merge-base") || a.includes("--count"));
      const died = await whileDying({ match: parentOnMain, times: 1, code: 1 }, () => batch(f));
      const text = JSON.stringify(died.r.value ?? died.r);
      check("L3: a call died", died.hits > 0, died.hits);
      check("L3: no verdict that the branch merges something not on main", !/not reachable from main/.test(text), text);
      check("L3: says git gave no answer", NO_ANSWER.test(text), text);
    }
  },

  // ── the owed landing of a held branch ───────────────────────────────────────────────────────────────────────
  async owed() {
    /** A branch landed by hand at `assembledTip` that then got a late commit, held as a batch would hold it. */
    const held = async (tag, late, { review = true } = {}) => {
      const f = await fixture(tag);
      const { worktreePath, branch } = f.w;
      const assembledTip = git(worktreePath, "rev-parse", "HEAD");
      write(f.repo, "feat-a.txt", "feature work\n");
      commitAll(f.repo, "a-landed", GIT_ID);
      const landedSha = f.mainHead();
      late(worktreePath);
      const liveTip = git(worktreePath, "rev-parse", "HEAD");
      seedHeldBranch(f.db, { managerSessionId: f.mgrId, workerSessionId: f.w.workerId, taskId: f.w.taskId, branch, assembledTip, liveTip, landedSha });
      // What a branch got since its landing needs a review (card 5a432ac6), made again after every later commit.
      const reviewNow = () => f.sessions.reviewWorkerMerge(f.mgrId, f.w.workerId);
      if (review) await reviewNow();
      // The review rule reads merge commits itself, ahead of the owed landing: a row about such a read waits for it.
      const seen = { reviewed: false };
      const real = f.sessions.reviewedTipVerdict.bind(f.sessions);
      f.sessions.reviewedTipVerdict = async (...a) => { const verdict = await real(...a); seen.reviewed = true; return verdict; };
      const afterReview = (match) => (a) => seen.reviewed && match(a);
      return { ...f, liveTip, reviewNow, afterReview };
    };
    /** The refusal is the owed range's own, never the review rule's. */
    const owedRefused = (tag, r) => check(`${tag}: the refusal is not the review rule's`, !!r?.reason && !/REVIEWED-TIP|since its landing|after its landing|reviews first/.test(`${r.reason} ${r.detailText ?? ""}`), r);
    const plain = (wt) => { write(wt, "late.txt", "late\n"); commitAll(wt, "feat: late", GIT_ID); };
    /** A late merge of main that carries content of its own. */
    const merging = (repo) => (wt) => {
      write(repo, "main.txt", "m\n");
      commitAll(repo, "chore: main", GIT_ID);
      git(wt, "merge", "-q", "--no-ff", "--no-commit", "main");
      write(wt, "own.txt", "content only the merge has\n");
      commitAll(wt, "feat: merge with its own content", GIT_ID);
    };
    const owedList = (a) => a.includes("rev-list") && a.includes("--no-merges") && a.includes("--reverse") && a.includes("--not");
    let owedAsked = 0;
    const countOwed = { match: (a) => { if (owedList(a)) owedAsked++; return false; } };
    const control = await held("o0", plain);
    const ok = (await whileDying(countOwed, () => control.confirm())).r;
    check("O0 control: the late commit lands", ok?.merged === true && onMain(control.repo, "late.txt"), ok);
    check("O0 control: the owed range was asked for", owedAsked > 0, owedAsked);
    {
      console.log("\n— O13 a held branch's late commit that nobody reviewed —");
      const o = await held("on", plain, { review: false });
      const start = o.mainHead();
      owedAsked = 0;
      const r = (await whileDying(countOwed, () => o.confirm())).r;
      check("O13: refused by the review rule", r?.merged === false && /reviews first: worker_merge .*after its landing that no review covers/.test(r?.reason ?? ""), r);
      check("O13: the owed range was not reached", owedAsked === 0, owedAsked);
      check("O13: main is untouched", o.mainHead() === start, r);
    }

    const cases = [
      ["O1 the owed count", (a) => owedList(a) && a.includes("--count"), { code: 1 }],
      ["O2 the owed list", (a) => owedList(a) && !a.includes("--count"), { code: 1 }],
    ];
    for (const [tag, match, death] of cases) {
      console.log(`\n— ${tag} dies: confirm —`);
      const f = await held(tag.slice(0, 2).toLowerCase(), plain);
      const before = f.mainHead();
      const died = await whileDying({ match, times: 1, ...death }, () => f.confirm());
      // Before the fix there is no count call, so O1 kills nothing there; O2 is the row that was red for the fault itself.
      check(`${tag}: a call died`, died.hits > 0, died.hits);
      check(`${tag}: refused, saying git gave no answer`, died.r?.merged === false && NO_ANSWER.test(died.r?.reason ?? ""), died.r);
      owedRefused(tag, died.r);
      check(`${tag}: main is untouched`, f.mainHead() === before, died.r);
      let tree; try { tree = git(f.repo, "ls-tree", "--name-only", "-r", f.w.branch, "--", "late.txt"); } catch (e) { tree = String(e.message); }
      check(`${tag}: the late commit's file is still on the branch`, tree === "late.txt", tree);
      const again = await f.confirm();
      check(`${tag}: confirmed again with git alive, it lands`, again?.merged === true && onMain(f.repo, "late.txt"), again);
    }
    // Each of these must say no answer, and land nothing.
    const unanswered = async (tag, setup, match, code = 1) => {
      console.log(`\n— ${tag} dies: confirm —`);
      const o = await held(tag.split(" ")[0].toLowerCase(), plain);
      await setup?.(o);
      const start = o.mainHead();
      const dead = await whileDying({ match: match(o), times: 1, code }, () => o.confirm());
      check(`${tag}: a call died`, dead.hits > 0, dead.hits);
      check(`${tag}: refused, saying git gave no answer`, dead.r?.merged === false && NO_ANSWER.test(dead.r?.reason ?? ""), dead.r);
      owedRefused(tag, dead.r);
      check(`${tag}: main is untouched`, o.mainHead() === start, dead.r);
    };
    await unanswered("O5 the tree of main", null, (o) => { const main = o.mainHead(); return (a) => a.includes("rev-parse") && a.includes(`${main}^{tree}`); });
    const owedMerge = () => (a) => a.includes("merge-tree") && a.some((x) => x.startsWith("--merge-base="));
    await unanswered("O6 the merge of an owed commit", null, owedMerge);
    // Exit 1 is refused by the strict handle itself; exit 0 with nothing reaches the owed landing's own check.
    await unanswered("O6z exit 0 with nothing for the merge of an owed commit", null, owedMerge, 0);
    // A late merge with content of its own gets past the linearization check, so that the owed landing asks for its
    // parents itself: the second read of them. A plain merge of main never gets that far.
    let asked = 0;
    await unanswered("O7 the parents of a late merge with content, asked by the owed landing", async (o) => {
      merging(o.repo)(o.w.worktreePath);
      o.union = git(o.w.worktreePath, "rev-parse", "HEAD");
      await o.reviewNow();
    }, (o) => o.afterReview((a) => a.includes("--parents") && a.includes(o.union) && ++asked === 2));
    // The same read as the linearization check makes it, on a plain merge of main after the late commit.
    await unanswered("O8 the parents of a late merge, asked by the linearization check", async (o) => {
      write(o.repo, "main2.txt", "m\n");
      commitAll(o.repo, "chore: main again", GIT_ID);
      git(o.w.worktreePath, "merge", "-q", "--no-ff", "--no-edit", "main");
      o.union = git(o.w.worktreePath, "rev-parse", "HEAD");
      await o.reviewNow();
    }, (o) => o.afterReview((a) => a.includes("--parents") && a.includes(o.union) && !a.includes("--count")));

    // Answers cut off after their first line: the dying git prints a whole-looking start and exits 1.
    {
      console.log("\n— O9 the merge of an owed commit is cut off after its tree line: confirm —");
      const o = await held("o9", plain);
      const tree = git(o.repo, "rev-parse", "HEAD^{tree}");
      const dead = await whileDying({ match: (a) => a.includes("merge-tree") && a.some((x) => x.startsWith("--merge-base=")), times: 1, code: 1, print: `${tree}\n` }, () => o.confirm());
      check("O9: a call died", dead.hits > 0, dead.hits);
      owedRefused("O9", dead.r);
      check("O9: not landed, momentary, saying git gave no answer", dead.r?.merged === false && dead.r?.unionMergeTransient === true && NO_ANSWER.test(dead.r?.reason ?? ""), dead.r);
      const again = await o.confirm();
      check("O9: confirmed again with git alive, it lands", again?.merged === true && onMain(o.repo, "late.txt"), again);
    }
    {
      console.log("\n— O10 the late merge's diff-tree is cut off after its id line: confirm —");
      const o = await held("oa", plain);
      merging(o.repo)(o.w.worktreePath);
      const id = git(o.w.worktreePath, "rev-parse", "HEAD");
      await o.reviewNow();
      const dead = await whileDying({ match: o.afterReview((a) => a.includes("diff-tree") && a.includes("--cc")), times: 1, code: 1, print: `${id}\n` }, () => o.confirm());
      check("O10: a call died", dead.hits > 0, dead.hits);
      owedRefused("O10", dead.r);
      check("O10: not landed, momentary, saying git gave no answer", dead.r?.merged === false && dead.r?.unionMergeTransient === true && NO_ANSWER.test(dead.r?.reason ?? ""), dead.r);
      // The merge carries content of its own, so git alive gives that verdict and not a landing.
      const again = await o.confirm();
      check("O10: confirmed again with git alive, it gives the real answer", again?.merged === false && /content of its own|carries conflict-resolution/.test(again?.reason ?? ""), again);
    }
    // The held branch's own union and its fast-forward.
    const unionMade = (a) => a.includes("commit-tree") && a.some((x) => x.startsWith("Merge main into branch"));
    let made = false, killed = false;
    for (const [tag, match, code] of [
      ["O11 the union commit of the owed work", () => unionMade, 1],
      ["O12 the listing before the held branch's fast-forward", () => (a) => {
        if (unionMade(a)) made = true;
        else if (made && !killed && isListing(a)) return (killed = true);
        return false;
      }, 1],
    ]) {
      console.log(`\n— ${tag} dies: confirm —`);
      const o = await held(tag.slice(0, 3).toLowerCase(), plain);
      write(o.repo, "main2.txt", "m\n");
      commitAll(o.repo, "chore: main again", GIT_ID);
      const dead = await whileDying({ match: match(), times: 1, code }, () => o.confirm());
      check(`${tag}: a call died`, dead.hits > 0, dead.hits);
      check(`${tag}: refused, saying git gave no answer`, dead.r?.merged === false && NO_ANSWER.test(dead.r?.reason ?? ""), dead.r);
      owedRefused(tag, dead.r);
      const again = await o.confirm();
      check(`${tag}: confirmed again with git alive, it lands`, again?.merged === true && onMain(o.repo, "late.txt"), again);
    }

    console.log("\n— O4 the late merge's diff-tree dies: confirm —");
    {
      const o = await held("o4", plain);
      merging(o.repo)(o.w.worktreePath);
      await o.reviewNow();
      const start = o.mainHead();
      const dead = await whileDying({ match: o.afterReview((a) => a.includes("diff-tree") && a.includes("--cc")), times: 1, code: 1 }, () => o.confirm());
      check("O4: a call died", dead.hits > 0, dead.hits);
      check("O4: refused, saying git gave no answer", dead.r?.merged === false && NO_ANSWER.test(dead.r?.reason ?? ""), dead.r);
      owedRefused("O4", dead.r);
      check("O4: main is untouched", o.mainHead() === start, dead.r);
      const again = await o.confirm();
      check("O4: running it again gives the real answer", again?.merged === false && /content of its own|carries conflict-resolution/.test(again?.reason ?? ""), again);
    }

    console.log("\n— O3 the merge list of the late range dies: confirm —");
    const mergeList = (a) => a.includes("rev-list") && a.includes("--merges") && a.includes("--not");
    const f = await held("o3", (wt) => { plain(wt); });
    merging(f.repo)(f.w.worktreePath);
    await f.reviewNow();
    const before = f.mainHead();
    const died = await whileDying({ match: mergeList, times: 1, code: 1 }, () => f.confirm());
    check("O3: a call died", died.hits > 0, died.hits);
    check("O3: refused, saying git gave no answer", died.r?.merged === false && NO_ANSWER.test(died.r?.reason ?? ""), died.r);
    owedRefused("O3", died.r);
    check("O3: main is untouched", f.mainHead() === before, died.r);
  },
};

const { standingNoteIn } = await import("../dist/git/worktrees.js");
const { writeRecutMarker, readRecutMarker } = await import("../dist/git/recut-marker.js");
const { canonicalGit } = await import("../dist/git/bounded.js");
const { activeMergeQuarantineFor, clearMergeQuarantineByToken, enterMergeQuarantine } = await import("../dist/git/merge-quarantine.js");
const { fastForwardCanonicalMain } = await import("../dist/git/batch-merge.js");
const { WithTimeoutExpiry } = await import("../dist/git/bounded.js");
const { RepoQuarantinedError } = await import("../dist/git/repo-lock.js");
Object.assign(rows, protectRows({ fixture, NO_ANSWER, mergeBranch, mergeMainIntoWorktree, standingNoteIn, writeRecutMarker, readRecutMarker, canonicalGit, activeMergeQuarantineFor, clearMergeQuarantineByToken, enterMergeQuarantine, fastForwardCanonicalMain, WithTimeoutExpiry, RepoQuarantinedError }));

/**
 * One entry file per key: the row groups it runs and the number of PASS lines they must print, so that a lost row
 * turns its part red. The parts are cut to take about the same time. `sweep` is the listing sweep.
 */
const PARTS = {
  refire: { pass: 57, groups: ["batchRefire"] },
  answers: { pass: 72, groups: ["batchAnswers", "batchLooks", "signal", "cut", "submodule"] },
  exits: { pass: 74, groups: ["batchExits", "cleanup", "batchStaged"] },
  owed: { pass: 95, groups: ["owed", "linear", "looks", "reachBatch"] },
  reads: {
    pass: 177,
    groups: ["signatures", "batchHead", "batchWords", "preview", "driver", "stamped", "walk", "batchHooked", "heads", "policy", "soloStaged", "reach", "union"],
  },
  sweep: { pass: 57, groups: ["sweep", "sweepBatch"] },
};

/** Runs the rows of one part and exits. ONLY=<regex> picks among that part's groups; the count is then not asked. */
export async function runPart(part) {
  const { pass, groups } = PARTS[part];
  // Asked by every part: a row group in no part would otherwise run nowhere, with everything green.
  const listed = Object.values(PARTS).flatMap((p) => p.groups);
  const misplaced = [...new Set([...Object.keys(rows), ...listed])].filter((g) => !rows[g] || listed.filter((x) => x === g).length !== 1);
  // Reported only when it fails, so that a part's PASS lines are its rows alone.
  if (misplaced.length > 0) check("parts: every row group is in exactly one part, and every listed group exists", false, misplaced);
  const only = process.env.ONLY ? new RegExp(process.env.ONLY) : null;
  const run = groups.filter((g) => !only || only.test(g));
  if (run.length === 0) check(`${part}: ONLY picks a row group of this part`, false, process.env.ONLY);
  const before = passed();
  for (const name of run) {
    try { await rows[name](); } catch (e) { check(`${name}: ran to the end`, false, String(e?.stack ?? e)); }
  }
  const count = passed() - before;
  if (only) console.log(`\n${part}: ONLY=${process.env.ONLY} ran ${run.join(", ")}; NOT the whole part, ${count} rows passed, the count is not asked`);
  else if (part === "sweep" && FULL_SWEEP) console.log(`\n${part}: ${count} rows passed in the whole sweep; the pinned number is the default choice's`);
  else {
    console.log(`\n${part}: ${count} of ${pass} pinned rows passed`);
    if (count !== pass) check(`${part}: exactly ${pass} rows passed`, false, count);
  }
  for (const db of dbs) try { db.close(); } catch { /* ignore */ }
  finish();
  throw new Error("finish() did not exit");
}
