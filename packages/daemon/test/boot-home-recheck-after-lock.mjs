import "./_guard.mjs"; // suite consistency (sets LOOM_TEST=1)
// Card b731a933 — the agent-session real-home refusal is re-run right after the home lock is taken
// (src/boot-precheck.ts recheckHomeAfterLock, called by main() in index.ts right after acquireHomeLock).
//
// A child process does what main() does, in order: runEarlyBootPrechecks(raw) -> [the test swaps the home here, in the
// child's own code: no production seam, no sleep] -> acquireHomeLock(home) -> recheckHomeAfterLock(lock, raw) -> a sentinel line.
//   (1) swap: LOOM_HOME's missing component becomes a link to the stamped real home between precheck and lock: exit 1, the
//       REFUSING message, the precheck-passed line present, the post-recheck sentinel ABSENT, nothing written into the real home;
//   (2) release: with an injected exit the refused claim is released (the same process can claim the real home again);
//   (3) innocent: the missing component is created as a plain dir in the same window: the boot goes on past the re-check;
//   (4) static: on comment-stripped index.ts the re-check sits right after the lock statement, before any other boot work, no await between.
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hermeticSpawnEnv } from "./_hermetic-spawn-env.mjs";

useOwnLoomHome("loom-home-recheck-");
let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const here = path.dirname(fileURLToPath(import.meta.url));
const bootPrecheckUrl = pathToFileURL(path.join(here, "..", "dist", "boot-precheck.js")).href;
const homeLockUrl = pathToFileURL(path.join(here, "..", "dist", "home-lock.js")).href;
const linkType = process.platform === "win32" ? "junction" : "dir";

// mode: "link" | "plain" | "link-inject-exit". The child's swap happens between the precheck and the lock.
const childCode = (mode) => `
import fs from "node:fs";
const { runEarlyBootPrechecks, recheckHomeAfterLock } = await import(${JSON.stringify(bootPrecheckUrl)});
const { acquireHomeLock } = await import(${JSON.stringify(homeLockUrl)});
const { RAW, X, REAL, STAMP } = JSON.parse(process.env.RECHECK_CASE);
await runEarlyBootPrechecks(RAW);
console.log("PRECHECK-PASSED");
${mode === "plain" ? "fs.mkdirSync(X);" : `fs.symlinkSync(REAL, X, ${JSON.stringify(linkType)});`}
const lock = await acquireHomeLock(RAW);
${mode === "link-revert" ? "fs.rmSync(X, { recursive: true, force: true }); fs.mkdirSync(X);" : ""}
${mode === "link-inject-exit"
  ? `try { recheckHomeAfterLock(lock, RAW, RAW, { exit: (c) => { throw new Error("EXIT-" + c); } }); console.log("SENTINEL-AFTER-RECHECK"); }
catch (e) { console.log("INJECTED " + e.message); }
try { const again = await acquireHomeLock(STAMP); again.release(); console.log("REACQUIRED"); } catch (e) { console.log("NOT-REACQUIRED " + e.name); }`
  : `recheckHomeAfterLock(lock, RAW, RAW);
console.log("SENTINEL-AFTER-RECHECK");
lock.release();`}
`;

function runCase(mode) {
  const root = mkdtempManaged("loom-hrc-");
  const real = path.join(root, "real"), x = path.join(root, "x");
  const stamp = path.join(real, ".loom"), raw = path.join(x, ".loom");
  fs.mkdirSync(real, { recursive: true }); // `x` and `real/.loom` do not exist
  const env = hermeticSpawnEnv({
    loomHome: root, loomHomeEnv: raw,
    extra: { LOOM_WORKTREE: root, LOOM_DAEMON_HOME: stamp, RECHECK_CASE: JSON.stringify({ RAW: raw, X: x, REAL: real, STAMP: stamp }), LOOM_ALLOW_REAL_HOME_IN_SESSION: undefined },
  });
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", childCode(mode)], { env, encoding: "utf8", timeout: 60_000 });
  return { r, out: r.stdout || "", err: r.stderr || "", real, stamp };
}

