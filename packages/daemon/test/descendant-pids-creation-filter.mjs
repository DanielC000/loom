import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 75336269 — the creation-time filter of the descendant walk worktree-reuse-real-killed-add.mjs kills through.
// A SYNTHETIC process table only: no process is started or killed here. The shape that matters on a host running a
// live fleet is a REUSED pid: an unrelated, OLDER process whose recorded parent pid equals our root pid (its real parent
// died and the number was recycled for our git). A bare ParentProcessId walk would count it, and the test would
// taskkill /F it.
import { descendantPids } from "./_descendant-pids.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const row = (pid, ppid, created) => ({ pid, ppid, created });

const table = [
  row(100, 1, 1000),            // our root (the git we spawned)
  row(101, 100, 1001),          // its child (inner git)
  row(102, 101, 1002),          // grandchild (the filter's node)
  row(103, 100, 1000),          // created in the SAME tick as the root: still a child
  row(200, 100, 500),           // REUSED-PID ORPHAN: names our root as parent but is OLDER than it
  row(201, 200, 600),           // …and its own child (descends only from the orphan)
  row(300, 100, null),          // unknown creation: never proven
  row(301, 300, 1500),          // descends only from the unproven row
  row(400, 999, 1200),          // unrelated, no link to the root at all
  row(401, 102, 900),           // names a real descendant as parent but older than it
];
const got = descendantPids(table, 100);
check("the root comes first and every real descendant is included, top-down", got[0] === 100 && got.includes(101) && got.includes(102) && got.indexOf(101) < got.indexOf(102));
check("a child created in the same tick as its parent counts", got.includes(103));
check("a REUSED-pid orphan (older than the pid it names as parent) is NOT a descendant", !got.includes(200));
check("…and nothing that descends only from that orphan is either", !got.includes(201));
check("a row with no creation time is never a descendant (fail closed)", !got.includes(300) && !got.includes(301));
check("an unrelated process is never a descendant", !got.includes(400));
check("a process older than the real descendant it names as parent is excluded", !got.includes(401));
check("exactly the four real members, nothing else", JSON.stringify([...got].sort((a, b) => a - b)) === JSON.stringify([100, 101, 102, 103]));
// an undated or missing ROOT row means nothing can be age-checked against it: the root alone
const undatedRoot = descendantPids([row(100, 1, null), row(200, 100, 5)], 100);
check("an UNDATED root returns the root only (a child cannot be proven)", JSON.stringify(undatedRoot) === "[100]");
const missingRoot = descendantPids([row(200, 100, 5)], 100);
check("a MISSING root row returns the root only", JSON.stringify(missingRoot) === "[100]");
// a cyclic table must terminate
const cyc = descendantPids([row(1, 2, 10), row(2, 1, 10)], 1);
check("a cyclic table terminates", cyc.length >= 1 && cyc.length <= 2);

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
