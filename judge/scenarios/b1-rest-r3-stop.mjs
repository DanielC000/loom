// B1 REST round 3: the human session stop (TS gateway/server.ts POST /api/sessions/:id/stop). Card 7fe8ff98.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const STOP_BOUND_MS = 40000;

// A stopped session leaves the live list for the archive; a row neither names reads as undefined, which is never "exited".
const stateOf = async (c, id) => ((await c.sessionRow(id)) ?? (await c.api.get(`/api/archived-sessions/${id}`)).json)?.processState;

export default [
  S("rest-stop-ends-a-started-session-and-leaves-no-engine-alive", "a session the human started is stopped over REST, hard or graceful: the call answers 200 {ok:true}, the session ends up exited rather than live or unknown, its fake engine's process is gone, a second stop of it is the same 200, and a session no row names is a 200 too", ["POST /api/agents/:id/sessions", "POST /api/sessions/:id/stop"], async (c) => {
    const p = await c.project();
    for (const mode of ["hard", "graceful"]) {
      const agent = await c.agent(p.id);
      const started = await c.api.post(`/api/agents/${agent.id}/sessions`, {});
      c.check(`a ${mode} case: the session starts`, started.status === 200 || started.status === 201, `${started.status} ${started.text.slice(0, 200)}`);
      const id = started.json.id;
      const boot = await waitFor(() => c.bootOf(id), { what: `session ${id} engine booted` });
      c.check(`a ${mode} case: the engine has a process`, Number.isInteger(boot.pid) && boot.pid > 0, String(boot.pid));
      c.eq(`a ${mode} case: the session is live before the stop`, (await c.sessionRow(id))?.processState, "live");
      const stop = await c.api.post(`/api/sessions/${id}/stop`, { mode });
      c.eq(`a ${mode} stop answers 200 {ok:true}`, [stop.status, stop.json], [200, { ok: true }]);
      await waitFor(async () => (await stateOf(c, id)) === "exited", { what: `session ${id} exited`, timeoutMs: STOP_BOUND_MS });
      await waitFor(() => c.engineGone(boot.pid), { what: `engine ${boot.pid} of session ${id} gone`, timeoutMs: STOP_BOUND_MS });
      c.eq(`a ${mode} case: the session is exited, not live and not unknown`, await stateOf(c, id), "exited");
      c.check(`a ${mode} case: the engine's process is gone`, await c.engineGone(boot.pid), String(boot.pid));
      const again = await c.api.post(`/api/sessions/${id}/stop`, { mode });
      c.eq(`a ${mode} stop of the already stopped session is the same 200`, [again.status, again.json], [200, { ok: true }]);
    }
    const unknown = await c.api.post(`/api/sessions/${c.uniq("no-such-session")}/stop`, {});
    c.eq("a stop of a session no row names is a 200, not a 404", [unknown.status, unknown.json], [200, { ok: true }]);
  }),
];
