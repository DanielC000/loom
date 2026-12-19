// Hermetic unit test for src/lib/usageHold.ts — what the Clear usage hold button says after a successful
// `POST /api/usage/clear-hold` (card c42b98b6). Both answer shapes: the TS daemon's plain `{cleared}` keeps
// today's "✓ hold cleared"; an answer carrying `gateHeld` (the Rust port while its home is refused) says
// the record is cleared but the gate stays held until a restart.
//
// Like fleet.mjs/merge-gate.mjs, the web package has no test runner, so this is a self-contained node
// script, wired into @loom/web's `build` script. Run it standalone with:
//   node --experimental-strip-types packages/web/test/clear-usage-hold.mjs
import assert from "node:assert/strict";
import { clearHoldOutcome } from "../src/lib/usageHold.ts";

let pass = 0;
const check = (name, fn) => { fn(); pass++; console.log(`ok   ${name}`); };

check("plain {cleared:true} keeps today's text, unchanged", () => {
  assert.deepEqual(clearHoldOutcome({ cleared: true }), { held: false, label: "✓ hold cleared" });
});

check("gateHeld present → record cleared but held until restart", () => {
  const o = clearHoldOutcome({ cleared: true, resumed: 0, gateHeld: "home-refused", restartRequired: true });
  assert.equal(o.held, true);
  assert.equal(o.label, "✓ record cleared · held until restart");
  assert.notEqual(o.label, "✓ hold cleared");
  assert.match(o.title, /restart/);
});

check("gateHeld alone decides: present without restartRequired still reads held", () => {
  assert.equal(clearHoldOutcome({ cleared: true, gateHeld: "home-refused" }).held, true);
});

check("restartRequired without gateHeld does not flip the text", () => {
  assert.equal(clearHoldOutcome({ cleared: true, restartRequired: true }).label, "✓ hold cleared");
});

check("a null gateHeld reads as absent", () => {
  assert.equal(clearHoldOutcome({ cleared: true, gateHeld: null }).held, false);
});

check("a missing/undefined answer body reads as a plain clear", () => {
  assert.equal(clearHoldOutcome(undefined).label, "✓ hold cleared");
  assert.equal(clearHoldOutcome(null).label, "✓ hold cleared");
});

check("UI copy carries no card or decision id", () => {
  const o = clearHoldOutcome({ cleared: true, gateHeld: "home-refused" });
  for (const s of [o.label, o.title]) assert.doesNotMatch(s, /\b[0-9a-f]{8}\b/);
});

console.log(`\n${pass} passed`);
