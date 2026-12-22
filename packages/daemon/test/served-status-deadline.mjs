import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// buildServedStatusAsync must ANSWER within its deadline even when every git read hangs (host under load:
// canonical git took ~200 s), returning an explicit `unmeasured` marker and a could-not-measure
// deployStaleness — never a fabricated stale:false verdict presented as measured.
//
// Run: pnpm build, then node packages/daemon/test/served-status-deadline.mjs
import fs from "node:fs";
import path from "node:path";
import { requireHermeticEnv } from "./_guard.mjs";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";

const TMP = mkdtempManaged("loom-served-deadline-");
process.env.LOOM_HOME = TMP;
const sandboxHome = path.join(TMP, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
requireHermeticEnv();

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const { buildServedStatusAsync } = await import("../dist/served-status.js");
const stubDb = { listAllSessions: () => [] };

// (A) hung git: never settles. Deadline 300 ms; the call must answer well inside 3 s.
const hung = () => new Promise(() => {});
let t0 = performance.now();
// Harness guard: a regression (no deadline) would hang forever; turn that into a bounded FAIL, not a hang.
let guardTimer;
const guard = new Promise((resolve) => { guardTimer = setTimeout(() => resolve(null), 3000); });
const s = await Promise.race([buildServedStatusAsync(stubDb, { deployStalenessDeadlineMs: 300, asyncGit: hung }), guard]);
clearTimeout(guardTimer);
const hungMs = performance.now() - t0;
check(`(A) answers under a hung git within the bound (${Math.round(hungMs)} ms < 3000)`, s !== null && hungMs < 3000);
check("(A) lower bound: it waited for the deadline rather than short-circuiting", hungMs >= 250);
check("(A) unmeasured names deployStaleness", Array.isArray(s?.unmeasured) && s.unmeasured.includes("deployStaleness"));
check("(A) deployStaleness.available === false", s?.deployStaleness.available === false);
check("(A) reasonKind === could-not-measure", s?.deployStaleness.reasonKind === "could-not-measure");
check("(A) git-free fields still populated (version, uptimeSeconds)", typeof s?.version === "string" && typeof s?.uptimeSeconds === "number");

// (B) NEGATIVE CONTROL: a git that answers promptly (rejecting = failed read) is NOT marked unmeasured by the
// deadline, and the answer comes back fast (the deadline did not fire).
const failing = () => Promise.reject(new Error("boom"));
t0 = performance.now();
const ok = await buildServedStatusAsync(stubDb, { deployStalenessDeadlineMs: 5000, asyncGit: failing });
const okMs = performance.now() - t0;
check(`(B) a prompt (failing) git settles without waiting for the deadline (${Math.round(okMs)} ms < 4000)`, okMs < 4000);
check("(B) unmeasured is empty when the measurement settled", Array.isArray(ok.unmeasured) && ok.unmeasured.length === 0);

finishAndExit(failures);
