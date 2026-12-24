import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card fba7a773 — Loom must never merge into, abort or reset a git operation it did not start in a worker worktree.
// REAL git on temp repos, no claude, no daemon. For each operation the worktree's file BYTES and the operation's
// MARKER are asserted on the reuse path (createWorktree respawn) and on the union-merge a confirm runs; the confirm
// path itself (confirmWorkerMerge) is driven for merge, clean paused rebase and bisect, and at the guard-wait
// re-union with the gate interval-skipped. Removal, the check-to-write windows and codex: worktree-in-progress-op-seams.mjs.
// Run: 1) pnpm build, 2) node packages/daemon/test/worktree-in-progress-op.mjs
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-ipo-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const { createWorktree, mergeMainIntoWorktree } = await import("../dist/git/worktrees.js");
const {
  check, finish, git, tryGit, put, commit, noProvision, promptFor, gitDirOf, snapshot, resolveA, setup,
  register, service, confirm,
} = await import("./_in-progress-fixture.mjs");

/** Each leaves real work behind in an open operation. `marker` is what must still be there afterwards. */
const OPS = [
  { name: "merge, partly resolved", marker: "MERGE_HEAD", make: ({ wt }) => { tryGit(wt, "merge --no-edit main"); resolveA(wt); git(wt, "add a.txt"); put(wt, "b.txt", "RESOLVED-b\n"); } },
  { name: "merge, resolved and staged", marker: "MERGE_HEAD", make: ({ wt }) => { tryGit(wt, "merge --no-edit main"); resolveA(wt); put(wt, "b.txt", "RESOLVED-b\n"); git(wt, "add a.txt b.txt"); } },
  { name: "merge of a non-main branch", marker: "MERGE_HEAD", make: ({ wt }) => { tryGit(wt, "merge --no-edit side"); resolveA(wt); git(wt, "add a.txt"); } },
  { name: "rebase, resolved, main then moves", marker: "rebase-merge", make: ({ wt, repo }) => { tryGit(wt, "rebase main"); resolveA(wt); git(wt, "add a.txt"); commit(repo, "c.txt", "later\n", "mc"); } },
  { name: "rebase stopped on a clean tree, main then moves", marker: "rebase-merge", make: ({ wt, repo }) => { tryGit(wt, "rebase -X theirs --exec false main"); commit(repo, "c.txt", "later\n", "mc"); } },
  { name: "cherry-pick, resolved", marker: "CHERRY_PICK_HEAD", make: ({ wt }) => { tryGit(wt, "cherry-pick side"); resolveA(wt); git(wt, "add a.txt"); } },
  { name: "cherry-pick sequence, step committed", marker: "sequencer", make: ({ wt }) => { tryGit(wt, "cherry-pick side~1 side"); resolveA(wt); git(wt, "add a.txt"); git(wt, "commit -qm step"); } },
  { name: "revert, resolved", marker: "REVERT_HEAD", make: ({ wt }) => { commit(wt, "a.txt", "worker-a2\n", "wa2"); tryGit(wt, "revert --no-edit HEAD~2"); resolveA(wt); git(wt, "add a.txt"); } },
  { name: "bisect", marker: "BISECT_LOG", make: ({ wt }) => { git(wt, "bisect start HEAD HEAD~2"); } },
];

// ── reuse path + the union-merge itself, every operation ────────────────────────────────────────────
for (const op of OPS) {
  for (const route of ["respawn", "union"]) {
    const s = await setup();
    op.make(s);
    const label = `(${route}: ${op.name})`;
    check(`${label} setup: ${op.marker} is present`, fs.existsSync(path.join(gitDirOf(s.wt), op.marker)));
    const before = snapshot(s.wt);
    if (route === "respawn") {
      const r = await createWorktree(s.repo, "pIPO", s.task, noProvision);
      check(`${label} bytes, markers, HEAD and index untouched`, snapshot(s.wt) === before);
      check(`${label} the result names the open operation and the stale base`, r.inProgress?.state === "in-progress" && r.staleBase?.behindBy > 0);
      check(`${label} nothing reported as discarded`, r.discardedOnRecut === undefined);
      const prompt = promptFor(s, r);
      check(`${label} kickoff says Loom left it alone, and never says to revert`, /Loom did not\s+touch it/.test(prompt) && !prompt.includes("checkout ."));
    } else {
      const r = await mergeMainIntoWorktree(s.repo, s.wt, {}, undefined, s.branch);
      check(`${label} bytes, markers, HEAD and index untouched`, snapshot(s.wt) === before);
      check(`${label} refused as worktree-dirty, naming how to finish`, r.ok === false && r.dirtyWorktree === true && r.operationInProgress?.state === "in-progress" && /To finish it:/.test(r.reason));
    }
  }
}

// ── an unreadable marker is never "no operation" ───────────────────────────────────────────────────
{
  const s = await setup();
  const unreadable = await mergeMainIntoWorktree(s.repo, s.wt, { inProgressGitFactory: () => ({ raw: async () => { throw new Error("probe failed"); } }) });
  check("(unreadable) no merge: refused with state unreadable", unreadable.ok === false && unreadable.operationInProgress?.state === "unreadable");
}

