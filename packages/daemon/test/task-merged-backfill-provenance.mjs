import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 494332aa — a ship-state stamp cached by GET /api/tasks/:id's lazy backfill is a READ-TIME scan result,
// never the landing's own record. Proves, on a real temp git repo + real Db + the REAL buildServer:
//   (1) a backfilled stamp is marked (mergedStampSource "backfill") and MCP getProjectTask reports
//       mergedVerificationAtMerge:null for it (never labels a read-time tier "at merge");
//   (2) the REST stamp is NOT frozen: when the landing is later revoked (commit gone from the repo — a
//       DEFINITIVE negative), the next GET drops the cached sha instead of serving it forever;
//   (2b) a scan that merely CANNOT SEE the landing is not a revocation: a missing/moved repo keeps both a
//       "backfill" and a "backfill-verification" stamp unchanged;
//   (3) a REAL landing's stamp (updateTask with mergedSha) clears the marker, MCP reports its tier at merge,
//       and the REST read never overwrites it, even though a scan would resolve a different sha;
//   (4) a same-sha tier-only fill is marked "backfill-verification": the real sha stays, the tier is read-time,
//       MCP at-merge is null;
//   (4b) a "backfill-verification" row under a definitive negative keeps its real sha and loses the tier;
//   (5a) ledger rows appearing later refresh a marked stale tier to "ledger" (a positive scan is applied);
//   (5c) the deferral auto-clear's blocker cache-fill writes a "backfill" marker, not an at-merge stamp;
//   (5e) a legacy UNMARKED row (no landing anywhere) is untouched by the read;
//   (6) a landing OUTSIDE the scan window (truncated scan) keeps the stamp unchanged.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { useOwnLoomHome, cleanupPathSync } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = useOwnLoomHome("bf-prov-");
process.env.LOOM_PORT = "45412";
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;

const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { taskKey } = await import("../dist/git/worktrees.js");
const { getProjectTask, createProjectTask, updateProjectTask } = await import("../dist/mcp/tasks.js");

