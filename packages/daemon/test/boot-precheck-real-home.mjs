import "./_guard.mjs"; // suite consistency (sets LOOM_TEST=1)
// Card dcc09144 — a daemon booted from inside a Loom agent session must refuse a REAL Loom home BEFORE any
// write to it (src/boot-precheck.ts, the first statement of main() in index.ts).
//
// (1) the pure decision table (markers x home x opt-in x stamp), using the SHARED canonicaliser
//     (bin/lib/canonical-home.mjs via home-lock's loader) on both sides;
// (1b) junction / 8.3 short-name / `\\?\` spellings of the real home are still the real home — and the
//     weaker path.resolve+lowercase comparison this file used to rely on is shown to MISS the junction
//     (negative control: the case is detectable, so a green here is not vacuous);
// (1c) the default-real-home target is the OS ACCOUNT's home, not the env-derived one;
// (2) a REAL `dist/index.js` process with an agent marker whose LOOM_HOME equals the daemon-home stamp (a
//     custom real home) — both spelled directly and through a junction: exits 1, names the opt-in, and
//     leaves the target UNTOUCHED (no dir, no db);
// (3) NEGATIVE CONTROL for (2): the SAME env with the opt-in set DOES boot and DOES create loom.db there, so
//     the "untouched" observation in (2) is proven able to see a write, and the refusal is what stops it;
// (4) the same markers with an explicit temp LOOM_HOME (and a stamp naming a DIFFERENT home) boot normally.
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { hermeticSpawnEnv } from "./_hermetic-spawn-env.mjs";
import { reserveHermeticPort } from "./_hermetic-port.mjs";
import { waitUntil } from "./_wait.mjs";

useOwnLoomHome("loom-boot-precheck-");
const { checkRealHomeInAgentSession, ALLOW_REAL_HOME_IN_SESSION_ENV, AGENT_SESSION_ENV_MARKERS, DAEMON_HOME_STAMP_ENV, accountHomeDir } = await import("../dist/boot-precheck.js");
const { loadCanonicalLoomHome } = await import("../dist/home-lock.js");
const { prestampFirstRunMarker } = await import("./_first-run-prestamp.mjs");
const canonical = await loadCanonicalLoomHome();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON = path.join(__dirname, "..", "dist", "index.js");
let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// The weaker comparison this precheck used before it adopted the shared canonicaliser (kept ONLY as the
// negative-control canonicaliser below).
const weakNorm = (p) => { const r = path.resolve(p).replace(/[\\/]+$/, ""); return process.platform === "win32" ? r.toLowerCase() : r; };

// ── (1) pure table ──
{
  const home = process.platform === "win32" ? "C:\\Users\\u" : "/home/u";
  const real = path.join(home, ".loom");
  const run = (env, loomHome) => checkRealHomeInAgentSession({ env, homeDir: home, loomHome, canonicalize: canonical }).refuse;
  for (const m of AGENT_SESSION_ENV_MARKERS) check(`marker ${m} + real default home -> refuse`, run({ [m]: "x" }, real) === true);
  check("no marker + real default home -> boot (the owner's own terminal)", run({}, real) === false);
  check("empty-string marker is not a marker", run({ LOOM_WORKTREE: "" }, real) === false);
  check("marker + a different (temp) LOOM_HOME -> boot", run({ LOOM_WORKTREE: "x" }, path.join(os.tmpdir(), `loom-x-${process.pid}`)) === false);
  check("marker + real home + opt-in=1 -> boot", run({ LOOM_WORKTREE: "x", [ALLOW_REAL_HOME_IN_SESSION_ENV]: "1" }, real) === false);
  check("marker + real home + opt-in=0 -> still refuse", run({ LOOM_WORKTREE: "x", [ALLOW_REAL_HOME_IN_SESSION_ENV]: "0" }, real) === true);
  check("trailing separator / path form of the real home is still the real home", run({ LOOM_WORKTREE: "x" }, real + path.sep) === true);
  if (process.platform === "win32") check("win32 comparison is case-insensitive", run({ LOOM_WORKTREE: "x" }, "c:\\USERS\\u\\.LOOM") === true);
  else check("posix comparison is case-sensitive", run({ LOOM_WORKTREE: "x" }, "/home/U/.loom") === false);
  const msg = checkRealHomeInAgentSession({ env: { LOOM_WORKTREE: "x" }, homeDir: home, loomHome: real, canonicalize: canonical }).message;
  check("the refusal message names the opt-in env", msg.includes(ALLOW_REAL_HOME_IN_SESSION_ENV));

  // custom real home, via the daemon-home stamp
  const custom = process.platform === "win32" ? "D:\\data\\my-loom" : "/srv/my-loom";
  check("marker + LOOM_HOME == the daemon-home stamp (a CUSTOM real home) -> refuse", run({ LOOM_WORKTREE: "x", [DAEMON_HOME_STAMP_ENV]: custom }, custom) === true);
  check("...stamp compared canonically (trailing separator)", run({ LOOM_WORKTREE: "x", [DAEMON_HOME_STAMP_ENV]: custom }, custom + path.sep) === true);
  check("marker + a temp LOOM_HOME + a stamp naming a DIFFERENT home -> boot", run({ LOOM_WORKTREE: "x", [DAEMON_HOME_STAMP_ENV]: custom }, path.join(os.tmpdir(), `elsewhere-${process.pid}`)) === false);
  check("stamp alone (no marker) never refuses", run({ [DAEMON_HOME_STAMP_ENV]: custom }, custom) === false);
  check("custom home + marker + opt-in=1 -> boot", run({ LOOM_WORKTREE: "x", [DAEMON_HOME_STAMP_ENV]: custom, [ALLOW_REAL_HOME_IN_SESSION_ENV]: "1" }, custom) === false);
}

