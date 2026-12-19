// Writes bundled_profiles.json from this repo's reference copy of the TS catalogue (packages/daemon/src/profiles/seed.ts):
//   node crates/loom-contract/tests/gen-bundled-profiles.mjs
// Regenerate it whenever that file's BUNDLED_PROFILES changes. Each element is `JSON.stringify(entry)`, the exact text TS stores as a
// profile's base snapshot, so the Rust catalogue must reproduce it byte for byte (keys, order, emoji, punctuation).
// seed.ts imports the daemon, so it is not loaded: the array literal is cut out of the source and evaluated alone.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.join(here, "../../../packages/daemon/src/profiles/seed.ts"), "utf8");

const start = source.indexOf("export const BUNDLED_PROFILES");
const open = source.indexOf("= [", start) + 2;
const close = source.indexOf("\n];", open) + 2;
if (start < 0 || open < 2 || close < open) throw new Error("BUNDLED_PROFILES not found in seed.ts");

const entries = new Function(`return ${source.slice(open, close)}`)();
writeFileSync(path.join(here, "bundled_profiles.json"), `${JSON.stringify(entries.map((e) => JSON.stringify(e)), null, 1)}\n`);
console.log(`${entries.length} entries`);
