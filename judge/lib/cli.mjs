import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { parseCommand, REPO_ROOT } from "./daemon.mjs";

/** The management CLI under test: `JUDGE_CLI_CMD` (a command line or a JSON array), else this checkout's `bin/loom.mjs`. */
export function cliCommand() {
  const env = process.env.JUDGE_CLI_CMD;
  return env ? parseCommand(env) : [process.execPath, path.join(REPO_ROOT, "bin", "loom.mjs")];
}

const GUARD_DIR = "judge-npm-guard";
const RECORDER = `require("node:fs").appendFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)) + "\\n"); process.exit(97);\n`;

/**
 * Puts an `npm` stand-in under `<home>/judge-npm-guard`: a recorder that appends its argv to `calls.log` and exits 97, as `npm` and `npm.cmd`
 * for a shell lookup and as the node script the CLI's own install seam is pointed at. Nothing the CLI runs can reach a real npm through
 * either route.
 */
function installNpmGuard(home) {
  const dir = path.join(home, GUARD_DIR);
  const log = path.join(dir, "calls.log");
  const recorder = path.join(dir, "record.cjs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(recorder, RECORDER);
  fs.writeFileSync(log, "");
  const node = process.execPath;
  fs.writeFileSync(path.join(dir, "npm"), `#!/bin/sh\nexec "${node}" "${recorder}" "${log}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "npm.cmd"), `@echo off\r\n"${node}" "${recorder}" "${log}" %*\r\n`);
  return { dir, log, recorder };
}

/** The argv of every npm call the stand-ins recorded under this home. */
export function npmCalls(home) {
  const log = path.join(home, GUARD_DIR, "calls.log");
  return fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
}

/** Runs `npm` by name through a shell, as the CLI does, with the stand-in first on PATH: true when the stand-in answered (exit 97) and recorded it. */
export function npmResolvesToTheGuard(home) {
  installNpmGuard(home);
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const before = npmCalls(home).length;
  const r = spawnSync("npm", ["--judge-probe"], { env: { ...process.env, [pathKey]: `${path.join(home, GUARD_DIR)}${path.delimiter}${process.env[pathKey] ?? ""}` }, shell: true, windowsHide: true });
  return r.status === 97 && npmCalls(home).length === before + 1;
}

/** What a CLI run left in its home besides the judge's own npm stand-ins: a refused command must leave nothing (no PID record, no database, no log). */
export function homeEntries(home) {
  return fs.readdirSync(home).filter((n) => n !== GUARD_DIR).sort();
}

/** True when something accepts a TCP connection on the loopback port. */
export function listening(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("error", () => resolve(false));
  });
}

/**
 * Run the CLI once and collect its output. The environment is scrubbed of everything the host's own install could leak in, and `LOOM_HOME` and
 * `LOOM_PORT` are always set to the caller's: the CLI must never see the owner's real data directory or the default daemon port.
 * Every run is also structurally inert: an npm stand-in is first on PATH and is the CLI's install seam (`LOOM_TEST` and `LOOM_TEST_NPM_INSTALL_CMD`,
 * set on purpose after the LOOM_ scrub), and no first-run launch may start an engine. The result carries `npmCalls`, what the stand-ins recorded
 * during this run, so a case can assert that nothing tried to install. A run that outlasts `timeoutMs` is killed and resolves with `timedOut: true` and a
 * null exit code, so a command that should have refused and instead kept running is a failed check, not a thrown error.
 */
export function runCli(args, { home, port, env = {}, timeoutMs = 60000, guardRoot = home }) {
  if (!home || !port) throw new Error("runCli needs the judge's own home and port");
  const [bin, ...base] = cliCommand();
  const guard = installNpmGuard(guardRoot);
  const clean = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(LOOM_|CLAUDE|ANTHROPIC_|OPENAI_|CODEX_|AWS_BEARER)/.test(k)) clean[k] = v;
  const pathKey = Object.keys(clean).find((k) => k.toLowerCase() === "path") ?? "PATH";
  clean[pathKey] = `${guard.dir}${path.delimiter}${clean[pathKey] ?? ""}`;
  const before = npmCalls(guardRoot).length;
  return new Promise((resolve, reject) => {
    const childEnv = { ...clean, LOOM_HOME: home, LOOM_PORT: String(port), LOOM_TEST: "1", LOOM_TEST_NPM_INSTALL_CMD: JSON.stringify([process.execPath, guard.recorder, guard.log]), LOOM_SUPPRESS_FIRST_RUN_LAUNCH: "1", ...env };
    for (const [k, v] of Object.entries(childEnv)) if (v === null) delete childEnv[k]; // an explicit null removes a variable
    const child = spawn(bin, [...base, ...args], { env: childEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: timedOut ? null : code, timedOut, stdout, stderr, npmCalls: npmCalls(guardRoot).slice(before) }); });
  });
}
