import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card f339cc44 — `POST /api/tasks/:id` used to pass the raw body to db.updateTask, and updateTask bound
// `WHERE id=@id` from the spread `{...task, ...patch}`. So a body `{id:"<B>", ...}` on card A overwrote card B
// with A's row, and server-owned fields (mergedSha/…, heldRequestId, deferredStuck, deferredAt,
// mergedStampSource) were client-writable. Two fixes, each proven here:
//   (R) the REST route copies only an allowlist of client keys (unknown keys ignored, not a 400);
//   (D) Db.updateTask binds its own `id` argument, never an `id` key in the patch.
// Also proves the legitimate writers still work: the finalize-time merged-state write through db.updateTask
// (the `sessions/service.ts` merge-finalize shape) and the ordinary human edits through the route.
//
// Run: 1) build, 2) node test/task-rest-update-allowlist.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupPathSync } from "./_tmp-fixture.mjs";
import { hermeticPort } from "./_hermetic-port.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-tra-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;

const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { createProjectTask } = await import("../dist/mcp/tasks.js");
const { buildServer } = await import("../dist/gateway/server.js");

const db = new Db(path.join(tmpHome, "tra.db"));
process.env.LOOM_PORT = String(hermeticPort());
const stub = {};
const app = await buildServer({ db, pty: stub, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, runMcp: stub, control: stub, usageStatus: stub });
const post = (id, payload) => app.inject({ method: "POST", url: `/api/tasks/${id}`, payload });
const snap = (id) => JSON.stringify(db.getTask(id));

