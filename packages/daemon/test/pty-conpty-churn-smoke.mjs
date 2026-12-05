// GREEN stress smoke (win32 only) for the node-pty ConPTY kill-path crash: the daemon process itself used to
// die with exit 0xC0000005 (3221225477) when one session's native exit-watcher thread erased an entry of
// node-pty 1.1.0's unlocked global pty-handle vector while the main thread read it in kill()/connect().
// Fixed upstream (node-pty#922, first in 1.2.0-beta.13) by locking that vector; Loom ships >= that version
// (see pty-deferred-pid-backfill.mjs section A for the version floor).
//
// WHAT THIS DOES: a child node process churns real node-pty ConPTY sessions (cmd.exe stub shells, NO engine) —
// each cycle spawns a pty, half of them are kill()ed after 0-15 ms while the rest exit on their own, 8 in
// flight at a time — and the parent asserts the child exits 0. Cycle counts are printed so a reader sees the
// real number.
//
// HONEST SCOPE: on node-pty 1.1.0 this host never reproduced the crash in ~9000 cycles (the window is narrow,
// it was seen on slower GitHub windows runners), so this is a GREEN smoke of the fixed library under churn —
// NOT a RED/GREEN regression proof. The deterministic regression guards are the version floor and the
// deferred-pid tests in pty-deferred-pid-backfill.mjs / pty-deferred-pid-real-pty.mjs.
//
// SAFETY: hermetic (no LOOM_HOME use, no daemon, no engine); the child only touches its own ptys; this file
// kills nothing by name — a hung child is killed by spawnSync's own timeout on the pid it spawned.
import "./_guard.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const CYCLES = 208, WIDTH = 8, RUNS = 2;

if (process.argv[2] === "--child") {
  const require = createRequire(import.meta.url);
  const pty = require("node-pty");
  let done = 0;
  const one = () => new Promise((resolve) => {
    const p = pty.spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "exit 0"], { name: "x", cols: 80, rows: 24 });
    let fin = false;
    const finish = () => { if (!fin) { fin = true; resolve(); } };
    p.onExit(finish);
    if (Math.random() < 0.5) setTimeout(() => { try { p.kill(); } catch { /* already gone */ } }, Math.random() * 15);
    setTimeout(finish, 15000);
  });
  while (done < CYCLES) {
    await Promise.all(Array.from({ length: WIDTH }, one));
    done += WIDTH;
  }
  console.log(`CHILD-CLEAN cycles=${done}`);
  process.exit(0);
}

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

if (process.platform !== "win32") {
  console.log("WARN  SKIP  pty-conpty-churn-smoke.mjs — the ConPTY kill-path race is Windows-only (process.platform !== 'win32' here).");
  process.exit(0);
}

const self = fileURLToPath(import.meta.url);
let totalCycles = 0;
for (let r = 1; r <= RUNS; r++) {
  const x = spawnSync(process.execPath, [self, "--child"], { encoding: "utf8", timeout: 240000, stdio: ["ignore", "pipe", "pipe"], cwd: path.dirname(self) });
  const m = /CHILD-CLEAN cycles=(\d+)/.exec(x.stdout ?? "");
  check(`run ${r}/${RUNS}: the churn child exited 0 (status=${x.status === null ? `null/${x.signal}` : `0x${(x.status >>> 0).toString(16)}`}) after ${m ? m[1] : "?"} cycles — no 0xC0000005, no hang`, x.status === 0 && !!m);
  if (m) totalCycles += Number(m[1]);
}
check(`at least 200 churn cycles completed (${totalCycles})`, totalCycles >= 200);

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
