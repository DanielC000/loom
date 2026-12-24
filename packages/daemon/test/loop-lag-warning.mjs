// Card c62544fa — a blocked event loop logs one line with its length, throttled. Real timers; the clock is
// injected for the throttle cases, and one case blocks the loop for real.
import { waitUntil } from "./_wait.mjs";

const { startLoopLagWarning } = await import("../dist/orchestration/loop-lag.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// (1) a real block is reported, once, with a length of that order.
{
  const lines = [];
  let ticks = 0;
  const w = startLoopLagWarning({ intervalMs: 20, thresholdMs: 300, log: (l) => lines.push(l), now: () => { ticks++; return performance.now(); } });
  await waitUntil(() => ticks >= 3, { label: "the timer to be running" });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
  await waitUntil(() => lines.length > 0, { label: "the warning line" });
  w.stop();
  const ms = Number(/about (\d+) ms/.exec(lines[0])?.[1]);
  check(`(1) one line naming the length (${lines[0]})`, lines.length === 1 && ms >= 500);
}

// (2) throttle, and no line at all for lag under the threshold. The clock moves only when a case says so; each
// case then waits for the timer to have read it.
{
  const lines = [];
  let clock = 0;
  let reads = 0;
  const w = startLoopLagWarning({ intervalMs: 10, thresholdMs: 100, throttleMs: 1000, log: (l) => lines.push(l), now: () => { reads++; return clock; } });
  const tick = async (advance) => {
    clock += advance;
    const seen = reads;
    await waitUntil(() => reads > seen, { label: "the next tick" });
  };
  await tick(60); // 50 ms late: under the threshold
  check("(2) lag under the threshold logs nothing", lines.length === 0);
  await tick(510); // 500 late: logged
  await tick(210); // 200 late, inside the throttle window: held
  await tick(310); // 300 late, held
  check(`(2) a second and third block inside the window add no line (${lines.length})`, lines.length === 1);
  await tick(2010); // past the window
  w.stop();
  check(`(2) the next line counts what was held (${lines[1]})`, lines.length === 2 && /2 more since the last such line, longest 300 ms/.test(lines[1]));
}

// (3) what a window holds is said when it ends, though no further stall follows.
{
  const lines = [];
  let clock = 0;
  let reads = 0;
  const w = startLoopLagWarning({ intervalMs: 10, thresholdMs: 100, throttleMs: 1000, log: (l) => lines.push(l), now: () => { reads++; return clock; } });
  const tick = async (advance) => {
    clock += advance;
    const seen = reads;
    await waitUntil(() => reads > seen, { label: "the next tick" });
  };
  await tick(510); // 500 late: logged
  await tick(710); // 700 late, inside the window and not twice as long: held
  check(`(3) held inside the window (${lines.length})`, lines.length === 1);
  for (let i = 0; i < 6; i++) await tick(60); // on time (50 late), past the window's end
  check(`(3) the held stall is said when the window ends (${lines[1]})`, lines.length === 2 && /1 more stall\(s\).*longest 700 ms/.test(lines[1]));
  for (let i = 0; i < 20; i++) await tick(60);
  check(`(3) and said once (${lines.length})`, lines.length === 2);
  w.stop();
}

// (4) a stall much longer than the one just logged is logged at once, window or not.
{
  const lines = [];
  let clock = 0;
  let reads = 0;
  const w = startLoopLagWarning({ intervalMs: 10, thresholdMs: 100, throttleMs: 60_000, log: (l) => lines.push(l), now: () => { reads++; return clock; } });
  const tick = async (advance) => {
    clock += advance;
    const seen = reads;
    await waitUntil(() => reads > seen, { label: "the next tick" });
  };
  await tick(2110); // 2100 late
  await tick(45_010); // 45 s, one second later
  check(`(4) the long one gets its own line (${lines[1]})`, lines.length === 2 && /about 45000 ms/.test(lines[1]));
  check(`(4) the line does not claim the loop was blocked: it may have been the host (${lines[0]})`, /stood still for about 2100 ms \(blocked, or the host slept or stalled\)/.test(lines[0]));
  w.stop();
}

if (failures > 0) { console.error(`\n${failures} FAILED`); process.exit(1); }
console.log("\nall loop-lag-warning checks passed");
process.exit(0);
