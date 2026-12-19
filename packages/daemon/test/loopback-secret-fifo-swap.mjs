import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 4c033db7 — a FIFO swapped in at the loopback key path BETWEEN readSecretIfPresent's lstat and its
// open must not hang boot. A FIFO already present at lstat time is classified not-regular before any open
// (so a static FIFO cannot reach the open); the hang needs the swap race, which the CHILD simulates by
// making lstat report a regular file for the FIFO path. Pre-fix the open (no O_NONBLOCK, no writer) blocks
// forever, so the child runs under a hard timeout in the parent. POSIX only: SKIP on win32 (no mkfifo).
// Anchored on the child process EXITING (never a sleep): pre-fix it is killed by the timeout.
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(import.meta.url);

if (process.argv[2] === "child") {
  const [, , , home, fifo, decoy] = process.argv;
  process.env.LOOM_HOME = home;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const distUrl = pathToFileURL(path.resolve(path.dirname(HERE), "../dist/gateway/loopback-secret.js")).href;
  const { getOrCreateLoopbackSecret } = await import(distUrl);
  const realLstat = fs.lstatSync;
  let swapped = false;
  fs.lstatSync = (p, ...rest) => {
    if (!swapped && p === fifo) { swapped = true; return realLstat(decoy); } // "regular file" at lstat time
    return realLstat(p, ...rest);
  };
  const secret = getOrCreateLoopbackSecret(fifo);
  const ok = /^[0-9a-f]{64}$/.test(secret) && fs.statSync(fifo).isFile() && fs.readFileSync(fifo, "utf8").trim() === secret;
  console.log(ok ? "CHILD-OK" : "CHILD-BAD");
  process.exit(ok ? 0 : 1);
}

if (process.platform === "win32") {
  console.log("SKIP  loopback-secret-fifo-swap: needs mkfifo (POSIX only)");
  process.exit(0);
}

const { requireHermeticEnv } = await import("./_guard.mjs");
const { mkdtempManaged, finishAndExit } = await import("./_tmp-fixture.mjs");
const TMP = mkdtempManaged("loom-lbs-fifo-");
process.env.LOOM_HOME = TMP;
requireHermeticEnv();

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const fifo = path.join(TMP, "gateway-loopback.key");
const decoy = path.join(TMP, "decoy.txt");
fs.writeFileSync(decoy, "x".repeat(64));
execFileSync("mkfifo", [fifo]);
check("fixture: the key path is a FIFO", fs.lstatSync(fifo).isFIFO());

const r = spawnSync(process.execPath, [HERE, "child", TMP, fifo, decoy], { encoding: "utf8", timeout: 20000 });
check("the read RETURNS (pre-fix the open on the FIFO blocks and the child is killed by the timeout)", r.error === undefined && r.signal === null);
check("child regenerated the key over the FIFO (exit 0, CHILD-OK)", r.status === 0 && /CHILD-OK/.test(r.stdout ?? ""));
if (r.status !== 0) console.log(r.stdout, r.stderr);

finishAndExit(failures);