const stub = {};
const now = new Date().toISOString();
const git = (cwd, args) => execSync(`git ${args}`, { cwd }).toString().trim();
const repo = path.join(os.tmpdir(), `loom-bf-prov-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
execSync("git init -q && git -c user.email=x@loom -c user.name=x commit --allow-empty -q -m init", { cwd: repo });
const base = git(repo, "rev-parse HEAD");
const defaultBranch = git(repo, "rev-parse --abbrev-ref HEAD");
const land = (t) => git(repo, `-c user.email=x@loom -c user.name=x commit --allow-empty -q -m "feat(x): landed" -m "Loom-Worker-Branch: loom/${taskKey(t.id)}"`);
const headShort = () => git(repo, "rev-parse HEAD").slice(0, 7);

const db = new Db(path.join(tmpHome, "test.db"));
db.insertProject({ id: "pRepo", name: "Repo", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
const mk = (id, extra = {}) => { const t = { id: `${id}-${Date.now()}`, projectId: "pRepo", title: id, body: "", columnKey: "done", position: 1, priority: "p2", createdAt: now, updatedAt: now, ...extra }; db.insertTask(t); return t; };
const stamp = (id, o) => db.setTaskMergedInfoNoTouch(id, { mergedSha: o.sha, mergedRepoKey: null, mergedDate: "2026-01-01T00:00:00.000Z", mergedVerification: o.ver ?? null, mergedStampSource: o.source ?? null });

let app;
try {
  app = await buildServer({ db, pty: stub, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, control: stub, usageStatus: stub });
  const get = async (id) => (await app.inject({ method: "GET", url: `/api/tasks/${id}` })).json();

  // (1) + (2): backfilled stamp, then the landing is revoked
  const t1 = mk("prov-backfill");
  land(t1);
  const sha1 = headShort();
  const r1 = await get(t1.id);
  check("(1) REST backfills the sha", r1.mergedSha === sha1);
  check("(1) REST row carries mergedStampSource \"backfill\"", r1.mergedStampSource === "backfill");
  const m1 = await getProjectTask(db, "pRepo", t1.id);
  check("(1) MCP merged is live (non-null)", m1.merged?.sha === sha1);
  check("(1) MCP mergedVerificationAtMerge is null for a read-time stamp (never labelled \"at merge\")", m1.mergedVerificationAtMerge === null);
  check("(1) MCP rows do not leak the internal mergedStampSource key", !("mergedStampSource" in m1));

  // (2b) a scan that cannot SEE the repo is not a revocation — both marked shapes survive a moved repo
  const t2b = mk("prov-backfill-unseen");
  stamp(t2b.id, { sha: sha1, ver: "trailer-only", source: "backfill" });
  const t2c = mk("prov-bfv-unseen");
  stamp(t2c.id, { sha: "abc1234", ver: "trailer-only", source: "backfill-verification" });
  fs.renameSync(repo, `${repo}-moved`);
  try {
    const u1 = await get(t2b.id);
    const u2 = await get(t2c.id);
    check("(2b) a moved repo keeps a \"backfill\" stamp (sha + tier + marker)", u1.mergedSha === sha1 && u1.mergedVerification === "trailer-only" && u1.mergedStampSource === "backfill");
    check("(2b) a moved repo keeps a \"backfill-verification\" row's tier", u2.mergedSha === "abc1234" && u2.mergedVerification === "trailer-only" && u2.mergedStampSource === "backfill-verification");
  } finally {
    fs.renameSync(`${repo}-moved`, repo);
  }

  git(repo, `reset -q --hard ${base}`); // the landing is revoked: no commit proves the merge any more
  const m1b = await getProjectTask(db, "pRepo", t1.id);
  check("(2) setup: live MCP read now says not merged", m1b.merged === null);
  const r1b = await get(t1.id);
  check("(2) REST no longer serves the frozen cached sha after a DEFINITIVE revocation", r1b.mergedSha === null);
  check("(2) the dropped stamp is persisted as dropped (marker cleared too)", db.getTask(t1.id)?.mergedSha == null && db.getTask(t1.id)?.mergedStampSource == null);

  // (4b) a "backfill-verification" row under the same definitive negative: real sha kept, read-time tier reset
  const r2c = await get(t2c.id);
  check("(4b) definitive negative keeps a \"backfill-verification\" row's real sha", r2c.mergedSha === "abc1234");
  check("(4b) ... and resets its read-time tier + marker", r2c.mergedVerification == null && r2c.mergedStampSource == null);

  // (5e) a legacy UNMARKED row with no landing anywhere is untouched by the read
  const t5e = mk("prov-legacy");
  db.updateTask(t5e.id, { mergedSha: "dead123", mergedRepoKey: null, mergedDate: "2026-01-01T00:00:00.000Z", mergedVerification: "content" });
  const r5e = await get(t5e.id);
  check("(5e) a legacy unmarked row keeps sha + tier and stays unmarked", r5e.mergedSha === "dead123" && r5e.mergedVerification === "content" && r5e.mergedStampSource == null);

  // (3) a real landing's stamp is authoritative
  const t3 = mk("prov-real");
  land(t3);
  db.updateTask(t3.id, { mergedSha: "abc1234", mergedRepoKey: null, mergedDate: "2026-01-01T00:00:00.000Z", mergedVerification: "content" });
  check("(3) a real landing leaves no backfill marker", db.getTask(t3.id)?.mergedStampSource == null);
  const m3 = await getProjectTask(db, "pRepo", t3.id);
  check("(3) MCP reports the tier recorded at merge", m3.mergedVerificationAtMerge === "content");
  const r3 = await get(t3.id);
  check("(3) REST never overwrites a real landing's stamp with the scan's different sha", r3.mergedSha === "abc1234" && r3.mergedVerification === "content");
  // a real landing over a prior backfill clears the marker
  const t3b = mk("prov-real-over-backfill");
  land(t3b);
  await get(t3b.id);
  check("(3b) setup: backfilled first", db.getTask(t3b.id)?.mergedStampSource === "backfill");
  db.updateTask(t3b.id, { mergedSha: "def5678", mergedVerification: "content" });
  check("(3b) a later real landing write clears the marker", db.getTask(t3b.id)?.mergedStampSource == null);

  // (4) same-sha tier-only fill
  const t4 = mk("prov-tier-only");
  land(t4);
  const sha4 = headShort();
  db.updateTask(t4.id, { mergedSha: sha4, mergedRepoKey: null, mergedDate: "2026-01-01T00:00:00.000Z" });
  const r4 = await get(t4.id);
  check("(4) tier filled for the recorded sha", r4.mergedSha === sha4 && r4.mergedVerification != null);
  check("(4) marked \"backfill-verification\" (sha real, tier read-time)", r4.mergedStampSource === "backfill-verification");
  const m4 = await getProjectTask(db, "pRepo", t4.id);
  check("(4) MCP at-merge tier null; sha untouched", m4.mergedVerificationAtMerge === null && m4.mergedSha === sha4);

  // (5c) the deferral auto-clear's blocker cache-fill writes a "backfill" marker
  const blocker = createProjectTask(db, "pRepo", { title: "blocker card" });
  const dependent = createProjectTask(db, "pRepo", { title: "dependent card" });
  await updateProjectTask(db, "pRepo", dependent.id, { deferred: true, deferredUntilTaskId: blocker.id });
  git(repo, `-c user.email=x@loom -c user.name=x commit --allow-empty -q -m "feat(x): blocker landed" -m "Loom-Worker-Branch: loom/${taskKey(blocker.id)}"`);
  const blockerSha = headShort();
  const dep = await getProjectTask(db, "pRepo", dependent.id);
  check("(5c) setup: the dependent's deferral auto-cleared on the blocker's live merge", dep.deferred === false);
  const brow = db.getTask(blocker.id);
  check("(5c) the blocker's cache-fill stamped the sha", brow?.mergedSha === blockerSha);
  check("(5c) ... marked \"backfill\" (never an unmarked, at-merge-looking stamp)", brow?.mergedStampSource === "backfill");

  // (6) a landing OUTSIDE the scan window: a truncated scan is never a definitive negative
  const t6 = mk("prov-window");
  land(t6);
  const sha6 = headShort();
  const r6a = await get(t6.id);
  check("(6) setup: backfilled while still in the window", r6a.mergedSha === sha6 && r6a.mergedStampSource === "backfill");
  const top = git(repo, "rev-parse HEAD");
  let stream = "";
  for (let i = 0; i < 5100; i++) stream += `commit refs/heads/${defaultBranch}\ncommitter x <x@loom> ${1700000000 + i} +0000\ndata 2\nc\n${i === 0 ? `from ${top}\n` : ""}\n`;
  execSync("git fast-import --quiet", { cwd: repo, input: stream, maxBuffer: 64 * 1024 * 1024 });
  git(repo, "reset -q --hard HEAD");
  check("(6) setup: the landing is now > 5000 commits deep", Number(git(repo, `rev-list --count ${sha6}..HEAD`)) > 5000);
  const m6 = await getProjectTask(db, "pRepo", t6.id);
  check("(6) setup: the live scan can no longer see it (merged null)", m6.merged === null);
  const r6b = await get(t6.id);
  check("(6) the truncated scan keeps the stamp unchanged", r6b.mergedSha === sha6 && r6b.mergedStampSource === "backfill");

  // (5a) ledger rows appear later: a marked stale trailer-only tier is refreshed to "ledger".
  // Kept LAST — the first ledger row activates the gone-branch ledger gate for the whole project, after which
  // an unledgered trailered fixture commit would (correctly) stop verifying.
  const t5a = mk("prov-ledger");
  const branch5a = `loom/${taskKey(t5a.id)}`;
  git(repo, `-c user.email=x@loom -c user.name=x commit --allow-empty -q -m "feat(x): landed, no trailer"`);
  const full5a = git(repo, "rev-parse HEAD");
  stamp(t5a.id, { sha: full5a.slice(0, 7), ver: "trailer-only", source: "backfill" });
  db.recordMainlineLandedCommit("pRepo", "primary", defaultBranch, full5a, git(repo, `rev-parse ${full5a}^`), "f".repeat(40), branch5a);
  const r5a = await get(t5a.id);
  check("(5a) the stale read-time tier is refreshed to \"ledger\" once ledger rows exist", r5a.mergedVerification === "ledger" && r5a.mergedSha === full5a.slice(0, 7));
  check("(5a) ... and stays marked read-time", r5a.mergedStampSource === "backfill");
} finally {
  try { await app?.close(); } catch { /* best-effort */ }
  db.close();
  cleanupPathSync(tmpHome);
  for (const d of [repo, `${repo}-moved`]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } }
}
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
