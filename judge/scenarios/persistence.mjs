// Durability scenarios: each runs on its OWN daemon so it can stop and restart it over the same LOOM_HOME.
import { waitFor } from "../lib/client.mjs";
import { own as S } from "../lib/runner.mjs";


export default [
  S("persist-restart-keeps-state", "projects, agents, tasks and config survive a graceful daemon restart", ["SQLite durability", "graceful shutdown"], async (c) => {
    const p = await c.project(c.uniq("durable"));
    const a = await c.agent(p.id, "Keeper");
    const t = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "survives", priority: "p0" })).json;
    await c.api.post(`/api/tasks/${t.id}`, { columnKey: "in_progress" });
    const oldPort = c.daemon.port;
    await c.daemon.restart();
    c.check("restart served from a fresh process on a new port", c.daemon.port !== oldPort);
    c.check("project still listed", (await c.api.get("/api/projects")).json.some((x) => x.id === p.id));
    c.check("agent still listed", (await c.api.get(`/api/projects/${p.id}/agents`)).json.some((x) => x.id === a.id && x.name === "Keeper"));
    const again = (await c.api.get(`/api/tasks/${t.id}`)).json;
    c.eq("task column and priority persisted", [again.columnKey, again.priority], ["in_progress", "p0"]);
  }),

  S("persist-graceful-shutdown-exit", "POST /internal/shutdown stops the process cleanly with exit code 0", ["POST /internal/shutdown"], async (c) => {
    const d = c.daemon;
    const noAuth = await c.api.post("/internal/shutdown", {}, { auth: false });
    c.status("shutdown without the loopback secret is refused", noAuth, 401);
    const r = await c.api.post("/internal/shutdown", {});
    c.status("shutdown accepted", r, 202);
    c.eq("the ack body says it is stopping", r.json, { ok: true, stopping: true });
    await waitFor(() => d.exited, { what: "daemon process exit", timeoutMs: 20000 });
    c.eq("clean exit code (not the supervisor's restart sentinel 75)", d.exited.code, 0);
  }),

  S("persist-crash-keeps-session-resumable", "after a crash (kill, no graceful handlers) the session and its engine id survive and a manual resume relaunches the engine", ["crash durability", "POST /api/sessions/:id/resume"], async (c) => {
    const p = await c.project();
    const a = await c.agent(p.id);
    const s = await c.session(a.id);
    const engineId = s.row.engineSessionId;
    const before = c.fakeEvents().filter((e) => e.ev === "boot").length;
    await c.daemon.crashAndRestart();
    const rows = (await c.api.get("/api/sessions")).json;
    const archived = (await c.api.get("/api/archived-sessions")).json?.items ?? [];
    const row = [...rows, ...archived].find((x) => x.id === s.id);
    c.check("the session row survived the crash", !!row);
    c.eq("with its engine id intact", row?.engineSessionId, engineId);
    c.check("boot reconcile does not auto-resume a plain session: it leaves the row archived", !rows.some((x) => x.id === s.id) && !!row?.archivedAt, JSON.stringify(row && [row.processState, row.archivedAt]));
    c.eq("the crashed session reads exited and resumable", [row?.processState, row?.resumability], ["exited", "resumable"]);
    c.status("a manual resume brings it back", await c.api.post(`/api/sessions/${s.id}/resume`, {}), 200);
    await waitFor(() => c.fakeEvents().filter((e) => e.ev === "boot").length > before, { what: "engine relaunched", timeoutMs: 40000 });
    const boot = c.fakeEvents().filter((e) => e.ev === "boot").pop();
    c.eq("relaunched with --resume <same engine id>", boot.argv[boot.argv.indexOf("--resume") + 1], engineId);
  }),
];
