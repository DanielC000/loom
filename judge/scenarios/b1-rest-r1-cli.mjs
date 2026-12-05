// B1 REST round 1, CLI rows: the `loom` management CLI driven as a black box (TS tests cli-args, cli-channel, cli-print-url, cli-stop-auth). Every run gets a judge-owned LOOM_HOME and
// LOOM_PORT (lib/cli.mjs): the host's own install and its default port are never touched. Every run is also structurally inert (lib/cli.mjs): an npm stand-in is first on PATH and is the CLI's install seam, no first-run launch may start an engine, and the cases assert that nothing was installed and nothing listens.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { freePort, tempDir } from "../lib/daemon.mjs";
import { homeEntries, listening, npmCalls, npmResolvesToTheGuard, runCli } from "../lib/cli.mjs";
import { S } from "../lib/runner.mjs";

const lines = (t) => t.split(/\r?\n/);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; } };

const STANDIN = `
const http = require("node:http");
const SECRET = process.env.STANDIN_SECRET;
http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/api/version") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ version: "0.0.0" })); return; }
  if (req.method === "POST" && req.url === "/internal/shutdown") {
    const auth = req.headers.authorization || "NONE";
    console.log("AUTH=" + auth);
    if (auth === "Bearer " + SECRET) { res.writeHead(202, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, stopping: true })); setTimeout(() => process.exit(0), 50); }
    else { res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "unauthorized" })); }
    return;
  }
  res.writeHead(404).end();
}).listen(0, "127.0.0.1", function () { console.log("PORT=" + this.address().port); });
`;

