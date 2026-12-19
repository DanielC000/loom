// B1 CLI round 15 (TS tests cli-start-guard-wiring, start-guard-symlinked-ancestor-key, start-guard-8dot3-key, start-guard-race): a second `loom start --detach` refuses while another launcher holds the
// OS-released start guard for the same LOOM_HOME and port, and the guard's key is the canonical home, so a home reached through a symlinked ancestor or an 8.3 short name is the same home. The judge holds the guard
// itself (lib/start-guard.mjs; the pipe or socket name is a pinned TS and Rust launcher interop contract). Every run is inert (lib/cli.mjs), and no leg can launch a daemon: a stand-in answers /api/version on the
// port. Past the guard, this checkout's launch exits 1 at resolveDaemonEntry (bin/loom.mjs:525), before the probe; a correct packaged or Rust launcher stops at the fetchVersion probe (:529), which the stand-in answers (read from :297-310, not run), so neither spawns. The npm stand-in lives outside the home, so the home is exactly what the judge made.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { freePort, tempDir } from "../lib/daemon.mjs";
import { homeEntries, runCli } from "../lib/cli.mjs";
import { S } from "../lib/runner.mjs";
import { GUARD_REFUSAL, guardSupported, holdGuard } from "../lib/start-guard.mjs";

const NO_PRIMITIVE = ["the start guard is held through an OS-released primitive", "this platform has none"];
const refused = (r) => [r.timedOut, r.code, r.stdout.trim(), r.stderr];
const REFUSED = [false, 0, GUARD_REFUSAL, ""];
const notRefused = (r) => [r.timedOut, r.stdout.includes(GUARD_REFUSAL)];

const standIn = (c, port) => new Promise((resolve, reject) => {
  const srv = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/api/version") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ version: "0.0.0" })); return; }
    res.writeHead(404).end();
  });
  srv.once("error", reject);
  srv.listen(port, "127.0.0.1", () => { c.onDone(() => new Promise((r) => srv.close(() => r()))); resolve(srv); });
});
const heldWhile = async (holdHome, holdPort, run) => {
  const release = await holdGuard(holdHome, holdPort);
  try { return await run(); } finally { await release(); }
};
const rig = (c, prefix) => {
  const npm = tempDir(`${prefix}npm-`);
  c.onDone(() => fs.rmSync(npm, { recursive: true, force: true }));
  return (home, port) => runCli(["start", "--detach", "--port", String(port), "--no-open"], { home, port, timeoutMs: 30000, guardRoot: npm });
};

