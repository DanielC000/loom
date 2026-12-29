import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A review spawn runs only on a worktree cut from the reviewed tip (decision 37fe091c): every way that would give it
// a kept worktree or re-attach a kept branch is refused, and nothing there is changed. REAL git on temp repos and the
// REAL spawnWorker / createWorktree; the engine is the fake pty seam, so no claude and no daemon.
// Run: 1) pnpm build, 2) node test/review-spawn-kept-worktree.mjs
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { waitUntil } from "./_wait.mjs";
import { commitAll } from "./_git-commit.mjs";

useOwnLoomHome("loom-rkw-home-");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { createWorktree, resolveWorktreePath, taskKey } = await import("../dist/git/worktrees.js");

let failures = 0;
const check = (label, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond || detail === undefined ? "" : `  -- ${detail}`}`);
  if (!cond) failures++;
};

const db = new Db();
const spawned = new Map();
const notices = new Map(); // manager id -> texts
let engineFails = false;
class Host extends createSeamHost(PtyHost) {
  createPty(o) {
    if (engineFails || o.startupPrompt?.includes("FAIL-ME")) { engineFails = false; throw new Error("engine refused to start"); }
    spawned.set(o.sessionId, o);
    return super.createPty(o);
  }
  enqueueStdin(id, text, ...rest) {
    if (!notices.has(id)) return super.enqueueStdin(id, text, ...rest);
    notices.get(id).push(text);
    return { delivered: true };
  }
}
const host = new Host({
  onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); },
});
const control = new OrchestrationControl();
let onPhase;
const svc = new SessionService(db, host, control, { syncAttachBudgetMs: 0, spawnCreateWorktreeTestDeps: { onPhase: (p) => onPhase?.(p) } });

const git = (cwd, args) => execSync(`git ${args}`, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
const GIT_ID = "-c user.email=rkw@loom -c user.name=rkw";
const commit = (cwd, file, text) => {
  fs.writeFileSync(path.join(cwd, file), text);
  commitAll(cwd, file, GIT_ID);
};
const now = new Date().toISOString();
let n = 0;

function initRepo(repo, flags = "") {
  git(repo, `init -q ${flags}`);
  git(repo, "config user.email rkw@loom");
  git(repo, "config user.name rkw");
  commit(repo, "README.md", "x\n");
}

/** A project with a manager and an author card whose branch carries one commit. */
async function world(tag, initFlags = "") {
  const repo = mkdtempManaged(`loom-rkw-${tag}-`);
  initRepo(repo, initFlags);
  const w = { repo, proj: `p-${tag}`, mgr: `m-${tag}`, agent: `a-${tag}` };
  notices.set(w.mgr, []);
  db.insertProject({ id: w.proj, name: tag, repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: w.agent, projectId: w.proj, name: "t", startupPrompt: "", position: 0 });
  db.insertSession({ id: w.mgr, projectId: w.proj, agentId: w.agent, engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  w.card = (name, repoKey) => {
    const id = `${tag}-${name}-${++n}`;
    db.insertTask({ id, projectId: w.proj, title: name, body: "", columnKey: "todo", position: n, createdAt: now, updatedAt: now, ...(repoKey ? { repoKey } : {}) });
    return id;
  };
  w.args = (opts) => ({ agentId: w.agent, kickoffPrompt: "K", ...opts });
  w.spawn = (opts) => svc.spawnWorker(w.mgr, w.args(opts));
  w.stop = (s) => { host.stop(s.id, "hard"); db.setProcessState(s.id, "exited"); };
  w.A = w.card("author");
  const author = await w.spawn({ taskId: w.A });
  commit(author.worktreePath, "feature.txt", "v1\n");
  w.stop(author);
  w.authorId = author.id;
  w.authorBranch = author.branch;
  w.authorWt = author.worktreePath;
  w.advance = () => commit(w.authorWt, `more-${++n}.txt`, "v2\n");
  w.tip = () => git(repo, `rev-parse ${w.authorBranch}`);
  w.pathOf = (card) => resolveWorktreePath(w.proj, card);
  return w;
}

function walk(root, out = [], rel = "") {
  let st;
  try { st = fs.lstatSync(root); } catch { out.push(`${rel}:absent`); return out; }
  if (st.isSymbolicLink()) out.push(`${rel}->${fs.readlinkSync(root)}`);
  else if (st.isDirectory()) { out.push(`${rel}/`); for (const e of fs.readdirSync(root).sort()) walk(path.join(root, e), out, `${rel}/${e}`); }
  else out.push(`${rel}=${createHash("sha256").update(fs.readFileSync(root)).digest("hex")}`);
  return out;
}

/** Everything a refusal must leave as it was. Reads files only, and no git command that can write an index. */
function snapshot(w, card) {
  const wt = w.pathOf(card);
  let index = "none";
  try {
    const gitDir = fs.readFileSync(path.join(wt, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim();
    index = createHash("sha256").update(fs.readFileSync(path.join(gitDir, "index"))).digest("hex");
  } catch { /* no worktree there */ }
  return {
    files: walk(wt).join("\n"),
    index,
    refs: git(w.repo, 'for-each-ref "--format=%(refname):%(objectname)"'), // quoted: /bin/sh refuses a bare `(`
    worktrees: git(w.repo, "worktree list --porcelain"),
    siblings: fs.readdirSync(path.dirname(wt)).sort().join(","),
    copies: walk(path.join(`${process.env.LOOM_HOME}-projects`, w.proj)).join("\n"),
    sessions: db.listAllSessionsIncludingArchived().filter((s) => s.projectId === w.proj).length,
    engines: spawned.size,
    column: db.getTask(card).columnKey,
  };
}
const changed = (a, b) => Object.keys(a).filter((k) => a[k] !== b[k]);

const refusalOf = async (p) => { try { await p; return undefined; } catch (e) { return e; } };

/** Spawn a review on `card` and hold it to the refusal: typed, worded for the manager, and nothing changed. */
async function refused(label, w, card, opts = { reviewOfTaskId: w.A }, found = "worktree") {
  const before = snapshot(w, card);
  const tip = w.tip();
  const e = await refusalOf(w.spawn({ taskId: card, ...opts }));
  check(`${label}: refused (${found})`, e?.name === "ReviewWorktreeRefusedError" && e.found === found, e ? `${e.name}/${e.found}: ${e.message}` : "the spawn was accepted");
  const said = e?.message ?? "";
  check(`${label}: says what was not started, and why`,
    said.includes(`a review of \`${w.authorBranch}\` at \`${tip}\` was not started`) && said.includes(found === "branch" ? `a branch (\`loom/${taskKey(card)}\`)` : `a worktree (\`${w.pathOf(card)}\`)`), said);
  check(`${label}: says both ways on`, said.includes("WITHOUT taskId") && said.includes("without reviewOf*") && said.includes("Nothing there was changed."), said);
  const moved = changed(before, snapshot(w, card));
  check(`${label}: nothing changed (worktree, index, refs, records, copies, rows, engines, lane)`, moved.length === 0, moved.join(", "));
}