// ── (1b) junction / 8.3 / \\?\ spellings of the real home ──
{
  const root = mkdtempManaged("loom-bpc-alias-");
  const fakeHome = path.join(root, "LongDirectoryNameForPrecheck");
  const realLoom = path.join(fakeHome, ".loom");
  fs.mkdirSync(realLoom, { recursive: true });
  const env = { LOOM_WORKTREE: "x" };
  // identity is OFF here: this block compares the string canonicalisers (the file-identity layer is tested in boot-precheck-unc-alias.mjs)
  const run = (loomHome, canon) => checkRealHomeInAgentSession({ env, homeDir: fakeHome, loomHome, canonicalize: canon, identityOf: null }).refuse;
  check("(1b) sanity: the plain spelling of the real home refuses (shared canonicaliser)", run(realLoom, canonical) === true);

  const junction = path.join(root, "link-to-loom");
  fs.symlinkSync(realLoom, junction, "junction");
  check("(1b) a JUNCTION to the real home is refused (shared canonicaliser)", run(junction, canonical) === true);
  check("(1b) NEGATIVE CONTROL: the old path.resolve+lowercase comparison MISSES that same junction", run(junction, weakNorm) === false);

  if (process.platform === "win32") {
    check("(1b) a `\\\\?\\`-prefixed spelling of the real home is refused", run("\\\\?\\" + realLoom, canonical) === true);
    check("(1b) NEGATIVE CONTROL: the old comparison MISSES the `\\\\?\\` spelling", run("\\\\?\\" + realLoom, weakNorm) === false);
    // 8.3: `dir /x` recipe (test/start-guard-8dot3-key.mjs); SKIPs with a printed reason when the volume has no 8.3 names.
    let alias;
    try {
      const out = execFileSync("cmd.exe", ["/c", "dir", "/x", root], { encoding: "utf8" });
      for (const line of out.split(/\r?\n/)) {
        const idx = line.indexOf("<DIR>");
        if (idx === -1) continue;
        const tokens = line.slice(idx + 5).trim().split(/\s+/).filter(Boolean);
        if (tokens[tokens.length - 1] === path.basename(fakeHome)) { alias = tokens.length >= 2 ? tokens[0] : null; break; }
      }
    } catch { alias = undefined; }
    if (alias) {
      const shortLoom = path.join(root, alias, ".loom");
      check("(1b) the 8.3 short-name spelling of the real home is refused", run(shortLoom, canonical) === true);
      check("(1b) NEGATIVE CONTROL: the old comparison MISSES the 8.3 spelling", run(shortLoom, weakNorm) === false);
    } else {
      console.log(`SKIP  (1b) 8.3 short-name case — no distinct 8.3 alias for ${path.basename(fakeHome)} on this volume (alias=${alias}); 8.3 name generation is disabled or the \`dir /x\` parse found nothing`);
    }
  } else {
    console.log("SKIP  (1b) 8.3 and `\\\\?\\` cases — win32-only spellings");
  }
}

// ── (1c) the default-real-home target is the OS ACCOUNT's home, never the env-derived one ──
{
  const sandbox = mkdtempManaged("loom-bpc-acct-");
  const probe = `const { accountHomeDir } = await import(${JSON.stringify(new URL("../dist/boot-precheck.js", import.meta.url).href)}); const os = await import("node:os"); process.stdout.write(JSON.stringify({ acct: accountHomeDir(), envDerived: os.homedir() }));`;
  const env = { ...process.env, HOME: sandbox, USERPROFILE: sandbox, HOMEDRIVE: path.parse(sandbox).root.replace(/[\\/]+$/, ""), HOMEPATH: sandbox.slice(path.parse(sandbox).root.length - 1) };
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { env, encoding: "utf8", timeout: 30_000 });
  const got = JSON.parse(r.stdout || "{}");
  const key = (p) => weakNorm(p);
  check(`(1c) CONTROL: with HOME/USERPROFILE overridden, the env-derived os.homedir() DOES move (-> ${got.envDerived})`, !!got.envDerived && key(got.envDerived) === key(sandbox));
  check(`(1c) accountHomeDir() does NOT follow the override (-> ${got.acct})`, !!got.acct && key(got.acct) !== key(sandbox) && key(got.acct) === key(accountHomeDir()));
}

