// Hermetic unit test for src/lib/drainBlock.ts (card c0990900): the queue strip's "why isn't this sending"
// readout. The web package has no component test harness, so the strip's decisions live in this pure
// helper and are asserted here:
//   - no block → no readout;
//   - every daemon reason has its own plain-words readout (no em-dashes, ends in a full stop);
//   - only the rate-limit park and the unsent terminal draft offer an action (card a33bdfc0 added the draft's);
//   - the human-draft readout tells the human about their own unsent text and offers the confirm-gated discard;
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
  "rate-limited", "human-submit", "drain-held", "human-draft", "retry-wait", "context-exhausted", "kickoff-pending",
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

check("only the rate-limit park and the terminal draft offer an action", () => {
  for (const reason of REASONS) {
    const r = drainBlockReadout({ reason });
    const expected = reason === "rate-limited" ? "clear-rate-limit" : reason === "human-draft" ? "discard-draft" : null;
    assert.equal(r.action, expected, reason);
  }
});

check("context-exhausted offers the recycle action only to a manager or Platform Lead (card 3a21b728)", () => {
  const exhausted = (role) => drainBlockReadout({ reason: "context-exhausted" }, role);
  for (const role of ["manager", "platform"]) {
    const r = exhausted(role);
    assert.equal(r.action, "recycle-exhausted", role);
    assert.equal(r.needs, "you", role);
  }
  // Every other role, and a role still unknown, gets no button.
  for (const role of ["worker", "assistant", "auditor", "run", null, undefined]) assert.equal(exhausted(role).action, null, String(role));
  assert.match(exhausted("worker").detail, /Its manager recycles it\./);
  assert.match(exhausted(null).detail, /Spawn \+/, "a plain session is pointed at the real spawn control");
  assert.match(exhausted("assistant").detail, /Companion page/);
  // Same wording rules as every other readout; the role text must not read as the generic one.
  for (const role of ["manager", "worker", "assistant", null]) {
    const d = exhausted(role).detail;
    assert.ok(!/[—–]/.test(d) && d.endsWith("."), `${role}: no dashes, ends in a full stop`);
  }
  assert.notEqual(exhausted("worker").detail, exhausted(null).detail);
  // The role never changes any OTHER reason.
  assert.equal(drainBlockReadout({ reason: "rate-limited" }, "manager").action, "clear-rate-limit");
  assert.equal(drainBlockReadout({ reason: "busy" }, "manager").action, null);
});

check("the raw-terminal draft is named as the human's own unsent text, with the discard action (card a33bdfc0)", () => {
  const r = drainBlockReadout({ reason: "human-draft" });
  assert.match(r.detail, /You have unsent text in the terminal/);
  assert.equal(r.action, "discard-draft");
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
