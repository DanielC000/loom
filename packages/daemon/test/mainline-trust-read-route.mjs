import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card ab5b7f05 — GET /api/projects/:id/mainline-trust, the READ model behind the Git page's "main moved
// outside Loom" banner. Display only: it never writes trust; the remedy stays the human-only reset route.
//   (A) a repo with no watermark, trust record or alert is omitted entirely (nothing to show).
//   (B) trust == the branch's live tip ⇒ listed, frozen:false, commits [].
//   (C) a hand commit on the trusted branch ⇒ frozen:true, trustedSha/liveTip named, the commit listed.
//   (D) the human-only reset route re-adopts the live head ⇒ the SAME read goes back to frozen:false.
//   (E) an unresolved alert marker freezes it even with trust == tip; a `first-sight-declined` marker
//       (informational only) does not.
//   (F) the commit list is capped at MAINLINE_TRUST_GAP_CAP with commitsTruncated:true past it.
//   (G) the checkout being on a different branch is reported (the reset adopts whatever is checked out).
//   (H) 404 for an unknown project.
// HERMETIC + CLAUDE-FREE + NETWORK-FREE (Db + buildServer via app.inject, a real throwaway git repo).
// Run: 1) build (pnpm build), 2) node test/mainline-trust-read-route.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-mtrust-read-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
process.env.LOOM_PORT = String(hermeticPort());
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome; // Windows: os.homedir() reads USERPROFILE
process.env.HOME = sandboxHome;        // POSIX

import { requireHermeticEnv } from "./_guard.mjs";
import { hermeticPort } from "./_hermetic-port.mjs";
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { buildServer } = await import("../dist/gateway/server.js");
const MW = await import("../dist/git/mainline-watch.js");

