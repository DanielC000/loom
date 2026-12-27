// Every kind of thing on both sides of a key, fourth part of `mask-linear.mjs`. Run: node test/mask-linear-beside-4.mjs
import "./_guard.mjs";
import assert from "node:assert/strict";
assert.equal(globalThis.MASK_LINEAR, undefined, "one part in one process: the one imported runs once");
globalThis.MASK_LINEAR = "beside-4";
await import("./mask-linear.mjs");
