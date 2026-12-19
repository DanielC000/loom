import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// 2a6a292a round 24 — the human reset/re-adopt WRITES W (= the checked-out branch at its tip, with its trust
// record) instead of purging it, so no later first sight re-guesses the mainline from a side-branch checkout.
// Real throwaway git repos, NO remote.
//   (CARD)    reset on main (via the real route), main frozen by a raw commit, checkout moved to `experiment`, boot
//   (LMULTI)  the reviewer's sequence (a): two trusted branches, two landings on a side branch
//   (SOLO)    the reviewer's sequence (b): a landing on a side branch mints ITS trust record, then a re-reset + boot
//   (NEVER)   a never-seeded repo with no trust anywhere still seeds W from the checkout at boot (unchanged)
//   (RENAME)  a deliberate rename: checkout the new name, re-adopt -> W follows at once and boot stays quiet
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { registerForCleanup, useOwnLoomHome } from "./_tmp-fixture.mjs";
useOwnLoomHome("loom-mwrw-home-");

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { buildServer } = await import("../dist/gateway/server.js");
const MW = await import("../dist/git/mainline-watch.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const IDENT = { GIT_AUTHOR_NAME: "mwrw", GIT_AUTHOR_EMAIL: "mwrw@loom", GIT_COMMITTER_NAME: "mwrw", GIT_COMMITTER_EMAIL: "mwrw@loom" };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...IDENT }, stdio: ["ignore", "pipe", "pipe"] }).trim();
const GIT_ID = "-c user.email=mwrw@loom -c user.name=mwrw";
const now = new Date().toISOString();
const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const noReap = async () => ({ killedPids: [] });
const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };
const PASS = { passed: true, steps: [{ step: "gate", durationMs: 1, status: 0 }] };

const db = new Db();
const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { syncAttachBudgetMs: 60_000, runGate: async () => PASS, reapWorktreeProcesses: noReap });
const stub = {};
const app = await buildServer({ db, pty: stub, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, control: stub, usageStatus: stub });

let n = 0;
function scenario(tag) {
  const id = `${tag}-${++n}`;
  const S = { projId: `mwrw-proj-${id}-${sfx}`, repo: path.join(os.tmpdir(), `loom-mwrw-${id}-${sfx}`) };
  fs.mkdirSync(S.repo, { recursive: true }); registerForCleanup(S.repo);
  fs.writeFileSync(path.join(S.repo, "README.md"), "# mwrw\n");
  git(S.repo, "init", "-q"); git(S.repo, "config", "core.autocrlf", "false"); git(S.repo, "config", "user.email", "mwrw@loom"); git(S.repo, "config", "user.name", "mwrw");
  commitAll(S.repo, "init", GIT_ID);
  S.main = git(S.repo, "rev-parse", "--abbrev-ref", "HEAD");
  S.c0 = git(S.repo, "rev-parse", "HEAD");
  db.insertProject({ id: S.projId, name: id, repoPath: S.repo, vaultPath: S.repo, config: { orchestration: { gateCommand: "pnpm gate" } }, createdAt: now, archivedAt: null });
  S.key = MW.mainlineWatermarkKey(S.projId, "primary");
  S.w = () => MW.parseMainlineWatermark(db.getMeta(S.key));
  S.trust = (b) => db.getMainlineBranchTrust(S.projId, "primary", b);
  S.events = () => db.listEventsSince(0, 100000).filter((e) => e.kind === "mainline_moved_outside_loom" && e.detail?.projectId === S.projId && e.detail?.source !== "human-reset");
  S.tip = (b) => git(S.repo, "rev-parse", `refs/heads/${b}`);
  S.commit = (name) => { fs.writeFileSync(path.join(S.repo, name), `${name}\n`); commitAll(S.repo, `chore(x): ${name}`, GIT_ID); return git(S.repo, "rev-parse", "HEAD"); };
  S.boot = () => sessions.checkMainlineMovesOnBoot();
  // the REAL human route: reads whatever is CURRENTLY checked out and adopts it.
  S.reset = async () => (await app.inject({ method: "POST", url: `/api/projects/${S.projId}/mainline-watermark/reset` })).json();
  S.banner = async () => (await app.inject({ method: "GET", url: `/api/projects/${S.projId}/mainline-trust` })).json().repos?.[0] ?? null;
  return S;
}

