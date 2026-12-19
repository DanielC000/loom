#!/usr/bin/env node
// Selftest of the git stand-in's "release" mode: a matching git call is held until the rule's release file exists, then runs the real git unchanged; a non-matching call and a disarmed shim pass straight through.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitShimAvailable, installGitShim, withShimOnPath } from "../lib/git-shim.mjs";

if (!gitShimAvailable()) { console.log("skip: no C# compiler to build the git stand-in on this host"); process.exit(0); }

let failed = 0;
const t = (name, ok) => { console.log(`${ok ? "ok  " : "FAIL"} ${name}`); if (!ok) failed++; };
const until = async (fn, what) => { for (let i = 0; i < 200; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 50)); } throw new Error(`timed out: ${what}`); };

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lgsr-"));
try {
  const shim = installGitShim(path.join(root, "gs"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const env = withShimOnPath(process.env, shim.dir);
  const run = (...args) => {
    const child = spawn("git", args, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const r = { out: "", code: null };
    child.stdout.on("data", (d) => { r.out += d; });
    r.done = new Promise((res) => child.on("close", (code) => { r.code = code; res(r); }));
    return r;
  };
  const releaseFile = path.join(root, "release.txt");

  shim.arm({ sub: "rev-parse", has: ["--git-dir"], mode: "release", releaseFile, holdMs: 8000, once: true });
  const held = run("rev-parse", "--git-dir");
  await until(() => shim.calls().some((c) => c.mode === "release"), "the held call reaching the shim");
  t("a matching call is recorded as held", shim.calls().filter((c) => c.mode === "release").length === 1);
  const other = await run("rev-parse", "--is-inside-work-tree").done;
  await new Promise((r) => setTimeout(r, 1000)); // absence window: twenty of the shim's 50 ms polls; the red proof is a shim that releases at its first poll
  t("a call the rule does not match passes straight through while the held one waits", other.code === 0 && other.out.trim() === "true" && held.code === null);
  fs.writeFileSync(releaseFile, "go\n");
  await held.done;
  t("after the release file appears the held call runs the real git and exits 0", held.code === 0 && held.out.trim() === ".git");
  const released = shim.calls().filter((c) => c.mode === "released");
  t("the held call was released by the file, not by its expiry", released.length === 1 && released[0].by === "file");
  const heldRec = shim.calls().find((c) => c.mode === "release");
  t("both records carry the call's directory and a time, and the release is not before the hold", [heldRec, released[0]].every((r) => typeof r.cwd === "string" && r.cwd.includes(path.basename(repo)) && Number.isFinite(r.t)) && released[0].t >= heldRec.t + 1000);
  const again = await run("rev-parse", "--git-dir").done;
  t("a once rule is consumed: the next matching call is not held", again.code === 0 && shim.calls().filter((c) => c.mode === "release").length === 1);
  t("the shim is disarmed after its only rule was consumed", !shim.isArmed());
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} FAILED` : "\nall ok");
process.exit(failed ? 1 : 0);
