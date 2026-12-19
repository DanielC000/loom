#!/usr/bin/env node
// What the daemon does when its LOOM_PORT is already taken at boot (the freePort pick-then-close race): exit code, time to exit, stderr and crash.log.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { daemonChildEnv, daemonCommand, REPO_ROOT, tempDir } from "../lib/daemon.mjs";
import { writeFakeClaude } from "../fixtures/install-fake-claude.mjs";
import { scrubHome, scrubOwnOutput } from "../lib/scrub.mjs";

scrubOwnOutput();
const holder = net.createServer();
await new Promise((r) => holder.listen(0, "127.0.0.1", r));
const port = holder.address().port;
const root = tempDir("lj-");
const home = path.join(root, "h");
fs.mkdirSync(home, { recursive: true });
const env = daemonChildEnv(process.env, { LOOM_HOME: home, LOOM_PORT: String(port), LOOM_SCHEDULER_ENABLED: "0", LOOM_SUPPRESS_FIRST_RUN_LAUNCH: "1", LOOM_PYTHON_NO_PROVISION: "1", LOOM_CLAUDE_BIN: writeFakeClaude(path.join(root, "bin")).bin, HOME: root, USERPROFILE: root });
const [bin, ...args] = daemonCommand();
const child = spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, cwd: REPO_ROOT });
let out = "", err = "";
child.stdout.on("data", (c) => { out += c; });
child.stderr.on("data", (c) => { err += c; });
const t0 = Date.now();
const exit = await Promise.race([new Promise((r) => child.on("exit", (code, sig) => r({ code, sig }))), new Promise((r) => setTimeout(() => r("still running after 30 s"), 30000))]);
if (typeof exit === "string") child.kill();
console.log(`port ${port} held by the judge; daemon: ${JSON.stringify(exit)} after ${Date.now() - t0} ms`);
console.log(`stderr: ${scrubHome(err).slice(-600)}`);
console.log(`stdout tail: ${scrubHome(out).slice(-300)}`);
try { console.log(`crash.log: ${scrubHome(fs.readFileSync(path.join(home, "crash.log"), "utf8")).slice(0, 500)}`); } catch { console.log("no crash.log"); }
holder.close();
fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
