import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A timed-out install or build stops its whole process tree before provisioning returns (card ba498d47).
//
// HERMETIC: fake managers on PATH that start a REAL grandchild and record its pid, no network. Only pids
// those fakes recorded are signalled, and each sleeper ends by itself after a minute.
// NOT covered: a real manager; a descendant that leaves the tree and closes the pipes it inherited.
// Run: 1) pnpm build, 2) node packages/daemon/test/provision-timeout-tree.mjs
import fs from "node:fs";
import path from "node:path";
import { mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("loom-provtree-home-");
const base = mkdtempManaged("loom-provtree-");

// `mode.txt` in the worktree says what the manager does: `hang` (a child of its own), `orphan` (a grandchild
// whose parent has exited, so no tree kill finds it, still holding the output pipes) or `leave` (start
// something with no pipes and exit 0).
const FAKE = `
import fs from "node:fs";
import { spawn } from "node:child_process";
const [name, ...argv] = process.argv.slice(2);
// the exact questions asked before an install (provision-npmrc.mjs covers them); any other run is logged below
const question = name + " " + argv.filter((arg, i) => i > 0 || arg !== "--ignore-workspace").join(" ");
if (question === "yarn --version") { console.log("1.22.22"); process.exit(0); }
if (["pnpm config get modules-dir", "pnpm config get virtual-store-dir", "pnpm config get lockfile-dir", "pnpm config get workspace-dir", "yarn config get yarn-offline-mirror"].includes(question)) {
  console.log("undefined");
  process.exit(0);
}
fs.appendFileSync("calls.log", [name, ...argv].join(" ") + "\\n");
const mode = fs.readFileSync("mode.txt", "utf8");
const phase = argv.includes("build") ? "build" : "install";
if (mode.startsWith("build-") && phase === "install") process.exit(0);
const sleeper = "require('fs').appendFileSync('pids.log', process.pid + '\\\\n'); setTimeout(() => {}, 60000);";
if (mode.endsWith("hang")) {
  spawn(process.execPath, ["-e", sleeper], { stdio: "inherit" });
  setTimeout(() => {}, 60000);
} else if (mode === "orphan") {
  const parent = "require('child_process').spawn(process.execPath, ['-e', " + JSON.stringify(sleeper) + "], "
    + "{ detached: true, stdio: 'inherit', windowsHide: true }).unref();";
  spawn(process.execPath, ["-e", parent], { stdio: "inherit" });
  setTimeout(() => {}, 60000);
} else {
  const child = spawn(process.execPath, ["-e", sleeper], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
  const started = setInterval(() => { if (fs.existsSync("pids.log")) { clearInterval(started); process.exit(0); } }, 20);
}
`;
const bin = path.join(base, "bin");
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, "fake.mjs"), FAKE);
for (const name of ["npm", "pnpm", "yarn"]) {
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(bin, `${name}.cmd`), `@"${process.execPath}" "${path.join(bin, "fake.mjs")}" ${name} %*\r\n`);
  } else {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n"${process.execPath}" "${path.join(bin, "fake.mjs")}" ${name} "$@"\n`, { mode: 0o755 });
  }
}
const home = path.join(base, "home");
fs.mkdirSync(home);
for (const key of ["HOME", "USERPROFILE", "LOCALAPPDATA", "XDG_CONFIG_HOME", "PREFIX"]) process.env[key] = home;
for (const key of Object.keys(process.env)) {
  if (/^(yarn_|npm_config_workspace_dir$)/i.test(key)) delete process.env[key];
}
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;

const { provisionWorktreeDeps, stopInstallTree } = await import("../dist/git/worktrees.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const read = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };
const started = [];
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// On POSIX the pipes close when a killed process lets go of them, and it may then still be exiting, or a zombie nobody
// has reaped yet: kill(pid, 0) answers for both. So "gone" is waited for, briefly; the sleeper lives 60 s, so one that
// was not killed still fails. Windows stays strict.
const GONE_WITHIN_MS = process.platform === "win32" ? 0 : 2_000;
async function gone(pid) {
  const until = Date.now() + GONE_WITHIN_MS;
  while (alive(pid) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 25));
  return !alive(pid);
}

const LOCKFILE = { pnpm: "pnpm-lock.yaml", npm: "package-lock.json", yarn: "yarn.lock" };
async function run(manager, mode, deps) {
  const dir = path.join(base, `${manager}-${mode}`);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, LOCKFILE[manager]), "");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "wt", private: true, workspaces: ["packages/*"] }));
  if (manager === "pnpm") fs.writeFileSync(path.join(dir, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  fs.writeFileSync(path.join(dir, "mode.txt"), mode);
  const lines = [];
  const { log, error } = console;
  console.log = console.error = (...args) => { lines.push(args.join(" ")); };
  const from = Date.now();
  try {
    await provisionWorktreeDeps(dir, deps);
  } finally {
    Object.assign(console, { log, error });
  }
  const elapsed = Date.now() - from;
  const pids = read(path.join(dir, "pids.log")).split("\n").filter(Boolean).map(Number);
  started.push(...pids);
  return { log: lines.join("\n"), calls: read(path.join(dir, "calls.log")).trim().split("\n"), pids, elapsed };
}

// long enough for two or three node processes to start on a loaded host
const TIMEOUT_MS = 8_000;

try {
  for (const [manager, mode, deps, command] of [
    ["npm", "hang", { timeoutMs: TIMEOUT_MS }, "npm ci"],
    ["pnpm", "hang", { timeoutMs: TIMEOUT_MS }, "pnpm install --frozen-lockfile --prefer-offline"],
    ["yarn", "build-hang", { buildTimeoutMs: TIMEOUT_MS }, "yarn install --immutable|yarn build"],
  ]) {
    const { log, calls, pids } = await run(manager, mode, deps);
    check(`${manager} ${mode}: the grandchild started (control)`, pids.length === 1);
    check(`${manager} ${mode}: it is dead when provisioning returns`, pids.length === 1 && await gone(pids[0]));
    check(`${manager} ${mode}: logged as timed out with the tree killed`, log.includes("process tree killed"));
    // for npm this also says the `npm install` fallback never started
    check(`${manager} ${mode}: nothing else was run (${calls.join(", ")})`, calls.join("|") === command);
  }

  {
    const { log, calls, pids, elapsed } = await run("npm", "orphan", { timeoutMs: TIMEOUT_MS });
    check("orphan: the unreachable grandchild started and is still alive (control)", pids.length === 1 && alive(pids[0]));
    check(`orphan: provisioning still returns, within the kill's own bound (${elapsed}ms)`, elapsed < TIMEOUT_MS + 20_000);
    check("orphan: the log says the tree could not be confirmed dead", log.includes("could not be confirmed dead"));
    check("orphan: no fallback beside it", calls.join("|") === "npm ci");
  }

  // the shell is not killed while the tree kill is still running: `taskkill /T` reads the tree through it
  for (const late of [true, false]) {
    let finish;
    const killing = late ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve();
    const signals = [];
    const child = { kill: (signal) => signals.push(signal), stdout: { destroy() {} }, stderr: { destroy() {} }, unref() {} };
    const from = Date.now();
    const gone = await stopInstallTree(child, new Promise(() => {}), () => killing, 200);
    const label = late ? "tree kill still running at the bound" : "tree kill over, child not closed";
    check(`${label}: reported unconfirmed, within the bound (${Date.now() - from}ms)`, gone === false && Date.now() - from < 5_000);
    if (late) {
      check(`${label}: the shell is left alone`, signals.length === 0);
      finish();
      await killing;
    }
    await new Promise((resolve) => setImmediate(resolve));
    check(`${label}: once the tree kill is over the shell is killed`, signals.join() === "SIGKILL");
  }

  {
    const { log, pids } = await run("pnpm", "leave", { build: async () => ({ ok: true }) });
    check("a normal exit: the install succeeded", log.includes("[worktree:provision:OK]"));
    check("a normal exit: what the install left running is not killed", pids.length === 1 && alive(pids[0]));
  }
} finally {
  for (const pid of started) if (alive(pid)) process.kill(pid, "SIGKILL");
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL PASS");
process.exit(failures ? 1 : 0);