/** A first review on its own card, then stopped: the kept worktree of the later rows. */
async function firstReview(tag) {
  const w = await world(tag);
  const card = w.card("review");
  const first = await w.spawn({ taskId: card, reviewOfTaskId: w.A });
  w.stop(first);
  w.first = first;
  return { w, card };
}

async function row(label, fn) {
  try { await fn(); } catch (e) { check(`${label}: the row ran`, false, e.stack); }
  finally { onPhase = undefined; engineFails = false; }
}

const retryIdIn = (text) => /retryOpId:"([^"]+)"/.exec(text ?? "")?.[1];

/** Run `spawn` with createWorktree's own mkdir of the card's parent folder failing: an error before the cut. */
async function failingBeforeTheCut(w, card, spawn) {
  const parent = path.dirname(w.pathOf(card));
  const real = fs.mkdirSync;
  let hit = 0;
  fs.mkdirSync = (p, ...rest) => {
    if (p === parent) { hit++; throw new Error("injected: before the cut"); }
    return real(p, ...rest);
  };
  try { await spawn(); await waitUntil(() => hit > 0 && notices.get(w.mgr).length > 0, { label: "the injected failure" }); }
  finally { fs.mkdirSync = real; }
}

/** Fill the manager's worker cap, queue `opts`, and hand back what frees a slot and drains. */
async function queued(w, opts) {
  const fill = [];
  while (svc.getWorkerCapacity(w.mgr).free > 0 && fill.length < 20) fill.push(await w.spawn({ taskId: w.card("fill") }));
  const e = await refusalOf(w.spawn(opts));
  check(`queued (${opts.taskId}): the review was queued`, e?.constructor.name === "CapQueueRejectedError", e?.message);
  return async () => { w.stop(fill[0]); await svc.maybeDrainCapQueue(w.mgr); };
}

// ── Fresh cuts are untouched ────────────────────────────────────────────────────────────────────────
for (const [label, tasked] of [["way 1, tasked first review", true], ["way 2, taskless review", false]]) {
  await row(label, async () => {
    const w = await world(tasked ? "w1" : "w2");
    let s = await w.spawn({ ...(tasked ? { taskId: w.card("review") } : {}), reviewOfTaskId: w.A });
    if (!tasked) { w.stop(s); w.advance(); s = await w.spawn({ reviewOfTaskId: w.A }); }
    const tip = w.tip();
    check(`${label}: stands at the reviewed tip`, git(s.worktreePath, "rev-parse HEAD") === tip);
    check(`${label}: reviewBaseSha is that tip`, db.getSession(s.id).reviewBaseSha === tip);
    check(`${label}: the prompt says it was cut from there`, spawned.get(s.id).startupPrompt.includes(`your branch was cut from the TIP of \`${w.authorBranch}\` at commit \`${tip}\``));
  });
}

