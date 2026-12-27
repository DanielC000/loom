// The query-key part of `mask-linear.mjs`. Run: node test/mask-linear-queries.mjs
import "./_guard.mjs";
import assert from "node:assert/strict";
assert.equal(globalThis.MASK_LINEAR, undefined, "one part in one process: the one imported runs once");
globalThis.MASK_LINEAR = "queries";
await import("./mask-linear.mjs");