export default [
  S("cli-start-detach-refuses-while-another-launcher-holds-the-start-guard-for-the-same-home-and-port", "loom start --detach exits 0 saying a start is already in progress, writing nothing into the home, while the guard is held for the same home and port, and a guard held for another port or another home does not refuse it", ["loom start --detach"], async (c) => {
    if (!guardSupported()) { c.skip(...NO_PRIMITIVE); return; }
    const home = tempDir("lj-cli-guard-");
    const otherHome = tempDir("lj-cli-guard-other-");
    c.onDone(() => { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(otherHome, { recursive: true, force: true }); });
    const port = await freePort();
    const otherPort = await freePort();
    await standIn(c, port);
    const start = rig(c, "lj-cli-guard-");

    const held = await heldWhile(home, port, () => start(home, port));
    c.eq("(1) with the guard held for this home and port, start --detach exits 0 with exactly the refusal line and nothing on stderr", refused(held), REFUSED);
    c.eq("(1) it wrote nothing: the home is still empty, and no npm call was made", [homeEntries(home), held.npmCalls], [[], []]);

    for (const [what, holdHome, holdPort] of [["another port", home, otherPort], ["another home", otherHome, port]]) {
      const run = await heldWhile(holdHome, holdPort, () => start(home, port));
      c.eq(`(2) with the guard held for ${what}, start --detach is not refused`, notRefused(run), [false, false]);
      c.eq(`(2) and, held for ${what}, it writes nothing into the home`, [homeEntries(home), run.npmCalls], [[], []]);
    }
  }),

  S("cli-start-detach-keys-the-start-guard-on-the-real-home-through-a-symlinked-ancestor-whether-or-not-the-home-exists", "with the guard held for a real directory's .loom, loom start --detach on the same home reached through a symlinked or junctioned ancestor is refused both while the .loom directory does not exist and once it does", ["loom start --detach"], async (c) => {
    if (!guardSupported()) { c.skip(...NO_PRIMITIVE); return; }
    const root = tempDir("lj-cli-guard-link-");
    c.onDone(() => fs.rmSync(root, { recursive: true, force: true }));
    const realDir = path.join(root, "real-loom-root");
    const linkDir = path.join(root, "link-to-real");
    fs.mkdirSync(realDir);
    fs.symlinkSync(realDir, linkDir, process.platform === "win32" ? "junction" : "dir");
    const port = await freePort();
    await standIn(c, port);
    const start = rig(c, "lj-cli-guard-link-");
    const realHome = path.join(realDir, ".loom");
    const viaLink = path.join(linkDir, ".loom");

    c.eq("(1) the home does not exist, through either spelling", [fs.existsSync(realHome), fs.existsSync(viaLink)], [false, false]);
    const absent = await heldWhile(realHome, port, () => start(viaLink, port));
    c.eq("(1) with the real home's guard held and the home absent, start --detach through the link is refused", refused(absent), REFUSED);
    c.eq("(1) the refused launch did not create the home", [fs.existsSync(realHome), fs.existsSync(viaLink)], [false, false]);
    fs.mkdirSync(realHome);
    const present = await heldWhile(realHome, port, () => start(viaLink, port));
    c.eq("(2) with the guard held once the home exists, start --detach through the link is refused the same way", refused(present), REFUSED);
    c.eq("(2) the refused launch into the existing home wrote nothing into it", [homeEntries(realHome), present.npmCalls], [[], []]);
    const released = await start(viaLink, port);
    c.eq("(3) once the guard is released, start --detach through the link is no longer refused and writes nothing into the home", [notRefused(released), homeEntries(realHome)], [[false, false], []]);
  }),

  S("cli-start-detach-keys-the-start-guard-on-the-long-spelling-of-an-8dot3-short-home", "on Windows with the guard held for a long-named directory, loom start --detach on the same directory spelt by its 8.3 short alias is refused", ["loom start --detach"], async (c) => {
    if (process.platform !== "win32") { c.skip("8.3 short names exist only on Windows", "this platform is not Windows"); return; }
    const container = tempDir("lj-cli-guard-8dot3-");
    c.onDone(() => fs.rmSync(container, { recursive: true, force: true }));
    const leaf = "LongDirectoryNameForTesting";
    const longHome = path.join(container, leaf);
    fs.mkdirSync(longHome);
    const listing = execFileSync("cmd.exe", ["/c", "dir", "/x", container], { encoding: "utf8" });
    const alias = listing.split(/\r?\n/).map((l) => { const i = l.indexOf("<DIR>"); return i < 0 ? [] : l.slice(i + 5).trim().split(/\s+/); }).find((t) => t.at(-1) === leaf && t.length >= 2)?.[0];
    if (!alias) { c.skip("the directory has an 8.3 short alias", "8.3 name generation is off on this volume"); return; }
    const shortHome = path.join(container, alias);
    c.eq("(1) the short alias is another spelling of the same real directory", [shortHome === longHome, fs.realpathSync.native(shortHome) === fs.realpathSync.native(longHome)], [false, true]);
    const port = await freePort();
    await standIn(c, port);
    const start = rig(c, "lj-cli-guard-8dot3-");
    const run = await heldWhile(longHome, port, () => start(shortHome, port));
    c.eq("(1) with the long spelling's guard held, start --detach through the short spelling is refused", refused(run), REFUSED);
    c.eq("(1) it wrote nothing into the home", homeEntries(longHome), []);
    const released = await start(shortHome, port);
    c.eq("(2) once the guard is released, start --detach through the short spelling is no longer refused and writes nothing into the home", [notRefused(released), homeEntries(longHome)], [[false, false], []]);
  }),
];
