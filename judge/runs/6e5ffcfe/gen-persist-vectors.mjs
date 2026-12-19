// Generates crates/loom-skills/src/inject/persist-vectors.json: the text JSON.stringify writes for a real-shape sidecar and manifest
// (the reference's write-json-atomic.ts writeJsonAtomic: fs.writeFileSync(tmp, JSON.stringify(value, null, 2)), no trailing newline), made by JSON.stringify itself.
// The text is stored as a JSON string, so the file's own line endings never matter. Run: node judge/runs/6e5ffcfe/gen-persist-vectors.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Real shapes: the sidecar is what serializeFingerprintsFile builds (key order pending, lastPlaced, released, readopted; names in non-alphabetical
// insertion order), the manifest is a session-id to name-list record whose ids are arbitrary text. The Rust test reads each value through the
// real parser and writes it back through Sidecar::to_json / manifest_json, so only a value the reader keeps unchanged belongs here.
const cases = {
  "a-sidecar-with-every-reserved-key-in-insertion-order": {
    __pendingReclaim: { "zeta-skill": { deadFingerprints: ["a".repeat(64)], firstSeenAt: 1700000000000 }, "alpha-skill": { deadFingerprints: ["b".repeat(64)], firstSeenAt: 5 } },
    __lastPlaced: { "zeta-skill": ["f".repeat(64), "0".repeat(64)], "alpha-skill": ["1".repeat(64)] },
    __released: { "loom-pickup": { reason: "modified", firstSeenAt: 1700000000123 }, orchestrate: { reason: "unverifiable-legacy", firstSeenAt: 0 } },
    __readopted: { worker: { firstSeenAt: 1700000000001 } },
  },
  "a-manifest-with-an-empty-list-and-session-ids-with-astral-and-escaped-text": {
    s2: ["b-skill", "a-skill"],
    s1: [],
    "café": ["a-skill"],
    "\u{1d49c}": ["a-skill"],
    "tab\there": [],
    'quote"and\\slash': [],
    "line\nbreak": [],
    "\u0001": [],
  },
};

const out = {};
for (const [name, value] of Object.entries(cases)) out[name] = { value, text: JSON.stringify(value, null, 2) };
const target = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "crates", "loom-skills", "src", "inject", "persist-vectors.json");
fs.writeFileSync(target, JSON.stringify(out, null, 1) + "\n");
console.log("wrote", target);
