import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 603fa438 — project-memory notes scoped by `roles` / `repoKeys`, and the resume re-inject sending only
// added/changed keys. Covers:
//   (1) noteAppliesToScope (pure): unset = always; role/repo match; role-less session; null repo = "primary".
//   (2) retrieveProjectMemoryForKickoff round-trip: a pinned and a never-drop note scoped to ["worker"] are in a
//       worker's digest and ABSENT from a manager's; an unscoped note rides both; a call with NO scope is
//       byte-identical to before (every note rides); repoKeys filters the same way.
//   (3) memory_write (writeProjectMemory): unknown role / unregistered repo key refused; PATCH semantics
//       (omit keeps, [] clears, list sets); baseVersion CAS still works; scopeStatus reports the scoped size.
//   (4) resume diff: the first resume of a stamped session re-sends nothing; a changed note re-sends ONLY that
//       key; a forgotten key is named in a one-line notice; a scoped-away note's change does not re-fire a
//       resume; a row with no stored versions (legacy) falls back to the FULL digest once.
// DETERMINISTIC + CLAUDE-FREE + NETWORK-FREE (SeamHost, like project-memory-resume-pool-dedup.mjs).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-pm-scope-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");
const { noteAppliesToScope, retrieveProjectMemoryForKickoff, PROJECT_MEMORY_TAG } = await import("../dist/sessions/project-memory-recall.js");
const { writeProjectMemory } = await import("../dist/mcp/memory.js");

