// /ws/term contract the web e2e suite leans on: pinned geometry, a typed shell command's output, and following a session onto a respawned pty.
import { S } from "../lib/runner.mjs";
import { Feed } from "../lib/feed.mjs";
import { waitFor, wsProtocols } from "../lib/client.mjs";
import { bootsOfSession } from "../lib/engine-events.mjs";

const attach = async (c, id) => {
  const f = await new Feed(`${c.daemon.wsBase}/ws/term/${id}`, wsProtocols(c.daemon.token)).open();
  c.onDone(() => f.close());
  return f;
};
const text = (f, from = 0) => f.frames.slice(from).filter((x) => typeof x?.binary === "string").map((x) => x.binary).join("");

export default [
  S("e2e-terminal-pinned-geometry", "a viewer attached to a session is told the project's resolved pty grid, and a project override changes what the next attach is told", ["WS /ws/term/:sessionId", "PATCH /api/projects/:id/config"], async (c) => {
    const p = await c.project();
    const a = await c.agent(p.id);
    const s = await c.session(a.id);
    const f1 = await attach(c, s.id);
    const geo1 = await f1.next((x) => x?.type === "geometry", { what: "geometry frame" });
    c.eq("the default grid is the platform's 80x24", [geo1.cols, geo1.rows], [80, 24]);
    f1.close();
    c.status("pin a different grid on the project", await c.api.patch(`/api/projects/${p.id}/config`, { config: { pty: { cols: 60, rows: 16 } } }), 200);
    const s2 = await c.session((await c.agent(p.id)).id);
    const f2 = await attach(c, s2.id);
    const geo2 = await f2.next((x) => x?.type === "geometry", { what: "geometry frame on the new session" });
    c.eq("a session started after the override is pinned to it", [geo2.cols, geo2.rows], [60, 16]);
    c.check("the engine's output replays to the attached viewer", await waitFor(() => /Judge fake Claude Code/.test(text(f2)), { what: "replayed engine banner" }), text(f2).slice(0, 200));
  }),

  S("e2e-terminal-follows-respawn", "a viewer attached before a stop/resume receives a reset control frame and the new pty's bytes on the SAME socket", ["WS /ws/term/:sessionId", "POST /api/sessions/:id/stop", "POST /api/sessions/:id/resume"], async (c) => {
    const p = await c.project();
    const s = await c.session((await c.agent(p.id)).id);
    const f = await attach(c, s.id);
    const oldPid = s.boot().pid;
    const pidOf = (x) => (typeof x?.binary === "string" ? /judge-pid (\d+)/.exec(x.binary)?.[1] : undefined);
    await f.next((x) => pidOf(x) === String(oldPid), { what: "first pty banner carrying its own pid" });
    const mark = f.mark();
    c.status("stop", await c.api.post(`/api/sessions/${s.id}/stop`, {}), 200);
    await waitFor(async () => (await c.sessionRow(s.id))?.processState !== "live", { what: "session no longer live" });
    c.status("resume", await c.api.post(`/api/sessions/${s.id}/resume`, {}), 200);
    const reset = await f.expect(c, "reset control frame", (x) => x?.type === "reset", { from: mark });
    c.eq("a reset frame tells the viewer the pty respawned", reset, { type: "reset" });
    const resetAt = f.frames.indexOf(reset);
    const newBoot = await waitFor(() => bootsOfSession(c.fakeEvents(), s.id).filter((e) => e.pid !== oldPid).pop(), { what: "the respawned engine's boot record" });
    const banner = await f.expect(c, "a banner carrying the respawned engine's own pid after the reset", (x) => pidOf(x) === String(newBoot.pid), { from: resetAt + 1 });
    c.check("it arrived after the reset, on the same socket", f.frames.indexOf(banner) > resetAt && !f.closed, `closed=${JSON.stringify(f.closed)}`);
    c.eq("after the reset the old process's banner is never replayed", f.frames.slice(resetAt + 1).filter((x) => pidOf(x) === String(oldPid)).length, 0);
  }),

  S("e2e-terminal-shell-echo", "a plain shell spawned over REST streams a typed command's real output to a loopback viewer, and is listed until deleted", ["POST /api/terminals", "WS /ws/term/:sessionId", "DELETE /api/terminals/:id"], async (c) => {
    const p = await c.project();
    const def = await c.api.get("/api/terminals/default-shell");
    c.check("the host reports a default shell", typeof def.json?.command === "string" && def.json.command.length > 0, def.text);
    const made = await c.api.post("/api/terminals", { projectId: p.id, label: "judge shell" });
    c.status("spawn a shell", made, 201);
    c.eq("the shell row names its project's repo as cwd and its label", [made.json.cwd, made.json.label, made.json.alive], [p.repoPath, "judge shell", true]);
    c.onDone(async () => { await c.api.del(`/api/terminals/${made.json.id}`); });
    c.check("it is listed", (await c.api.get("/api/terminals")).json.some((t) => t.id === made.json.id), "not listed");
    const f = await attach(c, made.json.id);
    await f.next((x) => x?.type === "geometry", { what: "geometry frame for the shell" });
    const mark = f.mark();
    f.send({ type: "stdin", data: "node -e \"console.log('LJ'+(6*7))\"\r" });
    await waitFor(() => text(f, mark).includes("LJ42"), { timeoutMs: 30000, what: "the computed output LJ42 (the typed text only contains the expression)" });
    c.check("the output is the computed value, not an echo of what was typed", text(f, mark).includes("LJ42"), text(f, mark).slice(0, 300));
    c.status("delete the shell", await c.api.del(`/api/terminals/${made.json.id}`), 200);
    await waitFor(async () => !(await c.api.get("/api/terminals")).json.some((t) => t.id === made.json.id), { what: "shell gone from the list" }).catch(() => {}); // the check below is the assertion
    c.check("a deleted shell is no longer listed", !(await c.api.get("/api/terminals")).json.some((t) => t.id === made.json.id), "still listed");
    c.status("a terminal for an unknown project is a 404", await c.api.post("/api/terminals", { projectId: "00000000-0000-4000-8000-000000000000" }), 404);
    c.status("a terminal without a project is a 400", await c.api.post("/api/terminals", {}), 400);
  }),
];