export default [
  S("cli-parses-its-arguments-and-refuses-bad-ones", "loom --help and -h list the commands, --version and -v print the daemon's version, and an unknown command or flag, a port outside 1-65535 or not a number, and an unknown or empty update channel exit 2 with a message naming the problem and nothing on stdout", ["loom CLI arguments"], async (c) => {
    const home = tempDir("lj-cli-");
    c.onDone(() => fs.rmSync(home, { recursive: true, force: true }));
    const port = await freePort();
    const run = (...args) => runCli(args, { home, port });
    for (const flag of ["--help", "-h"]) {
      const r = await run(flag);
      const l = lines(r.stdout);
      c.check(`${flag} exits 0 and prints the usage and every command`, r.code === 0 && l.some((x) => x.startsWith("Usage: loom")) && ["start", "stop", "status", "restart", "open", "update"].every((cmd) => l.some((x) => x.trimStart().startsWith(`${cmd} `))), `${r.code} ${r.stdout.slice(0, 300)}`);
    }
    const version = (await c.api.get("/api/version")).json.version;
    for (const flag of ["--version", "-v"]) {
      const r = await run(flag);
      c.eq(`${flag} prints the daemon's own version alone`, [r.code, r.stdout.trim(), r.stderr], [0, version, ""]);
    }
    const bad = [
      [["bogus"], "bogus"], [["start", "--frob"], "--frob"], [["start", "--port", "abc"], "invalid port"], [["start", "--port", "70000"], "invalid port"], [["start", "-p", "0"], "invalid port"],
      [["service"], "requires an action"], [["service", "bogus"], "unknown service action 'bogus'"],
      [["update", "--channel", "bogus"], "invalid channel"], [["update", "--channel="], "invalid channel"], [["update", "--channel=nightly"], "invalid channel"],
    ];
    for (const [args, needle] of bad) {
      const r = await runCli(args, { home, port, timeoutMs: 20000 });
      c.check(`loom ${args.join(" ")} installed nothing (the npm stand-ins recorded no call), exited on its own and left nothing in its data directory (no PID record, database or log: no daemon boot began)`, r.npmCalls.length === 0 && !r.timedOut && homeEntries(home).length === 0, `${JSON.stringify(r.npmCalls)} timedOut=${r.timedOut} home=${JSON.stringify(homeEntries(home))}`);
      c.check(`loom ${args.join(" ")} exits 2 with nothing on stdout and a message naming it`, r.code === 2 && r.stdout === "" && r.stderr.startsWith("loom: ") && r.stderr.includes(needle), `${r.code} ${JSON.stringify(r.stdout)} ${JSON.stringify(r.stderr)}`);
    }
    c.check("and nothing listens on the port after the refused starts", !(await listening(port)));
    const strayHome = tempDir("lj-cli-stray-");
    c.onDone(() => fs.rmSync(strayHome, { recursive: true, force: true }));
    fs.writeFileSync(path.join(strayHome, "daemon.pid"), "{}");
    c.check("control: the data-directory check sees a PID record a run left behind", homeEntries(strayHome).join() === "daemon.pid");
    const cut = await runCli(["status"], { home: strayHome, port, timeoutMs: 1 });
    c.check("control: a run that outlasts its budget is reported as timed out with no exit code, not as a refusal", cut.timedOut === true && cut.code === null, JSON.stringify([cut.timedOut, cut.code]));
    c.check("a port refusal states the allowed range", (await run("start", "--port", "70000")).stderr.includes("1-65535"));
    c.check("a channel refusal states the allowed channels", (await run("update", "--channel", "bogus")).stderr.includes("stable | beta"));

    const probeHome = tempDir("lj-cli-probe-");
    c.onDone(() => fs.rmSync(probeHome, { recursive: true, force: true }));
    c.check("control precondition: `npm` looked up by name from the CLI's environment is the recording stand-in", npmResolvesToTheGuard(probeHome));
    const seam = await run("update");
    c.check("negative control: a valid `loom update` (the case that would install) is caught by the install seam and fails with its install refusal", seam.code === 1 && seam.npmCalls.length === 1 && seam.npmCalls[0].includes("loomctl@latest") && seam.stderr.includes("npm install failed"), `${seam.code} ${JSON.stringify(seam.npmCalls)} ${seam.stderr}`);
    const viaPath = await runCli(["update", "--channel", "beta"], { home: probeHome, port, env: { LOOM_TEST: "0" } });
    c.check("negative control: with the seam off the same case reaches `npm i -g` by name and the PATH stand-in catches it", viaPath.code === 1 && viaPath.npmCalls.length === 1 && viaPath.npmCalls[0].join(" ") === "i -g loomctl@beta", `${viaPath.code} ${JSON.stringify(viaPath.npmCalls)}`);
    c.check("and neither control started a daemon", !(await listening(port)));
  }),

  S("cli-resolves-its-port-from-the-home-env-file-when-the-environment-names-none", "with LOOM_PORT absent from the environment, loom open --print-url builds its URL from the LOOM_PORT line of the data directory's .env file, and a LOOM_PORT in the environment wins over that file", [], async (c) => {
    const home = tempDir("lj-cli-env-");
    c.onDone(() => fs.rmSync(home, { recursive: true, force: true }));
    fs.writeFileSync(path.join(home, "gateway-loopback.key"), "env-file-secret");
    fs.writeFileSync(path.join(home, ".env"), "LOOM_PORT=5123\n");
    const fromFile = await runCli(["open", "--print-url"], { home, port: 4999, env: { LOOM_PORT: null } });
    c.eq("the port comes from the .env file", [fromFile.code, fromFile.stdout.trim()], [0, "http://127.0.0.1:5123/?token=env-file-secret"]);
    const fromEnv = await runCli(["open", "--print-url"], { home, port: 4999 });
    c.eq("a LOOM_PORT in the environment wins over the file", [fromEnv.code, fromEnv.stdout.trim()], [0, "http://127.0.0.1:4999/?token=env-file-secret"]);
  }),

  S("cli-open-print-url-prints-the-credential-url-only-on-request", "loom open --print-url prints exactly one line, the tokenized URL for the chosen host and port with the token URL-encoded, and warns on stderr that it is a live credential, refuses any host but 127.0.0.1 and localhost with exit 2, exits 1 with nothing on stdout when the credential is missing or unreadable, and loom status never prints the token", ["loom open --print-url", "loom status"], async (c) => {
    const home = tempDir("lj-cli-");
    c.onDone(() => fs.rmSync(home, { recursive: true, force: true }));
    const SECRET = "s3cr3t-TOKEN_0123456789abcdef";
    fs.writeFileSync(path.join(home, "gateway-loopback.key"), `${SECRET}\n`);
    const port = await freePort();
    const run = (args, h = home) => runCli(args, { home: h, port });

    const r = await run(["open", "--print-url", "--port", "5000"]);
    c.eq("it prints the tokenized URL alone on stdout", [r.code, r.stdout.trim()], [0, `http://127.0.0.1:5000/?token=${SECRET}`]);
    c.eq("as exactly one line", lines(r.stdout.trimEnd()).length, 1);
    c.check("stderr warns that it is a live credential", r.stderr.includes("WARNING") && r.stderr.includes("credential"), r.stderr);
    c.check("and never carries the token", !r.stderr.includes(SECRET));
    const named = await run(["open", "--print-url", "--host", "localhost", "--port=4400"]);
    c.eq("--host localhost with --port=", [named.code, named.stdout.trim()], [0, `http://localhost:4400/?token=${SECRET}`]);
    const eqHost = await run(["open", "--print-url", "--host=127.0.0.1", "-p", "4317"]);
    c.eq("--host=127.0.0.1 with -p", [eqHost.code, eqHost.stdout.trim()], [0, `http://127.0.0.1:4317/?token=${SECRET}`]);
    for (const host of ["::1", "[::1]", "my-box.example.com", "fe80::1%eth0", "10.0.0.5", "LOCALHOST", "evil.com/path", "a@b.com", "a.com:80", "http://a.com", "", "-a.com", "a.com?x=1", "a.com#f", "a b", "a.com\n", "a..com", "[a.com]", "a.com/", "%41.com", "::1]", "h.example"]) {
      const b = await run(["open", "--print-url", "--host", host]);
      c.check(`--host ${JSON.stringify(host)} exits 2 with nothing on stdout, the secret kept out of stderr, and a message that says only 127.0.0.1 or localhost are allowed`, b.code === 2 && b.stdout === "" && !b.stderr.includes(SECRET) && /127\.0\.0\.1 or localhost/.test(b.stderr), `${b.code} ${JSON.stringify(b.stdout)} ${JSON.stringify(b.stderr)}`);
    }
    c.eq("a host without --print-url is refused", (await run(["open", "--host", "localhost"])).code, 2);
    c.eq("--print-url on another command is refused", [(await run(["start", "--print-url"])).code, (await run(["--print-url"])).code], [2, 2]);
    c.eq("a missing --host value is refused", (await run(["open", "--print-url", "--host"])).code, 2);
    c.eq("a bad port is refused", [(await run(["open", "--print-url", "--port", "0"])).code, (await run(["open", "--print-url", "--port", "x"])).code], [2, 2]);

    const odd = tempDir("lj-cli-");
    c.onDone(() => fs.rmSync(odd, { recursive: true, force: true }));
    fs.writeFileSync(path.join(odd, "gateway-loopback.key"), "a b&c#d\n");
    c.eq("the token is URL-encoded", (await run(["open", "--print-url", "--port", "1234"], odd)).stdout.trim(), "http://127.0.0.1:1234/?token=a%20b%26c%23d");
    const empty = tempDir("lj-cli-");
    c.onDone(() => fs.rmSync(empty, { recursive: true, force: true }));
    const none = await run(["open", "--print-url", "--port", "1234"], empty);
    c.check("no credential file: exit 1, nothing on stdout, the message says so", none.code === 1 && none.stdout === "" && none.stderr.includes("no access credential"), `${none.code} ${none.stderr}`);
    fs.mkdirSync(path.join(empty, "gateway-loopback.key"));
    const unreadable = await run(["open", "--print-url", "--port", "1234"], empty);
    c.check("an unreadable credential: exit 1, nothing on stdout, an honest read error rather than 'start the daemon'", unreadable.code === 1 && unreadable.stdout === "" && unreadable.stderr.includes("could not read") && unreadable.stderr.includes("EISDIR") && !unreadable.stderr.includes("start the daemon"), unreadable.stderr);

    const live = await run(["open", "--print-url", "--port", String(c.daemon.port)], c.daemon.loomHome);
    c.eq("against a real daemon's data directory it prints that daemon's own credential URL", live.stdout.trim(), `http://127.0.0.1:${c.daemon.port}/?token=${encodeURIComponent(c.daemon.token)}`);

    const srv = http.createServer((req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ version: "9.9.9" })); });
    await new Promise((res) => srv.listen(port, "127.0.0.1", res));
    const up = await run(["status"]);
    await new Promise((res) => srv.close(res));
    c.check("status of a running daemon exits 0 and says running", up.code === 0 && up.stdout.includes("running") && up.stdout.includes("9.9.9"), `${up.code} ${up.stdout}`);
    c.check("and never prints the token", !up.stdout.includes(SECRET) && !up.stderr.includes(SECRET) && !up.stdout.includes("token="));
    const down = await run(["status"]);
    c.check("status with nothing listening exits 1 and never prints the token", down.code === 1 && !down.stdout.includes(SECRET) && !down.stderr.includes(SECRET), `${down.code} ${down.stdout} ${down.stderr}`);
  }),

  S("cli-stop-presents-the-loopback-secret-and-falls-back-to-a-signal-when-refused", "loom stop sends the loopback secret as a bearer credential on POST /internal/shutdown, reports a graceful stop and removes its PID file when the daemon accepts it, and when the daemon refuses it with 401 says so and still ends the recorded process", ["loom stop", "POST /internal/shutdown"], async (c) => {
    const home = tempDir("lj-cli-");
    const port = await freePort();
    const SECRET = "judge-cli-stop-secret-0123456789abcdef";
    const script = path.join(home, "standin.cjs");
    fs.writeFileSync(script, STANDIN);
    const children = [];
    c.onDone(() => { for (const ch of children) { try { ch.kill("SIGKILL"); } catch { /* gone */ } } fs.rmSync(home, { recursive: true, force: true }); });
    const standIn = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script], { env: { ...process.env, STANDIN_SECRET: SECRET }, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
      children.push(child);
      let buf = "";
      const state = { child, port: 0, auth: () => { const m = /AUTH=(.*)/.exec(buf); return m ? (m[1].trim() === "NONE" ? null : m[1].trim()) : undefined; } };
      child.stdout.on("data", (d) => { buf += d; const m = /PORT=(\d+)/.exec(buf); if (m && !state.port) { state.port = Number(m[1]); resolve(state); } });
      child.once("error", reject);
      child.once("exit", () => { if (!state.port) reject(new Error("stand-in daemon exited before binding")); });
    });
    const record = (s) => fs.writeFileSync(path.join(home, "daemon.pid"), JSON.stringify({ pid: s.child.pid, port: s.port, url: `http://127.0.0.1:${s.port}`, entry: script, version: "0.0.0", startedAt: new Date().toISOString() }, null, 2) + "\n");
    const gone = async (pid) => { for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100)); return !alive(pid); };

    fs.writeFileSync(path.join(home, "gateway-loopback.key"), SECRET);
    const a = await standIn();
    record(a);
    const ra = await runCli(["stop"], { home, port });
    c.eq("the daemon was presented exactly the bearer secret", a.auth(), `Bearer ${SECRET}`);
    c.eq("the stand-in really exited (a graceful shutdown, not only an acknowledgement)", await gone(a.child.pid), true);
    c.check("the CLI exits 0 and reports a graceful stop", ra.code === 0 && ra.stdout.includes("stopped (graceful)"), `${ra.code} ${ra.stdout} ${ra.stderr}`);
    c.eq("the PID file is removed", fs.existsSync(path.join(home, "daemon.pid")), false);

    fs.rmSync(path.join(home, "gateway-loopback.key"), { force: true });
    const b = await standIn();
    record(b);
    c.eq("precondition: the second stand-in is alive", alive(b.child.pid), true);
    const rb = await runCli(["stop"], { home, port });
    c.eq("with no secret on disk no credential header is presented", b.auth(), null);
    c.check("the CLI says the daemon rejected its credential (401)", rb.stderr.includes("rejected our stop credential (401)"), rb.stderr);
    c.eq("the fallback ended the recorded process", await gone(b.child.pid), true);
    c.eq("and the CLI still exits 0", rb.code, 0);
  }),

  S("cli-update-refuses-while-a-daemon-with-no-pid-record-will-not-stop", "loom update against a daemon that answers on the port, has no PID record and ignores the shutdown hook exits 1 refusing to update and naming the still-running daemon, never reaches the npm install step and never signals the daemon", [], async (c) => {
    const home = tempDir("lj-cli-upd-");
    const port = await freePort();
    const script = path.join(home, "neverstops.cjs");
    fs.writeFileSync(script, `const http = require("node:http");
http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/api/version") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ version: "0.0.0" })); return; }
  res.writeHead(404).end();
}).listen(Number(process.env.STANDIN_PORT), "127.0.0.1", () => console.log("READY"));
`);
    const child = spawn(process.execPath, [script], { env: { ...process.env, STANDIN_PORT: String(port) }, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    c.onDone(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } fs.rmSync(home, { recursive: true, force: true }); });
    await new Promise((resolve, reject) => { child.stdout.on("data", (d) => { if (String(d).includes("READY")) resolve(); }); child.once("error", reject); child.once("exit", () => reject(new Error("stand-in exited before binding"))); });
    c.eq("no PID file exists in this home", fs.existsSync(path.join(home, "daemon.pid")), false);
    c.eq("the stand-in daemon is alive before the update", alive(child.pid), true);
    const r = await runCli(["update"], { home, port });
    c.eq("update exits non-zero", r.code, 1);
    c.check("it says it is refusing and names the still-running daemon", /refusing to update/i.test(r.stderr) && /still running/i.test(r.stderr), r.stderr);
    c.eq("it never reached the npm install step (no npm stand-in call was recorded)", r.npmCalls, []);
    c.eq("the stand-in daemon was never signalled and is still alive", alive(child.pid), true);
  }),

  S("cli-stop-identifies-a-daemon-launched-through-a-cmd-shim", "on Windows a stand-in daemon launched through a hand-written .cmd shim whose directory prefix doubles the path separator in its live command line, with its own PID record and a shutdown hook that always answers 401, is identified by loom stop, reported as refused with 401, ended by the signal fallback and exit 0", [], async (c) => {
    if (process.platform !== "win32") { c.skip("the cmd-shim launched stand-in daemon", "cmd shims and their doubled path separator exist only on Windows"); return; }
    const home = tempDir("lj-cli-shim-");
    const port = await freePort();
    const script = path.join(home, "standin.cjs");
    fs.writeFileSync(script, `const http = require("node:http"); const fs = require("node:fs"); const path = require("node:path");
const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/api/version") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ version: "0.0.0" })); return; }
  if (req.method === "POST" && req.url === "/internal/shutdown") { res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "unauthorized" })); return; }
  res.writeHead(404).end();
});
server.listen(0, "127.0.0.1", () => {
  const p = server.address().port;
  fs.writeFileSync(path.join(process.env.LOOM_HOME, "daemon.pid"), JSON.stringify({ pid: process.pid, port: p, url: "http://127.0.0.1:" + p, entry: process.argv[1], version: "0.0.0", startedAt: new Date().toISOString() }) + "\\n");
  console.log("READY=" + JSON.stringify({ pid: process.pid, argv1: process.argv[1] }));
});
`);
    const shim = path.join(home, "standin-shim.cmd");
    fs.writeFileSync(shim, `@ECHO off\r\n"node"  "%~dp0\\standin.cjs" %*\r\n`);
    let info = null;
    const wrapper = spawn("cmd.exe", ["/c", shim], { env: { ...process.env, LOOM_HOME: home }, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    c.onDone(() => { try { wrapper.kill("SIGKILL"); } catch { /* gone */ } if (info && alive(info.pid)) { try { process.kill(info.pid, "SIGKILL"); } catch { /* gone */ } } fs.rmSync(home, { recursive: true, force: true }); });
    info = await new Promise((resolve, reject) => { let buf = ""; wrapper.stdout.on("data", (d) => { buf += d; const m = /READY=(\{.*\})/.exec(buf); if (m) resolve(JSON.parse(m[1])); }); wrapper.once("error", reject); wrapper.once("exit", () => reject(new Error("shim exited before ready"))); });
    c.eq("the stand-in daemon is alive before the stop", alive(info.pid), true);
    const live = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${info.pid}").CommandLine`], { encoding: "utf8", windowsHide: true }).stdout.trim();
    c.check("sanity: the live command line carries the doubled separator around the shim's own directory", /\\\\standin\.cjs/i.test(live), live);
    c.check("sanity: the recorded entry, as the process itself reports it, has a single separator there", !/\\\\standin\.cjs/i.test(info.argv1), info.argv1);
    const r = await runCli(["stop"], { home, port });
    c.check("loom stop identifies the shim-launched stand-in and does not refuse it as unverified", !/does not confirm it as the loom daemon/i.test(r.stderr), r.stderr);
    c.eq("the stand-in process is stopped", await (async () => { for (let i = 0; i < 100 && alive(info.pid); i++) await new Promise((x) => setTimeout(x, 100)); return !alive(info.pid); })(), true);
    c.check("loom stop reports the 401 rejection and falls back to a signal", /rejected our stop credential \(401\)/i.test(r.stderr), r.stderr);
    c.eq("loom stop exits 0", r.code, 0);
  }),
];