// ── 0-ahead branch: the recut is skipped too, and the worker is still told ─────────────────────────
{
  const s = await setup({ ahead: false });
  tryGit(s.wt, "cherry-pick side"); resolveA(s.wt); git(s.wt, "add a.txt");
  check("(0-ahead) setup: CHERRY_PICK_HEAD present", fs.existsSync(path.join(gitDirOf(s.wt), "CHERRY_PICK_HEAD")));
  const before = snapshot(s.wt);
  const r = await createWorktree(s.repo, "pIPO", s.task, noProvision);
  check("(0-ahead) bytes, marker and HEAD untouched", snapshot(s.wt) === before);
  check("(0-ahead) the result carries inProgress; cut base not advanced", r.inProgress?.state === "in-progress" && r.cutBaseAdvanced === false && r.discardedOnRecut === undefined);
}
{ // control: with no operation open the recut still discards ordinary tracked edits
  const s = await setup({ ahead: false });
  resolveA(s.wt);
  const r = await createWorktree(s.repo, "pIPO", s.task, noProvision);
  check("(0-ahead control) ordinary edits are still discarded and reported", r.cutBaseAdvanced === true && /a\.txt/.test(r.discardedOnRecut?.statusSummary ?? "") && fs.readFileSync(path.join(s.wt, "a.txt"), "utf8") === "main-a\n");
  // With no operation open the reused-dirty kickoff does offer a way to settle: by name, never a whole-tree discard.
  const settle = promptFor(s, { reusedDirtyWorktree: { statusSummary: " M a.txt", fileCount: 1, truncated: false } });
  check("(0-ahead control) the leftover files are settled by name, after checking for links",
    /undo or delete the rest file by file, by name/.test(settle) && /is a link/.test(settle) && !/checkout \.|git clean/.test(settle));
}

// ── controls: the merge Loom starts itself is still aborted on conflict, and still lands when clean ─
{
  const s = await setup();
  const before = snapshot(s.wt);
  const r = await mergeMainIntoWorktree(s.repo, s.wt, {}, undefined, s.branch);
  check("(control) Loom's own conflicting merge is aborted back to the start", r.ok === false && r.conflict === true && snapshot(s.wt) === before);
}
{
  const s = await setup({ ahead: false });
  const r = await mergeMainIntoWorktree(s.repo, s.wt, {}, undefined, s.branch);
  check("(control) a healthy worktree is still forwarded", r.ok === true && fs.readFileSync(path.join(s.wt, "a.txt"), "utf8") === "main-a\n");
}

// ── confirmWorkerMerge ─────────────────────────────────────────────────────────────────────────────
// Every operation with the gate on; the gate-off twin only for the shapes a clean or staged tree could land past.
const ALSO_GATE_OFF = ["merge, partly resolved", "merge, resolved and staged", "rebase stopped on a clean tree, main then moves", "bisect"];
for (const op of OPS) {
  for (const gateMode of ALSO_GATE_OFF.includes(op.name) ? ["on", "off"] : ["on"]) {
    const s = await setup();
    op.make(s);
    const ids = register(s, { gateCommand: "pnpm gate", ...(gateMode === "off" ? { mergeGate: "off" } : {}) });
    let gateCalls = 0;
    const before = snapshot(s.wt);
    const main = git(s.repo, "rev-parse main");
    const r = await confirm(service({ runGate: async () => { gateCalls++; return { passed: true, steps: [] }; } }), ids);
    const label = `(confirm, gate ${gateMode}: ${op.name})`;
    check(`${label} bytes, markers, HEAD and index untouched`, snapshot(s.wt) === before);
    check(`${label} refused before the gate, nothing landed`, r?.merged === false && r.gateWorktreeDirty?.phase === "before-gate" && gateCalls === 0 && git(s.repo, "rev-parse main") === main);
    check(`${label} the refusal ends with the operation's remedy, not "commit or discard"`, /To finish it: .+ Then re-run worker_merge_confirm/s.test(r?.detailText ?? "") && !/Commit or discard/.test(r?.detailText ?? ""));
  }
}

// The guard-wait re-union on an ungated landing: while the op waits for the repo guard, main moves and the worker
// starts a merge. With the gate off or interval-skipped nothing later would stop the squash.
for (const [mode, orchestration] of [["gate off", { mergeGate: "off" }], ["interval-skipped", { mergeGate: "off", mergeGateInterval: 5 }]]) {
  const s = await setup({ ahead: false });
  commit(s.wt, "w.txt", "worker\n", "w");
  const ids = register(s, { gateCommand: "pnpm gate", ...orchestration });
  let waits = 0, mainAfterMove, before;
  const sessions = service({ runGate: async () => ({ passed: true, steps: [] }) });
  const acquire = sessions.gateSemaphore.acquireRepoGuardOnly.bind(sessions.gateSemaphore);
  sessions.gateSemaphore.acquireRepoGuardOnly = async (...args) => {
    waits++;
    commit(s.repo, "c.txt", "later\n", "mc");
    mainAfterMove = git(s.repo, "rev-parse main");
    git(s.wt, "merge --no-commit --no-ff main");
    put(s.wt, "a.txt", "RESOLVED-a\n");
    before = snapshot(s.wt);
    return acquire(...args);
  };
  const r = await confirm(sessions, ids);
  const label = `(guard-wait, ${mode})`;
  check(`${label} setup: the guard wait ran once and left a merge open`, waits === 1 && /MERGE_HEAD/.test(before ?? ""));
  check(`${label} the open merge survives byte for byte`, snapshot(s.wt) === before);
  check(`${label} refused, nothing landed`, r?.merged === false && r.gateWorktreeDirty !== undefined && /merge in progress/.test(r.reason ?? "") && git(s.repo, "rev-parse main") === mainAfterMove);
}

finish();
