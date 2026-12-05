// B1 pty round 13, PLANTED rows (TS test resume-permission-pin-agent-missing): the mode a resumed engine boots in when the session's agent row is gone.
// The TS test's state, an agent deleted out from under a surviving session, is no route of the product (`deleteAgent` cascades), so it is written into the judge-owned DB with
// foreign keys off: each session is a real plain session, stopped, whose role column is then planted and whose agent row is deleted (or kept) by that write. The resume and the boot are the daemon's own.
import { waitFor } from "../lib/client.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";

const flagValue = (argv, flag) => argv[argv.indexOf(flag) + 1];
const modes = (boot) => [flagValue(boot.argv, "--permission-mode"), boot.settings.permissions.defaultMode];
const ARMS = [
  { role: "worker", gone: true, mode: "auto" },
  { role: "assistant", gone: true, mode: "auto" },
  { role: "manager", gone: true, mode: "acceptEdits" },
  { role: "worker", gone: false, mode: "auto" },
  { role: "assistant", gone: false, mode: "auto" },
  { role: "manager", gone: false, mode: "acceptEdits" },
];

export default [
  own("pty-resume-of-a-worker-or-assistant-whose-agent-is-gone-boots-in-auto-while-a-manager-with-no-agent-follows-the-projects-mode", "a resumed session of a project that disables the startup mode cycles boots in auto when its planted role is worker or assistant, agent deleted or not, and in acceptEdits for a manager", ["POST /api/sessions/:id/resume"], async (c) => {
    const p = await c.project();
    c.status("(setup) the project disables the startup mode cycles and asks for acceptEdits", await c.api.patch(`/api/projects/${p.id}/config`, { config: { permission: { mode: "acceptEdits", startupModeCycles: 0 } } }), 200);
    const sessions = [];
    for (const arm of ARMS) {
      const agent = await c.agent(p.id);
      const s = await c.startSession(agent.id, "plain");
      await waitFor(async () => (await c.sessionRow(s.id))?.engineSessionId, { what: `engine session id of ${arm.role} ${arm.gone ? "gone" : "present"}` });
      c.eq(`(setup) the ${arm.role} arm starts as a plain session in the project's mode`, modes(s.boot()), ["acceptEdits", "acceptEdits"]);
      await c.api.post(`/api/sessions/${s.id}/stop`, { mode: "hard" });
      await waitFor(async () => (await c.sessionRow(s.id))?.processState !== "live", { what: `${s.id} stopped` });
      sessions.push({ ...arm, id: s.id, agentId: agent.id });
    }
    editLive(c, (db) => {
      db.exec("PRAGMA foreign_keys = OFF");
      for (const s of sessions) {
        if (db.prepare("UPDATE sessions SET role = ? WHERE id = ?").run(s.role, s.id).changes !== 1) throw new Error(`session ${s.id} not found to plant its role`);
        if (s.gone && db.prepare("DELETE FROM agents WHERE id = ?").run(s.agentId).changes !== 1) throw new Error(`agent ${s.agentId} not found to delete`);
      }
    });
    c.eq("(setup) the gone arms' agents are absent and the present arms' agents remain", (await c.api.get(`/api/projects/${p.id}/agents`)).json.filter((a) => sessions.some((s) => s.agentId === a.id)).map((a) => a.id).sort(), sessions.filter((s) => !s.gone).map((s) => s.agentId).sort());

    for (const s of sessions) {
      const before = c.bootCount(s.id);
      const resumed = await c.api.post(`/api/sessions/${s.id}/resume`, {});
      c.eq(`${s.role} resumed ${s.gone ? "with its agent deleted" : "with its agent intact"}: answers 200 and live`, [resumed.status, resumed.json?.processState], [200, "live"]);
      const boot = await c.bootAfter(s.id, before, { timeoutMs: 60000 });
      c.eq(`${s.role} resumed ${s.gone ? "with its agent deleted" : "with its agent intact"} boots in ${s.mode} in the argument and in the settings file`, modes(boot), [s.mode, s.mode]);
    }
  }),
];
