// `loom status` names a standing pause (card b4256302). Runs the real bin/loom.mjs against a stub daemon on loopback.
import "./_guard.mjs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { hermeticSpawnEnv } from "./_hermetic-spawn-env.mjs";

useOwnLoomHome("cli-pause-");
const loomHome = process.env.LOOM_HOME;
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "bin", "loom.mjs");

let failures = 0;
const check = (name, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"} - ${name}${cond ? "" : ` :: ${JSON.stringify(detail)}`}`);
  if (!cond) failures++;
};

let status; // what the stub answers on /api/orchestration/status
const server = http.createServer((req, res) => {
  if (req.url === "/api/version") return res.end(JSON.stringify({ version: "9.9.9" }));
  if (req.url === "/api/orchestration/status" && status !== undefined) return res.end(status);
  res.statusCode = 404;
  res.end();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

const run = () => new Promise((resolve) => {
  const child = spawn(process.execPath, [BIN, "status", "--port", String(port)], { env: hermeticSpawnEnv({ loomHome, port: "" }), stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  child.on("close", (code) => resolve({ code, out }));
});

status = JSON.stringify({ pausedScopes: [], pauses: [], unsaved: false });
let r = await run();
check("not paused: running, and nothing about a pause", r.code === 0 && r.out.includes("running") && !/PAUSED|SAVED/.test(r.out), r);

status = JSON.stringify({ pauses: [{ scope: "global", since: "2026-01-02T03:04:05.000Z" }, { scope: "m1", since: null, unreadable: true }], unsaved: true });
r = await run();
check("paused: names each scope and its age", r.out.includes("PAUSED for every project, since 2026-01-02T03:04:05.000Z") && r.out.includes("PAUSED for manager m1, since an unknown time (the stored pause could not be read)"), r);
check("paused: says when it is not saved, exit code unchanged", r.out.includes("NOT SAVED") && r.code === 0, r);
check("paused: says how to lift each, the web app only for the global pause",
  r.out.includes("lift it with Resume in the web app.") && !r.out.includes('{"scope":"global"}')
    && r.out.includes('lift it the way it was set: POST /api/orchestration/resume {"scope":"m1"}, which needs the daemon\'s own secret.'), r);
check("paused: never names where the secret is", !/secret\.key|gateway-loopback|x-loom|\.loom[\\/]/i.test(r.out), r);

for (const [name, body] of [["no such route", undefined], ["not JSON", "<html>"]]) {
  status = body;
  r = await run();
  check(`${name}: status still reports running`, r.code === 0 && r.out.includes("v9.9.9") && !r.out.includes("PAUSED"), r);
}

server.close();
await finishAndExit(failures === 0 ? 0 : 1);