const now = new Date().toISOString();
const repo = path.join(os.tmpdir(), `loom-mtrust-read-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
const IDENT = { GIT_AUTHOR_NAME: "mtr", GIT_AUTHOR_EMAIL: "mtr@loom", GIT_COMMITTER_NAME: "mtr", GIT_COMMITTER_EMAIL: "mtr@loom" };
// GIT_CONFIG_GLOBAL/SYSTEM pinned to the null device so the host's own git config (hooks, signing, a
// default branch name) can't leak into the fixture.
const nullDev = process.platform === "win32" ? "NUL" : "/dev/null";
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, ...IDENT, GIT_CONFIG_GLOBAL: nullDev, GIT_CONFIG_NOSYSTEM: "1" }, stdio: ["ignore", "pipe", "pipe"] }).trim();
let n = 0;
const commit = (subject) => { fs.writeFileSync(path.join(repo, "f.txt"), `${++n}\n`); git("add", "-A"); git("commit", "-q", "-m", subject); return git("rev-parse", "HEAD"); };

try {
  git("init", "-q", "-b", "main");
  const base = commit("init");
  const db = new Db(path.join(tmpHome, "mtrust.db"));
  const stub = {};
  const app = await buildServer({ db, pty: stub, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, control: stub, usageStatus: stub });
  const read = async (id = "pT") => { const r = await app.inject({ method: "GET", url: `/api/projects/${id}/mainline-trust` }); return { status: r.statusCode, body: r.json() }; };
  const primary = (b) => b.repos.find((r) => r.repoKey === "primary");
  try {
    db.insertProject({ id: "pT", name: "Trust", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false, repos: [] });

    // (A)
    const a = await read();
    check("(A) 200 and no entry when nothing is recorded", a.status === 200 && Array.isArray(a.body.repos) && a.body.repos.length === 0);

    // (B)
    db.setMeta(MW.mainlineWatermarkKey("pT", "primary"), JSON.stringify({ branch: "main", sha: base }));
    db.setMainlineBranchTrust("pT", "primary", "main", base);
    const b = primary((await read()).body);
    check("(B) trust == live tip ⇒ listed, not frozen, no commits", !!b && b.frozen === false && b.trustedSha === base && b.liveTip === base && Array.isArray(b.commits) && b.commits.length === 0 && b.branch === "main");

    // (C)
    const hand = commit("hand commit outside loom");
    const c = primary((await read()).body);
    check("(C) a hand commit freezes trust", c.frozen === true && c.trustedSha === base && c.liveTip === hand);
    check("(C) the commit between trusted and live is listed with its subject", c.commits?.length === 1 && c.commits[0].hash === hand && c.commits[0].subject === "hand commit outside loom" && c.commitsTruncated === false);
    check("(C) a pure read never writes trust", db.getMainlineBranchTrust("pT", "primary", "main") === base);

    // (D)
    const reset = await app.inject({ method: "POST", url: "/api/projects/pT/mainline-watermark/reset" });
    check("(D) the reset route succeeds", reset.statusCode === 200 && reset.json().reset === true);
    const d = primary((await read()).body);
    check("(D) after re-adopting, the same read is clean", !!d && d.frozen === false && d.trustedSha === hand && d.liveTip === hand);

    // (E)
    const aKey = MW.mainlineBootAlertKey("pT", "primary");
    db.setMeta(aKey, JSON.stringify({ branch: "main", from: base, to: hand, evidence: ["untrusted-tip-mismatch"], suspectShas: [hand], nudgedAt: null }));
    const e1 = primary((await read()).body);
    check("(E) an unresolved alert freezes it even with trust == tip", e1.frozen === true && e1.alert?.from === base && e1.alert?.to === hand);
    db.setMeta(aKey, JSON.stringify({ branch: "main", from: base, to: hand, evidence: ["first-sight-declined"], suspectShas: [], nudgedAt: now }));
    const e2 = primary((await read()).body);
    check("(E) a first-sight-declined marker is informational, not frozen", e2.frozen === false && e2.alert === null);
    db.deleteMeta(aKey);

    // (F)
    for (let i = 0; i < MW.MAINLINE_TRUST_GAP_CAP + 2; i++) commit(`bulk ${i}`);
    const f = primary((await read()).body);
    check("(F) the commit list is capped and flagged truncated", f.frozen === true && f.commits.length === MW.MAINLINE_TRUST_GAP_CAP && f.commitsTruncated === true && f.commits[0].subject === `bulk ${MW.MAINLINE_TRUST_GAP_CAP + 1}`);

    // (G)
    // The reset in (D) purged W (it only re-seeds at the next landing), so re-seed it as a landing would;
    // with no W the branch is read off the checkout itself.
    db.setMeta(MW.mainlineWatermarkKey("pT", "primary"), JSON.stringify({ branch: "main", sha: hand }));
    git("checkout", "-q", "-b", "side");
    const g = primary((await read()).body);
    check("(G) a checkout on another branch is reported; the trusted branch stays main", g.branch === "main" && g.checkedOutBranch === "side" && g.frozen === true);
    git("checkout", "-q", "main");

    // (I) after a reset W is gone: a hand commit on main followed by checking out an untrusted branch must
    //     still surface main's freeze (the ONE trusted branch), never silently drop it.
    const r2 = await app.inject({ method: "POST", url: "/api/projects/pT/mainline-watermark/reset" });
    check("(I) reset again", r2.statusCode === 200);
    const trustedNow = git("rev-parse", "HEAD");
    const hand2 = commit("another hand commit");
    git("checkout", "-q", "-b", "elsewhere");
    const i = primary((await read()).body);
    check("(I) with no W, the one trusted branch's freeze still shows while another branch is checked out", !!i && i.branch === "main" && i.frozen === true && i.trustedSha === trustedNow && i.liveTip === hand2 && i.checkedOutBranch === "elsewhere");
    git("checkout", "-q", "main");

    // (H)
    check("(H) 404 for an unknown project", (await read("nope")).status === 404);
  } finally {
    await app.close?.();
    db.close();
  }
} finally {
  for (const d of [tmpHome, repo]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — GET /api/projects/:id/mainline-trust reports a frozen trust record (hand commit or unresolved alert) with the commits in between, capped, goes clean after the human reset route re-adopts, and never writes trust itself."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