// ── Every way to a kept worktree or branch is refused ───────────────────────────────────────────────
await row("way 3", async () => {
  const { w, card } = await firstReview("w3");
  w.advance();
  await refused("way 3, again after a stop (reviewOfTaskId)", w, card);
  const again = await w.spawn({ reviewOfTaskId: w.A });
  check("way 3, the respawn the text names (no taskId) works and stands at the tip", git(again.worktreePath, "rev-parse HEAD") === w.tip() && again.worktreePath !== w.first.worktreePath);
  const resumed = await w.spawn({ taskId: card });
  check("way 3, without reviewOf* the kept worktree is reused", resumed.worktreePath === w.first.worktreePath && db.getSession(resumed.id).reviewBaseSha === null);
});
await row("way 4", async () => {
  const { w, card } = await firstReview("w4");
  w.advance();
  await refused("way 4, reviewOfWorkerSessionId", w, card, { reviewOfWorkerSessionId: w.authorId });
});
await row("way 5", async () => {
  const w = await world("w5");
  const card = w.card("review");
  engineFails = true;
  const first = await refusalOf(w.spawn({ taskId: card, reviewOfTaskId: w.A }));
  check("way 5, the first attempt fails at the engine and says the way out", first?.message.startsWith("engine refused to start") && first.message.includes("WITHOUT taskId"), first?.message);
  w.advance();
  await refused("way 5, again after a failed engine start", w, card);
});
await row("way 6", async () => {
  const w = await world("w6");
  const card = w.card("review");
  await failingBeforeTheCut(w, card, () => svc.spawnWorkerTracked(w.mgr, w.args({ taskId: card, reviewOfTaskId: w.A })));
  await waitUntil(() => notices.get(w.mgr).length === 1, { label: "the failed-spawn notice" });
  const retry = svc.resolveSpawnRetry(w.mgr, retryIdIn(notices.get(w.mgr)[0]) ?? "");
  check("way 6, a spawn that failed before the cut is replayable", retry.ok, retry.error);
  w.stop(await w.spawn({ taskId: card })); // meanwhile the card got a worktree of its own
  const before = snapshot(w, card);
  const e = await refusalOf(svc.spawnWorker(w.mgr, retry.opts));
  check("way 6, the retryOpId replay is refused", e?.found === "worktree", e?.message ?? "accepted");
  check("way 6, the replay changed nothing", changed(before, snapshot(w, card)).length === 0);
});
await row("way 7", async () => {
  const w = await world("w7");
  const card = w.card("review");
  onPhase = (p) => { if (p === "done") control.pause(w.mgr); };
  const first = await refusalOf(w.spawn({ taskId: card, reviewOfTaskId: w.A }));
  onPhase = undefined;
  control.resume(w.mgr);
  check("way 7, the first attempt is refused after the cut", /refused after the worktree was prepared/.test(first?.message ?? ""), first?.message);
  await refused("way 7, again after a late refusal", w, card);
});
await row("way 8", async () => {
  const { w, card } = await firstReview("w8");
  w.advance();
  const fill = [];
  let over;
  while (!over && fill.length < 20) {
    const id = w.card("fill");
    try { fill.push(await w.spawn({ taskId: id })); } catch (e) { over = e; }
  }
  check("way 8, the cap was reached", over?.name === "CapQueueRejectedError" || over?.constructor.name === "CapQueueRejectedError", over?.message);
  const queued = await refusalOf(w.spawn({ taskId: card, reviewOfTaskId: w.A }));
  check("way 8, the review was queued", queued?.constructor.name === "CapQueueRejectedError", queued?.message);
  const before = snapshot(w, card);
  w.stop(fill[0]);
  w.stop(fill[1]);
  const onCard = () => db.listAllSessionsIncludingArchived().filter((s) => s.taskId === card).length;
  const rowsOnCard = onCard();
  await svc.maybeDrainCapQueue(w.mgr);
  await waitUntil(() => onCard() > rowsOnCard || notices.get(w.mgr).some((t) => t.includes("cap-queue-autofire-failed")), { label: "the drain to reach the review" });
  check("way 8, the drain started no worker on the card", onCard() === rowsOnCard, `${onCard() - rowsOnCard} started`);
  await svc.maybeDrainCapQueue(w.mgr);
  const told = notices.get(w.mgr).filter((t) => t.includes(taskKey(card)) || t.includes(card));
  check("way 8, the drain tells the manager exactly once", told.length === 1, String(told.length));
  check("way 8, with the whole remedy and no retry", told[0]?.includes("WITHOUT taskId") && told[0]?.includes("without reviewOf*") && told[0]?.includes("will NOT be retried"), told[0]);
  // The queued filler above fired too, so only the reviewed card's own state is compared.
  const after = snapshot(w, card);
  const moved = changed(before, after).filter((k) => !["refs", "worktrees", "siblings", "sessions", "engines"].includes(k));
  check("way 8, the kept worktree, its index and copies are unchanged", moved.length === 0, moved.join(", "));
  check("way 8, its branch did not move", after.refs.split("\n").includes(`refs/heads/loom/${taskKey(card)}:${git(w.first.worktreePath, "rev-parse HEAD")}`));
  check("way 8, no entry is left in the queue for the card", !JSON.stringify(svc.capQueue.listByManager(w.mgr)).includes(card));
});
await row("way 9", async () => {
  const w = await world("w9");
  fs.writeFileSync(path.join(w.authorWt, "half-done.txt"), "uncommitted\n");
  await refused("way 9, the author's own card, at the tip", w, w.A);
});
await row("way 10", async () => {
  const w = await world("w10");
  const card = w.card("other");
  const own = await w.spawn({ taskId: card });
  commit(own.worktreePath, "other.txt", "o\n");
  w.stop(own);
  await refused("way 10, a card with its own earlier work", w, card);
});
await row("way 11", async () => {
  const { w, card } = await firstReview("w11");
  fs.rmSync(w.first.worktreePath, { recursive: true, force: true }); // git's record of it stays: a refusal must not prune it
  w.advance();
  await refused("way 11, folder gone, branch kept", w, card, { reviewOfTaskId: w.A }, "branch");
});
await row("way 12", async () => {
  const { w, card } = await firstReview("w12");
  commit(w.repo, "main.txt", "m\n");
  await refused("way 12, only main moved (no merge of main)", w, card);
});
await row("way 13", async () => {
  const { w, card } = await firstReview("w13");
  git(w.repo, `merge -q --ff-only ${w.authorBranch}`);
  commit(w.repo, "main.txt", "m\n");
  fs.writeFileSync(path.join(w.first.worktreePath, "feature.txt"), "a reviewer's note\n");
  w.advance();
  await refused("way 13, no commits of its own (no re-cut, no copy)", w, card);
});
await row("way 14", async () => {
  const { w, card } = await firstReview("w14");
  fs.writeFileSync(path.join(w.first.worktreePath, "notes.txt"), "n\n");
  fs.writeFileSync(path.join(w.first.worktreePath, "feature.txt"), "edited\n");
  await refused("way 14, dirty, at the tip", w, card);
});