const repo = path.join(os.tmpdir(), `loom-pm-scope-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# scope test\n");
execSync(`git init -q`, { cwd: repo });
commitAll(repo, "init", "-c user.email=pm@loom -c user.name=pm");

const now = new Date().toISOString();
const db = new Db();
const proj = "scopeProj";
db.insertProject({
  id: proj, name: "Scope Project", repoPath: repo, vaultPath: repo,
  repos: [{ key: "rust-port", path: repo }],
  config: { memory: { budgetTokens: 4000, topK: 8, maxNotes: 500 } }, createdAt: now, archivedAt: null,
});
db.insertAgent({ id: "workerAgent", projectId: proj, name: "Dev", startupPrompt: "WORKER_PROMPT", position: 0, profileId: null });

const mk = (over) => ({ roles: null, repoKeys: null, ...over });
try {
  // ===================== (1) pure predicate =====================
  check("(1) unscoped note applies to any scope", noteAppliesToScope(mk({}), { role: "worker", repoKey: null }));
  check("(1) unscoped note applies with NO scope at all", noteAppliesToScope(mk({}), undefined));
  check("(1) role-scoped note applies to a listed role", noteAppliesToScope(mk({ roles: ["worker"] }), { role: "worker" }));
  check("(1) NEG: role-scoped note does NOT apply to another role", !noteAppliesToScope(mk({ roles: ["worker"] }), { role: "manager" }));
  check("(1) NEG: role-scoped note does NOT apply to a role-less session", !noteAppliesToScope(mk({ roles: ["worker"] }), { role: null }));
  check("(1) a scoped note still applies when no scope is passed (legacy call shape)", noteAppliesToScope(mk({ roles: ["worker"] }), undefined));
  check("(1) repo-scoped note applies to its repo", noteAppliesToScope(mk({ repoKeys: ["rust-port"] }), { role: "worker", repoKey: "rust-port" }));
  check("(1) NEG: repo-scoped note does NOT apply to primary (null repo)", !noteAppliesToScope(mk({ repoKeys: ["rust-port"] }), { role: "worker", repoKey: null }));
  check("(1) a note scoped to \"primary\" applies to a null repo key", noteAppliesToScope(mk({ repoKeys: ["primary"] }), { role: "worker", repoKey: null }));
  check("(1) role AND repo must BOTH match", !noteAppliesToScope(mk({ roles: ["worker"], repoKeys: ["rust-port"] }), { role: "manager", repoKey: "rust-port" }));

  // ===================== (2) retrieve round-trip =====================
  const w = (input) => writeProjectMemory(db, proj, input, null);
  for (const r of [
    w({ key: "all-rule", title: "All rule", text: "unscoped pinned note ALLMARK", pinned: true }),
    w({ key: "worker-pin", title: "Worker pin", text: "worker only pinned WORKERPINMARK", pinned: true, roles: ["worker"] }),
    w({ key: "worker-floor", title: "Worker floor", text: "worker only floor WORKERFLOORMARK", pinned: true, tags: ["never-drop"], roles: ["worker"] }),
    w({ key: "rust-pin", title: "Rust pin", text: "rust repo pinned RUSTMARK", pinned: true, repoKeys: ["rust-port"] }),
    w({ key: "worker-related", title: "Worker related", text: "zebra quokka relatedmarker WORKERRELMARK", roles: ["worker"] }),
  ]) check("(2) fixture write ok", r && !r.error);

  const asWorker = retrieveProjectMemoryForKickoff(db, proj, "do a thing", { scope: { role: "worker", repoKey: null } });
  const asManager = retrieveProjectMemoryForKickoff(db, proj, "do a thing", { scope: { role: "manager", repoKey: null } });
  const asRustWorker = retrieveProjectMemoryForKickoff(db, proj, "do a thing", { scope: { role: "worker", repoKey: "rust-port" } });
  const legacy = retrieveProjectMemoryForKickoff(db, proj, "do a thing");
  check("(2) worker digest carries the unscoped, worker-pin and worker-floor notes",
    asWorker.includes("ALLMARK") && asWorker.includes("Worker pin") && asWorker.includes("Worker floor"));
  check("(2) NEG: manager digest carries the unscoped note but NOT the pinned worker-scoped note", asManager.includes("ALLMARK") && !asManager.includes("Worker pin"));
  check("(2) NEG: a never-drop note scoped to worker is ABSENT from a manager's digest (scope beats never-drop)", !asManager.includes("Worker floor"));
  check("(2) a repo-scoped note rides the rust-port worker and not the primary worker", asRustWorker.includes("Rust pin") && !asWorker.includes("Rust pin"));
  check("(2) legacy call with NO scope: every note rides (unset-scope behaviour unchanged)",
    legacy.includes("ALLMARK") && legacy.includes("Worker pin") && legacy.includes("Worker floor") && legacy.includes("Rust pin"));
  const relQ = "zebra quokka relatedmarker";
  const relWorker = retrieveProjectMemoryForKickoff(db, proj, relQ, { scope: { role: "worker", repoKey: null } });
  const relManager = retrieveProjectMemoryForKickoff(db, proj, relQ, { scope: { role: "manager", repoKey: null } });
  check("(2) the RELATED tier is scoped too: worker-scoped FTS hit reaches a worker", relWorker.includes("Worker related"));
  check("(2) NEG: ... and not a manager", !relManager.includes("Worker related"));
  check("(2) memory_read-side (listing) is unaffected: the scoped note still exists", db.getProjectMemoryByKey(proj, "worker-pin")?.roles?.[0] === "worker");

  // ===================== (3) memory_write =====================
  const badRole = w({ key: "bad-role", text: "x", roles: ["wroker"] });
  check("(3) an unknown role is refused with the valid list", !!badRole.error && /unknown role/.test(badRole.error) && /worker/.test(badRole.error));
  const badRepo = w({ key: "bad-repo", text: "x", repoKeys: ["nope"] });
  check("(3) an unregistered repo key is refused naming the registered ones", !!badRepo.error && /unknown repo key/.test(badRepo.error) && /rust-port/.test(badRepo.error));
  check("(3) NEG: neither bad write left a row", !db.getProjectMemoryByKey(proj, "bad-role") && !db.getProjectMemoryByKey(proj, "bad-repo"));
  const cur = db.getProjectMemoryByKey(proj, "worker-pin");
  const keep = w({ key: "worker-pin", pinned: true, title: "Worker pin 2", baseVersion: cur.version });
  check("(3) PATCH: omitting roles keeps them (and the CAS baseVersion contract still works)", !keep.error && keep.roles?.[0] === "worker" && keep.version === cur.version + 1);
  const stale = w({ key: "worker-pin", title: "x", baseVersion: cur.version });
  check("(3) NEG: a stale baseVersion is still a conflict", stale.conflict === true);
  check("(3) scopeStatus is reported for a scoped note, with a per-scope token size",
    keep.scopeStatus && keep.scopeStatus.scopes.length === 1 && keep.scopeStatus.scopes[0].role === "worker" && keep.scopeStatus.scopes[0].pinnedTokens > 0
    && keep.scopeStatus.scopes[0].pinnedTokens <= keep.scopeStatus.unscopedPinnedTokens);
  const cleared = w({ key: "worker-pin", roles: [], baseVersion: keep.version });
  check("(3) PATCH: roles:[] clears the scope (roles back to null, no scopeStatus)", !cleared.error && cleared.roles === null && !cleared.scopeStatus);
  const resc = w({ key: "worker-pin", roles: ["worker", "worker", "manager"], baseVersion: cleared.version });
  check("(3) a list sets and de-duplicates", JSON.stringify(resc.roles) === JSON.stringify(["worker", "manager"]));
  w({ key: "worker-pin", roles: ["worker"], baseVersion: resc.version });
  check("(3) NEG: an unscoped write returns no scopeStatus", !w({ key: "plain", text: "plain note", pinned: false }).scopeStatus);

  // ===================== (4) resume diff =====================
  class SeamHost extends createSeamHost(PtyHost) {
    constructor(events) { super(events); this.capture = []; this.enqueued = []; }
    createPty(opts) { this.capture.push(opts); return super.createPty(opts); }
    isAlive() { return false; }
    enqueueStdin(sessionId, text, source, _onDeliver, _route, kind = "warning") {
      this.enqueued.push({ sessionId, text, source, kind });
      return { delivered: false };
    }
  }
  const events = {
    onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
    onBusy(id, busy) { db.setBusy(id, busy); },
    onContextStats() {}, onRateLimited() {},
    onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
  };
  const host = new SeamHost(events);
  const svc = new SessionService(db, host, new OrchestrationControl());
  const tk = "aaaaaaaa-1111-4111-8111-111111111111";
  db.insertTask({ id: tk, projectId: proj, title: "Resume diff task", body: "nothing matching", columnKey: "backlog", position: 1, priority: "p1", createdAt: now, updatedAt: now });
  const mkSession = (id, eng, role) => {
    db.insertSession({
      id, projectId: proj, agentId: "workerAgent", engineSessionId: eng, title: null, cwd: repo, processState: "live",
      resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role, taskId: tk,
    });
    const tp = engineTranscriptPath(repo, eng);
    fs.mkdirSync(path.dirname(tp), { recursive: true });
    fs.writeFileSync(tp, JSON.stringify({ type: "user", message: { content: "hi" } }) + "\n");
  };
  const memMsgs = (id) => host.enqueued.filter((e) => e.sessionId === id && e.text.includes(PROJECT_MEMORY_TAG));

  mkSession("diffWorker", "bbbbbbbb-2222-4222-8222-222222222222", "worker");
  host.enqueued.length = 0;
  svc.resume("diffWorker"); // no stamp yet ⇒ FULL digest, and this resume stamps the per-key versions
  const first = memMsgs("diffWorker");
  check("(4) a never-stamped session's first resume sends the FULL digest (all-rule + worker-pin both present)",
    first.length === 1 && first[0].text.includes("All rule") && first[0].text.includes("Worker pin"));
  check("(4) ... and stamped per-key versions", !!db.getLastProjectMemoryVersions("diffWorker")?.["all-rule"]);

  host.enqueued.length = 0;
  svc.resume("diffWorker");
  check("(4) unchanged pool: the next resume sends nothing", memMsgs("diffWorker").length === 0);

  const allNow = db.getProjectMemoryByKey(proj, "all-rule");
  w({ key: "all-rule", text: "unscoped pinned note ALLMARK EDITED", baseVersion: allNow.version });
  host.enqueued.length = 0;
  svc.resume("diffWorker");
  const diff = memMsgs("diffWorker");
  check("(4) ONE changed note: the resume digest carries that key's new text",
    diff.length === 1 && diff[0].text.includes("ALLMARK EDITED"));
  check("(4) NEG: ... and NOT the unchanged notes (full-digest re-send would include Worker pin / Rust pin)",
    !diff[0].text.includes("Worker pin") && !diff[0].text.includes("Worker floor"));

  // a scoped-away note's change must not re-fire a worker-scope resume (rust-pin is not in the primary worker's pool)
  const rustNow = db.getProjectMemoryByKey(proj, "rust-pin");
  w({ key: "rust-pin", text: "rust repo pinned RUSTMARK EDITED", baseVersion: rustNow.version });
  host.enqueued.length = 0;
  svc.resume("diffWorker");
  check("(4) NEG: editing a note scoped AWAY from this session does not trigger a resume re-inject", memMsgs("diffWorker").length === 0);

  // an added note
  w({ key: "brand-new", title: "Brand new", text: "added later NEWMARK", pinned: true });
  host.enqueued.length = 0;
  svc.resume("diffWorker");
  const added = memMsgs("diffWorker");
  check("(4) an ADDED note is delivered alone", added.length === 1 && added[0].text.includes("NEWMARK") && !added[0].text.includes("ALLMARK EDITED"));

  // a deleted key: named, not re-sent
  db.deleteProjectMemory(proj, "brand-new");
  host.enqueued.length = 0;
  svc.resume("diffWorker");
  const removed = memMsgs("diffWorker");
  check("(4) a forgotten pinned key is NAMED in a one-line notice", removed.length === 1 && /brand-new/.test(removed[0].text) && /no longer in your pinned set/.test(removed[0].text));
  check("(4) ... and no note text rides with it", !removed[0].text.includes("NEWMARK") && !removed[0].text.includes("ALLMARK"));

  // legacy row: digest stamped, versions missing ⇒ full digest once
  mkSession("legacyWorker", "cccccccc-3333-4333-8333-333333333333", "worker");
  svc.resume("legacyWorker"); // stamps both
  db.setLastProjectMemoryVersions("legacyWorker", null);
  const aNow = db.getProjectMemoryByKey(proj, "all-rule");
  w({ key: "all-rule", text: "unscoped pinned note ALLMARK EDITED AGAIN", baseVersion: aNow.version });
  host.enqueued.length = 0;
  svc.resume("legacyWorker");
  const leg = memMsgs("legacyWorker");
  check("(4) a row with NO stored versions falls back to the full digest", leg.length === 1 && leg[0].text.includes("Worker pin") && leg[0].text.includes("EDITED AGAIN"));
} finally {
  db.close();
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — card 603fa438: roles/repoKeys scope every kickoff tier (incl. pinned + never-drop), unset scope is unchanged, memory_write validates and PATCHes it, and resume re-sends only added/changed keys."
  : `\n❌ ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
