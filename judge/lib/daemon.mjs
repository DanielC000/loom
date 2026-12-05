import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { writeFakeClaude } from "../fixtures/install-fake-claude.mjs";
import { scrubGitEnv } from "./git-env.mjs";
import { installGitShim, withShimOnPath } from "./git-shim.mjs";
import { noteKillActivity } from "./teardown.mjs";
import { captureLegacyDb } from "./capture-legacy-db.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const JUDGE_ROOT = path.resolve(here, "..");
export const REPO_ROOT = path.resolve(JUDGE_ROOT, "..");

/** Split a command string into argv (supports "double"/'single' quotes) or accept a JSON array. */
export function parseCommand(s) {
  const t = s.trim();
  if (t.startsWith("[")) return JSON.parse(t);
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(t))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

export function defaultDaemonCommand() {
  return [process.execPath, path.join(REPO_ROOT, "packages", "daemon", "dist", "index.js")];
}

export function daemonCommand() {
  const env = process.env.JUDGE_DAEMON_CMD;
  return env ? parseCommand(env) : defaultDaemonCommand();
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export const realTmpdir = () => fs.realpathSync.native(os.tmpdir());

export function tempDir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(realTmpdir(), prefix)));
}

/** The daemon child's env: the host's, minus engine/Loom vars and hostile git vars, then `fixed` on top (so a scenario's own explicit env survives the scrub). */
export function daemonChildEnv(hostEnv, fixed) {
  const env = {};
  for (const [k, v] of Object.entries(scrubGitEnv(hostEnv))) {
    if (/^(LOOM_|CLAUDE|ANTHROPIC_|OPENAI_|CODEX_|AWS_BEARER)/.test(k)) continue;
    if (k.toUpperCase() === "NODE_ENV") continue; // the TS daemon's inTestMode() is also true on NODE_ENV=test, which would expose /internal/test/seed
    env[k] = v;
  }
  return Object.assign(env, fixed);
}

const START_PORT_RETRIES = 2;

export class DaemonProcess {
  /** `extraEnv`: per-scenario env on top of the hermetic contract (e.g. `LOOM_DEV: "1"` for the dev-only Platform home). */
  constructor(extraEnv = {}, { gitShim = false } = {}) {
    this.extraEnv = extraEnv;
    this.pickPort = freePort; // a seam for the occupied-port control
    this.wantGitShim = gitShim;
    this.gitShim = null;
    this.cmd = daemonCommand();
    this.loomHome = null;
    this.port = null;
    this.child = null;
    this.stderrTail = "";
    this.stdoutTail = "";
    this.stdoutAll = ""; // everything the daemon printed since this DaemonProcess was constructed, newest 4 MB: a line that scrolled out of stdoutTail is still found here
    this.exited = null;
    this.outLog = [];
    this.sandboxHome = null;
    this.fakeClaude = null;
  }
  get base() { return `http://127.0.0.1:${this.port}`; }
  get wsBase() { return `ws://127.0.0.1:${this.port}`; }
  get token() {
    return fs.readFileSync(path.join(this.loomHome, "gateway-loopback.key"), "utf8").trim();
  }

  /**
   * Boot the daemon on a free port. The port is picked and released BEFORE the daemon binds it, so another process (the other shard's daemon, a client socket)
   * can take it in between and the daemon exits 1 with EADDRINUSE (`occupied-port-probe.mjs` shows that exit); only that early exit is retried, on a new port.
   */
  async start() {
    for (let attempt = 0; ; attempt++) {
      try { return await this.startOnce(); } catch (e) {
        if (attempt >= START_PORT_RETRIES || !this.exited || !/daemon exited early/.test(e.message) || !/EADDRINUSE/.test(this.startOutput)) throw e;
        console.error(`[diag] daemon start retried: port ${this.port} was taken before the daemon bound it (attempt ${attempt + 1})`);
      }
    }
  }

