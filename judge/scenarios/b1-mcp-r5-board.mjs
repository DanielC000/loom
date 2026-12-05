// B1 MCP round 5: the board's card guards (TS test task-repo-key-retarget-guard).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
const errOf = (d) => (typeof d?.error === "string" ? d.error : "");

export default [
  S("mcp-card-repo-key-retarget-is-refused-while-a-stopped-worker-keeps-its-worktree-or-branch-and-allowed-once-both-are-gone", "on a two-repo project tasks_update and the human route refuse to retarget a card's repoKey while any session bound to it (even a stopped one) still holds its worktree on disk or its branch in the old repo, the refusal leaves the key unchanged, the retarget succeeds only once both are gone, and an unrelated card with no session retargets freely", ["tasks_update", "worker_stop"], async (c) => {
    const repoA = c.makeRepo();
    const p = await c.project(c.uniq("rtg"), { repos: [{ key: "svc-a", path: repoA }, { key: "svc-b", path: c.makeRepo() }] });
    const mgr = await c.manager(p);
    const T = c.mcp(mgr.sess, "loom-tasks");
    await T.init();
    const tcall = async (tool, args) => (await T.call(tool, args)).data;
    const keyOf = async (id) => (await c.api.get(`/api/tasks/${id}`)).json.repoKey;
    const agent = await c.agent(p.id, c.uniq("dev"));
    const retire = async (task) => {
      const spawn = await mgr.orch.call("worker_spawn", { agentId: agent.id, taskId: task.id, kickoffPrompt: "GO" });
      if (!spawn.data?.workerSessionId) throw new Error(`worker_spawn failed: ${JSON.stringify(spawn.data)}`);
      const { workerSessionId: id, worktreePath, branch } = spawn.data;
      await waitFor(() => c.bootOf(id), { what: `worker ${id} engine boot`, timeoutMs: 40000 });
      const stop = await mgr.orch.call("worker_stop", { workerSessionId: id });
      if (stop.isError) throw new Error(`worker_stop failed: ${JSON.stringify(stop.data)}`);
      await waitFor(async () => (await c.sessionRow(id))?.processState !== "live", { what: `worker ${id} stopped`, timeoutMs: 40000 });
      return { id, worktreePath, branch };
    };
    const clean = (w) => { fs.rmSync(w.worktreePath, { recursive: true, force: true }); git(repoA, "worktree", "prune"); git(repoA, "branch", "-D", w.branch); };

    const guard = await tcall("tasks_create", { title: "Guard card", repoKey: "svc-a" });
    c.check("(setup) the card is created on svc-a", !errOf(guard) && guard.repoKey === "svc-a", JSON.stringify(guard).slice(0, 200));
    const w = await retire(guard);
    c.check("(setup) the stopped worker's worktree is still on disk and its branch exists in svc-a", fs.existsSync(w.worktreePath) && git(repoA, "branch", "--list", w.branch) !== "", w.worktreePath);
    const archivedRes = await c.api.get(`/api/archived-sessions/${w.id}`);
    const stoppedRow = (await c.sessionRow(w.id)) ?? archivedRes.json?.session ?? archivedRes.json;
    c.check("(setup) the session row is exited and still stamped with its worktreePath and branch", stoppedRow?.processState === "exited" && stoppedRow.worktreePath === w.worktreePath && stoppedRow.branch === w.branch, JSON.stringify(stoppedRow)?.slice(0, 300));
    const blocked1 = await tcall("tasks_update", { id: guard.id, repoKey: "svc-b" });
    c.check("(1) the retarget is refused while the stopped session's worktree is still on disk", errOf(blocked1) !== "", JSON.stringify(blocked1));
    c.check("(1) the error names the cause", /worktree on disk|undeleted branch/i.test(errOf(blocked1)), errOf(blocked1));
    c.eq("(1) the repoKey is unchanged", await keyOf(guard.id), "svc-a");

    fs.rmSync(w.worktreePath, { recursive: true, force: true });
    c.check("(setup) the worktree directory is gone from disk", !fs.existsSync(w.worktreePath), w.worktreePath);
    const blocked2 = await tcall("tasks_update", { id: guard.id, repoKey: "svc-b" });
    c.check("(2) the retarget is STILL refused once the worktree is gone but its branch survives", errOf(blocked2) !== "" && /worktree on disk|undeleted branch/i.test(errOf(blocked2)), JSON.stringify(blocked2));
    c.eq("(2) the repoKey is still unchanged", await keyOf(guard.id), "svc-a");

    git(repoA, "worktree", "prune");
    git(repoA, "branch", "-D", w.branch);
    const allowed = await tcall("tasks_update", { id: guard.id, repoKey: "svc-b" });
    c.check("(3) the retarget succeeds once both the worktree and the branch are gone", !errOf(allowed) && allowed.repoKey === "svc-b", JSON.stringify(allowed));
    c.eq("(3) the stored card carries the new key", await keyOf(guard.id), "svc-b");

    const control = await tcall("tasks_create", { title: "Control card", repoKey: "svc-a" });
    const moved = await tcall("tasks_update", { id: control.id, repoKey: "svc-b" });
    c.check("(4) an unrelated card with no session retargets normally", !errOf(moved) && moved.repoKey === "svc-b", JSON.stringify(moved));
    c.eq("(4) the earlier card is unaffected by that unrelated retarget", await keyOf(guard.id), "svc-b");

    const rest = await tcall("tasks_create", { title: "REST guarded card", repoKey: "svc-a" });
    const wr = await retire(rest);
    const badRest = await c.api.post(`/api/tasks/${rest.id}`, { repoKey: "svc-b" });
    c.status("(5) the human route refuses the same retarget while the stopped session's worktree is on disk", badRest, 400);
    c.eq("(5) the repoKey is unchanged", await keyOf(rest.id), "svc-a");
    clean(wr);
    c.status("(5) and allows it once the worktree and the branch are both gone", await c.api.post(`/api/tasks/${rest.id}`, { repoKey: "svc-b" }), 200);
    c.eq("(5) the stored card carries the new key", await keyOf(rest.id), "svc-b");
  }),

  S("mcp-a-no-op-done-report-auto-retires-only-when-declared-and-never-for-a-worker-with-commits", "a worker that reports done with noChanges true and no commits is auto-retired with no forgot-to-commit warning, its slot freed and a stop event naming the declared no-op, while a 0-commit done without the flag (or with noChanges false) still warns and stays live, and a worker with a commit ignores the flag, stays live and gets no warning", ["worker_report", "events_search"], async (c) => {
    const p = await c.project(c.uniq("noop"), { config: { orchestration: { maxConcurrentWorkers: 6 } } });
    const mgr = await c.manager(p);
    const call = async (tool, args = {}) => (await mgr.orch.call(tool, args)).data;
    const ws = {};
    for (const k of ["declared", "plain", "falsy", "committed"]) { ws[k] = await c.worker(mgr, { title: `feat(judge): noop ${k}` }); await c.idle(ws[k].id); }
    c.commitIn(ws.committed.worktreePath, "work.txt", "work\n", "feat(judge): real work");
    const report = async (w, args, label) => {
      c.status(`(setup) the ${label} worker reports done`, await c.api.post(`/api/sessions/${w.id}/input`, { text: `FAKE:MCP loom-orchestration worker_report ${JSON.stringify({ status: "done", summary: `done ${label}`, ...args })}` }), 200);
      return waitFor(() => {
        const e = c.eventsOf(w.id).filter((x) => x.ev === "mcp-result" && x.tool === "worker_report").pop();
        return e ? JSON.parse(e.out.result.content[0].text) : null;
      }, { what: `the ${label} report's result`, timeoutMs: 40000 });
    };
    const stops = async (w) => ((await call("events_search", { kind: ["stop_worker"], sessionId: w.id, limit: 20 })).events ?? []);

    const rD = await report(ws.declared, { noChanges: true }, "declared");
    c.check("(1) a declared no-op done is reported, not refused", rD.reported === true && !rD.refused, JSON.stringify(rD));
    c.eq("(1) with the forgot-to-commit warning suppressed", rD.warning, undefined);
    c.eq("(1) and flagged autoRetired", rD.autoRetired, true);
    await waitFor(async () => (await c.sessionRow(ws.declared.id))?.processState !== "live", { what: "the declared worker retired", timeoutMs: 40000 });
    const stopEv = (await stops(ws.declared)).find((e) => e.detail?.reason === "no-commit-auto-retire");
    c.check("(1) a stop event names the declared no-op trigger", stopEv?.detail?.trigger === "declared-no-op", JSON.stringify(await stops(ws.declared)));
    const live = (await call("worker_list")).filter((r) => r.processState === "live");
    c.eq("(1) the retired worker no longer counts against the cap: three live workers remain", live.length, 3);

    const rP = await report(ws.plain, {}, "plain");
    c.check("(2) an undeclared 0-commit done is reported, not refused", rP.reported === true && !rP.refused, JSON.stringify(rP));
    c.check("(2) the forgot-to-commit warning is still emitted", typeof rP.warning === "string" && rP.warning.includes("0 commits ahead"), JSON.stringify(rP));
    c.eq("(2) it is not auto-retired", rP.autoRetired, undefined);
    c.eq("(2) the worker stays live", (await c.sessionRow(ws.plain.id))?.processState, "live");
    c.eq("(2) with no stop event", (await stops(ws.plain)).length, 0);

    const rF = await report(ws.falsy, { noChanges: false }, "falsy");
    c.check("(3) noChanges false behaves like omitted: warns and is not auto-retired", typeof rF.warning === "string" && rF.autoRetired === undefined, JSON.stringify(rF));

    const rC = await report(ws.committed, { noChanges: true }, "committed");
    c.eq("(4) a worker with a commit gets no warning even when it sets noChanges", rC.warning, undefined);
    c.eq("(4) and is not auto-retired", rC.autoRetired, undefined);
    c.eq("(4) its session stays live for the normal merge path", (await c.sessionRow(ws.committed.id))?.processState, "live");
  }),

  S("mcp-worker-spawn-flags-a-card-whose-title-already-shipped-on-the-mainline-and-spawns-anyway", "worker_spawn on a card whose normalised title already matches a mainline commit subject answers a shippedMatch naming that commit's sha, its coerced subject and the real mainline branch yet still spawns a live worker with a worktree, while a card whose title never shipped answers no shippedMatch key, and so does a taskless spawn", ["worker_spawn"], async (c) => {
    const p = await c.project(c.uniq("shipped"), { config: { orchestration: { maxConcurrentWorkers: 6 } } });
    const mgr = await c.manager(p);
    const title = "Tidy up the frobnicator";
    fs.writeFileSync(path.join(p.repoPath, "frobnicator.txt"), "tidied\n");
    git(p.repoPath, "add", "frobnicator.txt");
    git(p.repoPath, "commit", "-q", "-m", `chore: ${title}`);
    const sha = git(p.repoPath, "rev-parse", "HEAD");
    const mainBranch = git(p.repoPath, "rev-parse", "--abbrev-ref", "HEAD");
    const agent = await c.agent(p.id, c.uniq("dev"));
    const task = async (t) => (await c.api.post(`/api/projects/${p.id}/tasks`, { title: t, body: "b" })).json;
    const spawn = async (args) => (await mgr.orch.call("worker_spawn", { agentId: agent.id, kickoffPrompt: "GO", ...args })).data;

    const shipped = await spawn({ taskId: (await task(title)).id });
    c.check("(1) the spawn result carries shippedMatch", !!shipped.shippedMatch, JSON.stringify(shipped).slice(0, 400));
    c.eq("(1) it names the exact matching commit", shipped.shippedMatch?.sha, sha);
    c.eq("(1) and the coerced chore subject, not the bare card title", shipped.shippedMatch?.subject, `chore: ${title}`);
    c.eq("(1) and the project's real mainline branch", shipped.shippedMatch?.mainBranch, mainBranch);
    c.check("(2) the worker still spawned live with its worktree despite the advisory", typeof shipped.workerSessionId === "string" && (await c.sessionRow(shipped.workerSessionId))?.processState === "live" && fs.existsSync(shipped.worktreePath), JSON.stringify(shipped).slice(0, 300));
    const fresh = await spawn({ taskId: (await task("Something that never shipped and never will")).id });
    c.check("(3) a card whose title never shipped spawns with no shippedMatch key", typeof fresh.workerSessionId === "string" && !("shippedMatch" in fresh), JSON.stringify(fresh).slice(0, 300));
    const taskless = await spawn({ kickoffPrompt: "an ad-hoc spike, no card" });
    c.check("(4) a taskless spawn has no shippedMatch key whatever the mainline holds", typeof taskless.workerSessionId === "string" && !("shippedMatch" in taskless), JSON.stringify(taskless).slice(0, 300));
    for (const w of [shipped, fresh, taskless]) if (w.workerSessionId) await mgr.orch.call("worker_stop", { workerSessionId: w.workerSessionId });
  }),

  S("mcp-worker-merge-review-scopes-the-diff-to-a-file-or-glob-and-spills-an-oversized-patch-to-a-readable-file", "worker_merge's review answers a bounded diffstat with no patch by default and the inline patch under fullDiff, a files or pathGlob filter scopes the stat and the patch to the matching file only (a filter matching nothing answers 0 files and an empty patch), and an oversized patch is left out of the answer and written to a UTF-8 file with real line breaks under the manager's own scratch directory at the same path on a repeat pull", ["worker_merge"], async (c) => {
    const mgr = await c.manager();
    const review = async (id, args = {}) => (await mgr.orch.call("worker_merge", { workerSessionId: id, ...args })).data;
    const small = await c.worker(mgr, { title: "feat(judge): small review" });
    const big = await c.worker(mgr, { title: "feat(judge): big review" });
    c.commitIn(small.worktreePath, "small.txt", "small change\n", "feat(judge): small change");
    const bigBody = Array.from({ length: 3000 }, (_, n) => `line ${n} ⇒ padding ─── λ to make the patch large`).join("\n") + "\n";
    fs.mkdirSync(path.join(big.worktreePath, "packages", "daemon", "src", "mcp"), { recursive: true });
    fs.writeFileSync(path.join(big.worktreePath, "packages", "daemon", "src", "mcp", "orchestration.ts"), bigBody);
    fs.mkdirSync(path.join(big.worktreePath, "packages", "web", "src"), { recursive: true });
    fs.writeFileSync(path.join(big.worktreePath, "packages", "web", "src", "App.tsx"), "web change\n");
    fs.writeFileSync(path.join(big.worktreePath, "small.txt"), "small change\n");
    git(big.worktreePath, "add", "-A");
    git(big.worktreePath, "commit", "-q", "-m", "feat(judge): big plus small plus web change");

    const stat = await review(small.id);
    c.check("(1) no filter and no fullDiff: a one-file diffstat with no patch and a note", stat.filesChanged === 1 && stat.patch === undefined && typeof stat.note === "string", JSON.stringify(stat).slice(0, 400));
    c.check("(1) and no filter or spill fields leak in", stat.patchFile === undefined && stat.patchChars === undefined, JSON.stringify(stat).slice(0, 400));
    const full = await review(small.id, { fullDiff: true });
    c.check("(2) fullDiff on a small change inlines the patch", typeof full.patch === "string" && full.patch.includes("small change"), JSON.stringify(full).slice(0, 400));
    c.check("(2) with no spill fields and no note", full.patchFile === undefined && full.patchChars === undefined && full.note === undefined, JSON.stringify(full).slice(0, 400));

    const byFiles = await review(big.id, { fullDiff: true, files: ["App.tsx"] });
    c.check("(3) a files filter matches exactly one file, the right one", byFiles.filesChanged === 1 && byFiles.files?.length === 1 && byFiles.files[0].file.endsWith("App.tsx"), JSON.stringify(byFiles).slice(0, 400));
    c.check("(3) and scopes the patch to that file only", typeof byFiles.patch === "string" && byFiles.patch.includes("web change") && !byFiles.patch.includes("small change") && !byFiles.patch.includes("orchestration.ts"), JSON.stringify(byFiles).slice(0, 400));
    const byGlob = await review(big.id, { fullDiff: true, pathGlob: "packages/web/**" });
    c.check("(4) a pathGlob filter matches exactly the web file", byGlob.filesChanged === 1 && byGlob.files?.length === 1 && byGlob.files[0].file.replace(/\\/g, "/").includes("packages/web/"), JSON.stringify(byGlob).slice(0, 400));
    c.check("(4) and scopes the patch to it", typeof byGlob.patch === "string" && byGlob.patch.includes("web change") && !byGlob.patch.includes("small change") && !byGlob.patch.includes("orchestration.ts"), JSON.stringify(byGlob).slice(0, 400));
    const none = await review(big.id, { fullDiff: true, files: ["nonexistent-file.xyz"] });
    c.check("(5) a filter matching nothing answers 0 files and an empty patch, not an error", none.filesChanged === 0 && none.files?.length === 0 && none.patch === "", JSON.stringify(none).slice(0, 400));

    const bigFull = await review(big.id, { fullDiff: true });
    c.check("(6) the unfiltered big diff reports all three files", bigFull.filesChanged === 3 && bigFull.files?.length === 3, JSON.stringify(bigFull).slice(0, 400));
    c.eq("(6) with the patch left out of the answer", bigFull.patch, undefined);
    c.check("(6) and a spill file, its character count above 40000 and a note", typeof bigFull.patchFile === "string" && typeof bigFull.patchChars === "number" && bigFull.patchChars > 40000 && typeof bigFull.note === "string", JSON.stringify(bigFull).slice(0, 400));
    c.check("(6) the spill file sits under the manager's own scratch directory", typeof bigFull.patchFile === "string" && bigFull.patchFile.includes(mgr.sess.id), String(bigFull.patchFile));
    const spilled = fs.readFileSync(bigFull.patchFile, "utf8");
    c.eq("(7) the spill file holds exactly the reported number of characters", spilled.length, bigFull.patchChars);
    c.check("(7) with real line breaks, many discrete lines", spilled.split("\n").length > 100, String(spilled.split("\n").length));
    c.check("(7) containing the big file's content to its last line", spilled.includes("orchestration.ts") && spilled.includes("line 2999"), "");
    c.check("(7) and the non-ASCII and box-drawing text survives the round trip", spilled.includes("⇒") && spilled.includes("─") && spilled.includes("λ"), "");
    const again = await review(big.id, { fullDiff: true });
    c.eq("(8) a repeat pull writes to the same path, nothing accumulates", again.patchFile, bigFull.patchFile);
  }),
];