// ── A spawn that went pending ───────────────────────────────────────────────────────────────────────
await row("pending", async () => {
  const { w, card } = await firstReview("pe");
  const onCard = () => db.listAllSessionsIncludingArchived().filter((s) => s.taskId === card).length;
  const rowsOnCard = onCard();
  const r = await svc.spawnWorkerTracked(w.mgr, w.args({ taskId: card, reviewOfTaskId: w.A }));
  check("pending: the call answered before the refusal", r.settled === false);
  await waitUntil(() => onCard() > rowsOnCard || notices.get(w.mgr).length >= 1, { label: "the pending spawn to end" });
  check("pending: no worker was started", onCard() === rowsOnCard, `${onCard() - rowsOnCard} started`);
  const told = notices.get(w.mgr);
  check("pending: the manager is told exactly once", told.length === 1, String(told.length));
  check("pending: with the whole remedy", told[0].includes("[loom:spawn-failed]") && told[0].includes("WITHOUT taskId") && told[0].includes("without reviewOf*"), told[0]);
  check("pending: and no replay is offered or kept", !told[0].includes("retryOpId") && svc.failedSpawnOps.size === 0, `${svc.failedSpawnOps.size} ${told[0]}`);
});

// ── What cannot be looked at is never taken as absent ───────────────────────────────────────────────
await row("broken ref", async () => {
  const w = await world("br");
  const card = w.card("review");
  const ref = path.join(w.repo, ".git", "refs", "heads", "loom", taskKey(card));
  fs.writeFileSync(ref, "garbage\n");
  const e = await refusalOf(w.spawn({ taskId: card, reviewOfTaskId: w.A }));
  check("broken ref: refused as could-not-look", e?.found === "unreadable" && e.message.includes("Try again"), e?.message ?? "accepted");
  check("broken ref: no worktree was made, the ref file is as it was", !fs.existsSync(w.pathOf(card)) && fs.readFileSync(ref, "utf8") === "garbage\n");
});
await row("folder that cannot be looked at", async () => {
  const w = await world("fo");
  const card = w.card("review");
  const wt = w.pathOf(card);
  const real = fs.lstatSync;
  fs.lstatSync = (p, ...rest) => {
    if (p === wt) throw Object.assign(new Error("EPERM: injected"), { code: "EPERM" });
    return real(p, ...rest);
  };
  let e;
  try { e = await refusalOf(w.spawn({ taskId: card, reviewOfTaskId: w.A })); }
  finally { fs.lstatSync = real; }
  check("unreadable folder: refused as could-not-look", e?.found === "unreadable" && e.message.includes("EPERM"), e?.message ?? "accepted");
  check("unreadable folder: no branch was made", git(w.repo, `branch --list loom/${taskKey(card)}`) === "");
});

// ── createWorktree itself, the rule ─────────────────────────────────────────────────────────────────
async function direct(tag) {
  const w = await world(tag);
  w.id = `${tag}-direct`;
  w.wt = w.pathOf(w.id);
  w.branch = `loom/${taskKey(w.id)}`;
  w.review = (deps = {}, gitDeps) => createWorktree(w.repo, w.proj, w.id, { reviewOfBranch: w.authorBranch, ...deps }, undefined, w.tip(), gitDeps);
  return w;
}
const killedAdd = (w) => { git(w.repo, `worktree add -q "${w.wt}" -b ${w.branch}`); git(w.repo, `worktree lock --reason initializing "${w.wt}"`); };

