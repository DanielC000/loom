// Keeps a chunk running when a scenario leaves a promise rejected with no handler: the rejection is attributed to the running scenario as a FAIL.
// An uncaught exception is never resumed (the process state is undefined): it is named with the running scenario, then the process exits as it would have.
let depth = 0;
let running = null;
let previous = null;
let carry = [];
let orphans = 0;

const firstLines = (e) => (e?.stack ?? String(e)).split("\n").slice(0, 4).join(" | ");
const who = () => running?.id ?? "no scenario";

function onRejection(reason, promise) {
  console.error(`UNHANDLED-REJECTION during ${who()} (previous: ${previous ?? "none"})`);
  (running?.leaks ?? carry).push({ text: firstLines(reason), promise });
}

/** A rejection handled late (before it was charged) is no leak. */
function onHandled(promise) {
  for (const list of [running?.leaks, carry]) {
    const at = list?.findIndex((l) => l.promise === promise) ?? -1;
    if (at >= 0) list.splice(at, 1);
  }
}

/** Names the crash and leaves the exit to the other uncaughtException listener (the output scrubber flushes before it exits); alone, exits once the line is written. */
function onUncaught(err) {
  const line = `UNCAUGHT during ${who()}: ${firstLines(err)}\n`;
  if (process.listenerCount("uncaughtException") > 1) process.stderr.write(line); // assumes the other listener exits (the output scrubber's, lib/scrub.mjs scrubOwnOutput, does)
  else process.stderr.write(line, () => process.exit(1));
}

/** Runs `fn` (one whole run, retry pass included) with the handlers installed once; nested calls share them. */
export async function guardRejections(fn) {
  if (depth++ === 0) {
    process.on("unhandledRejection", onRejection);
    process.on("rejectionHandled", onHandled);
    process.on("uncaughtException", onUncaught);
  }
  try {
    return await fn();
  } finally {
    if (depth === 1) await new Promise((done) => setImmediate(done)); // a rejection raised in the run's last turn is reported only after it
    if (--depth === 0) {
      process.off("unhandledRejection", onRejection);
      process.off("rejectionHandled", onHandled);
      process.off("uncaughtException", onUncaught);
      if (carry.length) { console.error(`UNHANDLED-REJECTION outside any scenario: ${carry.map((l) => l.text).join("; ")}`); orphans += carry.length; }
      carry = [];
      running = null;
      previous = null;
    }
  }
}

/** How many rejections no scenario could be charged with, over this process. */
export const orphanLeakCount = () => orphans;

/** A rejection that surfaced between scenarios is charged to the next one. */
export function beginScenario(id) {
  running = { id, leaks: carry };
  carry = [];
}

/** The rejections left since the last call. The drain lets one that is still in flight surface first. */
export async function takeLeaks() {
  await new Promise((done) => setImmediate(done));
  return running.leaks.splice(0).map((l) => l.text);
}

/** Leaks nobody took (they surfaced after the last take) go to the next scenario, or are counted at the end of the run. */
export function endScenario() {
  previous = running?.id ?? previous;
  carry.push(...(running?.leaks ?? []));
  running = null;
}

/** The failure text for rejections `leaks` (empty for none). */
export const leakError = (leaks) => (leaks.length ? `unhandled rejection (may originate in an earlier scenario): ${leaks.join("; ")}` : null);
