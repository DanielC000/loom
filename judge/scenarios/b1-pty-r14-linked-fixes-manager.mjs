// B1 pty round 14 (TS test idle-nudge-linked-fixes, L159): a project manager's idle nudge never carries the Platform Lead's linked-fixes line.
// The line is gated twice in the daemon, so the only state in which a manager's nudge could carry it is one where an escalation a Lead linked to a landed fix sits on the MANAGER'S board: a companion's board_relocate moves it there from the Platform board.
// Two escalations, each linked by the Lead to a landed fix card of one project and then one of them relocated to that project's board; the idle nudge is off on both boards until the state is complete, then on at its judge seam.
// The Lead's own nudge in the same state is the control: it names the escalation that stayed on the Platform board and not the relocated one.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { waitFor } from "../lib/client.mjs";
import { rig } from "../lib/companion.mjs";
import { notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";
import { lead } from "../lib/surfaces.mjs";

const ENV = { LOOM_IDLE_NUDGE_MINUTES: "0.04", LOOM_IDLE_WATCH_INTERVAL_MS: "5000" };
const git = (dir, ...args) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
const land = (repo, taskId) => git(repo, "commit", "--allow-empty", "-q", "-m", "fix(x): landed the real fix", "-m", `Loom-Worker-Branch: loom/${createHash("sha256").update(taskId).digest("hex").slice(0, 12)}`);
const LINE = /\[loom:linked-fixes\][^\n]*/;
const occurrences = (texts) => texts.reduce((n, t) => n + t.split("[loom:linked-fixes]").length - 1, 0);
const idleOff = (c, projectId) => c.api.patch(`/api/projects/${projectId}/config`, { config: { orchestration: { idleNudgeMinutes: 0 } } });
const idleOn = (c, projectId) => c.api.patch(`/api/projects/${projectId}/config`, { unset: ["orchestration.idleNudgeMinutes"] });
const tasksOf = async (c, projectId) => (await c.api.get(`/api/projects/${projectId}/tasks`)).json;

export default [
  S("pty-manager-idle-nudge-carries-no-linked-fixes-line-for-a-landed-fix-escalation-relocated-onto-its-board", "a project manager's idle nudges carry no linked-fixes line though an escalation a Lead linked to a landed fix was relocated onto its board, while the Lead's own nudge in the same state names only the escalation that stayed on the Platform board", ["platform_escalate", "project_task_create (resolvesEscalation)", "board_relocate", "idle nudge"], async (c) => {
    const home = (await c.api.get("/api/setup/home")).json;
    const H = home.project?.id ?? home.agents[0].projectId;
    const pA = await c.project(c.uniq("fixesmgr"));
    c.status("(setup) the idle nudge is off on the manager's board", await idleOff(c, pA.id), 200);
    c.status("(setup) the idle nudge is off on the Platform board", await idleOff(c, H), 200);
    const mgr = await c.manager(pA);
    const file = async (title) => (await mgr.orch.call("platform_escalate", { title, detail: `detail of ${title}`, severity: "low" })).data.taskId;
    const E = { stays: await file("escalation whose fix landed and that stays"), moves: await file("escalation whose fix landed and that is relocated") };
    c.check("(setup) two distinct escalation cards are filed", E.stays !== E.moves && Object.values(E).every((id) => typeof id === "string"), JSON.stringify(E));

    const L = await lead(c);
    const F = {};
    for (const key of Object.keys(E)) {
      const made = await L.call("project_task_create", { projectId: pA.id, title: `fix: the bug behind the ${key} escalation`, resolvesEscalation: E[key] });
      c.check(`(setup) the Lead files the fix card of the ${key} escalation and links it`, typeof made.id === "string" && !made.error, JSON.stringify(made).slice(0, 300));
      F[key] = made.id;
    }
    land(pA.repoPath, F.stays);
    land(pA.repoPath, F.moves);

    const R = await rig(c, [{ capability: "board-reach", mode: "act", projectId: H }, { capability: "board-reach", mode: "act", projectId: pA.id }]);
    const args = { taskId: E.moves, toProject: pA.id };
    c.eq("(setup) the relocation of the second escalation is only proposed first", (await R.turn("board_relocate", args)).status, "proposed");
    const moved = await R.turn("board_relocate", args, `CONFIRM ${await R.code()}`);
    c.eq("(setup) the owner's code relocates it onto the manager's project", [moved.status, moved.task?.id, moved.task?.projectId], ["relocated", E.moves, pA.id]);
    await R.close();
    c.eq("(setup) the relocated escalation is on the manager's board only and the other still on the Platform board", [(await tasksOf(c, pA.id)).some((t) => t.id === E.moves), (await tasksOf(c, H)).some((t) => t.id === E.moves), (await tasksOf(c, H)).some((t) => t.id === E.stays)], [true, false, true]);

    const nudgesOf = (id) => notesOf(c.promptsOf(id), "[loom:idle]");
    c.eq("(setup) neither the manager nor the Lead was nudged while the nudge was off", [nudgesOf(mgr.sess.id).length, nudgesOf(L.sess.id).length], [0, 0]);
    c.status("(setup) the idle nudge is on at the Platform board", await idleOn(c, H), 200);
    c.status("(setup) the idle nudge is on at the manager's board", await idleOn(c, pA.id), 200);
    await waitFor(() => nudgesOf(L.sess.id).length >= 2 && nudgesOf(mgr.sess.id).length >= 2, { what: "two idle nudges of the Lead and of the manager", timeoutMs: 120000 }).catch(() => null);

    const leadNudges = nudgesOf(L.sess.id);
    const mgrNudges = nudgesOf(mgr.sess.id);
    c.check("(setup) the manager was sent two idle nudges and the Lead two", leadNudges.length >= 2 && mgrNudges.length >= 2, `${leadNudges.length} lead, ${mgrNudges.length} manager`);
    c.check("(setup) the manager's nudges are the manager's own, naming its actionable tasks", mgrNudges.every((n) => n.includes("actionable task(s)")), mgrNudges[0] ?? "");
    c.eq("the Lead's last nudge ends with one linked-fixes line naming only the escalation that stayed on the Platform board", LINE.exec(leadNudges.at(-1))?.[0] ?? null, `[loom:linked-fixes] 1 Platform card has a linked fix merged: ${E.stays.slice(0, 8)}.`);
    c.eq("no Lead nudge names the relocated escalation", leadNudges.filter((n) => n.includes(E.moves.slice(0, 8))).length, 0);
    c.eq("no manager nudge carries a linked-fixes line", occurrences(mgrNudges), 0);
  }, { own: true, env: ENV }),
];
