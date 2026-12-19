// B1 REST round 11, what /ws/term viewers attached before a stop and resume are told (TS test terminal-respawn-subscriber-migration, driven through a real stop and resume instead of the fake-pty seam): WS /ws/term/:sessionId.
import { Feed } from "../lib/feed.mjs";
import { waitFor, wsProtocols } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const attach = async (c, id) => {
  const f = await new Feed(`${c.daemon.wsBase}/ws/term/${id}`, wsProtocols(c.daemon.token)).open();
  c.onDone(() => f.close());
  return f;
};
const pidOf = (x) => (typeof x?.binary === "string" ? /judge-pid (\d+)/.exec(x.binary)?.[1] : undefined);
const kinds = (frames) => frames.filter((x) => typeof x?.type === "string");

export default [
  S("ws-term-viewers-attached-before-a-resume-are-told-reset-then-the-engine-session-id-then-the-grid-and-then-receive-the-successors-bytes-without-an-exit", "every /ws/term viewer attached before a stop and resume gets, in this order, a reset, the session's engine id and the project's pinned grid, then the successor's own output, and none of them is told the session exited after the successor is up; the stop itself is announced to them with an exit frame first", ["WS /ws/term/:sessionId", "POST /api/sessions/:id/stop", "POST /api/sessions/:id/resume"], async (c) => {
    const p = await c.project();
    c.status("(setup) the project pins a grid that is not the platform default", await c.api.patch(`/api/projects/${p.id}/config`, { config: { pty: { cols: 70, rows: 20 } } }), 200);
    const s = await c.session((await c.agent(p.id)).id);
    const engineId = await waitFor(async () => (await c.sessionRow(s.id))?.engineSessionId, { what: "the session's engine id" });
    const oldPid = s.boot().pid;
    const viewers = [await attach(c, s.id), await attach(c, s.id)];
    for (const v of viewers) {
      await v.next((x) => pidOf(x) === String(oldPid), { what: "the first engine's banner on a viewer" });
      await v.next((x) => x?.type === "geometry", { what: "the attach geometry frame" });
    }
    c.eq("(0) a viewer attached to the live session is told the project's pinned grid", viewers.map((v) => kinds(v.frames).find((x) => x.type === "geometry")), viewers.map(() => ({ type: "geometry", cols: 70, rows: 20 })));

    const beforeStop = viewers.map((v) => v.mark());
    const boots = c.bootCount(s.id);
    c.status("stop", await c.api.post(`/api/sessions/${s.id}/stop`, {}), 200);
    await waitFor(async () => (await c.sessionRow(s.id))?.processState !== "live", { what: "the session no longer live" });
    await Promise.all(viewers.map((v, i) => v.expect(c, `(6 control) viewer ${i} was told the stop as an exit frame`, (x) => x?.type === "exit", { from: beforeStop[i] })));

    const marks = viewers.map((v) => v.mark());
    c.status("resume", await c.api.post(`/api/sessions/${s.id}/resume`, {}), 200);
    const fresh = await c.bootAfter(s.id, boots);
    c.eq("(setup) the resumed engine resumes the session's own engine id", fresh.resumeId, engineId);
    for (const [i, v] of viewers.entries()) {
      const label = `viewer ${i}`;
      const reset = await v.expect(c, `(3) ${label} is told to reset`, (x) => x?.type === "reset", { from: marks[i] });
      const resetAt = v.frames.indexOf(reset, marks[i]);
      const banner = await v.expect(c, `(5) ${label} receives the successor's own banner`, (x) => pidOf(x) === String(fresh.pid), { from: resetAt + 1 });
      const after = kinds(v.frames.slice(resetAt));
      c.eq(`(3)(4)(4b) ${label}: the control frames from the reset on are reset, then the engine id, then the pinned grid`, after.filter((x) => x.type !== "exit").slice(0, 3), [{ type: "reset" }, { type: "sessionId", id: engineId }, { type: "geometry", cols: 70, rows: 20 }]);
      c.check(`(5) ${label}: the successor's banner came after the reset on the same open socket`, v.frames.indexOf(banner) > resetAt && !v.closed, `closed=${JSON.stringify(v.closed)}`);
      c.eq(`(5) ${label}: the first engine's banner is not replayed after the reset`, v.frames.slice(resetAt + 1).filter((x) => pidOf(x) === String(oldPid)).length, 0);
      c.eq(`(6) ${label}: once the successor is up the viewer is not told the session exited`, after.filter((x) => x.type === "exit").length, 0);
    }
  }),
];
