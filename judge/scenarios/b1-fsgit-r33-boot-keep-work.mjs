// fs-git B1 round 33: boot reconcile never deletes a worktree that still holds work (TS test boot-reconcile-keep-work, cases a, b, c, d and the idempotent second run).
// The TS test calls reconcileOrchestrationOnBoot in process and reads its counts. Here the daemon is restarted and the facts are read over REST: the retained-worktree list (GET /api/worktrees/retained) is the observable of Pass B's keep decision, merge_done is Pass A's finalize.
// Anchors (never a sleep): the boot's keep decision for the two kept workers is the retained list naming both of them, and the finalize of the landed workers is their merge_done events; the reads wait for those, and the retained ids are READ and pinned exactly after each boot (a wait that times out is not swallowed silently: the pinned read then fails).
// Two landed workers carry injected-skill noise (TS L170 and L215): one an UNTRACKED skill file, one a TRACKED skill file (committed on main before any worker is cut) modified in the worktree.
// PLANTED: the landing commits (made by hand with the worker-branch trailer), the uncommitted file, the untracked skill file and the modification of the tracked skill file.
import fs from "node:fs";
import path from "node:path";
import { own } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { doneWorker, forWorker, git, landByHand, setCfg, fixture } from "../lib/fsgit.mjs";

const columnOf = async (c, w) => (await c.api.get(`/api/tasks/${w.task.id}`)).json?.columnKey;
const retainedIds = async (c) => ((await c.api.get("/api/worktrees/retained")).json?.entries ?? []).map((e) => e.sessionId).sort();
const TRACKED_SKILL = path.join(".claude", "skills", "judge-tracked", "SKILL.md");

