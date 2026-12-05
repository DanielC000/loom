// B1 REST round 9, the setup operator's one-live-session rule on fork and resume (TS tests setup-session-fork-barred and setup-session-resume-barred, their REST-visible legs): POST /api/sessions/:id/fork and /resume over the workspace home's setup agent.
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";
import { lead, setup } from "../lib/surfaces.mjs";

const LIVE_SETUP = "(the Setup operator is a singleton — never two LIVE setup sessions)";
const FORK = `refusing to fork: a live setup session already exists for this agent ${LIVE_SETUP}`;
const PLATFORM = "refusing to fork: platform-role sessions are restricted to the one seeded end-user Platform Lead on this install";
const RESUME = `refusing to resume: a live setup session already exists for this agent ${LIVE_SETUP}`;

export default [
  own("rest-setup-sessions-refuse-a-fork-or-resume-beside-another-live-setup-session-and-allow-both-when-none-is-live", "forking the live setup session or an exited one beside a live sibling and resuming an exited one beside a live sibling are 409s with the singleton message that change nothing, while a fork or resume with no live setup session succeeds and a non-setup fork is untouched by the rule", ["POST /api/sessions/:id/fork", "POST /api/sessions/:id/resume"], async (c) => {
    const first = await setup(c);
    const agentId = first.home.agents[0].id;
    const s1 = first.sess.id;
    const rows = async () => (await c.api.get("/api/sessions")).json.filter((s) => s.agentId === agentId && s.role === "setup");
    const stateOf = async (id) => {
      const live = (await c.api.get("/api/sessions")).json.find((s) => s.id === id);
      return live ? live.processState : (await c.api.get(`/api/archived-sessions/${id}`)).json?.processState;
    };
    const stop = async (id) => {
      c.status(`stop ${id}`, await c.api.post(`/api/sessions/${id}/stop`, { mode: "hard" }), 200);
      await waitFor(async () => (await stateOf(id)) === "exited", { what: `session ${id} exited` });
    };
    c.eq("(setup) exactly one setup session is live", (await rows()).map((s) => [s.id, s.processState]), [[s1, "live"]]);

    await c.idle(s1);
    const a = await c.api.post(`/api/sessions/${s1}/fork`);
    c.eq("(A) forking the live setup session itself is a 409 with the fork singleton message", [a.status, a.json], [409, { error: FORK }]);
    c.eq("(A) no row was minted and the source is still live", (await rows()).map((s) => [s.id, s.processState]), [[s1, "live"]]);

    await stop(s1);
    const second = await setup(c);
    const s2 = second.sess.id;
    c.check("(setup) a new setup session was started once the first exited", s2 !== s1, `${s2} ${s1}`);
    const bf = await c.api.post(`/api/sessions/${s1}/fork`);
    c.eq("(B) forking the exited setup session beside a live sibling is the same 409", [bf.status, bf.json], [409, { error: FORK }]);
    const br = await c.api.post(`/api/sessions/${s1}/resume`);
    c.eq("(B) resuming the exited setup session beside a live sibling is a 409 with the resume singleton message", [br.status, br.json], [409, { error: RESUME }]);
    c.eq("(B) neither refusal changed anything: the sibling is live and the source is still exited", [(await rows()).map((s) => [s.id, s.processState]), await stateOf(s1)], [[[s2, "live"]], "exited"]);

    await stop(s2);
    const cr = await c.api.post(`/api/sessions/${s1}/resume`);
    c.eq("(C control) resuming the exited setup session with no live setup session succeeds as the same live session", [cr.status, cr.json?.id, cr.json?.role], [200, s1, "setup"]);
    c.eq("(C control) and it is live while the other stays exited", [await stateOf(s1), await stateOf(s2)], ["live", "exited"]);
    const again = await c.api.post(`/api/sessions/${s1}/resume`);
    c.eq("(A) resuming the live setup session itself is an idempotent 200, never refused", [again.status, again.json?.id], [200, s1]);
    await stop(s1);
    const cf = await c.api.post(`/api/sessions/${s2}/fork`);
    c.eq("(C control) forking an exited setup session with none live succeeds with a new live setup session", [cf.status, cf.json?.role, cf.json?.processState, cf.json?.id !== s2], [200, "setup", "live", true]);
    c.eq("(C control) and exactly that forked session is the live setup session", (await rows()).map((s) => [s.id, s.processState, s.role]), [[cf.json?.id, "live", "setup"]]);

    const p = await c.project();
    const plain = await c.session((await c.agent(p.id)).id);
    await stop(plain.id);
    const df = await c.api.post(`/api/sessions/${plain.id}/fork`);
    c.eq("(D control) with a setup session live, forking an exited non-setup session is untouched by the rule: a 200 for a new live session of another role", [df.status, df.json?.processState, df.json?.role !== "setup", df.json?.id !== plain.id], [200, "live", true, true]);

    await stop(cf.json.id);
    const ld = await lead(c);
    await c.idle(ld.sess.id);
    const platformRows = async () => (await c.api.get("/api/sessions")).json.filter((x) => x.role === "platform").map((x) => [x.id, x.processState]);
    const pl = await c.api.post(`/api/sessions/${ld.sess.id}/fork`);
    c.eq("(E) forking the live platform Lead on this non-dev install is a 409 with the platform fork message", [pl.status, pl.json], [409, { error: PLATFORM }]);
    await stop(ld.sess.id);
    const px = await c.api.post(`/api/sessions/${ld.sess.id}/fork`);
    c.eq("(E) forking the exited platform Lead is the same 409 and minted no second Lead row", [px.status, px.json, await platformRows()], [409, { error: PLATFORM }, []]);
  }),
];
