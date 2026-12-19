// fs-git B1 round 35 item 2: the boot GC classifies a stopped worker's worktree by the SHAPE of its `git status --porcelain -z` (TS test boot-reconcile-keep-work, parser cases L164-L166, L172, L176, L179).
// Reference: worktreeHasWorkDetailed reads the status (worktrees.ts) and worktreeStatusHasWork/filteredWorkEntries decide: an untracked path under .claude/ and the .claude/skills/ subtree at ANY status are noise, everything else is work. Boot Pass B (service.ts, the serial loop over the session rows) keeps a worktree with work and removes a clean one; Pass C then reclaims the merged branches of removed ones.
// The TS test feeds status strings to the pure function. Here six stopped workers (no commit ahead) each get one planted worktree state, the daemon restarts once, and the keep or removal is read from the directory, the branch and the retained list:
//   tracked modification (L164), mixed untracked skill + product file (L165), empty (L166), STAGED skill file (L172), untracked .claude path outside the skills subtree (L176), tracked non-skills .claude edit (L179).
// L176 feeds "?? .claude/settings.local.json" (round 36, the settings worker): the daemon git-excludes that file in every session worktree, so git does not report it unless the exclusion is undone; PLANTED here by a negation line appended to the shared info/exclude (the exclusion line itself stays, so a later spawn's hideFromGit finds it present and writes nothing). The untracked `.claude/churn.txt` worker stays as the second untracked-.claude shape.
// Round 36 (L166): the setup check reads the UNFILTERED daemon-form status (`status --porcelain -z`, default untracked mode, worktrees.ts:3675-3676) of the empty worker and compares the whole value ("" is the empty status; the tracked-edit and settings workers are the positive controls).
// Anchors (never a sleep): the boot's worktree pass is finished when the three clean workers' directories AND their merged branches are gone (Pass C runs after the whole Pass B loop); the kept workers keep their directory, their branch (still checked out) and are on the retained list.
// PLANTED: every worktree state below.
import fs from "node:fs";
import path from "node:path";
import { own } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { execFileSync } from "node:child_process";
import { finishCards, fixture, git, setCfg, withMainlineRef } from "../lib/fsgit.mjs";