await row("no install", async () => {
  const w = await direct("ni");
  await createWorktree(w.repo, w.proj, w.id);
  fs.writeFileSync(path.join(w.wt, "package.json"), "{}\n");
  fs.writeFileSync(path.join(w.wt, "package-lock.json"), "{}\n");
  let installs = 0;
  const provision = async () => { installs++; return { ok: true }; };
  const e = await refusalOf(w.review({ provision }));
  check("no install: a kept worktree is refused without one", e?.found === "worktree" && installs === 0, `${e?.found} installs=${installs}`);
  await createWorktree(w.repo, w.proj, w.id, { provision });
  check("no install: control — the same reuse without a review does install", installs === 1, String(installs));
});
await row("git cannot answer", async () => {
  const w = await direct("ga");
  const { simpleGit } = await import("simple-git");
  const gitFactory = (dir) => {
    const real = simpleGit(dir);
    return new Proxy(real, { get: (t, k) => k === "raw"
      ? (args, ...rest) => (args.includes("for-each-ref") ? Promise.reject(new Error("injected ref failure")) : t.raw(args, ...rest))
      : Reflect.get(t, k) });
  };
  const e = await refusalOf(w.review({}, { gitFactory }));
  check("git cannot answer: refused as could-not-look", e?.found === "unreadable" && e.message.includes("injected ref failure"), e?.message ?? "accepted");
  check("git cannot answer: nothing was cut", !fs.existsSync(w.wt));
});
await row("killed add, no branch", async () => {
  const w = await direct("k0");
  git(w.repo, `worktree add -q --detach "${w.wt}"`);
  git(w.repo, `worktree lock --reason initializing "${w.wt}"`);
  const cut = await w.review();
  check("killed add, no branch: set aside, then cut fresh from the reviewed tip", !!cut.setAsideWorktree && cut.forkedFromReviewed && git(w.wt, "rev-parse HEAD") === w.tip());
});
await row("killed add with its branch", async () => {
  const w = await direct("k1");
  killedAdd(w);
  const e = await refusalOf(w.review());
  const aside = fs.readdirSync(path.dirname(w.wt)).find((d) => d.startsWith(`${path.basename(w.wt)}.stale-`));
  check("killed add with its branch: set aside, then refused as a kept branch", e?.found === "branch" && !!aside && !fs.existsSync(w.wt), `${e?.found} ${aside}`);
  check("killed add with its branch: the text names the set-aside folder", e?.message.includes(aside ?? "<none>") && e.message.includes("nothing deleted"), e?.message);
});
await row("folder with no .git link", async () => {
  const w = await direct("or");
  fs.mkdirSync(w.wt, { recursive: true });
  fs.writeFileSync(path.join(w.wt, "left.txt"), "l\n");
  const cut = await w.review();
  check("orphan folder, no branch: cut fresh", cut.forkedFromReviewed && git(w.wt, "rev-parse HEAD") === w.tip());
  const w2 = await direct("o2");
  git(w2.repo, `branch ${w2.branch}`);
  fs.mkdirSync(w2.wt, { recursive: true });
  fs.writeFileSync(path.join(w2.wt, "left.txt"), "l\n");
  const siblings = fs.readdirSync(path.dirname(w2.wt)).join();
  const e = await refusalOf(w2.review());
  check("orphan folder with a branch: refused, and the folder is not moved", e?.found === "branch" && fs.existsSync(path.join(w2.wt, "left.txt")) && fs.readdirSync(path.dirname(w2.wt)).join() === siblings, e?.message ?? "accepted");
});
await row("branch appears after the look", async () => {
  const w = await direct("ra");
  const e = await refusalOf(w.review({}, { onPhase: (p) => { if (p === "prune") git(w.repo, `branch ${w.branch}`); } }));
  check("a branch made after the look is still not re-attached", e?.found === "branch" && !fs.existsSync(w.wt), e?.message ?? "accepted");
});
await row("the two branch reads disagree", async () => {
  const w = await direct("di");
  const { simpleGit } = await import("simple-git");
  let listed = 0;
  const gitFactory = (dir) => {
    const real = simpleGit(dir);
    return new Proxy(real, { get: (t, k) => k === "raw"
      ? (args, ...rest) => (args.includes("branch") && args.includes("--list") ? (listed++, Promise.resolve(`  ${w.branch}\n`)) : t.raw(args, ...rest))
      : Reflect.get(t, k) });
  };
  const e = await refusalOf(w.review({}, { gitFactory }));
  check("disagreement: the injected list was asked", listed === 1, String(listed));
  check("disagreement: refused as could-not-look, never re-attached", e?.found === "unreadable" && e.message.includes("and then did not find it"), e?.message ?? "accepted");
  check("disagreement: nothing was cut", !fs.existsSync(w.wt) && git(w.repo, `branch --list ${w.branch}`) === "");
});

// ── A folder a failed removal had left is moved before createWorktree: the refusal names it ──────────
await row("wedged folder", async () => {
  const { w, card } = await firstReview("wg");
  const wt = w.first.worktreePath;
  fs.writeFileSync(path.join(wt, "notes.txt"), "n\n");
  db.recordWorktreeWedgeAttempt(wt, w.repo, "simulated failed removal");
  const e = await refusalOf(w.spawn({ taskId: card, reviewOfTaskId: w.A }));
  const aside = fs.readdirSync(path.dirname(wt)).find((d) => d.startsWith(`${path.basename(wt)}.stale-`));
  check("wedged: refused as a kept branch, the folder set aside whole", e?.found === "branch" && !!aside && fs.existsSync(path.join(path.dirname(wt), aside, "notes.txt")), `${e?.found} ${aside}`);
  check("wedged: the text names where it went and does not claim nothing changed",
    e?.message.includes("a failed removal had left") && e.message.includes(aside ?? "<none>") && !e.message.includes("Nothing there was changed"), e?.message);
});

// ── A ref FILE that cannot be there: reftable makes refs/heads a file ────────────────────────────────
/** Both forms of a review are accepted on `w`, a card that has nothing kept. */
async function bothAccepted(label, w) {
  for (const tasked of [true, false]) {
    const e = await refusalOf(w.spawn({ ...(tasked ? { taskId: w.card("review") } : {}), reviewOfTaskId: w.A }));
    check(`${label}: a ${tasked ? "tasked" : "taskless"} review is accepted`, e === undefined, e?.message);
  }
}
/** `lstat` answers `code` for every path `match` names, as another platform would. */
async function lstatAnswering(code, match, fn) {
  const real = fs.lstatSync;
  let hit = 0;
  fs.lstatSync = (p, ...rest) => {
    if (match(String(p))) { hit++; throw Object.assign(new Error(`${code}: injected`), { code }); }
    return real(p, ...rest);
  };
  try { await fn(); } finally { fs.lstatSync = real; }
  return hit;
}
const inRefsHeads = (p) => p.includes(`${path.sep}refs${path.sep}heads${path.sep}`);