try {
  // ── (CARD) the card's exact symptom, through the real route ────────────────────────────────────────────
  {
    const S = scenario("card");
    check("(CARD) setup: the throwaway repo has NO remote", git(S.repo, "remote") === "");
    const r = await S.reset();
    check("(CARD) the reset on main WRITES W = {main, c0} and main's trust (not a purge)", r.reset === true && S.w()?.branch === S.main && S.w()?.sha === S.c0 && S.trust(S.main) === S.c0);
    const c1 = S.commit("raw.txt");
    git(S.repo, "checkout", "-q", "-b", "experiment");
    check("(CARD) setup: main is frozen (tip past trust) and the checkout is on `experiment`", S.tip(S.main) === c1 && S.trust(S.main) === S.c0);
    await S.boot();
    check("(CARD) boot leaves W on main (never re-seeded onto `experiment`)", S.w()?.branch === S.main && S.w()?.sha === S.c0);
    const ev = S.events();
    check("(CARD) the ordinary boot branch-diverted alert was filed (HIGH)", ev.length === 1 && ev[0].detail.evidence?.join() === "branch-diverted" && ev[0].detail.severity === "high" && ev[0].detail.expectedBranch === S.main && ev[0].detail.observedBranch === "experiment");
    const b = await S.banner();
    check("(CARD) the Git-page banner route reads W: main, frozen", b?.branch === S.main && b?.frozen === true && b?.trustedSha === S.c0);
    check("(CARD) no trust record was minted for `experiment`", S.trust("experiment") === null);
    await S.boot();
    check("(CARD) a second boot is deduped", S.events().length === 1 && S.w()?.sha === S.c0);
  }

  // ── (LMULTI) the reviewer's sequence (a) ───────────────────────────────────────────────────────────────
  {
    const S = scenario("lmulti");
    db.resetMainlineWatermark(S.projId, "primary", { branch: S.main, sha: S.c0 });
    git(S.repo, "branch", "side"); db.setMainlineBranchTrust(S.projId, "primary", "side", S.c0);
    git(S.repo, "checkout", "-q", "-b", "experiment");
    const checked1 = git(S.repo, "rev-parse", "HEAD");
    const landed1 = S.commit("lm1.txt");
    await sessions.advanceMainlineWatermark(S.projId, "primary", S.repo, checked1, landed1, "verified", null, null, null);
    const landed2 = S.commit("lm2.txt");
    await sessions.advanceMainlineWatermark(S.projId, "primary", S.repo, landed1, landed2, "verified", null, null, null);
    check("(LMULTI) after two landings on a side branch W is still main (a side-branch trust record is not evidence of mainline)", S.w()?.branch === S.main && S.w()?.sha === S.c0);
  }

  // ── (SOLO) the reviewer's sequence (b) ─────────────────────────────────────────────────────────────────
  {
    const S = scenario("solo");
    db.resetMainlineWatermark(S.projId, "primary", { branch: S.main, sha: S.c0 });
    git(S.repo, "checkout", "-q", "-b", "experiment");
    // A side branch can carry its own trust record (a landing minted it while W was absent, a checkout-create, an older reset).
    // Stamp it directly: with W = main a landing on `experiment` is itself a divert and mints nothing.
    const landed = S.commit("solo.txt");
    db.setMainlineBranchTrust(S.projId, "primary", "experiment", landed);
    check("(SOLO) setup: `experiment` carries its own trust record", S.trust("experiment") === landed && S.w()?.branch === S.main);
    // main frozen by a raw commit, then the human re-adopts main (at its older trusted sha) while the checkout sits on `experiment`.
    git(S.repo, "checkout", "-q", S.main); S.commit("raw.txt"); git(S.repo, "checkout", "-q", "experiment");
    db.resetMainlineWatermark(S.projId, "primary", { branch: S.main, sha: S.c0 });
    check("(SOLO) the re-reset wrote W = {main, c0} (not purged)", S.w()?.branch === S.main && S.w()?.sha === S.c0);
    await S.boot();
    check("(SOLO) boot leaves W on main although `experiment` carries its own trust record", S.w()?.branch === S.main && S.w()?.sha === S.c0);
    check("(SOLO) the divert alert fires for the off-mainline checkout", S.events().some((e) => e.detail.evidence?.includes("branch-diverted") && e.detail.observedBranch === "experiment"));
  }

  // ── (NEVER) a never-seeded repo: first sight at boot seeds W from the checkout, quietly (unchanged) ─────
  {
    const S = scenario("never");
    git(S.repo, "checkout", "-q", "-b", "experiment");
    await S.boot();
    check("(NEVER) no W, no trust anywhere: W seeds from the checkout exactly as before and stays quiet", S.w()?.branch === "experiment" && S.events().length === 0 && S.trust("experiment") === null);
  }

  // ── (RENAME) a deliberate mainline rename moves W with one re-adopt ────────────────────────────────────
  {
    const S = scenario("rename");
    await S.reset();
    git(S.repo, "branch", "-m", S.main, "trunk");
    await S.boot();
    check("(RENAME) setup: the renamed checkout alerts against the old W branch", S.events().some((e) => e.detail.evidence?.includes("branch-diverted")));
    const r = await S.reset();
    check("(RENAME) re-adopt on the new name writes W = {trunk, tip} at once", r.reset === true && S.w()?.branch === "trunk" && S.w()?.sha === S.c0 && S.trust("trunk") === S.c0);
    const before = S.events().length;
    await S.boot();
    check("(RENAME) boot after the re-adopt is quiet", S.events().length === before && S.w()?.branch === "trunk");
  }
} finally {
  try { await app.close(); } catch { /* ignore */ }
  try { db.close?.(); } catch { /* ignore */ }
}
if (failures) { console.log(`\n${failures} check(s) FAILED`); process.exit(1); }
console.log("\nall checks passed");