export default [
  own("boot-reconcile-keeps-uncommitted-and-unmerged-worktrees-and-finishes-landed-ones-even-with-injected-skill-noise", "after a restart, a stopped worker holding only an uncommitted file and one holding an unmerged commit keep their worktree, files, branch and card and are listed as retained, while three workers whose squash landed (one with an untracked injected skill file, one with a modified tracked skill file) are finalized; a second restart changes nothing", ["worker_merge"], async (c) => {
    const { repo, p, mgr } = await fixture(c);
    fs.mkdirSync(path.join(repo, path.dirname(TRACKED_SKILL)), { recursive: true });
    fs.writeFileSync(path.join(repo, TRACKED_SKILL), "# skill (tracked)\n");
    git(repo, "add", "-f", TRACKED_SKILL);
    git(repo, "commit", "-q", "-m", "chore(judge): track a skill file before any worker is cut");
    c.eq("setup (PLANTED): the skill file is tracked on main", git(repo, "ls-files", TRACKED_SKILL).replaceAll("\\", "/"), TRACKED_SKILL.replaceAll("\\", "/"));
    c.status("raise the worker cap so five workers can be live", await setCfg(c, p, { maxConcurrentWorkers: 50 }), 200);
    const uncommitted = await c.worker(mgr, { title: "feat(judge): keep uncommitted" });
    await c.idle(uncommitted.id);
    fs.mkdirSync(path.join(uncommitted.worktreePath, "src"), { recursive: true });
    fs.writeFileSync(path.join(uncommitted.worktreePath, "src", "work.txt"), "completed work, NOT yet committed\n");
    const unmerged = await doneWorker(c, mgr, { "feat.txt": "committed to branch, not merged\n" }, "feat(judge): keep unmerged");
    const clean = await doneWorker(c, mgr, { "done.txt": "real merged work\n" }, "feat(judge): landed clean");
    const noisyU = await doneWorker(c, mgr, { "done-untracked.txt": "real merged work\n" }, "feat(judge): landed with an untracked skill file");
    const noisyT = await doneWorker(c, mgr, { "done-tracked.txt": "real merged work\n" }, "feat(judge): landed with a modified tracked skill file");
    fs.mkdirSync(path.join(noisyU.worktreePath, ".claude", "skills", "judge-untracked"), { recursive: true });
    fs.writeFileSync(path.join(noisyU.worktreePath, ".claude", "skills", "judge-untracked", "SKILL.md"), "# injected skill (untracked)\n");
    fs.writeFileSync(path.join(noisyT.worktreePath, TRACKED_SKILL), "# skill (tracked), re-copied over by the daemon\n");
    const landed = [clean, noisyU, noisyT].map((w) => landByHand(repo, w.branch, `feat(judge): ${w.branch} landed by hand`));
    c.eq("setup (PLANTED): trailer commits are on main for the landed three only; the noise files read as untracked and as modified", [
      [clean, noisyU, noisyT].map((w) => git(repo, "log", "-1", "--format=%H", `--grep=Loom-Worker-Branch: ${w.branch}`)),
      [uncommitted, unmerged].map((w) => git(repo, "log", "--format=%H", `--grep=Loom-Worker-Branch: ${w.branch}`)),
      git(noisyU.worktreePath, "status", "--porcelain", "-uall").includes("?? .claude/skills/judge-untracked/SKILL.md"),
      git(noisyT.worktreePath, "status", "--porcelain", "-uall").includes("M .claude/skills/judge-tracked/SKILL.md"), // git() trims, so a leading space of " M" may be gone
    ], [landed, ["", ""], true, true]);
    for (const w of [uncommitted, unmerged, clean, noisyU, noisyT]) {
      const stopped = await mgr.orch.call("worker_stop", { workerSessionId: w.id });
      if (stopped.isError) throw new Error(`worker_stop failed: ${JSON.stringify(stopped.data)}`);
      await waitFor(async () => ((await c.api.get("/api/sessions")).json.find((s) => s.id === w.id)?.processState ?? "exited") === "exited", { what: `worker ${w.id} exited` });
    }
    const keptIds = [uncommitted.id, unmerged.id].sort();
    const landedWorkers = [clean, noisyU, noisyT];
    const readState = async () => ({
      retained: await retainedIds(c),
      kept: [uncommitted, unmerged].map((w) => [fs.existsSync(w.worktreePath), git(repo, "branch", "--list", w.branch) !== ""]),
      keptFiles: [fs.existsSync(path.join(uncommitted.worktreePath, "src", "work.txt")), fs.existsSync(path.join(unmerged.worktreePath, "feat.txt"))],
      keptColumns: [await columnOf(c, uncommitted), await columnOf(c, unmerged)],
      keptMergeDone: [(await forWorker(c, mgr, "merge_done", uncommitted)).length, (await forWorker(c, mgr, "merge_done", unmerged)).length],
      landed: landedWorkers.map((w) => [fs.existsSync(w.worktreePath), git(repo, "branch", "--list", w.branch) !== ""]),
      landedColumns: await Promise.all(landedWorkers.map((w) => columnOf(c, w))),
      landedMergeDone: await Promise.all(landedWorkers.map(async (w) => (await forWorker(c, mgr, "merge_done", w)).length)),
    });
    const bootDone = async (what) => {
      try {
        await waitFor(async () => JSON.stringify(await retainedIds(c)) === JSON.stringify(keptIds) && (await Promise.all(landedWorkers.map((w) => forWorker(c, mgr, "merge_done", w)))).every((e) => e.length > 0), { what, timeoutMs: 60000 });
      } catch { /* the pinned reads that follow fail by assertion */ }
    };
    await c.daemon.restart();
    await bootDone("the boot reconcile's keep decisions (the retained list) and finalizes (merge_done) for the five workers");
    const first = await readState();
    c.eq("the retained list names exactly the uncommitted-only and the unmerged-commit workers", first.retained, keptIds);
    c.eq("those two keep worktree, branch and files, get no merge_done, and their cards stay in_progress and review", { kept: first.kept, keptFiles: first.keptFiles, keptColumns: first.keptColumns, keptMergeDone: first.keptMergeDone }, { kept: [[true, true], [true, true]], keptFiles: [true, true], keptColumns: ["in_progress", "review"], keptMergeDone: [0, 0] });
    c.eq("the three landed workers, noisy ones included, are finalized: worktree and branch gone, card done, one merge_done each", { landed: first.landed, landedColumns: first.landedColumns, landedMergeDone: first.landedMergeDone }, { landed: [[false, false], [false, false], [false, false]], landedColumns: ["done", "done", "done"], landedMergeDone: [1, 1, 1] });
    await c.daemon.restart();
    await bootDone("the second boot's keep decisions (the retained list)");
    c.eq("a second restart changes nothing: the same two retained and kept, the same three finalized, no duplicate merge_done", await readState(), first);
  }),
];
