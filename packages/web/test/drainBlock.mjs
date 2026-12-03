// Hermetic unit test for src/lib/drainBlock.ts (card c0990900): the queue strip's "why isn't this sending"
// readout. The web package has no component test harness, so the strip's decisions live in this pure
// helper and are asserted here:
//   - no block → no readout;
//   - every daemon reason has its own plain-words readout (no em-dashes, ends in a full stop);
//   - only the rate-limit park offers an action (the one human route that exists);
//   - the human-draft readout tells the human about their own unsent text and offers NO discard action;
//   - the reasons that need the human are marked so, the self-clearing ones are not;
//   - an unknown reason from a newer daemon still reads as held rather than going silent.
// Run standalone: node --experimental-strip-types packages/web/test/drainBlock.mjs
import assert from "node:assert/strict";
import { drainBlockReadout } from "../src/lib/drainBlock.ts";

let pass = 0;
const check = (name, fn) => { fn(); pass++; console.log(`ok   ${name}`); };

// Mirrors SessionDrainBlockReason in packages/shared/src/types.ts.
const REASONS = [
  "starting", "busy", "stopping", "boot-dialog", "boot-mode-cycle", "screen-prompt",
  "rate-limited", "human-submit", "drain-held", "human-draft", "retry-wait", "context-exhausted",
];
const NEEDS_YOU = new Set(["boot-dialog", "screen-prompt", "rate-limited", "human-draft", "context-exhausted"]);

check("no block → no readout", () => {
  assert.equal(drainBlockReadout(null), null);
  assert.equal(drainBlockReadout(undefined), null);
});

check("every reason has a plain-words readout", () => {
  const labels = new Set();
  for (const reason of REASONS) {
    const r = drainBlockReadout({ reason });
    assert.ok(r, reason);
    assert.ok(r.label.length > 0 && r.detail.length > 0, reason);
    assert.ok(!/[—–]/.test(r.label + r.detail), `${reason}: no em/en dashes`);
    assert.ok(r.detail.endsWith("."), `${reason}: detail is a sentence`);
    labels.add(r.label);
  }
  assert.equal(labels.size, REASONS.length, "each reason reads differently");
});

check("only the rate-limit park offers an action, and it is Clear / retry", () => {
  for (const reason of REASONS) {
    const r = drainBlockReadout({ reason });
    assert.equal(r.action, reason === "rate-limited" ? "clear-rate-limit" : null, reason);
  }
});

check("the raw-terminal draft is named as the human's own unsent text, with no discard action", () => {
  const r = drainBlockReadout({ reason: "human-draft" });
  assert.match(r.detail, /You have unsent text in the terminal/);
  assert.equal(r.action, null);
  assert.equal(r.needs, "you");
});

check("needs-you vs self-clearing", () => {
  for (const reason of REASONS) assert.equal(drainBlockReadout({ reason }).needs, NEEDS_YOU.has(reason) ? "you" : "self", reason);
});

check("busy says when it will send", () => {
  assert.match(drainBlockReadout({ reason: "busy" }).detail, /current turn ends/);
});

check("an unknown reason still reads as held", () => {
  const r = drainBlockReadout({ reason: "some-future-gate" });
  assert.ok(r && r.label === "Held" && r.action === null);
});

console.log(`\n${pass} passed`);
