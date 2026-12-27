// Card f6152255 — text check: the daemon's PtyHost must be handed the reader of the session row's restriction.
// PtyHost defaults it to "not restricted", so a dropped line would hand a forced plain session its tools back.
// Behaviour lives in restricted-survives-run-and-plain.mjs, which builds its own PtyHost and cannot see index.js.
//
// Run: 1) build, 2) node test/restricted-tools-wiring-pin.mjs
import fs from "node:fs";

const indexText = fs.readFileSync(new URL("../dist/index.js", import.meta.url), "utf8");
const wired = /getSessionRestrictedTools:\s*\(sid\)\s*=>\s*db\.getSession\(sid\)\?\.restrictedTools\s*===\s*true/.test(indexText);
let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
check("the daemon's PtyHost reads the restriction from the session row", wired);
process.exit(failures === 0 ? 0 : 1);