await row("ENOTDIR at the ref file", async () => {
  const w = await world("nd");
  const hit = await lstatAnswering("ENOTDIR", inRefsHeads, () => bothAccepted("ENOTDIR at the ref file", w));
  check("ENOTDIR at the ref file: the injection was reached", hit === 2, String(hit));
});
await row("ENOTDIR at the worktree folder", async () => {
  const w = await world("nw");
  const card = w.card("review");
  let e;
  await lstatAnswering("ENOTDIR", (p) => p === w.pathOf(card), async () => { e = await refusalOf(w.spawn({ taskId: card, reviewOfTaskId: w.A })); });
  check("ENOTDIR at the worktree folder: still could-not-look", e?.found === "unreadable", e?.message ?? "accepted");
});
await row("a real reftable repository", async () => {
  const w = await world("rt", "--ref-format=reftable");
  check("reftable: refs/heads is a file here", fs.statSync(path.join(w.repo, ".git", "refs", "heads")).isFile());
  await bothAccepted("reftable", w);
});
await row("an empty folder where the ref file would be", async () => {
  const w = await world("ed");
  const card = w.card("review");
  fs.mkdirSync(path.join(w.repo, ".git", "refs", "heads", "loom", taskKey(card)), { recursive: true });
  const e = await refusalOf(w.spawn({ taskId: card, reviewOfTaskId: w.A }));
  check("empty ref folder: git decides, and the review is accepted", e === undefined, e?.message);
});

// ── A tasked review that fails after its cut: no replay, and the way out ─────────────────────────────
const spentNotice = (label, text) => {
  check(`${label}: says to call again WITHOUT taskId`, !!text?.includes("call worker_spawn again with a worker agent and reviewOf*, WITHOUT taskId"), text);
  check(`${label}: offers no replay and no re-use`, !!text && !text.includes("retryOpId") && !text.includes("reuses it"), text);
};
await row("late pause", async () => {
  const w = await world("lp");
  const card = w.card("review");
  onPhase = (p) => { if (p === "done") control.pause(w.mgr); };
  const e = await refusalOf(w.spawn({ taskId: card, reviewOfTaskId: w.A }));
  check("late pause: the worktree is said to be kept, once", e?.message.split(" is kept").length === 2, e?.message);
  spentNotice("late pause", e?.message);
  control.resume(w.mgr);
  const plain = w.card("plain");
  const other = await refusalOf(w.spawn({ taskId: plain }));
  check("late pause: control, a spawn that is no review still says the card re-uses it", !!other?.message.includes("reuses it"), other?.message);
});
for (const [label, arm] of [["engine fails, pending", () => { engineFails = true; }], ["late pause, pending", (w) => { onPhase = (p) => { if (p === "done") control.pause(w.mgr); }; }]]) {
  await row(label, async () => {
    const w = await world(label.startsWith("engine") ? "ep" : "pp");
    const card = w.card("review");
    arm(w);
    await svc.spawnWorkerTracked(w.mgr, w.args({ taskId: card, reviewOfTaskId: w.A }));
    await waitUntil(() => notices.get(w.mgr).length >= 1, { label });
    control.resume(w.mgr);
    spentNotice(label, notices.get(w.mgr)[0]);
    check(`${label}: nothing is stored for a replay, one notice`, svc.failedSpawnOps.size === 0 && notices.get(w.mgr).length === 1, `${svc.failedSpawnOps.size}/${notices.get(w.mgr).length}`);
  });
}
await row("a taskless review that fails at the engine", async () => {
  const w = await world("tl");
  engineFails = true;
  await svc.spawnWorkerTracked(w.mgr, w.args({ reviewOfTaskId: w.A }));
  await waitUntil(() => notices.get(w.mgr).length >= 1, { label: "the taskless notice" });
  check("taskless: its replay is kept, it cuts fresh", !!retryIdIn(notices.get(w.mgr)[0]) && !notices.get(w.mgr)[0].includes("WITHOUT taskId"), notices.get(w.mgr)[0]);
  svc.failedSpawnOps.clear();
});
await row("a tasked review that fails before the cut", async () => {
  const w = await world("bc");
  const card = w.card("review");
  await failingBeforeTheCut(w, card, () => svc.spawnWorkerTracked(w.mgr, w.args({ taskId: card, reviewOfTaskId: w.A })));
  const said = notices.get(w.mgr)[0];
  check("before the cut: keeps its replay, says no way out", !!retryIdIn(said) && !said.includes("WITHOUT taskId"), said);
  svc.failedSpawnOps.clear();
});
for (const [label, opts, arm] of [
  ["drain, engine fails", { kickoffPrompt: "FAIL-ME" }, () => {}],
  ["drain, late pause", {}, (w) => { onPhase = (p) => { if (p === "done") control.pause(w.mgr); }; }],
]) {
  await row(label, async () => {
    const w = await world(label.includes("engine") ? "de" : "dp");
    const card = w.card("review");
    const drain = await queued(w, { taskId: card, reviewOfTaskId: w.A, ...opts });
    arm(w);
    await drain();
    onPhase = undefined;
    const told = notices.get(w.mgr).filter((t) => t.includes("cap-queue-autofire-failed"));
    check(`${label}: not put back in the queue`, !JSON.stringify(svc.capQueue.listByManager(w.mgr)).includes(card));
    check(`${label}: told once, never to be retried`, told.length === 1 && told[0].includes("will NOT be retried"), `${told.length} ${told[0]}`);
    spentNotice(label, told[0]);
    control.resume(w.mgr);
  });
}

