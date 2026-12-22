// SHARED TEST HELPER (card dcc09144) — the ONE way a test builds the env for a child that launches the
// daemon entry (dist/index.js), the CLI (bin/loom.mjs) or the supervisor (scripts/daemon-supervisor*.mjs).
//
// WHY: those launchers resolve `LOOM_HOME` (default `os.homedir()/.loom`) and mutate its DB on boot. An
// env that inherits `process.env` and sets only LOOM_HOME is one lost key away from the owner's REAL home,
// and it never sandboxes the home directory itself. This builds the child env with BOTH an explicit,
// os.tmpdir()-confined LOOM_HOME AND a sandboxed home dir (HOME/USERPROFILE/HOMEDRIVE+HOMEPATH), so even
// a lost LOOM_HOME resolves to scratch. `daemon-spawn-hermetic-home-guard.mjs` fails any launcher spawn
// that does not build its env here.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Resolve the nearest EXISTING ancestor through realpath and re-append the not-yet-created tail, so a
// home that does not exist yet compares on the same footing as os.tmpdir() (macOS /var -> /private/var).
function realish(p) {
  let cur = path.resolve(p);
  const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(cur), ...tail); } catch { /* not there (yet) */ }
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(p);
    tail.unshift(path.basename(cur));
    cur = parent;
  }
}
function underTmp(p) {
  const norm = (x) => { const r = x.replace(/[\\/]+$/, ""); return process.platform === "win32" ? r.toLowerCase() : r; };
  const t = norm(realish(os.tmpdir())), r = norm(realish(p));
  return r === t || r.startsWith(t + path.sep);
}

/**
 * @param {object} o
 * @param {string} o.loomHome - the child's LOOM_HOME; MUST be under os.tmpdir() (throws otherwise).
 * @param {string} [o.loomHomeEnv] - the LOOM_HOME VALUE the child sees, when a test must prove behaviour on an
 *   explicit/aliased home (a junction, a stamped home) that is NOT the sandbox root; also must be under
 *   os.tmpdir(). Default: `loomHome`. (`loomHome` stays the sandbox root: where HOME/CODEX_HOME sandboxes live.)
 * @param {string} [o.unreachableUncHomeEnv] - ONLY for a test of the loopback-UNC refusal (card 4d5e600a): the LOOM_HOME VALUE
 *   as `\\localhost\<share>\…` / `\\127.0.0.1\<share>\…` where `<share>` does NOT exist on this host (checked here), so it
 *   can never be the real home and nothing can be created under it. Takes precedence over `loomHomeEnv`; the sandbox
 *   root (HOME/CODEX_HOME) stays `loomHome`.
 * @param {number|string} [o.port] - LOOM_PORT for the child.
 * @param {Record<string, string|undefined>} [o.extra] - further env (an `undefined` value deletes the key).
 * @param {boolean} [o.keepHome] - leave HOME/USERPROFILE ambient. ONLY for the files in the guard's
 *   KEEP_HOME_ALLOWLIST, whose real, authenticated `claude` spawn needs the owner's ~/.claude credentials.
 */
export function hermeticSpawnEnv({ loomHome, loomHomeEnv, unreachableUncHomeEnv, port, extra = {}, keepHome = false }) {
  if (!loomHome || !underTmp(loomHome)) throw new Error(`hermeticSpawnEnv: loomHome must be under os.tmpdir(), got ${JSON.stringify(loomHome)}`);
  if (loomHomeEnv !== undefined && !underTmp(loomHomeEnv)) throw new Error(`hermeticSpawnEnv: loomHomeEnv must be under os.tmpdir(), got ${JSON.stringify(loomHomeEnv)}`);
  if (unreachableUncHomeEnv !== undefined) {
    const m = /^\\\\(?:localhost|127\.0\.0\.1)\\([^\\]+)\\/i.exec(unreachableUncHomeEnv);
    if (!m || /^[a-z]\$$/i.test(m[1]) || fs.existsSync(`\\\\localhost\\${m[1]}\\`)) {
      throw new Error(`hermeticSpawnEnv: unreachableUncHomeEnv must be a loopback UNC spelling of a share that does not exist, got ${JSON.stringify(unreachableUncHomeEnv)}`);
    }
  }
  const env = { ...process.env, LOOM_HOME: unreachableUncHomeEnv ?? loomHomeEnv ?? loomHome };
  // A launched daemon on a fresh home would otherwise auto-launch a REAL first-run claude session (card 8c87d719).
  // Default it off; a test that deliberately wants the launch passes `extra: { LOOM_SUPPRESS_FIRST_RUN_LAUNCH: undefined }`.
  env.LOOM_SUPPRESS_FIRST_RUN_LAUNCH = "1";
  // CODEX_HOME is sandboxed in EVERY mode (incl. keepHome): a booting daemon's archiveOldCodexRollouts would
  // otherwise MOVE the owner's real >3-day-old ~/.codex/sessions rollouts into the temp home, which the test
  // then deletes. Only HOME has to stay ambient for claude auth. `extra.CODEX_HOME` overrides.
  env.CODEX_HOME = path.join(loomHome, ".codex-sandbox");
  fs.mkdirSync(env.CODEX_HOME, { recursive: true });
  if (!keepHome) {
    // INSIDE loomHome so the caller's own cleanup of that dir removes the sandbox too (no sibling leak).
    const userHome = path.join(loomHome, ".userhome-sandbox");
    fs.mkdirSync(userHome, { recursive: true });
    env.HOME = userHome;
    env.USERPROFILE = userHome;
    const parsed = path.parse(userHome);
    env.HOMEDRIVE = parsed.root.replace(/[\\/]+$/, "");
    env.HOMEPATH = userHome.slice(parsed.root.length - 1);
  }
  if (port !== undefined) env.LOOM_PORT = String(port);
  for (const [k, v] of Object.entries(extra)) { if (v === undefined) delete env[k]; else env[k] = v; }
  return env;
}
