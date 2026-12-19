import "./_guard.mjs"; // suite consistency (sets LOOM_TEST=1); this test touches no Db.
// Card 4d5e600a: EVERY launcher entry must refuse a loopback UNC LOOM_HOME that cannot be mapped to its local drive form
// BEFORE any write (no crash.log rotation, no pid record, no log): `loom start` (the foreground path an OS service runs as
// `loom start --no-open`), `loom start --detach`, `daemon-supervisor.mjs` (foreground, what `pnpm daemon:stable` runs) and
// `daemon-supervisor.mjs --detach`. Each is the REAL entry run as a subprocess with a hard bound; the LOOM_HOME it sees is a
// loopback-UNC spelling of a share that does not exist (hermeticSpawnEnv checks that), so it can never be the real home and
// nothing can be created under it. NO daemon is ever booted: a refusal exits in well under a second, and a regression would
// hit the home claim's own refusal (CLI) or the build step (supervisor) — both bounded and tree-killed by captured pid.
// Also: `homeOwnedByLiveDaemon` must RE-THROW the refusal rather than swallow it into "not owned".
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { reserveHermeticPort } from "./_hermetic-port.mjs";
import { hermeticSpawnEnv } from "./_hermetic-spawn-env.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOOM_CLI = path.join(__dirname, "..", "..", "..", "bin", "loom.mjs");
const SUPERVISOR_SCRIPT = path.join(__dirname, "..", "..", "..", "scripts", "daemon-supervisor.mjs");
const HARD_BOUND_MS = 20_000;

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

if (process.platform !== "win32") {
  console.log("SKIP  loopback UNC is a Windows concept; nothing to launch off win32.");
  await finishAndExit(0);
}

const UNC_HOME = "\\\\localhost\\no-such-share-4d5e600a\\x";
const home = mkdtempManaged("launcher-unc-");
const port = await reserveHermeticPort();
const emptyBin = mkdtempManaged("launcher-unc-bin-");
const listing = () => fs.readdirSync(home, { recursive: true }).map(String).sort().join("|");
hermeticSpawnEnv({ loomHome: home }); // creates the sandbox dirs (HOME / CODEX_HOME) once, so `before` already contains them
const before = listing();

// Runs a launcher entry with a hard bound; on timeout, tree-kills THAT captured pid (never by name or port).
function run(entry, args) {
  return new Promise((resolve) => {
    // The agent-session markers are removed: the scenario is the owner's OWN terminal, where c8986e40's agent refusal does not apply.
    const noMarkers = Object.fromEntries(["LOOM_WORKTREE", "LOOM_SCRATCH_DIR", "LOOM_PROJECT_WORK_DIR", "LOOM_DAEMON_HOME"].map((k) => [k, undefined]));
    // SAFETY NET: a PATH with no pnpm/turbo (just an empty dir + System32 for cmd.exe), so a launcher that regressed past its
    // refusal fails its `pnpm exec turbo build` step at once instead of building or booting a daemon.
    const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
    const noPnpmPath = [emptyBin, path.join(process.env.SystemRoot ?? "C:\\Windows", "System32")].join(path.delimiter);
    const env = hermeticSpawnEnv({ loomHome: home, unreachableUncHomeEnv: UNC_HOME, port, extra: { ...noMarkers, [pathKey]: noPnpmPath, LOOM_TEST: "1", LOOM_SUPPRESS_FIRST_RUN_LAUNCH: "1" } });
    const child = spawn(process.execPath, [entry, ...args], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "", err = "", settled = false;
    const startedAt = Date.now();
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    const timer = setTimeout(() => {
      if (settled) return;
      spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
    }, HARD_BOUND_MS);
    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, out, err, elapsedMs: Date.now() - startedAt, timedOut: Date.now() - startedAt >= HARD_BOUND_MS });
    });
  });
}

const entries = [
  ["loom start --no-open (foreground; the OS-service path)", LOOM_CLI, ["start", "--no-open", "--port", String(port)], /loom: refusing to start:/],
  ["loom start --detach --no-open", LOOM_CLI, ["start", "--detach", "--no-open", "--port", String(port)], /loom: refusing to start:/],
  ["daemon-supervisor.mjs (foreground; pnpm daemon:stable)", SUPERVISOR_SCRIPT, [], /\[supervisor\] refusing to start:/],
  ["daemon-supervisor.mjs --detach", SUPERVISOR_SCRIPT, ["--detach"], /\[supervisor\] refusing to start:/],
];
for (const [name, entry, args, prefix] of entries) {
  const r = await run(entry, args);
  check(`[${name}] exits 1`, r.code === 1);
  check(`[${name}] prints the launcher's own refusal with the actionable remedy`, prefix.test(r.err) && /Use the local path/.test(r.err));
  check(`[${name}] refused fast (${r.elapsedMs}ms) — it never reached a build, a daemon boot or a readiness wait`, !r.timedOut && r.elapsedMs < 10_000);
  // Measures ONLY the HOME / CODEX_HOME sandbox dir (the LOOM_HOME the child sees is the nonexistent share, which nothing can write to).
  check(`[${name}] the HOME/CODEX_HOME sandbox dir was not written to`, listing() === before);
}

// SOURCE ORDER (a refusal that moved below a write would still print the message but have written first): each refusal must
// textually precede the first write of its launcher.
{
  const cli = fs.readFileSync(LOOM_CLI, "utf8");
  const fgStart = cli.indexOf("async function startForeground(");
  const fg = cli.slice(fgStart, cli.indexOf("\n}\n", fgStart));
  const at = (src, needle) => src.indexOf(needle);
  check("[order] bin/loom.mjs startForeground: the refusal precedes resolveDaemonEntry and writeForegroundPidRecord",
    fgStart >= 0 && at(fg, "refuseUnmappableLoopbackHome()") >= 0 && at(fg, "refuseUnmappableLoopbackHome()") < at(fg, "resolveDaemonEntry()") && at(fg, "resolveDaemonEntry()") < at(fg, "writeForegroundPidRecord("));
  const sup = fs.readFileSync(SUPERVISOR_SCRIPT, "utf8");
  const refusal = at(sup, "loopbackUncRefusal(LOOM_HOME_RAW)");
  check("[order] scripts/daemon-supervisor.mjs: the top-level refusal precedes the pid-file write, the crash-log rotation and the log open",
    refusal >= 0 && refusal < at(sup, "fs.writeFileSync(SUPERVISOR_PID_PATH") && refusal < at(sup, "const rotated = rotateCrashlog()") && refusal < at(sup, "fs.openSync(SUPERVISOR_LOG_PATH"));
}

// The probe's refusal is never swallowed into fail-open: homeOwnedByLiveDaemon rethrows it.
{
  const { homeOwnedByLiveDaemon } = await import("../../../bin/loom.mjs");
  const daemonEntry = path.join(__dirname, "..", "dist", "index.js");
  const e = await homeOwnedByLiveDaemon(daemonEntry, UNC_HOME).then(() => null, (x) => x);
  check("[probe] homeOwnedByLiveDaemon rethrows the unmappable-loopback refusal (typed ELOOPBACKUNC), not null", e instanceof Error && e.code === "ELOOPBACKUNC");
  const ok = await homeOwnedByLiveDaemon(daemonEntry, home).then((v) => v, () => "threw");
  check("[probe] control: an ordinary, unheld temp home is still plain null", ok === null);
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
