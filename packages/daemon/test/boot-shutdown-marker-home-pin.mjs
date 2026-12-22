import "./_guard.mjs"; // suite consistency (sets LOOM_TEST=1)
// Card 6fbb1736 — the shutdown-marker write (boot stub + full teardown) is guarded by the pinned home.
//
// In-process against REAL files (a real home claim, a real junction/symlink swap), exit/log injected, no daemon, no waits:
//   (1) swap the pinned home for a link to a stamped "real" home, then fire the REAL boot stub: NO last-shutdown.json and no new
//       directory in the swapped-to home, ONE loud `REFUSING to start` line, the stop exits 0 and does NOT close the DB handle
//       (a last-connection close deletes -wal/-shm by path);
//   (2) CONTROL A: no swap, same stub: the marker IS written with the right kind/signal and the DB is closed once;
//   (3) CONTROL B (the instrument can see the leak): the same swap with the UNGUARDED writer DOES plant the marker in the real home;
//   (4) a swap reverted to a NEW same-named directory is refused too (dev/ino), and a throwing check counts as a refusal;
//   (5) static: on comment-stripped dist/index.js, the boot stub AND the full teardown write the marker only through the guarded
//       writer, which is built from `assertHome.refusal` (the teardown has no hermetic seam: it is an inline closure in main());
//   (6) the real writeShutdownMarker with a hardlink / file symlink pre-planted at the leaf: the file it points at is untouched.
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripComments } from "./_strip-comments.mjs";
import { gracefulShutdownRegion } from "./_graceful-region.mjs";

useOwnLoomHome("loom-marker-pin-");
let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = (f) => pathToFileURL(path.join(here, "..", "dist", f)).href;
const { pinHome } = await import(dist("boot-precheck.js"));
const { acquireHomeLock } = await import(dist("home-lock.js"));
const { makeBootShutdownStub, makeGuardedShutdownMarkerWriter } = await import(dist("boot-shutdown-stub.js"));
const linkType = process.platform === "win32" ? "junction" : "dir";

/** root/x is a plain dir; the home is root/x/.loom; root/real/.loom is a stamped "real" home. */
async function scenario() {
  const root = mkdtempManaged("loom-msp-");
  const real = path.join(root, "real"), x = path.join(root, "x");
  const realHome = path.join(real, ".loom");
  fs.mkdirSync(realHome, { recursive: true });
  fs.writeFileSync(path.join(realHome, "stamp"), "real");
  fs.mkdirSync(x);
  const raw = path.join(x, ".loom");
  const lock = await acquireHomeLock(raw);
  const assertHome = pinHome(lock, raw, raw, { env: {}, exit: (c) => { throw new Error("EXIT-" + c); } });
  const swapToReal = () => { fs.rmSync(x, { recursive: true, force: true }); fs.symlinkSync(real, x, linkType); };
  // Same write shape as the real writeShutdownMarker (mkdir recursive, then write), resolved through the home path string.
  const write = (input) => {
    fs.mkdirSync(raw, { recursive: true });
    fs.writeFileSync(path.join(raw, "last-shutdown.json"), JSON.stringify({ reason: input.kind, detail: input.reason, signal: input.signal ?? null }));
  };
  const stopWith = (writer) => {
    const calls = { closeDb: 0, log: [], exit: [] };
    const stub = makeBootShutdownStub({ writeShutdownMarker: writer, closeDb: () => { calls.closeDb++; }, exit: (c) => calls.exit.push(c), log: (m) => calls.log.push(m) });
    stub("SIGTERM");
    return calls;
  };
  const guardedLog = [];
  const guarded = makeGuardedShutdownMarkerWriter(write, assertHome.refusal, (m) => guardedLog.push(m));
  return { realHome, raw, lock, assertHome, swapToReal, write, stopWith, guarded, guardedLog, x, root };
}
const names = (d) => (fs.existsSync(d) ? fs.readdirSync(d).sort().join(",") : "(absent)");

