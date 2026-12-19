// B1 pty round 13 (TS test idle-nudge-linked-fixes): the Platform Lead's idle nudge names the Platform cards whose linked fix has landed on another board.
// Four escalations a manager filed, each linked by the Lead to a fix card of that manager's project: one fix landed, one not, one landed but its escalation is already in the terminal column, and an unlinked one.
// A landing is a commit the judge writes into the project's repo with the fix card's `Loom-Worker-Branch` trailer, the same state the TS test builds, so the daemon's own git-derived merged check is what reads it.
// The nudge timer is at its seam (LOOM_IDLE_NUDGE_MINUTES); the Lead is nudged twice before it is silenced as unanswered, and the line rides a nudge only once an earlier tick has refreshed it, so only the last nudge is held to carry it.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { waitFor } from "../lib/client.mjs";
import { notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";
import { lead } from "../lib/surfaces.mjs";

const ENV = { LOOM_IDLE_NUDGE_MINUTES: "0.04", LOOM_IDLE_WATCH_INTERVAL_MS: "5000" };
const git = (dir, ...args) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
const land = (repo, taskId) => git(repo, "commit", "--allow-empty", "-q", "-m", "fix(x): landed the real fix", "-m", `Loom-Worker-Branch: loom/${createHash("sha256").update(taskId).digest("hex").slice(0, 12)}`);
const LINE = /\[loom:linked-fixes\][^\n]*/;

export default [
  S("pty-lead-idle-nudge-names-the-escalation-cards-whose-linked-fix-landed-and-leaves-out-unlanded-terminal-and-unlinked-ones", "the Platform Lead's last idle nudge before it is silenced ends with one linked-fixes line naming exactly the open escalation whose fix card landed, in singular wording", ["platform_escalate", "project_task_create (resolvesEscalation)", "idle nudge"], async (c) => {
    const pA = await c.project(c.uniq("fixes"));
    const mgr = await c.manager(pA);
    const file = async (title) => (await mgr.orch.call("platform_escalate", { title, detail: `detail of ${title}`, severity: "low" })).data.taskId;
    const E = { landed: await file("escalation whose fix landed"), unlanded: await file("escalation whose fix has not landed"), terminal: await file("escalation already closed whose fix landed"), unlinked: await file("escalation nobody linked") };
    c.check("(setup) four distinct escalation cards are filed", new Set(Object.values(E)).size === 4 && Object.values(E).every((id) => typeof id === "string"), JSON.stringify(E));
    c.status("(setup) the third escalation is moved into the terminal column", await c.api.post(`/api/tasks/${E.terminal}`, { columnKey: "done" }), 200);

    const L = await lead(c);
    const F = {};
    for (const key of ["landed", "unlanded", "terminal"]) {
      const made = (await L.call("project_task_create", { projectId: pA.id, title: `fix: the bug behind the ${key} escalation`, resolvesEscalation: E[key] }));
      c.check(`(setup) the Lead files the ${key} fix card and links its escalation`, typeof made.id === "string" && !made.error, JSON.stringify(made).slice(0, 300));
      F[key] = made.id;
    }
    land(pA.repoPath, F.landed);
    land(pA.repoPath, F.terminal);

    const nudgesOf = (id) => notesOf(c.promptsOf(id), "[loom:idle]");
    await waitFor(() => nudgesOf(L.sess.id).length >= 2, { what: "two idle nudges of the Lead", timeoutMs: 120000 }).catch(() => null);
    const leadNudges = nudgesOf(L.sess.id);
    c.check("(setup) the Lead was sent two idle nudges", leadNudges.length >= 2, `${leadNudges.length} lead`);
    const lines = leadNudges.map((n) => LINE.exec(n)?.[0] ?? null);
    c.eq("the Lead's last nudge ends with one linked-fixes line naming exactly the open escalation whose fix landed, by its 8-character id, in singular wording", lines.at(-1), `[loom:linked-fixes] 1 Platform card has a linked fix merged: ${E.landed.slice(0, 8)}.`);
    c.eq("no Lead nudge names the unlanded, the terminal-column or the unlinked escalation", leadNudges.filter((n) => [E.unlanded, E.terminal, E.unlinked].some((id) => n.includes(id.slice(0, 8)))).length, 0);
    c.eq("a Lead nudge that carries a line carries only that one line, at its end", leadNudges.filter((n) => LINE.test(n)).map((n) => n.trimEnd().endsWith(LINE.exec(n)[0]) && n.split("[loom:linked-fixes]").length === 2), leadNudges.filter((n) => LINE.test(n)).map(() => true));
  }, { own: true, env: ENV }),
];
