// B1 REST round 2, the management CLI (TS test cli-update-no-pid-record, scenario A): inert against a stand-in daemon, an npm stand-in as the install seam, and a judge-owned home and port.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { freePort, tempDir } from "../lib/daemon.mjs";
import { homeEntries, listening, runCli } from "../lib/cli.mjs";
import { S } from "../lib/runner.mjs";

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

export default [
  S("cli-update-stops-a-daemon-with-no-pid-record-through-the-hook-and-goes-on-to-the-install", "loom update against a daemon that answers on the port, has no PID record and honours the shutdown hook stops it through the hook alone, says so, then reaches the npm install step with the channel's package spec; the install stand-in fails, so update exits 1 saying the daemon was not restarted, and nothing is listening afterwards and no PID record was written", ["loom update"], async (c) => {
    const home = tempDir("lj-cli-upd2-");
    const port = await freePort();
    const script = path.join(home, "gracefulstop.cjs");
    fs.writeFileSync(script, `const http = require("node:http");
http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/api/version") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ version: "0.0.0" })); return; }
  if (req.method === "POST" && req.url === "/internal/shutdown") { res.writeHead(202, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, stopping: true })); setTimeout(() => process.exit(0), 50); return; }
  res.writeHead(404).end();
}).listen(Number(process.env.STANDIN_PORT), "127.0.0.1", () => console.log("READY"));
`);
    const child = spawn(process.execPath, [script], { env: { ...process.env, STANDIN_PORT: String(port) }, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    c.onDone(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } fs.rmSync(home, { recursive: true, force: true }); });
    await new Promise((resolve, reject) => { child.stdout.on("data", (d) => { if (String(d).includes("READY")) resolve(); }); child.once("error", reject); child.once("exit", () => reject(new Error("stand-in exited before binding"))); });
    c.eq("(A) no PID file exists in this home", fs.existsSync(path.join(home, "daemon.pid")), false);
    c.eq("(A) the stand-in daemon is alive and answering before the update", [alive(child.pid), await listening(port)], [true, true]);

    const r = await runCli(["update"], { home, port });
    c.eq("(A) the stand-in daemon exited: it was stopped through the loopback hook, there being no PID to signal", alive(child.pid), false);
    c.check("(A) update says there is no usable PID record and that it stopped the daemon through the graceful hook", /no usable PID record/i.test(r.stdout) && /daemon stopped \(graceful, no PID record\)/i.test(r.stdout), r.stdout);
    c.eq("(A) update reached the install step exactly once", r.npmCalls.length, 1);
    c.check("(A) and asked for the stable channel's package spec", r.npmCalls[0]?.some((a) => /^loomctl@latest$/.test(a)), JSON.stringify(r.npmCalls));
    c.eq("(A) the failing install stand-in makes update exit 1 saying the daemon was not restarted", [r.code, /npm install failed \(exit 97\)/.test(r.stderr), /daemon was NOT restarted/i.test(r.stderr)], [1, true, true]);
    c.eq("(A) nothing is listening on the port afterwards: update started no daemon", await listening(port), false);
    c.eq("(A) the home holds no PID record and no daemon data", homeEntries(home).filter((n) => n !== "gracefulstop.cjs"), []);
  }),
];
