// A PRIVATE, per-spec Loom daemon (card 6ad95cfe) for a spec that must change daemon-wide state the shared
// `loomDaemon` fixture can't safely carry — e.g. deleting this daemon's own secret.key. On the shared worker
// daemon that would hand every concurrently-running or later spec a key-missing daemon that fails for a
// reason that isn't its own; here the damage is confined to a daemon nobody else ever talks to.
//
// SAFETY (same rules as fixtures/daemon.ts): a fresh mkdtemp LOOM_HOME and a sandboxed HOME/USERPROFILE,
// LOOM_PORT=0 (an OS-assigned free port, read back from the daemon's own listen line), the first-run marker
// PRE-STAMPED so no Setup Assistant (a real claude) ever starts, LOOM_DEV/LOOM_SCHEDULER_ENABLED off, and the
// boot log checked by assertNoRealClaudeSpawn. `stop()` kills only the child THIS launcher spawned, by its
// own handle, then removes its scratch dir.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoRealClaudeSpawn } from "./daemon";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
const DAEMON_INDEX = path.join(REPO_ROOT, "packages", "daemon", "dist", "index.js");
const WEB_DIST = path.join(REPO_ROOT, "packages", "web", "dist");
const PRESTAMP_SCRIPT = path.join(__dirname, "prestamp.mjs");

const LISTEN_TIMEOUT_MS = 45_000;
const POST_LISTEN_GRACE_MS = 1500;
/** `test.setTimeout` budget for a `beforeAll` that only starts this daemon. */
export const ISOLATED_DAEMON_BOOT_TIMEOUT_MS = 90_000;

export interface IsolatedDaemon {
  baseURL: string;
  /** This daemon's own LOOM_HOME — the ONLY home a spec using this launcher may touch. */
  loomHome: string;
  /** The sandboxed HOME; the daemon reads its user-level Claude settings from `.claude/settings.json` in it. */
  userHome: string;
  /** Card 9ccedbee's loopback write secret, read from this daemon's own home. */
  loopbackSecret: string;
  /** A fetch against this daemon that carries the loopback bearer on every call. */
  api: (url: string, init?: { method?: string; body?: unknown }) => Promise<Response>;
  log: () => string;
  /** Stop THIS daemon's child (by its own handle), run `beforeBoot` against the SAME home, and boot a fresh
   *  child on it. For state a daemon only reads at boot (e.g. merge-quarantine latch files). `baseURL`,
   *  `loopbackSecret` and `api` follow the new child; the home and its DB carry over. */
  restart: (beforeBoot?: (loomHome: string) => void | Promise<void>) => Promise<void>;
  stop: () => Promise<void>;
}

export async function startIsolatedDaemon(prefix: string): Promise<IsolatedDaemon> {
  if (!existsSync(DAEMON_INDEX) || !existsSync(path.join(WEB_DIST, "index.html"))) {
    throw new Error(`isolated daemon: build output missing (${DAEMON_INDEX} / ${WEB_DIST}) — run "pnpm build" first.`);
  }
  const scratch = mkdtempSync(path.join(tmpdir(), `loom-e2e-${prefix}-`));
  const loomHome = path.join(scratch, "home");
  const userHome = path.join(scratch, "userhome");
  mkdirSync(loomHome, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  execFileSync(process.execPath, [PRESTAMP_SCRIPT], { env: { ...process.env, LOOM_HOME: loomHome, LOOM_TEST: "1" }, stdio: "pipe", timeout: 20_000 });

  let log = "";
  let child: ChildProcess | null = null;

  const killChild = async (): Promise<void> => {
    const c = child;
    if (c && c.exitCode === null) {
      const exited = new Promise<void>((resolve) => c.once("exit", () => resolve()));
      try { c.kill(); } catch { /* already gone */ }
      await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 8_000))]);
    }
  };
  const stop = async (): Promise<void> => {
    await killChild();
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best-effort: Windows may hold a handle briefly */ }
  };

  const boot = async (): Promise<string> => {
    log = "";
    const c = spawn(process.execPath, [DAEMON_INDEX], {
      env: {
        ...process.env,
        // An inherited value would point the daemon past the sandboxed home, at the host's real Claude settings.
        CLAUDE_CONFIG_DIR: undefined,
        LOOM_HOME: loomHome, HOME: userHome, USERPROFILE: userHome,
        LOOM_PORT: "0", LOOM_WEB_DIST: WEB_DIST,
        LOOM_DEV: "0", LOOM_SCHEDULER_ENABLED: "0", LOOM_PYTHON_NO_PROVISION: "1", LOOM_SUPPRESS_USAGE_POLLER: "1", LOOM_TEST: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = c;
    c.stdout?.on("data", (d: Buffer) => { log += d.toString(); });
    c.stderr?.on("data", (d: Buffer) => { log += d.toString(); });
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`isolated daemon did not listen within ${LISTEN_TIMEOUT_MS}ms:\n${log}`)), LISTEN_TIMEOUT_MS);
      const onData = () => { const m = /listening on (https?:\/\/\S+)/.exec(log); if (m?.[1]) { clearTimeout(timer); resolve(m[1]); } };
      c.stdout?.on("data", onData);
      c.stderr?.on("data", onData);
      c.once("exit", (code) => { clearTimeout(timer); reject(new Error(`isolated daemon exited early (code ${code}):\n${log}`)); });
    });
    await new Promise((r) => setTimeout(r, POST_LISTEN_GRACE_MS));
    assertNoRealClaudeSpawn(log, "isolated daemon post-boot");
    return url;
  };

  const self = {} as IsolatedDaemon;
  const attach = async (): Promise<void> => {
    self.baseURL = await boot();
    self.loopbackSecret = readFileSync(path.join(loomHome, "gateway-loopback.key"), "utf8").trim();
  };
  try {
    await attach();
  } catch (err) {
    await stop();
    throw err;
  }

  self.loomHome = loomHome;
  self.userHome = userHome;
  self.api = (url, init) => fetch(self.baseURL + url, {
    method: init?.method ?? "GET",
    headers: { ...(init?.body === undefined ? {} : { "content-type": "application/json" }), authorization: `Bearer ${self.loopbackSecret}` },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  });
  self.log = () => log;
  self.stop = stop;
  self.restart = async (beforeBoot) => {
    await killChild();
    await beforeBoot?.(loomHome);
    await attach();
  };
  return self;
}