// An env for the REAL entry with LOOM_HOME explicit. `extra` is applied last.
function envFor(root, loomHome, port, extra) {
  return hermeticSpawnEnv({ loomHome: root, loomHomeEnv: loomHome, port, extra: { LOOM_SCHEDULER_ENABLED: "0", LOOM_SUPPRESS_FIRST_RUN_LAUNCH: "1", LOOM_PYTHON_NO_PROVISION: "1", LOOM_SUPPRESS_USAGE_POLLER: "1", ...extra } });
}
const MARKERS = { LOOM_WORKTREE: "C:\\scratch\\wt", LOOM_SCRATCH_DIR: "C:\\scratch\\s" };

// ── (2) refusal: real process, markers set, LOOM_HOME == the daemon-home stamp (custom real home) ──
{
  const root = mkdtempManaged("loom-bpc-refuse-");
  const target = path.join(root, "custom-real-home"); // does not exist: a refusal must not create it
  const r = spawnSync(process.execPath, [DAEMON], { env: envFor(root, target, await reserveHermeticPort(), { ...MARKERS, [DAEMON_HOME_STAMP_ENV]: target }), encoding: "utf8", timeout: 60_000 });
  check("(2) agent marker + LOOM_HOME == the stamp: the real daemon entry exits non-zero", r.status === 1);
  check("(2) ...and names the opt-in", (r.stderr || "").includes(ALLOW_REAL_HOME_IN_SESSION_ENV));
  check("(2) ...and wrote NOTHING into that home (no dir at all, so no db/skills/crash.log/backup)", !fs.existsSync(target));
}
{
  const root = mkdtempManaged("loom-bpc-refuse-junction-");
  const target = path.join(root, "custom-real-home");
  fs.mkdirSync(target, { recursive: true });
  const junction = path.join(root, "via-junction");
  fs.symlinkSync(target, junction, "junction");
  const r = spawnSync(process.execPath, [DAEMON], { env: envFor(root, junction, await reserveHermeticPort(), { ...MARKERS, [DAEMON_HOME_STAMP_ENV]: target }), encoding: "utf8", timeout: 60_000 });
  check("(2j) LOOM_HOME reached through a JUNCTION to the stamped home: the real daemon entry exits non-zero", r.status === 1);
  check("(2j) ...and wrote nothing into the target (still empty)", fs.readdirSync(target).length === 0);
}

// Boots the real entry, waits for its loopback secret (written before listen = it got past the precheck and
// opened its home), then stops it by the exact captured child.
async function bootAndStop(root, env, loomHomeDir) {
  await prestampFirstRunMarker(loomHomeDir);
  const child = spawn(process.execPath, [DAEMON], { env, stdio: ["ignore", "ignore", "pipe"] });
  let tail = "";
  child.stderr.on("data", (c) => { tail = (tail + c).slice(-2000); });
  const exited = new Promise((res) => child.once("exit", (code) => res(code)));
  let booted = false;
  try {
    booted = !!(await waitUntil(() => fs.existsSync(path.join(loomHomeDir, "gateway-loopback.key")), { timeoutMs: 90_000, intervalMs: 100, label: "daemon wrote its loopback secret" }));
  } catch { booted = false; }
  const dbExists = fs.existsSync(path.join(loomHomeDir, "loom.db"));
  child.kill();
  await exited;
  return { booted, dbExists, tail };
}

// ── (3) negative control: same env + opt-in boots on the stamped home (the observation CAN see a write) ──
{
  const root = mkdtempManaged("loom-bpc-optin-");
  const target = path.join(root, "custom-real-home");
  fs.mkdirSync(target, { recursive: true });
  const env = envFor(root, target, await reserveHermeticPort(), { ...MARKERS, [DAEMON_HOME_STAMP_ENV]: target, [ALLOW_REAL_HOME_IN_SESSION_ENV]: "1" });
  const r = await bootAndStop(root, env, target);
  check(`(3) NEGATIVE CONTROL: with the opt-in the SAME env boots and writes into the stamped home (booted=${r.booted}, db=${r.dbExists})${r.booted ? "" : " stderr: " + r.tail}`, r.booted && r.dbExists);
}

// ── (4) markers + an explicit temp LOOM_HOME (stamp naming a DIFFERENT home) boot normally ──
{
  const root = mkdtempManaged("loom-bpc-temphome-");
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const env = envFor(root, home, await reserveHermeticPort(), { ...MARKERS, [DAEMON_HOME_STAMP_ENV]: path.join(root, "some-other-real-home") });
  const r = await bootAndStop(root, env, home);
  check(`(4) agent markers + explicit temp LOOM_HOME + a stamp for another home boots normally (booted=${r.booted}, db=${r.dbExists})${r.booted ? "" : " stderr: " + r.tail}`, r.booted && r.dbExists);
}

await finishAndExit(failures === 0 ? 0 : 1);