const retainedIds = async (c) => ((await c.api.get("/api/worktrees/retained")).json?.entries ?? []).map((e) => e.sessionId).sort();
const write = (w, file, text) => { const f = path.join(w.worktreePath, file); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const daemonStatus = (w) => execFileSync("git", ["-c", "core.quotePath=false", "status", "--porcelain", "-z"], { cwd: w.worktreePath, encoding: "utf8" });
const status = (w) => execFileSync("git", ["-c", "core.quotePath=false", "status", "--porcelain", "--untracked-files=all"], { cwd: w.worktreePath, encoding: "utf8" }).split("\n").filter((l) => l && !/^\?\? \.claude\/skills\/(?!planted)/.test(l)).sort();

export default [
  own("boot-reconcile-classifies-a-stopped-worktree-by-the-shape-of-its-git-status", "after a restart, stopped workers with a tracked edit, a mixed tree or a tracked .claude edit keep their worktree; a clean one, a staged skill file or an untracked .claude path do not", ["worker_stop"], async (c) => {
    const { repo, p, mgr } = await fixture(c, { "shared.txt": "orig\n", ".claude/settings.json": "{}\n" });
    withMainlineRef(repo);
    c.status("raise the worker cap so six workers can be live", await setCfg(c, p, { maxConcurrentWorkers: 50 }), 200);
    const names = ["tracked", "mixed", "empty", "staged", "churn", "claude", "settings"];
    const ws = {};
    for (const n of names) ws[n] = await c.worker(mgr, { title: `feat(judge): status shape ${n}` });
    const all = names.map((n) => ws[n]);
    for (const w of all) await c.idle(w.id);
    for (const w of all) {
      const stopped = await mgr.orch.call("worker_stop", { workerSessionId: w.id });
      if (stopped.isError) throw new Error(`worker_stop failed: ${JSON.stringify(stopped.data)}`);
      await waitFor(async () => ((await c.api.get("/api/sessions")).json.find((s) => s.id === w.id)?.processState ?? "exited") === "exited", { what: `worker ${w.id} exited` });
    }
    await finishCards(c, all);
    write(ws.tracked, "shared.txt", "edited\n");
    write(ws.mixed, ".claude/skills/planted-note/SKILL.md", "noise\n");
    write(ws.mixed, "product.txt", "product\n");
    write(ws.staged, ".claude/skills/planted-staged/SKILL.md", "staged\n");
    git(ws.staged.worktreePath, "add", ".claude/skills/planted-staged/SKILL.md");
    write(ws.churn, ".claude/churn.txt", "churn\n");
    write(ws.claude, ".claude/settings.json", "{\"edited\":true}\n");
    const exclude = path.resolve(repo, git(repo, "rev-parse", "--git-path", "info/exclude"));
    const excludeLines = fs.readFileSync(exclude, "utf8").split("\n");
    c.eq("setup: the daemon's own git exclude for settings.local.json is in the repo's exclude file before it is negated", excludeLines.includes("/.claude/settings.local.json"), true);
    fs.appendFileSync(exclude, "\n!/.claude/settings.local.json\n");
    write(ws.settings, ".claude/settings.local.json", "{}\n");
    c.eq("setup: the daemon-form status (-z, default untracked mode, not filtered) of the unplanted empty worker is empty", daemonStatus(ws.empty), "");
    c.eq("setup (PLANTED): the daemon-form status of the tracked-edit and settings workers, the positive controls, is their one entry", [daemonStatus(ws.tracked), daemonStatus(ws.settings)], [" M shared.txt\0", "?? .claude/settings.local.json\0"]);
    c.eq("setup (PLANTED): the status each worktree reports, injected skills left out", Object.fromEntries(names.map((n) => [n, status(ws[n])])), {
      tracked: [" M shared.txt"],
      mixed: ["?? .claude/skills/planted-note/SKILL.md", "?? product.txt"],
      empty: [],
      staged: ["A  .claude/skills/planted-staged/SKILL.md"],
      churn: ["?? .claude/churn.txt"],
      claude: [" M .claude/settings.json"],
      settings: ["?? .claude/settings.local.json"],
    });
    await c.daemon.restart();
    const clean = [ws.empty, ws.staged, ws.churn, ws.settings];
    let passDone = false;
    try {
      await waitFor(async () => clean.every((w) => !fs.existsSync(w.worktreePath) && git(repo, "branch", "--list", w.branch) === ""), { what: "the boot's worktree pass finishing (the four clean workers' worktrees and then their merged branches are gone)", timeoutMs: 150000 });
      passDone = true;
    } catch { /* the pinned reads below fail by assertion */ }
    c.eq("the boot's worktree pass finished: the four clean workers' worktrees and then their merged branches are gone", passDone, true);
    c.eq("the planted negation of the settings.local.json exclude was still the last line of the exclude file after the boot's worktree pass", fs.readFileSync(exclude, "utf8").split("\n").filter(Boolean).at(-1), "!/.claude/settings.local.json");
    const kept = [ws.tracked, ws.mixed, ws.claude];
    c.eq("the workers with a tracked edit, a mixed tree and a tracked .claude edit keep their directory and their branch", [kept.map((w) => fs.existsSync(w.worktreePath)), kept.map((w) => git(repo, "branch", "--list", w.branch) !== "")], [[true, true, true], [true, true, true]]);
    c.eq("the clean worker, the staged skill file worker and the two untracked .claude path workers lose their directory and their branch", [clean.map((w) => fs.existsSync(w.worktreePath)), clean.map((w) => git(repo, "branch", "--list", w.branch) === "")], [[false, false, false, false], [true, true, true, true]]);
    c.eq("the retained list names exactly the three kept workers", await retainedIds(c), kept.map((w) => w.id).sort());
  }),
];