// ── "Could not look" is not final: its replay is kept and works ──────────────────────────────────────
const breakRef = (w, card) => {
  const ref = path.join(w.repo, ".git", "refs", "heads", "loom", taskKey(card));
  fs.mkdirSync(path.dirname(ref), { recursive: true });
  fs.writeFileSync(ref, "garbage\n");
  return ref;
};
await row("could not look, pending", async () => {
  const w = await world("cp");
  const card = w.card("review");
  const ref = breakRef(w, card);
  await svc.spawnWorkerTracked(w.mgr, w.args({ taskId: card, reviewOfTaskId: w.A }));
  await waitUntil(() => notices.get(w.mgr).length >= 1, { label: "the could-not-look notice" });
  const retry = svc.resolveSpawnRetry(w.mgr, retryIdIn(notices.get(w.mgr)[0]) ?? "");
  check("could not look, pending: a replay is offered", retry.ok, notices.get(w.mgr)[0]);
  fs.rmSync(ref);
  const e = retry.ok ? await refusalOf(svc.spawnWorker(w.mgr, retry.opts)) : new Error("no replay");
  check("could not look, pending: and works once repaired", e === undefined, e?.message);
});
await row("could not look, drain", async () => {
  const w = await world("cd");
  const card = w.card("review");
  const drain = await queued(w, { taskId: card, reviewOfTaskId: w.A });
  breakRef(w, card);
  await drain();
  const told = notices.get(w.mgr).filter((t) => t.includes("cap-queue-autofire-failed"));
  check("could not look, drain: may be tried again", told.length === 1 && told[0].includes("re-call worker_spawn yourself") && !told[0].includes("will NOT be retried"), told[0]);
});

// ── "Spawn on the card" is said only where that reaches the kept worktree ────────────────────────────
await row("a review of another repository's branch", async () => {
  const w = await world("2r");
  const second = mkdtempManaged("loom-rkw-second-");
  initRepo(second);
  db.updateProject(w.proj, { repos: [{ key: "second", path: second }] });
  const far = w.card("far", "second");
  const farAuthor = await w.spawn({ taskId: far });
  commit(farAuthor.worktreePath, "far.txt", "f\n");
  w.stop(farAuthor);
  const card = w.card("review");
  w.stop(await w.spawn({ taskId: card, reviewOfTaskId: far }));
  const e = await refusalOf(w.spawn({ taskId: card, reviewOfTaskId: far }));
  check("other repository: refused, with the taskless way", e?.found === "worktree" && e.message.includes("WITHOUT taskId"), e?.message ?? "accepted");
  check("other repository: no advice to spawn on the card", !!e && !e.message.includes("without reviewOf*"), e?.message);
});

// ── The second look names what was set aside before it ───────────────────────────────────────────────
for (const [label, leave] of [
  ["killed add, then the branch appears", (w) => { git(w.repo, `worktree add -q --detach "${w.wt}"`); git(w.repo, `worktree lock --reason initializing "${w.wt}"`); }],
  ["orphan folder, then the branch appears", (w) => { fs.mkdirSync(w.wt, { recursive: true }); fs.writeFileSync(path.join(w.wt, "left.txt"), "l\n"); }],
]) {
  await row(label, async () => {
    const w = await direct(label.startsWith("killed") ? "sk" : "so");
    leave(w);
    const e = await refusalOf(w.review({}, { onPhase: (p) => { if (p === "prune") git(w.repo, `branch ${w.branch}`); } }));
    const aside = fs.readdirSync(path.dirname(w.wt)).find((d) => d.startsWith(`${path.basename(w.wt)}.stale-`));
    check(`${label}: the second look names the set-aside folder`, e?.found === "branch" && !!aside && e.message.includes(aside) && !e.message.includes("Nothing there was changed"), e?.message ?? "accepted");
  });
}

// ── A kill-all or a card cause invites no new spawn ─────────────────────────────────────────────────
for (const [cause, hit] of [["kill-all", () => control.recordKillAll()], ["hold", (card) => db.updateTask(card, { held: true })]]) {
  await row(`tasked review, ${cause}`, async () => {
    const w = await world(cause === "hold" ? "hd" : "ka");
    const card = w.card("review");
    onPhase = (p) => { if (p === "done") hit(card); };
    const e = await refusalOf(w.spawn({ taskId: card, reviewOfTaskId: w.A }));
    check(`${cause}: refused after the cut`, !!e?.message.includes("after the worktree was prepared"), e?.message ?? "accepted");
    check(`${cause}: no invitation`, !!e && !e.message.includes("WITHOUT taskId") && !e.message.includes("call worker_spawn"), e?.message);
    const later = w.card("review");
    onPhase = (p) => { if (p === "done") hit(later); };
    await svc.spawnWorkerTracked(w.mgr, w.args({ taskId: later, reviewOfTaskId: w.A }));
    await waitUntil(() => notices.get(w.mgr).length >= 1, { label: cause });
    const said = notices.get(w.mgr)[0];
    check(`${cause}, pending: no invitation, no replay`, !said.includes("WITHOUT taskId") && !said.includes("retryOpId"), said);
  });
}