  async startOnce() {
    this.startOutput = "";
    this.port = await this.pickPort();
    const root = this.root ?? tempDir("lj-"); // a restart keeps the same hermetic root (and so the same DB)
    if (this.root) captureLegacyDb(path.join(root, "h"));
    this.root = root;
    this.exited = null;
    this.loomHome = path.join(root, "h");
    this.sandboxHome = path.join(root, "u");
    fs.mkdirSync(this.loomHome, { recursive: true });
    fs.mkdirSync(this.sandboxHome, { recursive: true });
    this.fakeClaude ??= writeFakeClaude(path.join(root, "bin"));
    const env = daemonChildEnv(process.env, {
      LOOM_HOME: this.loomHome,
      LOOM_PORT: String(this.port),
      LOOM_SCHEDULER_ENABLED: "0",
      LOOM_SUPPRESS_FIRST_RUN_LAUNCH: "1",
      LOOM_PYTHON_NO_PROVISION: "1",
      LOOM_CLAUDE_BIN: this.fakeClaude.bin,
      HOME: this.sandboxHome,
      USERPROFILE: this.sandboxHome,
      JUDGE_FAKE_CLAUDE_LOG: path.join(root, "fake-claude.log"),
      ...this.extraEnv,
    });
    if (this.wantGitShim) {
      this.gitShim ??= installGitShim(path.join(root, "gs"));
      if (this.gitShim) Object.assign(env, withShimOnPath(env, this.gitShim.dir));
    }
    this.env = env;
    const [bin, ...args] = this.cmd;
    this.child = spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, cwd: REPO_ROOT });
    fs.writeFileSync(path.join(root, "daemon.pid"), String(this.child.pid)); // the fake engine follows this pid, never its own parent (the cmd shim on Windows)
    this.startedAt = Date.now();
    this.child.stderr.on("data", (c) => { this.stderrTail = (this.stderrTail + c).slice(-6000); this.startOutput += c; this.noteOut("err", c); });
    this.child.stdout.on("data", (c) => { this.stdoutTail = (this.stdoutTail + c).slice(-6000); this.stdoutAll = (this.stdoutAll + c).slice(-4_000_000); this.noteOut("out", c); });
    const pidFile = path.join(root, "daemon.pid");
    const daemonPid = String(this.child.pid);
    this.child.on("exit", (code, sig) => {
      this.exited = { code, sig };
      try { if (fs.readFileSync(pidFile, "utf8") === daemonPid) fs.rmSync(pidFile); } catch { /* already gone */ } // a reused pid must not keep the engines alive
    });
    await this.waitReady(60000);
    return this;
  }

  /** Timestamped daemon output, newest 4000 chunks: a failure dump needs WHEN the daemon said something, which the tails do not keep. */
  noteOut(stream, chunk) {
    const text = String(chunk);
    if (text.includes("[pty-reap]") || text.includes("[pty] exit")) noteKillActivity();
    this.outLog.push([Date.now(), stream, text]);
    if (this.outLog.length > 4000) this.outLog.splice(0, this.outLog.length - 4000);
  }

  async waitReady(timeoutMs) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (this.exited) throw new Error(`daemon exited early (${JSON.stringify(this.exited)}): ${this.stderrTail}`);
      if (fs.existsSync(path.join(this.loomHome, "gateway-loopback.key"))) {
        try {
          const r = await fetch(`${this.base}/api/version`, { signal: AbortSignal.timeout(2000) }); // a foreign listener on a stolen port may accept and never answer
          if (r.ok) return;
        } catch { /* not up yet */ }
      }
      await sleep(100);
    }
    throw new Error(`daemon not ready after ${timeoutMs}ms: ${this.stderrTail}`);
  }

  /** Simulate a crash: kill ONLY our captured child (no graceful handlers), keep LOOM_HOME, boot again. */
  async crashAndRestart() {
    try { this.child.kill("SIGKILL"); } catch { /* gone */ }
    const t0 = Date.now();
    while (!this.exited && Date.now() - t0 < 10000) await sleep(100);
    await sleep(1500); // let the OS release the sqlite handle and the dead PTY's children exit
    await this.start();
  }

  /**
   * Run `fn` while the judge-owned engine binary cannot be launched: the file `LOOM_CLAUDE_BIN` names is moved aside, so the daemon's engine spawn throws
   * SYNCHRONOUSLY (nothing is live, no exit event will ever follow) for a spawn or resume made inside `fn`. Layout-independent: it touches only the fixture's
   * own bin dir, never the daemon's home or data. Engines already running keep running; the file is always put back, even when `fn` throws.
   */
  async whileEngineCannotStart(fn) {
    const bin = this.fakeClaude.bin;
    const aside = `${bin}.off`;
    fs.renameSync(bin, aside);
    try { return await fn(); } finally { fs.renameSync(aside, bin); }
  }

  /**
   * SIGKILL the daemon (no graceful handlers), hand the stopped home's DB to `edit(db)` through a writable handle, then boot the same home again.
   * Only OUR captured child is killed. The fake engines poll daemon.pid every 500 ms and exit when it is gone or names another pid, so the 1.5 s pause (as in
   * `crashAndRestart`) leaves them time to exit before the new daemon's pid is written, and the scenario runner's own teardown still fails the scenario if one survives.
   */
  async killEditStart(edit) {
    try { this.child.kill("SIGKILL"); } catch { /* gone */ }
    const t0 = Date.now();
    while (!this.exited && Date.now() - t0 < 10000) await sleep(100);
    if (!this.exited) throw new Error("the daemon did not die after SIGKILL");
    await sleep(1500);
    const { DatabaseSync } = (await import("node:sqlite"));
    const db = new DatabaseSync(path.join(this.loomHome, "loom.db"));
    try { await edit(db); } finally { db.close(); }
    await this.start();
  }

  /** Graceful stop that keeps LOOM_HOME, then boot again on a NEW port over the same data. */
  async restart() {
    await this.stop({ keep: true });
    await this.start();
  }

  /** Stop the daemon: graceful POST /internal/shutdown, then wait; kill only OUR captured child on timeout. */
  async stop({ keep = false } = {}) {
    if (!keep) await this.gitShim?.killHolders();
    if (!this.child) return;
    if (!this.exited) {
      try {
        await fetch(`${this.base}/internal/shutdown`, { method: "POST", headers: { authorization: `Bearer ${this.token}` } });
      } catch { /* already down */ }
      const t0 = Date.now();
      while (!this.exited && Date.now() - t0 < 15000) await sleep(100);
      if (!this.exited) { try { this.child.kill(); } catch { /* gone */ } await sleep(500); }
    }
    if (!keep) { try { fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* best-effort */ } }
  }
}
