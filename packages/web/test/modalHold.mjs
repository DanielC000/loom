// Hermetic unit test for src/lib/modalHold.ts (card 91d182c6): the rules behind the "Resume deliveries"
// control shared by the fleet attention rows and the session page. The web package has no component test
// harness, so the control's decisions live in these pure helpers and are asserted here:
//   - shown while the session is held, hidden when not (and never on an exited row);
//   - the force flow: a soft refusal (409 stillOnScreen) arms a confirm whose click sends force, and a
//     lapsed confirm falls back to a plain re-check rather than forcing blindly;
//   - "Not held" vs "Failed" for the two hard refusals.
// Run standalone: node --experimental-strip-types packages/web/test/modalHold.mjs
import assert from "node:assert/strict";
import {
  activeModalHold, resumeButtonState, resumeClickForces, RESUME_BUTTON_LABEL, RESUME_BUTTON_LABEL_COMPACT,
  modalHoldSignatureLabel,
} from "../src/lib/modalHold.ts";

let pass = 0;
const check = (name, fn) => { fn(); pass++; console.log(`ok   ${name}`); };

const hold = { since: "2026-12-02T22:00:00.000Z", signature: "unknown-modal" };

check("shown while a live session is held", () => {
  assert.deepEqual(activeModalHold({ processState: "live", modalHold: hold }), hold);
  assert.deepEqual(activeModalHold({ processState: "starting", modalHold: hold }), hold);
});
check("hidden when not held (null or absent field)", () => {
  assert.equal(activeModalHold({ processState: "live", modalHold: null }), null);
  assert.equal(activeModalHold({ processState: "live" }), null);
});
check("hidden on an exited row even if a stale hold rides it", () => {
  assert.equal(activeModalHold({ processState: "exited", modalHold: hold }), null);
});

const base = { pending: false, failed: false, softRefused: false, errorMessage: "", confirmArmed: false };
check("idle: plain resume, no force", () => {
  const st = resumeButtonState(base);
  assert.equal(st, "idle");
  assert.equal(RESUME_BUTTON_LABEL[st], "Resume deliveries");
  assert.equal(resumeClickForces(st), false);
});
check("pending", () => {
  assert.equal(RESUME_BUTTON_LABEL[resumeButtonState({ ...base, pending: true })], "Resuming…");
});
check("force flow: a soft refusal arms the confirm, and its click forces", () => {
  const st = resumeButtonState({ ...base, failed: true, softRefused: true, confirmArmed: true,
    errorMessage: "the prompt still seems to be on screen; resume anyway only if you have resolved it" });
  assert.equal(st, "confirm");
  assert.equal(RESUME_BUTTON_LABEL[st], "Prompt still on screen — resume anyway?");
  assert.equal(resumeClickForces(st), true);
});
check("force flow: a lapsed confirm re-checks instead of forcing", () => {
  const st = resumeButtonState({ ...base, failed: true, softRefused: true, confirmArmed: false });
  assert.equal(st, "idle");
  assert.equal(resumeClickForces(st), false);
});
check("hard refusal: not held", () => {
  const st = resumeButtonState({ ...base, failed: true, errorMessage: "this session is not held on an on-screen prompt" });
  assert.equal(st, "not-held");
  assert.equal(RESUME_BUTTON_LABEL[st], "Not held");
});
check("any other failure", () => {
  const st = resumeButtonState({ ...base, failed: true, errorMessage: "/api/sessions/x/modal-hold/release -> 500" });
  assert.equal(st, "failed");
  assert.equal(RESUME_BUTTON_LABEL[st], "Failed");
});
check("compact (terminal card header, card e47d421b): only the confirm is reworded, never the idle action", () => {
  for (const st of Object.keys(RESUME_BUTTON_LABEL)) {
    if (st === "confirm") continue;
    assert.equal(RESUME_BUTTON_LABEL_COMPACT[st], RESUME_BUTTON_LABEL[st], `compact ${st} must match the full label`);
  }
  assert.equal(RESUME_BUTTON_LABEL_COMPACT.confirm, "Still on screen — resume?");
  assert.ok(RESUME_BUTTON_LABEL_COMPACT.confirm.length < RESUME_BUTTON_LABEL.confirm.length);
  assert.deepEqual(Object.keys(RESUME_BUTTON_LABEL_COMPACT).sort(), Object.keys(RESUME_BUTTON_LABEL).sort());
});
check("a held WORKER row offers the control from the moment the hold engages (card e47d421b: no role filter)", () => {
  assert.deepEqual(activeModalHold({ processState: "live", modalHold: hold, role: "worker" }), hold);
});
check("signature label falls back to 'none recognized'", () => {
  assert.equal(modalHoldSignatureLabel(hold), "unknown-modal");
  assert.equal(modalHoldSignatureLabel({ signature: null }), "none recognized");
});

console.log(`\n${pass} passed`);
