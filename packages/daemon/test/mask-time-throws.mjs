// The family of `mask-rows.mjs` with 16 MiB of what may stand before a value. Run: node test/mask-time-throws.mjs
import "./_guard.mjs";
import assert from "node:assert/strict";
assert.equal(globalThis.MASK_FAMILY, undefined, "one family in one process: the one imported runs once");
globalThis.MASK_FAMILY = "throws";
await import("./mask-rows.mjs");
