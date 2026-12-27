// Every kind of thing on both sides of a key, first part of `mask-linear.mjs`. Run: node test/mask-linear-beside-1.mjs
import "./_guard.mjs";
import assert from "node:assert/strict";
assert.equal(globalThis.MASK_LINEAR, undefined, "one part in one process: the one imported runs once");
globalThis.MASK_LINEAR = "beside-1";
await import("./mask-linear.mjs");
