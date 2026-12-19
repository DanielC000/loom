// Home-lock CROSS-IMPLEMENTATION contract pin (card 40367708, docs/decisions/40367708-home-lock-endpoint-contract.md).
// A Rust daemon must claim/probe the SAME endpoint as the TS daemon for one LOOM_HOME. This file pins the pure
// derivation (canonical home string -> endpoint name, per OS) with fixed vectors a Rust test can reuse
// byte-for-byte, the canonicaliser's observable rules, and the holder handshake shape.
// Hermetic: own temp LOOM_HOME, no daemon boot, no claude spawn.
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { createHash } from "node:crypto";
import "./_guard.mjs";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

const SANDBOX = mkdtempManaged("hlc-sb-");
process.env.HOME = SANDBOX;
process.env.USERPROFILE = SANDBOX;
useOwnLoomHome("hlc-");
requireHermeticEnv();

const { homeLockEndpoint, acquireHomeLock, probeHomeOwner } = await import("../dist/home-lock.js");
const { canonicalLoomHome } = await import(new URL("../../../bin/lib/canonical-home.mjs", import.meta.url).href);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// ── (1) Derivation vectors: key = lowercase hex of the first 8 bytes (16 hex chars) of SHA-1 over the UTF-8
// bytes of the canonical home string. Fixed literals, NOT recomputed with the implementation's own code path.
const VECTORS = [
  { home: "c:\\users\\alice\\.loom", key: "f1181c7527a9219b" },
  { home: "d:\\loom-data", key: "ab54419c28a41069" },
  { home: "/home/alice/.loom", key: "8d900465492e5c26" }, // also reproducible with: printf '/home/alice/.loom' | sha1sum
  { home: "/home/bob/loom home/\u00e9", key: "0a9f3ac4faa1eeec" }, // non-ASCII: hashed as UTF-8 bytes
];
// The literal keys above are what Rust must reproduce; each is also checked against an independent sha1 below.
for (const v of VECTORS) {
  const independent = createHash("sha1").update(Buffer.from(v.home, "utf8")).digest("hex").slice(0, 16);
  check(`vector key for ${JSON.stringify(v.home)} is ${v.key}`, independent === v.key);
  check(`win32 endpoint for ${JSON.stringify(v.home)}`, homeLockEndpoint(v.home, "win32") === `\\\\.\\pipe\\loom-home-${v.key}`);
  check(`linux endpoint for ${JSON.stringify(v.home)} (abstract: leading NUL byte)`, homeLockEndpoint(v.home, "linux") === `\u0000loom-home-${v.key}`);
  check(`darwin endpoint for ${JSON.stringify(v.home)}`, homeLockEndpoint(v.home, "darwin") === path.join(os.tmpdir(), `loom-home-${v.key}.sock`));
}

// ── (2) Canonicaliser rules a second implementation must match.
const root = mkdtempManaged("hlc-canon-");
const real = fs.realpathSync.native(root);
const expectCase = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
check("existing dir -> realpath (win32: lowercased)", canonicalLoomHome(root) === expectCase(real));
check("trailing separator is dropped", canonicalLoomHome(root + path.sep) === expectCase(real));
check("not-yet-existing leaf -> realpath of deepest existing ancestor + remaining segments",
  canonicalLoomHome(path.join(root, "a", "b")) === expectCase(path.join(real, "a", "b")));
check("'..' segments are resolved before keying", canonicalLoomHome(path.join(root, "x", "..")) === expectCase(real));
if (process.platform === "win32") {
  check("win32: case spelling collapses to one canonical string", canonicalLoomHome(root.toUpperCase()) === canonicalLoomHome(root.toLowerCase()));
  // 8.3 short spelling of the temp dir's long-named ancestor expands to the long form.
  let short = null;
  try {
    const longDir = path.join(root, "A Long Directory Name");
    fs.mkdirSync(longDir);
    const { execFileSync } = await import("node:child_process");
    const listing = execFileSync("cmd.exe", ["/d", "/c", "dir", "/x", "/ad", root], { encoding: "utf8" });
    const m = /\s([A-Z0-9_~]+~\d+)\s+A Long Directory Name/i.exec(listing);
    if (m) short = path.join(root, m[1]);
  } catch { /* 8.3 generation disabled on this volume */ }
  if (short) check("win32: 8.3 short name expands to the long canonical form", canonicalLoomHome(short) === canonicalLoomHome(path.join(root, "A Long Directory Name")));
  else console.log("SKIP  win32 8.3 case: volume has no 8.3 names (generation disabled)");
}

// ── (3) Handshake: connect to a live holder, read to EOF; the payload is ONE JSON object + "\n" with
// the holder's pid and the home string it was given. The holder closes its end after writing.
const home = path.join(root, "owner-home");
const lock = await acquireHomeLock(home);
check("lock endpoint == derivation from the canonical home", lock.endpoint === homeLockEndpoint(canonicalLoomHome(home)));
const payload = await new Promise((resolve, reject) => {
  const s = net.connect(lock.endpoint);
  let buf = "";
  s.setEncoding("utf8");
  s.on("data", (d) => { buf += d; });
  s.on("end", () => resolve(buf));
  s.on("error", reject);
});
check("handshake ends with a single newline", payload.endsWith("\n") && payload.indexOf("\n") === payload.length - 1);
const parsed = JSON.parse(payload);
check("handshake JSON carries {pid: this process, home: the home string passed in}", parsed.pid === process.pid && parsed.home === home);
const probeHeld = await probeHomeOwner(home);
check("probeHomeOwner sees the holder + pid", probeHeld.held === true && probeHeld.pid === process.pid);
let refused = null;
try { await acquireHomeLock(home); } catch (e) { refused = e; }
check("second acquire is refused with HomeOwnedError naming the pid", refused?.name === "HomeOwnedError" && refused.ownerPid === process.pid);

// ── (4) Release: after the holder lets go, the endpoint is free (death semantics are the OS's; proven for a
// killed owner by home-lock.mjs).
lock.release();
await new Promise((r) => setTimeout(r, 50));
check("after release the home is unheld", (await probeHomeOwner(home)).held === false);

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