{ // (1) swap, then stop
  const s = await scenario();
  const before = names(s.realHome);
  s.swapToReal();
  const calls = s.stopWith(s.guarded);
  check("(1) no last-shutdown.json in the swapped-to home", !fs.existsSync(path.join(s.realHome, "last-shutdown.json")));
  check("(1) the swapped-to home is byte-for-byte as it was (no new entry)", names(s.realHome) === before);
  check("(1) exactly one loud refusal line, naming the marker", s.guardedLog.length === 1 && /REFUSING to start/.test(s.guardedLog[0]) && /shutdown marker NOT written: SIGTERM/.test(s.guardedLog[0]));
  check("(1) the stop exits 0 (never 1) and does NOT close the DB handle (its close would unlink the real home's -wal/-shm)", calls.closeDb === 0 && calls.exit.length === 1 && calls.exit[0] === 0);
  s.lock.release();
}
{ // (2) control A: clean boot + stop writes it
  const s = await scenario();
  const calls = s.stopWith(s.guarded);
  const f = path.join(s.raw, "last-shutdown.json");
  const rec = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
  check("(2) CONTROL A: an unswapped stop writes the marker", rec?.reason === "signal" && rec?.signal === "SIGTERM");
  check("(2) CONTROL A: no refusal logged, exit 0, DB closed exactly once", s.guardedLog.length === 0 && calls.exit[0] === 0 && calls.closeDb === 1);
  s.lock.release();
}
{ // (3) control B: unguarded writer leaks into the real home
  const s = await scenario();
  s.swapToReal();
  s.stopWith(s.write);
  check("(3) CONTROL B: the unguarded writer plants the marker in the swapped-to home", fs.existsSync(path.join(s.realHome, "last-shutdown.json")));
  s.lock.release();
}
{ // (4) reverted-to-new-directory swap, and a throwing check
  const s = await scenario();
  // Keep the ORIGINAL home directory alive (renamed aside, not deleted): a freed inode number is reused at once by
  // ext4/tmpfs, so deleting it would let the new same-named directory land on the same dev/ino and the compare could
  // not tell them apart (it can on win32 and APFS, which is why this only went red on Linux CI).
  fs.renameSync(s.x, path.join(s.root, "x-original"));
  s.swapToReal();
  fs.rmSync(s.x, { recursive: true, force: true }); // revert: a NEW plain directory of the same name
  fs.mkdirSync(s.x);
  fs.mkdirSync(s.raw); // the NEW home exists, so the refusal comes from the dev/ino compare, not from an ENOENT stat
  s.stopWith(s.guarded);
  check("(4) a swap reverted to a new same-named directory writes no marker, refused by the dev/ino compare",
    !fs.existsSync(path.join(s.raw, "last-shutdown.json")) && s.guardedLog.length === 1 && /different directory than the one the home claim was pinned to \(dev \d+ ino \d+, now dev \d+ ino \d+\)/.test(s.guardedLog[0]));
  s.lock.release();
  const log = [];
  let wrote = 0;
  makeGuardedShutdownMarkerWriter(() => { wrote++; }, () => { throw new Error("boom"); }, (m) => log.push(m))({ kind: "signal", reason: "SIGINT", signal: "SIGINT" });
  check("(4) a throwing check is a refusal: nothing written, one line", wrote === 0 && log.length === 1);
}
{ // (5) static wiring on comment-stripped dist/index.js (the shared stripper; the teardown has no hermetic seam)
  const src = stripComments(fs.readFileSync(path.join(here, "..", "dist", "index.js"), "utf8"));
  const region = gracefulShutdownRegion(fs.readFileSync(path.join(here, "..", "dist", "index.js"), "utf8"));
  check("(5) the guarded writer is built from assertHome.refusal", /const writeShutdownMarkerPinned = makeGuardedShutdownMarkerWriter\(writeShutdownMarker, assertHome\.refusal,/.test(src));
  check("(5) the boot stub is handed the guarded writer", /makeBootShutdownStub\(\{\s*writeShutdownMarker: writeShutdownMarkerPinned,/.test(src));
  check("(5) the full teardown region writes through the guarded writer", region.length > 0 && region.includes("writeShutdownMarkerPinned("));
  check("(5) the full teardown region has no bare writeShutdownMarker( call", !/(?<![\w.])writeShutdownMarker\(/.test(region));
  check("(5) no direct writeShutdownMarker( call anywhere in dist/index.js", !/(?<![\w.])writeShutdownMarker\(/.test(src));
}

{ // (6) the leaf: a link/hardlink planted at last-shutdown.json must not be written THROUGH (REAL writeShutdownMarker, no swap)
  const { writeShutdownMarker, LAST_SHUTDOWN_PATH } = await import(dist("shutdown-marker.js"));
  const stampDir = mkdtempManaged("loom-msp-stamp-");
  fs.mkdirSync(path.dirname(LAST_SHUTDOWN_PATH), { recursive: true });
  const shapes = [
    ["hardlink", (stamp) => fs.linkSync(stamp, LAST_SHUTDOWN_PATH)],
    ["file symlink", (stamp) => fs.symlinkSync(stamp, LAST_SHUTDOWN_PATH, "file")],
  ];
  for (const [name, plant] of shapes) {
    const stamp = path.join(stampDir, `stamp-${name.replace(" ", "-")}`);
    fs.writeFileSync(stamp, "STAMP");
    fs.rmSync(LAST_SHUTDOWN_PATH, { force: true });
    try { plant(stamp); } catch (err) {
      console.log(`SKIP  (6) ${name}: cannot create on this host (${err.code}); the hardlink case proves the same write-through class`);
      continue;
    }
    writeShutdownMarker({ kind: "signal", reason: "SIGTERM", signal: "SIGTERM" });
    check(`(6) a planted ${name} at the leaf: the stamp file it points at is untouched`, fs.readFileSync(stamp, "utf8") === "STAMP");
    const rec = (() => { try { return JSON.parse(fs.readFileSync(LAST_SHUTDOWN_PATH, "utf8")); } catch { return null; } })();
    check(`(6) a planted ${name}: the marker landed in the home itself (the link was replaced)`, rec?.reason === "signal" && !fs.lstatSync(LAST_SHUTDOWN_PATH).isSymbolicLink());
  }
}

await finishAndExit(failures === 0 ? 0 : 1);