{
  const { r, out, err, real, stamp } = runCase("link");
  check("(1) the first check passed (the home did not exist yet)", out.includes("PRECHECK-PASSED"));
  check(`(1) home swapped for a link to the stamped real home between the check and the lock: the child exits 1 (status=${r.status})`, r.status === 1);
  check("(1) ...with the REFUSING message", err.includes("[boot] REFUSING to start"));
  check("(1) ...and never reaches anything after the re-check", !out.includes("SENTINEL-AFTER-RECHECK"));
  check("(1) ...and wrote nothing into the real home (no .loom there at all)", !fs.existsSync(stamp) && fs.readdirSync(real).length === 0);
}
{
  const { out, err } = runCase("link-inject-exit");
  check("(2) the refusal calls exit(1) through the seam, after the message", out.includes("INJECTED EXIT-1") && err.includes("[boot] REFUSING to start") && !out.includes("SENTINEL-AFTER-RECHECK"));
  check("(2) ...and the refused claim was released: the real home's endpoint can be claimed again by the same process", out.includes("REACQUIRED") && !out.includes("NOT-REACQUIRED"));
}
{
  const { r, out, err, real } = runCase("link-revert");
  check("(1b) the first check passed and the link was in place when the lock was taken", out.includes("PRECHECK-PASSED"));
  check(`(1b) a swap REVERTED to a plain dir before the re-check (so the predicate passes) is still refused on the endpoint mismatch: exit 1 (status=${r.status})`, r.status === 1);
  check("(1b) ...with the distinct home-swapped message, and never reaches the sentinel", err.includes("different home than the one the home claim was taken on") && !out.includes("SENTINEL-AFTER-RECHECK"));
  check("(1b) ...and wrote nothing into the real home", fs.readdirSync(real).length === 0);
}
{
  const { r, out, err, real } = runCase("plain");
  check(`(3) a missing home created as a plain dir in the same window still boots past the re-check (status=${r.status}${r.status === 0 ? "" : " stderr: " + err.slice(0, 300)})`, r.status === 0 && out.includes("SENTINEL-AFTER-RECHECK"));
  check("(3) ...and nothing was written into the unrelated real dir", fs.readdirSync(real).length === 0);
}
{
  const src = fs.readFileSync(path.join(here, "..", "src", "index.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "").split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join("\n");
  const lockAt = src.indexOf("await acquireHomeLock(LOOM_HOME)");
  const recheckAt = src.indexOf("recheckHomeAfterLock(homeLock, LOOM_HOME_RAW, LOOM_HOME)");
  const crashAt = src.indexOf("installCrashHandlers();");
  const between = lockAt >= 0 && recheckAt > lockAt ? src.slice(lockAt + "await acquireHomeLock(LOOM_HOME)".length, recheckAt) : "";
  check("(4) index.ts calls recheckHomeAfterLock(homeLock, LOOM_HOME_RAW, LOOM_HOME) after acquireHomeLock and before installCrashHandlers", lockAt >= 0 && recheckAt > lockAt && crashAt > recheckAt);
  // The span between the lock call and the re-check must be exactly the rest of the lock statement's catch block.
  const expectedSpan = /^\s*;?\s*\}\s*catch\s*\(err\)\s*\{\s*process\.stderr\.write\(`\$\{\(err as Error\)\.message\}\\n`\);\s*process\.exit\(1\);\s*\}\s*$/;
  check("(4) ...and the span between them holds ONLY the lock's catch block (stderr write + exit 1): any inserted boot call fails", recheckAt > lockAt && expectedSpan.test(between));
  // The canonicaliser is loaded at MODULE level (a pre-load before the lock, which writes nothing); the re-check itself is a plain sync function.
  const pre = fs.readFileSync(path.join(here, "..", "src", "boot-precheck.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "").split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join("\n");
  const fnAt = pre.indexOf("export function recheckHomeAfterLock(");
  const loadAt = pre.indexOf("await loadCanonicalLoomHome()");
  const fnBody = fnAt >= 0 ? pre.slice(fnAt, pre.indexOf("\nexport ", fnAt + 1) > 0 ? pre.indexOf("\nexport ", fnAt + 1) : undefined) : "";
  check("(4) boot-precheck.ts loads the canonicaliser at module level, before recheckHomeAfterLock", loadAt >= 0 && loadAt < fnAt);
  check("(4) ...and recheckHomeAfterLock is a sync function with no await/async/import() in its body", fnAt >= 0 && !/\bawait\b|\basync\b|\bimport\s*\(/.test(fnBody) && /canonicalLoomHome\(/.test(fnBody) && /homeLockEndpoint\(/.test(fnBody));
  // A pre-load added before the lock (above it) is outside the checked lock->re-check span: the span assertion above still pins that span.
  check("(4) a pre-load before the lock stays legal: the lock->re-check span check is anchored on the lock call, not on main()'s start", lockAt > 0);
}

await finishAndExit(failures === 0 ? 0 : 1);
