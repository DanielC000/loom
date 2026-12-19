import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card e2d4686a — differential + cost test for `currentHaltedSuccessor` / `isSupersededByRecycle` after their halt read
// moved from a full `listEventsForSession` parse to ONE kind-filtered indexed LIMIT 1 (`Db.latestOwnershipTransferEvent`).
//
// The OLD logic is pinned below as an ORACLE (copied into this file, never `git show`n) and run against the SAME db.
// Proves:
//   (A) hand-built shapes (no events / failed / resolved / both orders / same-ms ties / gen + id mismatch / missing and
//       non-numeric gen / a manager-side-ONLY event / a third unrelated kind interleaved by rowid inside a shared ts)
//       give exactly the oracle's answer, for currentHaltedSuccessor AND isSupersededByRecycle.
//   (B) a seeded random sweep over a tiny ts pool (so same-ms ties dominate) agrees with the oracle on every case, and
//       the sweep reaches BOTH a defined and an undefined answer (so agreement is not vacuous).
//   (C) COST at the Db seam: a call does exactly one indexed read and ZERO listEventsForSession parses; the query plan
//       uses the existing idx_orch_events_worker index.
//
// Hermetic: a plain Db on a temp file, no git, no claude, no pty.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Db } from "../dist/db.js";
import { isSupersededByRecycle, currentHaltedSuccessor } from "../dist/orchestration/crash-orphaned-workers.js";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const dbFile = path.join(os.tmpdir(), `loom-hsled-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
const db = new Db(dbFile);
const now = new Date().toISOString();
db.insertProject({ id: "pj", name: "HSLED", repoPath: "pj", vaultPath: "pj", config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "ag", projectId: "pj", name: "t", startupPrompt: "mgr", position: 0 });

// ORACLE — the pre-e2d4686a body of currentHaltedSuccessor, pinned verbatim (full parse + JS filter + .at(-1)).
function oracleCurrentHaltedSuccessor(d, sessionId) {
  const fresh = d.getSuccessor(sessionId);
  if (!fresh) return undefined;
  const latest = d.listEventsForSession(sessionId)
    .filter((e) =>
      (e.kind === "recycle_ownership_transfer_failed" || e.kind === "recycle_ownership_transfer_resolved")
      && e.workerSessionId === sessionId)
    .at(-1);
  if (!latest || latest.kind !== "recycle_ownership_transfer_failed") return undefined;
  const haltGen = latest.detail?.gen;
  if (fresh.id !== latest.managerSessionId || typeof haltGen !== "number" || fresh.gen !== haltGen) return undefined;
  return fresh;
}
const oracleSuperseded = (d, id) => (d.hasSuccessor(id) ? !oracleCurrentHaltedSuccessor(d, id) : false);

let n = 0;
const sess = (id, gen, recycledFrom) => ({ id, projectId: "pj", agentId: "ag", engineSessionId: `eng-${id}`, title: null, cwd: "pj",
  processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null,
  role: "manager", parentSessionId: null, taskId: null, ctxInputTokens: null, ctxTurns: null, model: null, gen, recycledFrom });
// A fresh predecessor P (gen 0) with a successor S (gen 1) linked, plus an unrelated session X.
function pair() {
  n++;
  const P = `P${n}`, S = `S${n}`, X = `X${n}`;
  db.insertSession(sess(P, 0, null));
  db.insertSession(sess(X, 0, null));
  db.insertRecycleSuccessor(sess(S, 1, P), P);
  return { P, S, X };
}
// Events are appended in array order (= rowid order). ev(kind, ts, mgr, wrk, detail)
const ev = (kind, ts, mgr, wrk, detail) => ({ id: randomUUID(), ts, managerSessionId: mgr, workerSessionId: wrk, kind, detail });
const F = "recycle_ownership_transfer_failed", R = "recycle_ownership_transfer_resolved", O = "recycle_reattempt";
const T1 = "2026-01-01T00:00:00.000Z", T2 = "2026-01-01T00:00:00.001Z";

function agree(label, p, events, { expectDefined } = {}) {
  for (const e of events) db.appendEvent(e);
  const oldAns = oracleCurrentHaltedSuccessor(db, p.P);
  const newAns = currentHaltedSuccessor(db, p.P);
  check(`${label}: currentHaltedSuccessor matches oracle (${oldAns ? "defined" : "undefined"})`, oldAns?.id === newAns?.id && (!oldAns === !newAns));
  check(`${label}: isSupersededByRecycle matches oracle`, oracleSuperseded(db, p.P) === isSupersededByRecycle(db, p.P));
  if (expectDefined !== undefined) check(`${label}: expected ${expectDefined ? "halted (defined)" : "not halted (undefined)"}`, !!newAns === expectDefined);
}

// ---------- (A) hand-built shapes ----------
{ const p = pair(); agree("(A1) no events", p, [], { expectDefined: false }); }
{ const p = pair(); agree("(A2) failed only, matching id+gen", p, [ev(F, T1, p.S, p.P, { gen: 1 })], { expectDefined: true }); }
{ const p = pair(); agree("(A3) failed then resolved", p, [ev(F, T1, p.S, p.P, { gen: 1 }), ev(R, T2, p.S, p.P, { gen: 1 })], { expectDefined: false }); }
{ const p = pair(); agree("(A4) resolved then failed (re-halt)", p, [ev(R, T1, p.S, p.P, { gen: 1 }), ev(F, T2, p.S, p.P, { gen: 1 })], { expectDefined: true }); }
{ const p = pair(); agree("(A5) same-ms tie, failed inserted BEFORE resolved (rowid decides: resolved)", p,
  [ev(F, T1, p.S, p.P, { gen: 1 }), ev(R, T1, p.S, p.P, { gen: 1 })], { expectDefined: false }); }
{ const p = pair(); agree("(A6) same-ms tie, resolved inserted BEFORE failed (rowid decides: failed)", p,
  [ev(R, T1, p.S, p.P, { gen: 1 }), ev(F, T1, p.S, p.P, { gen: 1 })], { expectDefined: true }); }
{ const p = pair(); agree("(A7) later-ts event inserted FIRST, earlier-ts failed inserted second (ts wins over rowid)", p,
  [ev(F, T2, p.S, p.P, { gen: 1 }), ev(R, T1, p.S, p.P, { gen: 1 })], { expectDefined: true }); }
{ const p = pair(); agree("(A8) gen mismatch", p, [ev(F, T1, p.S, p.P, { gen: 2 })], { expectDefined: false }); }
{ const p = pair(); agree("(A9) halt names a DIFFERENT successor id", p, [ev(F, T1, p.X, p.P, { gen: 1 })], { expectDefined: false }); }
{ const p = pair(); agree("(A10) missing detail.gen fails closed", p, [ev(F, T1, p.S, p.P, {})], { expectDefined: false }); }
{ const p = pair(); agree("(A11) non-numeric detail.gen ('1') fails closed", p, [ev(F, T1, p.S, p.P, { gen: "1" })], { expectDefined: false }); }
{ const p = pair(); agree("(A12) no detail at all", p, [ev(F, T1, p.S, p.P, undefined)], { expectDefined: false }); }
{
  // Item 1: the manager-side half of the old OR query is dead. A matching halt (worker side = P) plus LATER events whose
  // manager_session_id is P but whose worker_session_id is someone else — both old and new must ignore them.
  const p = pair();
  agree("(A13) manager-side-only RESOLVED (mgr=P, wrk=X) after a real halt is ignored", p,
    [ev(F, T1, p.S, p.P, { gen: 1 }), ev(R, T2, p.P, p.X, { gen: 1 })], { expectDefined: true });
}
{
  const p = pair();
  agree("(A14) a manager-side-only FAILED (mgr=P, wrk=X, naming S gen 1) alone is NOT a halt", p,
    [ev(F, T1, p.P, p.X, { gen: 1 }), ev(F, T2, p.S, p.X, { gen: 1 })], { expectDefined: false });
}
{
  // Item 2: two relevant kinds share a ts with a THIRD unrelated kind interleaved by rowid — the newest-first scan must
  // skip the unrelated rows and still land on the right relevant one, in every interleave.
  const orders = [[F, O, R], [R, O, F], [O, F, R], [O, R, F], [F, R, O], [R, F, O]];
  for (const order of orders) {
    const p = pair();
    agree(`(A15) shared ts, interleave ${order.map((k) => k.replace("recycle_", "").replace("ownership_transfer_", "")).join(">")}`, p,
      order.map((k) => ev(k, T1, p.S, p.P, { gen: 1 })));
  }
  const p = pair();
  agree("(A16) a third unrelated kind AFTER the halt at a LATER ts does not hide it", p,
    [ev(F, T1, p.S, p.P, { gen: 1 }), ev(O, T2, p.S, p.P, { gen: 1 }), ev(O, T2, p.P, p.P, { gen: 1 })], { expectDefined: true });
}
{
  // no successor link at all: a halt event alone, never linked, is not a halt (getSuccessor gate), and not superseded
  n++; const P = `P${n}`; db.insertSession(sess(P, 0, null));
  db.appendEvent(ev(F, T1, "nobody", P, { gen: 1 }));
  check("(A17) event but no successor: oracle and new both undefined", oracleCurrentHaltedSuccessor(db, P) === undefined && currentHaltedSuccessor(db, P) === undefined);
}

// ---------- (B) seeded random sweep (mulberry32) ----------
{
  let seed = 0xe2d4686a;
  const rnd = () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const tsPool = [T1, T1, T2, "2026-01-01T00:00:00.002Z"];
  let defined = 0, undef = 0, mismatches = 0;
  const CASES = 400;
  for (let i = 0; i < CASES; i++) {
    const p = pair();
    const len = Math.floor(rnd() * 7);
    for (let k = 0; k < len; k++) {
      const kind = pick([F, F, R, O]);
      const mgr = pick([p.S, p.S, p.X, p.P]);
      const wrk = pick([p.P, p.P, p.S, p.X]);
      const detail = pick([{ gen: 1 }, { gen: 1 }, { gen: 2 }, { gen: "1" }, {}, undefined]);
      db.appendEvent(ev(kind, pick(tsPool), mgr, wrk, detail));
    }
    const a = oracleCurrentHaltedSuccessor(db, p.P), b = currentHaltedSuccessor(db, p.P);
    if (a?.id !== b?.id || oracleSuperseded(db, p.P) !== isSupersededByRecycle(db, p.P)) mismatches++;
    if (a) defined++; else undef++;
  }
  check(`(B) ${CASES} random same-ms-heavy cases: 0 mismatches vs oracle`, mismatches === 0);
  check(`(B) the sweep is not vacuous (both outcomes reached: defined=${defined}, undefined=${undef})`, defined >= 20 && undef >= 20);
}

// ---------- (C) cost at the Db seam + query plan ----------
{
  const p = pair();
  db.appendEvent(ev(F, T1, p.S, p.P, { gen: 1 }));
  for (let i = 0; i < 50; i++) db.appendEvent(ev(O, T2, p.S, p.P, { gen: 1 })); // a long unrelated tail to skip
  let full = 0, indexed = 0;
  const origFull = Db.prototype.listEventsForSession, origIdx = Db.prototype.latestOwnershipTransferEvent;
  Db.prototype.listEventsForSession = function (...a) { full++; return origFull.apply(this, a); };
  Db.prototype.latestOwnershipTransferEvent = function (...a) { indexed++; return origIdx.apply(this, a); };
  try {
    const got = currentHaltedSuccessor(db, p.P);
    check("(C) currentHaltedSuccessor: exactly 1 indexed read and 0 full parses", indexed === 1 && full === 0 && got?.id === p.S);
    indexed = 0; full = 0;
    isSupersededByRecycle(db, p.P);
    check("(C) isSupersededByRecycle: 1 indexed read, 0 full parses", indexed === 1 && full === 0);
    indexed = 0; full = 0;
    isSupersededByRecycle(db, p.X); currentHaltedSuccessor(db, p.X);
    check("(C) a session with no successor link: 0 reads of either kind", indexed === 0 && full === 0);
  } finally { Db.prototype.listEventsForSession = origFull; Db.prototype.latestOwnershipTransferEvent = origIdx; }
  const plan = db.db.prepare("EXPLAIN QUERY PLAN SELECT * FROM orchestration_events WHERE worker_session_id = ? AND kind IN ('recycle_ownership_transfer_failed','recycle_ownership_transfer_resolved') ORDER BY ts DESC, rowid DESC LIMIT 1")
    .all("x").map((r) => r.detail).join(" | ");
  check(`(C) query plan uses the existing idx_orch_events_worker with no temp sort (${plan})`, /idx_orch_events_worker/.test(plan) && !/TEMP B-TREE/.test(plan));
}

try { db.db.close(); } catch { /* best-effort */ }
for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) { try { fs.rmSync(f, { force: true }); } catch { /* best-effort */ } }
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
