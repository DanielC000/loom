// A.6 invariant 5, the two sub-items the stop and attach scenarios leave open: the pty the engine really runs in is the project's pinned grid (not only the geometry frame a viewer is told), and a
// graceful stop of an engine that ignores Ctrl-C delivers an exact number of Ctrl-C interrupts before it escalates to a hard kill.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const rowOf = async (c, id) => (await c.api.get("/api/sessions")).json.find((x) => x.id === id);

export default [
  S("session-engine-runs-in-the-projects-pinned-pty-grid", "the engine's own terminal is the project's pinned cols x rows, a plain session and a worker alike, and a project without a pin gets the platform grid", ["fixed pty geometry invariant"], async (c) => {
    const plain = await c.project();
    const plainSession = await c.session((await c.agent(plain.id)).id);
    c.eq("a project with no pinned grid gets the platform 80 x 24", plainSession.boot().ptySize, [80, 24]);
    const p = await c.project();
    c.status("(setup) the project pins a grid that is not the platform default", await c.api.patch(`/api/projects/${p.id}/config`, { config: { pty: { cols: 70, rows: 20 } } }), 200);
    const s = await c.session((await c.agent(p.id)).id);
    c.eq("a session of the project's own pinned grid runs in 70 x 20", s.boot().ptySize, [70, 20]);
    const mgr = await c.manager(p);
    const w = await c.worker(mgr);
    c.eq("and so does a worker of that project", c.bootOf(w.id).ptySize, [70, 20]);
  }),

  S("session-graceful-stop-of-an-engine-ignoring-ctrl-c-sends-four-interrupts-then-escalates", "a graceful stop of an engine that ignores Ctrl-C writes exactly four interrupts (two, then two again after the retry) and the session is then no longer live", ["POST /api/sessions/:id/stop (interrupt count)"], async (c) => {
    const s = await c.session((await c.agent((await c.project()).id)).id);
    await c.api.post(`/api/sessions/${s.id}/input`, { text: "FAKE:IGNORE_INT" });
    await waitFor(() => c.fakeEvents().some((e) => e.ev === "prompt" && e.prompt === "FAKE:IGNORE_INT"), { what: "engine armed to ignore Ctrl-C" });
    await waitFor(async () => (await rowOf(c, s.id)).busy === false, { what: "idle again" });
    const interrupts = () => c.fakeEvents().filter((e) => e.ev === "sigint-ignored").length;
    c.eq("(setup) no interrupt has reached the engine yet", interrupts(), 0);
    c.status("graceful stop accepted", await c.api.post(`/api/sessions/${s.id}/stop`, {}), 200);
    await waitFor(async () => (await rowOf(c, s.id))?.processState !== "live", { what: "process no longer live after escalation", timeoutMs: 40000 });
    c.eq("the engine saw exactly four Ctrl-C interrupts before it was killed", interrupts(), 4);
  }),
];
