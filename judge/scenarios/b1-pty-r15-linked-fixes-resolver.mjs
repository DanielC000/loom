// B1 pty round 15 (TS test idle-nudge-linked-fixes, L159, the asked === 0 half): a project manager's idle tick never asks the linked-fixes resolver about the manager's own board.
// The resolver's work is git work: a read of the repo of each linked fix card's project. Two escalations a Lead linked to landed fix cards in two OTHER projects (B and C); the one linked into B is relocated onto the manager's board (project A), the one linked into C stays on the Platform board.
// The git stand-in logs every git call in B's and C's repos once the state is complete, then the idle nudge is switched on. The Lead's ticks read C's repo (the control: the stand-in sees the resolver at all); a manager's tick that asked about its own board would read B's.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { waitFor } from "../lib/client.mjs";
import { rig } from "../lib/companion.mjs";
import { gitShimAvailable } from "../lib/git-shim.mjs";
import { notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";
import { lead } from "../lib/surfaces.mjs";

const ENV = { LOOM_IDLE_NUDGE_MINUTES: "0.04", LOOM_IDLE_WATCH_INTERVAL_MS: "5000" };
const git = (dir, ...args) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
const land = (repo, taskId) => git(repo, "commit", "--allow-empty", "-q", "-m", "fix(x): landed the real fix", "-m", `Loom-Worker-Branch: loom/${createHash("sha256").update(taskId).digest("hex").slice(0, 12)}`);
const idleOff = (c, projectId) => c.api.patch(`/api/projects/${projectId}/config`, { config: { orchestration: { idleNudgeMinutes: 0 } } });
const idleOn = (c, projectId) => c.api.patch(`/api/projects/${projectId}/config`, { unset: ["orchestration.idleNudgeMinutes"] });
const norm = (p) => p.replaceAll("\\", "/");

export default [
  S("pty-manager-idle-tick-never-reads-the-repo-of-a-landed-fix-linked-to-an-escalation-relocated-onto-its-board", "a manager's idle ticks never read the git repo of the project holding the landed fix of an escalation relocated onto the manager's board, while the Lead's ticks do read the repo of the fix of the escalation on the Platform board", ["POST /api/projects", "GET /api/orchestration/events"], async (c) => {
    if (!gitShimAvailable()) { c.skip("logging git calls", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const home = (await c.api.get("/api/setup/home")).json;
    const H = home.project?.id ?? home.agents[0].projectId;
    const pA = await c.project(c.uniq("resolvmgr"));
    const pB = await c.project(c.uniq("resolvB"));
    const pC = await c.project(c.uniq("resolvC"));
    c.status("(setup) the idle nudge is off on the manager's board", await idleOff(c, pA.id), 200);
    c.status("(setup) the idle nudge is off on the Platform board", await idleOff(c, H), 200);
    const mgr = await c.manager(pA);
    const file = async (title) => (await mgr.orch.call("platform_escalate", { title, detail: `detail of ${title}`, severity: "low" })).data.taskId;
    const E = { stays: await file("escalation whose fix landed in C and that stays"), moves: await file("escalation whose fix landed in B and that is relocated") };
    const L = await lead(c);
    const F = {};
    for (const [key, project] of [["stays", pC], ["moves", pB]]) {
      const made = await L.call("project_task_create", { projectId: project.id, title: `fix: the bug behind the ${key} escalation`, resolvesEscalation: E[key] });
      c.check(`(setup) the Lead files the fix card of the ${key} escalation and links it`, typeof made.id === "string" && !made.error, JSON.stringify(made).slice(0, 300));
      F[key] = made.id;
    }
    land(pC.repoPath, F.stays);
    land(pB.repoPath, F.moves);
    const R = await rig(c, [{ capability: "board-reach", mode: "act", projectId: H }, { capability: "board-reach", mode: "act", projectId: pA.id }]);
    const args = { taskId: E.moves, toProject: pA.id };
    c.eq("(setup) the relocation is only proposed first", (await R.turn("board_relocate", args)).status, "proposed");
    const moved = await R.turn("board_relocate", args, `CONFIRM ${await R.code()}`);
    c.eq("(setup) the owner's code relocates it onto the manager's project", [moved.status, moved.task?.id, moved.task?.projectId], ["relocated", E.moves, pA.id]);
    await R.close();

    const shim = c.daemon.gitShim;
    const before = shim.calls().length;
    shim.arm({ sub: "*", mode: "log", cwdHas: norm(pB.repoPath) }, { sub: "*", mode: "log", cwdHas: norm(pC.repoPath) });
    const nudgesOf = (id) => notesOf(c.promptsOf(id), "[loom:idle]");
    c.status("(setup) the idle nudge is on at the Platform board", await idleOn(c, H), 200);
    c.status("(setup) the idle nudge is on at the manager's board", await idleOn(c, pA.id), 200);
    await waitFor(() => nudgesOf(L.sess.id).length >= 2 && nudgesOf(mgr.sess.id).length >= 2, { what: "two idle nudges of the Lead and of the manager", timeoutMs: 150000 }).catch(() => null);
    const seen = (repo) => shim.calls().slice(before).filter((r) => norm(r.cwd ?? "").includes(norm(repo)));
    c.check("(setup) the manager and the Lead were each nudged at least twice", nudgesOf(L.sess.id).length >= 2 && nudgesOf(mgr.sess.id).length >= 2, `${nudgesOf(L.sess.id).length} lead, ${nudgesOf(mgr.sess.id).length} manager`);
    c.check("(control) the Lead's ticks read the repo of the fix linked to the escalation on the Platform board", seen(pC.repoPath).length >= 1, JSON.stringify(seen(pC.repoPath).slice(0, 3)));
    c.eq("no tick read the repo of the fix linked to the escalation relocated onto the manager's board", seen(pB.repoPath).length, 0);
  }, { own: true, gitShim: true, env: ENV }),
];
