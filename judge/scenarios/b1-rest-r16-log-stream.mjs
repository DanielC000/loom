// B1 REST round 16, a session whose on-disk log cannot be opened (TS test pty-log-stream-error): the failure costs that session only its log, never the daemon or the session.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const LOG_ERROR = /log stream error — disabling this session's on-disk log \(session continues\)/;

const SHELL_LOG_ERROR = /log stream error/;

export default [
  own("rest-a-host-shell-whose-log-cannot-be-opened-keeps-running-and-the-daemon-survives", "when the daemon's logs directory is replaced by a file, a host shell started afterwards is still accepted and stays listed alive, the daemon stays up and answers, it reports the failed log, and a shell started with the logs directory back gets its log file (the shell leg of the TS test, which spawns a shell, where the agent scenario below drives an agent session)", ["POST /api/terminals", "GET /api/terminals", "DELETE /api/terminals/:id", "GET /api/version"], async (c) => {
    const logs = path.join(c.daemon.loomHome, "logs");
    const aside = path.join(c.daemon.root, "logs-aside");
    const project = await c.project();
    fs.renameSync(logs, aside);
    fs.writeFileSync(logs, "not a directory");
    const pid = c.daemon.child.pid;
    const shellArgs = { projectId: project.id, command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], label: "judge shell" };

    const started = await c.api.post("/api/terminals", shellArgs).catch((e) => ({ status: 0, text: String(e) }));
    c.eq("(1) the shell start is accepted although its log cannot be opened", started.status, 201);
    const id = started.json?.id;
    const reported = await waitFor(() => SHELL_LOG_ERROR.test(c.daemon.stdoutAll + c.daemon.stderrTail), { what: "the shell log failure report", timeoutMs: 15000 }).catch(() => false);
    const listed = async () => (await c.api.get("/api/terminals").catch(() => ({ json: [] }))).json.find((t) => t.id === id);
    c.eq("(3) the shell is still listed alive after its log broke", (await listed())?.alive, true);
    c.eq("(4) the daemon process is still the one that was running", [c.daemon.exited, c.daemon.child.pid], [null, pid]);
    c.eq("(4) and it still answers", (await c.api.get("/api/version").catch(() => ({ status: 0 }))).status, 200);
    c.check("(5, premise) the failure was induced: the daemon reports the shell's log stream error", reported === true, (c.daemon.stdoutAll + c.daemon.stderrTail).slice(-300));
    c.status("(cleanup) the shell stops", await c.api.del(`/api/terminals/${id}`), 200);

    fs.rmSync(logs, { force: true });
    fs.renameSync(aside, logs);
    const second = await c.api.post("/api/terminals", shellArgs);
    c.status("(control) a shell started with the logs directory back", second, 201);
    const file = path.join(logs, `${second.json?.id}.log`);
    c.check("(control) its log file exists", await waitFor(() => fs.existsSync(file), { what: "the shell log file", timeoutMs: 10000 }).catch(() => false) === true, file.replace(c.daemon.loomHome, "<home>"));
    await c.api.del(`/api/terminals/${second.json?.id}`);
  }),

  own("rest-a-session-whose-log-cannot-be-opened-keeps-running-and-the-daemon-survives", "when the daemon's logs directory is replaced by a file, a session started afterwards is still accepted and reaches ready, the daemon stays up and answers, it reports that it disabled that session's log, and a session started with the logs directory back gets its log file", ["POST /api/agents/:id/sessions", "GET /api/sessions", "GET /api/version"], async (c) => {
    const logs = path.join(c.daemon.loomHome, "logs");
    const aside = path.join(c.daemon.root, "logs-aside");
    const project = await c.project();
    const agent = await c.agent(project.id);
    fs.renameSync(logs, aside);
    fs.writeFileSync(logs, "not a directory");
    const pid = c.daemon.child.pid;

    const started = await c.api.post(`/api/agents/${agent.id}/sessions`, { role: "plain" }).catch((e) => ({ status: 0, text: String(e) }));
    c.check("(1) the session start is accepted although its log cannot be opened", started.status === 200 || started.status === 201, `${started.status} ${started.text?.slice(0, 200)}`);
    const id = started.json?.id;
    const reported = id ? await waitFor(() => LOG_ERROR.test(c.daemon.stdoutAll + c.daemon.stderrTail), { what: "the log failure report", timeoutMs: 15000 }).catch(() => false) : false;
    const ready = id ? await waitFor(async () => (await c.api.get("/api/sessions")).json.find((x) => x.id === id)?.reachedReadyAt, { what: "the session ready", timeoutMs: 30000 }).catch(() => null) : null;
    c.check("(3) the session still reaches ready", !!ready, String(ready));
    c.eq("(4) the daemon process is still the one that was running", [c.daemon.exited, c.daemon.child.pid], [null, pid]);
    c.eq("(4) and it still answers", (await c.api.get("/api/version").catch(() => ({ status: 0 }))).status, 200);
    c.check("(5, premise) the failure was induced: the daemon reports it disabled that session's on-disk log", reported === true, (c.daemon.stdoutAll + c.daemon.stderrTail).slice(-300));

    fs.rmSync(logs, { force: true });
    fs.renameSync(aside, logs);
    const second = await c.session(agent.id);
    const file = path.join(logs, `${second.id}.log`);
    c.check("(control) with the logs directory back a new session's log file exists", fs.existsSync(file), file.replace(c.daemon.loomHome, "<home>"));
  }),
];
