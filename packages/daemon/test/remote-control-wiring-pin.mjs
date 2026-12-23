// Card 64cba82c — text check: the daemon's PtyHost must be handed the reader of the session row's Remote Control
// pin. PtyHost defaults it to "write nothing", so a dropped line would silently ignore an owner's "off".
// Behaviour lives in remote-control-setting.mjs, which builds its own PtyHost and cannot see index.js.
//
// Run: 1) build, 2) node test/remote-control-wiring-pin.mjs
import fs from "node:fs";

const indexText = fs.readFileSync(new URL("../dist/index.js", import.meta.url), "utf8");
const wired = /getSessionRemoteControl:\s*\(sid\)\s*=>\s*db\.getSession\(sid\)\?\.remoteControl\s*\?\?\s*null/.test(indexText);
let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
check("the daemon's PtyHost reads the Remote Control pin from the session row", wired);
process.exit(failures === 0 ? 0 : 1);