// ── A usage limit on a queued tasked review: told, not re-queued, and the drain stops for the pair ──
await row("drain, usage limit, halted pair", async () => {
  const { recordClaudeRateLimit, clearClaudeRateLimit } = await import("../dist/orchestration/usage-awareness.js");
  const w = await world("ul");
  const other = "m-ul-2";
  notices.set(other, []);
  db.insertSession({ id: other, projectId: w.proj, agentId: w.agent, engineSessionId: null, title: null, cwd: w.repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  const scope = svc.capacityScopeIds;
  svc.capacityScopeIds = () => [w.mgr, other]; // the two halves of a halted recycle
  try {
    const card = w.card("review");
    const drain = await queued(w, { taskId: card, reviewOfTaskId: w.A });
    const plain = w.card("plain");
    const second = await refusalOf(svc.spawnWorker(other, w.args({ taskId: plain })));
    check("usage limit: the other half has an entry queued", second?.constructor.name === "CapQueueRejectedError", second?.message);
    onPhase = (p) => { if (p === "done") recordClaudeRateLimit(Math.floor(Date.now() / 1000) + 3600); };
    await drain();
    onPhase = undefined;
    const told = notices.get(w.mgr).filter((t) => t.includes("cap-queue-autofire-failed"));
    check("usage limit: told once, never to be retried", told.length === 1 && told[0].includes("will NOT be retried"), `${told.length} ${told[0]}`);
    spentNotice("usage limit", told[0]);
    check("usage limit: not put back", !JSON.stringify(svc.capQueue.listByManager(w.mgr)).includes(card));
    check("usage limit: the other half is not parked", !db.getSession(other).rateLimitedUntil, db.getSession(other).rateLimitedUntil);
    check("usage limit: its entry is still queued", JSON.stringify(svc.capQueue.listByManager(other)).includes(plain));
  } finally {
    svc.capacityScopeIds = scope;
    clearClaudeRateLimit();
    db.clearRateLimit(w.mgr);
    db.clearRateLimit(other);
  }
});

// ── A cut that fails: decided by what is left ────────────────────────────────────────────────────────
await row("a cut that leaves its branch", async () => {
  const w = await world("lb");
  fs.writeFileSync(path.join(w.authorWt, ".gitattributes"), "*.boom filter=boom\n");
  commit(w.authorWt, "a.boom", "x\n");
  git(w.repo, "config filter.boom.clean cat");
  git(w.repo, "config filter.boom.smudge false");
  git(w.repo, "config filter.boom.required true");
  const card = w.card("review");
  await svc.spawnWorkerTracked(w.mgr, w.args({ taskId: card, reviewOfTaskId: w.A }));
  await waitUntil(() => notices.get(w.mgr).length >= 1, { label: "the failed cut" });
  check("cut left a branch: it is there", git(w.repo, `branch --list loom/${taskKey(card)}`) !== "", notices.get(w.mgr)[0]);
  spentNotice("cut left a branch", notices.get(w.mgr)[0]);
  check("cut left a branch: nothing is stored for a replay", svc.failedSpawnOps.size === 0, String(svc.failedSpawnOps.size));
});
await row("a cut that fails and cannot be looked after", async () => {
  const w = await world("cl");
  const card = w.card("review");
  const wt = w.pathOf(card);
  const real = { mkdir: fs.mkdirSync, lstat: fs.lstatSync };
  let failed = false;
  fs.mkdirSync = (p, ...rest) => {
    if (p === path.dirname(wt)) { failed = true; throw new Error("injected: before the cut"); }
    return real.mkdir(p, ...rest);
  };
  fs.lstatSync = (p, ...rest) => {
    if (failed && p === wt) throw Object.assign(new Error("EPERM: injected"), { code: "EPERM" });
    return real.lstat(p, ...rest);
  };
  let e;
  try { e = await refusalOf(w.spawn({ taskId: card, reviewOfTaskId: w.A })); }
  finally { fs.mkdirSync = real.mkdir; fs.lstatSync = real.lstat; }
  spentNotice("could not look after the throw", e?.message);
});

// ── A card whose repository is unknown is not taken for the reviewed one ─────────────────────────────
await row("unknown card repository", async () => {
  const { w, card } = await firstReview("uk");
  db.updateTask(card, { repoKey: "gone" });
  const e = await refusalOf(w.spawn({ taskId: card, reviewOfTaskId: w.A }));
  check("unknown card repo: refused, with no advice to spawn on the card", e?.found === "worktree" && !e.message.includes("without reviewOf*"), e?.message ?? "accepted");
});

await row("a fork point without a review", async () => {
  const w = await direct("mb");
  git(w.repo, `branch ${w.branch}`);
  const cut = await createWorktree(w.repo, w.proj, w.id, {}, undefined, w.tip());
  check("forkFrom without reviewOfBranch re-attaches as before (merge_batch)", cut.forkedFromReviewed === false && fs.existsSync(w.wt));
});

console.log(failures === 0 ? "\n✅ ALL PASS — a review runs only on a worktree cut from the reviewed tip." : `\n❌ ${failures} failure(s)`);
await finishAndExit(failures === 0 ? 0 : 1);