try {
  db.insertProject({ id: "projT", name: "Tra", repoPath: "C:/p", vaultPath: "C:/p", config: {}, createdAt: new Date().toISOString(), archivedAt: null, reserved: false });
  const A = createProjectTask(db, "projT", { title: "fix(x): card A" });
  const B = createProjectTask(db, "projT", { title: "fix(x): card B" });
  const bBefore = snap(B.id);

  // (1) `id` smuggled in the body targets nothing else.
  const r1 = await post(A.id, { id: B.id, title: "fix(x): renamed A" });
  check("(1) REST {id:B,title} -> 200", r1.statusCode === 200);
  check("(1) card A got the title", db.getTask(A.id).title === "fix(x): renamed A");
  check("(1) card A keeps its own id", db.getTask(A.id).id === A.id);
  check("(1) card B is byte-identical", snap(B.id) === bBefore);

  // (2) server-owned fields in the body are ignored; a legitimate sibling field in the same body still lands.
  const before2 = db.getTask(A.id);
  const r2 = await post(A.id, {
    mergedSha: "deadbee", mergedRepoKey: "evil", mergedDate: "2001-01-01T00:00:00.000Z", mergedVerification: "verified",
    heldRequestId: "req-forged", deferredStuck: true, deferredAt: "2001-01-01T00:00:00.000Z", mergedStampSource: "forged",
    priority: before2.priority === "p0" ? "p3" : "p0",
  });
  check("(2) REST with server-owned keys -> 200", r2.statusCode === 200);
  const a2 = db.getTask(A.id);
  check("(2) mergedSha/mergedRepoKey/mergedDate/mergedVerification untouched",
    (a2.mergedSha ?? null) === (before2.mergedSha ?? null) && (a2.mergedRepoKey ?? null) === (before2.mergedRepoKey ?? null)
    && (a2.mergedDate ?? null) === (before2.mergedDate ?? null) && (a2.mergedVerification ?? null) === (before2.mergedVerification ?? null));
  check("(2) heldRequestId / deferredStuck / deferredAt untouched",
    (a2.heldRequestId ?? null) === (before2.heldRequestId ?? null) && !!a2.deferredStuck === !!before2.deferredStuck && (a2.deferredAt ?? null) === (before2.deferredAt ?? null));
  check("(2) the legitimate priority in the same body DID land", a2.priority !== before2.priority);
  const rawStamp = db.db.prepare("SELECT merged_stamp_source AS s FROM tasks WHERE id = ?").get(A.id);
  check("(2) mergedStampSource untouched", (rawStamp.s ?? null) === null);

  // (2b) same, against a card that ALREADY carries real merged state: a body can neither change nor clear it.
  const shipPatch = { mergedSha: "abc1234", mergedRepoKey: "primary", mergedDate: "2026-01-02T03:04:05.000Z", mergedVerification: "ok" };
  db.updateTask(A.id, { ...shipPatch, heldRequestId: "req-real" });
  const r2b = await post(A.id, { mergedSha: "0000000", mergedRepoKey: null, mergedDate: null, mergedVerification: null, heldRequestId: null, title: "fix(x): renamed A again" });
  const a2b = db.getTask(A.id);
  check("(2b) real merged state survives a forging body", r2b.statusCode === 200 && a2b.mergedSha === "abc1234" && a2b.mergedRepoKey === "primary" && a2b.mergedDate === shipPatch.mergedDate && a2b.mergedVerification === "ok");
  check("(2b) real heldRequestId survives", a2b.heldRequestId === "req-real");
  check("(2b) the legitimate title in the same body landed", a2b.title === "fix(x): renamed A again");

  // (3) the ordinary human-edit paths still work through the allowlist.
  const cur = db.getTask(A.id);
  const r3a = await post(A.id, { body: "new body", baseVersion: cur.version });
  check("(3) title/body + current baseVersion lands", r3a.statusCode === 200 && db.getTask(A.id).body === "new body");
  const r3b = await post(A.id, { body: "stale write", baseVersion: cur.version });
  check("(3) stale baseVersion still 409s", r3b.statusCode === 409 && db.getTask(A.id).body === "new body");
  const r3c = await post(A.id, { held: true });
  check("(3) held:true stamps heldBy=human", r3c.statusCode === 200 && db.getTask(A.id).held === true && db.getTask(A.id).heldBy === "human");
  const r3d = await post(A.id, { heldBy: "agent" });
  check("(3) a bare client heldBy is still ignored", r3d.statusCode === 200 && db.getTask(A.id).heldBy === "human");
  const r3e = await post(A.id, { deferred: true, deferredReason: "parked on purpose" });
  check("(3) manual deferral with deferredReason lands (deferredReason stays client-writable)", r3e.statusCode === 200 && db.getTask(A.id).deferred === true && db.getTask(A.id).deferredReason === "parked on purpose");
  const r3f = await post(A.id, { deferred: false });
  check("(3) deferred:false release clears reason and deferredAt", r3f.statusCode === 200 && db.getTask(A.id).deferred === false && (db.getTask(A.id).deferredReason ?? null) === null && (db.getTask(A.id).deferredAt ?? null) === null);
  const r3g = await app.inject({ method: "POST", url: `/api/tasks/${A.id}`, headers: { "content-type": "application/json" }, payload: "[1,2]" });
  check("(3) a non-object (array) body is tolerated as empty, not a 500", r3g.statusCode === 200 && snap(B.id) === bBefore);

  // (4) Db level: a patch `id` never retargets, AND the legitimate merged-state write (the merge-finalize shape,
  // `db.updateTask(taskId, { columnKey, mergedSha, mergedRepoKey, mergedDate, mergedVerification })`) still works.
  const C = createProjectTask(db, "projT", { title: "fix(x): card C" });
  db.updateTask(A.id, /** @type {any} */ ({ id: B.id, title: "fix(x): db-level" }));
  check("(4) db.updateTask(A,{id:B}) leaves B byte-identical", snap(B.id) === bBefore);
  check("(4) db.updateTask(A,{id:B,title}) still updates A", db.getTask(A.id).title === "fix(x): db-level");
  db.updateTask(C.id, { ...shipPatch });
  const c4 = db.getTask(C.id);
  check("(4) finalize-shape merged-state write via db.updateTask still lands", c4.mergedSha === "abc1234" && c4.mergedRepoKey === "primary" && c4.mergedVerification === "ok");
  const rawC = db.db.prepare("SELECT merged_stamp_source AS s FROM tasks WHERE id = ?").get(C.id);
  check("(4) ...and a real mergedSha write clears mergedStampSource", (rawC.s ?? null) === null);
} finally {
  await app.close();
  db.close();
  cleanupPathSync(tmpHome);
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
