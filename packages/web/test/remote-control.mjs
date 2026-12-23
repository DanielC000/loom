// Hermetic unit test for the Remote Control decision chain (src/lib/remoteControl.ts, card 3345bc27): which
// level decides and what the result line claims. Run standalone:
//   node --experimental-strip-types packages/web/test/remote-control.mjs
import assert from "node:assert/strict";
import { resolveRemoteControl } from "@loom/shared";
import { codexReach, resolveChain, USER_WORD } from "../src/lib/remoteControl.ts";

const S = ["inherit", "on", "off"], U = ["on", "off", "unknown"];

// The deciding level agrees with the resolver the daemon pins a session with, for every combination.
for (const agent of S) for (const project of S) for (const user of U) {
  const o = resolveChain({ agent, project, user });
  const pin = resolveRemoteControl(agent, project);
  assert.equal(o.value, pin ?? user, `${agent}/${project}/${user}`);
  assert.equal(o.level === "user", pin === null);
  // Never a promise: a result that is on always says "requested".
  assert.equal(/\bOn\b(?! requested)/.test(o.text), false, o.text);
  assert.equal(/requested/.test(o.text), o.value === "on", o.text);
}

const text = (v) => resolveChain(v)?.text;
assert.equal(text({ project: "inherit", user: "on" }), "Inherit: On requested (from your Claude settings)");
assert.equal(text({ project: "inherit", user: "off" }), "Inherit: Off (from your Claude settings)");
assert.equal(text({ project: "off", user: "on" }), "Off (this project)");
assert.equal(text({ agent: "inherit", project: "off", user: "on" }), "Inherit: Off (from this project)");
assert.equal(text({ agent: "off", project: "on", user: "on" }), "Off (this agent overrides the project)");
assert.equal(text({ agent: "off", project: "off", user: "on" }), "Off (this agent, same as the project)");
assert.equal(text({ agent: "on", project: "inherit", user: "off" }), "On requested (this agent overrides your Claude settings)");

// Unknown is never presented as Off.
assert.equal(text({ project: "inherit", user: "unknown" }), "Inherit: your Claude default");
assert.equal(/off/i.test(USER_WORD.unknown), false);

// A level that has not been read claims nothing; a level set above it still decides.
assert.equal(resolveChain({ project: "inherit", user: undefined }), null);
assert.equal(resolveChain({ agent: "inherit", project: undefined, user: undefined }), null);
assert.equal(text({ agent: "off", project: undefined, user: undefined }), "Off (this agent)");

assert.equal(codexReach({ harness: "codex" }, undefined), "pinned");
assert.equal(codexReach({ harness: "claude" }, "codex"), "none");
assert.equal(codexReach({}, "codex"), "default");
assert.equal(codexReach(undefined, undefined), "none");

console.log("ok   remote-control");
