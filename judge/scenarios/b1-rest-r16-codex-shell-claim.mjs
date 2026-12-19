// B1 REST round 16, the shell-claim stop refusal (TS test codex-shell-claim-stop-refusal, card 71d08ea3): DELETE /api/terminals/<id> stops a host shell only, so on an agent
// session it is refused before the harness dispatch, for a codex session as for a claude one. The guard sits at the top of the pty host's stop, before any boot-ready state, so a
// codex-harness session whose engine binary is the judge's fake engine (LOOM_CODEX_BIN, CODEX_HOME in a temp dir so the real codex tree is never scanned) reaches it over REST.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { exited, rowOf } from "../lib/never-started.mjs";
import { own } from "../lib/runner.mjs";

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

export default [
  own("rest-a-terminal-stop-on-a-codex-agent-session-is-refused-and-a-real-shell-still-stops", "DELETE /api/terminals/<id> on a live codex-harness agent session answers ok but leaves the session and its engine alive, while the same route stops a real host shell and the ordinary session stop still stops the codex session", ["DELETE /api/terminals/:id", "POST /api/terminals", "POST /api/profiles", "POST /api/agents/:id", "POST /api/agents/:id/sessions", "POST /api/sessions/:id/stop", "GET /api/sessions"], async (c) => {
    const codexHome = path.join(c.daemon.root, "cx");
    fs.mkdirSync(codexHome, { recursive: true });
    c.daemon.extraEnv = { ...c.daemon.extraEnv, LOOM_CODEX_BIN: c.daemon.fakeClaude.bin, CODEX_HOME: codexHome };
    await c.daemon.restart();
    const project = await c.project();
    const profile = await c.api.post("/api/profiles", { name: c.uniq("cx"), harness: "codex" });
    c.status("a codex-harness profile", profile, 201);
    const agent = await c.agent(project.id, "Codex");
    c.status("the agent bound to it", await c.api.post(`/api/agents/${agent.id}`, { profileId: profile.json.id }), 200);

    const bootsBefore = c.fakeEvents().filter((e) => e.ev === "boot").length;
    const started = await c.api.post(`/api/agents/${agent.id}/sessions`, {});
    c.check("the codex session start is accepted", started.status === 200 || started.status === 201, `${started.status} ${started.text?.slice(0, 200)}`);
    const id = started.json?.id;
    const boot = await waitFor(() => c.fakeEvents().filter((e) => e.ev === "boot")[bootsBefore], { what: "the stand-in engine boot", timeoutMs: 20000 }).catch(() => null);
    c.check("(premise) the engine booted under the codex harness: its argv carries no claude settings flag", !!boot && !(boot.argv ?? []).includes("--settings"), JSON.stringify(boot?.argv?.slice(0, 6)));
    const liveRow = async () => (await c.api.get("/api/sessions")).json.find((x) => x.id === id);

    const del = await c.api.del(`/api/terminals/${id}`);
    c.eq("(1) the terminal-route stop on the codex session answers ok", [del.status, del.json], [200, { ok: true }]);
    const wentExited = await waitFor(async () => (await rowOf(c, id))?.processState === "exited", { what: "the codex session reading exited", timeoutMs: 4000 }).then(() => true, () => false);
    c.check("(1) the codex session never reads exited in the 4 s after the refused stop (a fixed window: a stop that must not happen has no event to wait for)", wentExited === false);
    const after = await liveRow();
    c.check("(1) the codex session is still a live row whose process state is not exited", typeof after?.processState === "string" && after.processState !== "exited", JSON.stringify({ processState: after?.processState }));
    c.check("(1) its engine process is alive after the refused stop", !!boot && alive(boot.pid), String(boot?.pid));

    const shell = await c.api.post("/api/terminals", { projectId: project.id, command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], label: "judge shell" });
    c.status("(2 control) a host shell", shell, 201);
    const shellDel = await c.api.del(`/api/terminals/${shell.json?.id}`);
    c.eq("(2 control) the same route answers ok for a real shell", [shellDel.status, shellDel.json], [200, { ok: true }]);
    const gone = await waitFor(async () => !(await c.api.get("/api/terminals")).json.some((t) => t.id === shell.json?.id), { what: "the shell leaving the terminal list", timeoutMs: 15000 }).catch(() => false);
    c.check("(2 control) the real shell is no longer listed", gone === true);

    const stop = await c.api.post(`/api/sessions/${id}/stop`, { mode: "hard" });
    c.eq("(3 control) the ordinary stop of the codex session answers ok", [stop.status, stop.json], [200, { ok: true }]);
    c.check("(3 control) the codex session row reads exited after it (read through the archive, a stopped session is archived on exit)", await exited(c, id, "the codex session exiting"));
    c.check("(3 control) and its engine process is gone", await waitFor(() => !alive(boot.pid), { what: "the engine exiting", timeoutMs: 20000 }).then(() => true, () => false));
  }),
];
