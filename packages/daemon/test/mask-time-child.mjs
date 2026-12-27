// The family of `mask-rows.mjs` that times shapes in children a limit ends. Run: node test/mask-time-child.mjs
import "./_guard.mjs";
import assert from "node:assert/strict";
assert.equal(globalThis.MASK_FAMILY, undefined, "one family in one process: the one imported runs once");
globalThis.MASK_FAMILY = "child";
await import("./mask-rows.mjs");
