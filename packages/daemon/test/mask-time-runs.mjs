// The family of `mask-rows.mjs` that times 1 MiB runs through every function. Run: node test/mask-time-runs.mjs
import "./_guard.mjs";
import assert from "node:assert/strict";
assert.equal(globalThis.MASK_FAMILY, undefined, "one family in one process: the one imported runs once");
globalThis.MASK_FAMILY = "runs";
await import("./mask-rows.mjs");
