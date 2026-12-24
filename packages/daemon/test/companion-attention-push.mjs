import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Companion attention-push WATCHER (daemon-owned per-companion fleet-alert tail-poll — NOT an MCP tool,
// NOT a capabilities.ts registry lever). NO claude, NO network, NO daemon — the watcher takes an injected
// pty-slice + a REAL Db on an explicit temp file, so every test drives tick() directly with RECORDING
// STUBS, mirroring companion-heartbeat.mjs's shape.
//
// Covers: DEFAULT-OFF (no grant ⇒ no-op fast path), baseline-seed fires nothing for pre-existing backlog,
// a subscribed in-scope event delivers once (framed [loom:alert] + companion_alert_pushed event), restart
// re-seed never re-pushes an already-pushed event, an out-of-scope project's event is dropped, an
// unsubscribed alert class is dropped, a gone session is skipped, not-live is skipped, rate-limit PARK
// defers (once per streak, watermark held), no-stacking defers (watermark held), union-merge of
// alertClasses/digestMinutes across granted projects (Lead fork 4), digest-mode accumulation + a single
// bundled flush (Lead fork 5, the re-scan-buffer v1), the watermark-stall fix (no-stall regressions in both
// modes), the seq cursor's immunity to sqlite rowid reuse after a hard delete (CR-caught correctness bug),
// the immediate-mode burst cap (CR fold-in [3]), and the alert-line length bound (CR fold-in [5]). Also
// covers card e9688b1b: a truncated question_asked/platform_escalate title carries the FULL id (not an
// 8-char slice) and an explicit "TRUNCATED" flag rather than a bare "…", plus a positive control proving
// the full record is actually fetchable by that id (via db.getQuestion, the same row decisions_list reads).
// Run: 1) build (turbo builds shared first), 2) node test/companion-attention-push.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { columnKeyForRole, resolveConfig } from "@loom/shared";
import { Db } from "../dist/db.js";
import { AttentionPushWatcher, ALERT_TAG, classify, alertLine } from "../dist/companion/attention-push.js";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

function seedProject(db, id, name) {
  const now = new Date().toISOString();
  db.insertProject({ id, name, repoPath: id, vaultPath: id, config: {}, createdAt: now, archivedAt: null });
}
function seedSession(db, id, projectId, role) {
  const now = new Date().toISOString();
  const agentId = `a-${id}`;
  db.insertAgent({ id: agentId, projectId, name: role, startupPrompt: "", position: 0 });
  db.insertSession({
    id, projectId, agentId, engineSessionId: `eng-${id}`, title: null, cwd: projectId,
    processState: "live", resumability: "resumable", busy: false,
    createdAt: now, lastActivity: now, lastError: null, role,
  });
}

function makeEnv(opts = {}) {
  const dbFile = path.join(os.tmpdir(), `loom-ap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
  const db = new Db(dbFile);

  const projA = `pa-${randomUUID()}`;
  const projB = `pb-${randomUUID()}`;
  seedProject(db, projA, "Proj A");
  seedProject(db, projB, "Proj B");

  const sessId = `cs-${randomUUID()}`;
  seedSession(db, sessId, projA, "assistant");
  const mgrA = `mgr-a-${randomUUID()}`;
  seedSession(db, mgrA, projA, "manager");
  const mgrB = `mgr-b-${randomUUID()}`;
  seedSession(db, mgrB, projB, "manager");

  if (opts.grant !== false) {
    db.upsertCompanionCapabilityGrant({
      sessionId: sessId, capability: "attention-push", projectId: projA, mode: "read",
      config: opts.configA ?? { alertClasses: ["merge-gate", "worker-blocked"] },
    });
  }
  if (opts.configB) {
    db.upsertCompanionCapabilityGrant({ sessionId: sessId, capability: "attention-push", projectId: projB, mode: "read", config: opts.configB });
  }
  if (opts.parked) db.setRateLimitedUntil(sessId, new Date(Date.now() + 3_600_000).toISOString(), "usage limit");

  const alive = new Set(opts.notLive ? [] : [sessId]);
  const enqueued = []; // { sessionId, text, route }
  let pendingQueue = [];
  const pty = {
    isAlive: (id) => alive.has(id),
    enqueueStdin: (id, text, _source, _onDeliver, route) => { enqueued.push({ sessionId: id, text, route }); pendingQueue.push(text); return { delivered: false, position: pendingQueue.length }; },
    getPending: (id) => (id === sessId ? pendingQueue : []),
  };
  const watcher = new AttentionPushWatcher({ db, pty, sessionId: sessId });
  return {
    dbFile, db, projA, projB, sessId, mgrA, mgrB, alive, enqueued, watcher,
    clearPending: () => { pendingQueue = []; },
    freshWatcher: () => new AttentionPushWatcher({ db, pty, sessionId: sessId }),
  };
}
function cleanupEnv(e) {
  try { e.db.close(); } catch { /* ignore */ }
  for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(e.dbFile + ext, { force: true }); } catch { /* ignore */ } }
}
const events = (e, kind) => e.db.listEvents(e.sessId).filter((ev) => ev.kind === kind);
function fire(e, kind, managerSessionId, detail = {}, extra = {}) {
  e.db.appendEvent({
    id: randomUUID(), ts: new Date().toISOString(), managerSessionId,
    workerSessionId: extra.workerSessionId ?? null, taskId: extra.taskId ?? null, kind, detail,
  });
}

// --- 0. DEFAULT-OFF: no grant ⇒ a qualifying event never pushes ---
{
  const e = makeEnv({ grant: false });
  e.watcher.start(); e.watcher.stop();
  fire(e, "merge_rejected", e.mgrA);
  e.watcher.tick(new Date());
  check("default-off: no grant ⇒ nothing enqueued", e.enqueued.length === 0);
  check("default-off: no companion_alert_pushed event", events(e, "companion_alert_pushed").length === 0);
  cleanupEnv(e);
}

// --- 1. Baseline-seed: pre-existing backlog (before start()) never replays as a fresh alert ---
{
  const e = makeEnv();
  fire(e, "merge_rejected", e.mgrA); // backlog — exists BEFORE the watcher ever starts
  e.watcher.start(); e.watcher.stop(); // seeds the watermark to the current max seq
  e.watcher.tick(new Date());
  check("baseline-seed: pre-existing backlog fires nothing", e.enqueued.length === 0);
  cleanupEnv(e);
}

// --- 2. A subscribed in-scope event delivers ONCE: framed [loom:alert] + companion_alert_pushed ---
{
  const e = makeEnv();
  e.watcher.start(); e.watcher.stop();
  fire(e, "merge_rejected", e.mgrA, {}, { workerSessionId: "worker-session-12345678" });
  e.watcher.tick(new Date());
  check("deliver: enqueues ONE turn to the companion", e.enqueued.length === 1 && e.enqueued[0].sessionId === e.sessId);
  check("deliver: framed [loom:alert]", e.enqueued[0].text.startsWith(ALERT_TAG));
  check("deliver: chat line names the project + a who-slice", e.enqueued[0].text.includes("Proj A") && e.enqueued[0].text.includes("worker-s"));
  // BUG REPRO / FIX: this env's session has NO companion home configured (makeEnv never seeds one) — the
  // same in-app-only shape as an in-app companion with no external channel bound. Pre-fix the pushed alert
  // turn carried an undefined route (⇒ chat_reply later resolves `no-target`, silently vanishing); it must
  // now fall back to the session's own implicit in-app route (see in-app.ts's `inAppHomeRoute`).
  check("deliver: no home configured ⇒ falls back to the session's in-app route (never undefined)", JSON.stringify(e.enqueued[0].route) === JSON.stringify({ channel: "in-app", chatId: e.sessId }));
  const pushed = events(e, "companion_alert_pushed");
  check("deliver: emits ONE companion_alert_pushed event", pushed.length === 1);
  check("deliver: detail carries sourceSeq/alertClass/sourceKind", typeof pushed[0].detail.sourceSeq === "number" && pushed[0].detail.alertClass === "merge-gate" && pushed[0].detail.sourceKind === "merge_rejected");
  check("deliver: no deferred event on a clean push", events(e, "companion_alert_deferred").length === 0);
  // A 2nd tick with nothing new does not re-fire.
  e.clearPending();
  e.watcher.tick(new Date());
  check("deliver: watermark advanced — a 2nd tick with nothing new does not re-fire", e.enqueued.length === 1);
  cleanupEnv(e);
}

// --- 3. Restart re-seed: a FRESH watcher instance never re-pushes an already-pushed event ---
{
  const e = makeEnv();
  e.watcher.start(); e.watcher.stop();
  fire(e, "merge_rejected", e.mgrA);
  e.watcher.tick(new Date());
  check("restart-safety: first watcher pushes once", e.enqueued.length === 1);
  const fresh = e.freshWatcher();
  fresh.start(); fresh.stop(); // re-seeds from the durable companion_alert_pushed event
  fresh.tick(new Date());
  check("restart-safety: a fresh watcher instance does not re-push the same event", e.enqueued.length === 1);
  // A genuinely NEW event after restart still fires (clear the still-pending prior turn first — this
  // assertion is about restart re-seed, not a 2nd no-stacking test).
  e.clearPending();
  fire(e, "merge_rejected", e.mgrA);
  fresh.tick(new Date());
  check("restart-safety: a fresh watcher still reacts to a NEW event", e.enqueued.length === 2);
  cleanupEnv(e);
}

// --- 4. Out-of-scope project: an event from an UNGRANTED project is dropped ---
{
  const e = makeEnv(); // only projA is granted
  e.watcher.start(); e.watcher.stop();
  fire(e, "merge_rejected", e.mgrB); // project B — not granted
  e.watcher.tick(new Date());
  check("out-of-scope: an ungranted project's event is dropped", e.enqueued.length === 0);
  cleanupEnv(e);
}

// --- 4b. The not-checked alert (card 96c8bd32) is filed under no session: only the listed sessions in scope are said ---
{
  const notChecked = (e, sessionIds) => fire(e, "manager_kickoff_dropped", "first-prompt-not-checked",
    { parentNudged: false, firstPrompt: true, notChecked: true, sessionIds }, { workerSessionId: "first-prompt-not-checked" });
  const e = makeEnv({ configA: { alertClasses: ["escalation"] } }); // only projA is granted
  e.watcher.start(); e.watcher.stop();
  notChecked(e, [e.mgrB, e.mgrA, "gone-session"]);
  e.watcher.tick(new Date());
  const text = e.enqueued[0]?.text ?? "";
  check("not-checked: pushed once, counting only the sessions in scope", e.enqueued.length === 1 && text.includes("1 session(s)") && text.includes(e.mgrA.slice(0, 8)));
  check("not-checked: names no other project's session or name", !text.includes(e.mgrB.slice(0, 8)) && !text.includes("Proj B") && !text.includes("gone-ses") && text.includes("Proj A"));
  e.clearPending();
  notChecked(e, [e.mgrB]);
  e.watcher.tick(new Date());
  check("not-checked: a Companion with none of them in scope gets nothing", e.enqueued.length === 1);
  cleanupEnv(e);
}

// --- 5. Unsubscribed class: a signal outside the granted alertClasses is dropped ---
{
  const e = makeEnv({ configA: { alertClasses: ["merge-gate"] } }); // worker-blocked NOT subscribed
  e.watcher.start(); e.watcher.stop();
  fire(e, "worker_stuck", e.mgrA, { minutesBusy: 30 });
  e.watcher.tick(new Date());
  check("unsubscribed-class: a signal outside alertClasses is dropped", e.enqueued.length === 0);
  cleanupEnv(e);
}

// --- 6. Session gone: a watcher whose session row no longer exists is a no-op ---
{
  const e = makeEnv();
  e.watcher.start(); e.watcher.stop();
  e.db.deleteSession(e.sessId);
  fire(e, "merge_rejected", e.mgrA);
  e.watcher.tick(new Date());
  check("session-gone: nothing enqueued once the session row is deleted", e.enqueued.length === 0);
  cleanupEnv(e);
}

// --- 7. Not-live: a stopped companion is skipped (never resumed just to push an alert) ---
{
  const e = makeEnv({ notLive: true });
  e.watcher.start(); e.watcher.stop();
  fire(e, "merge_rejected", e.mgrA);
  e.watcher.tick(new Date());
  check("not-live: nothing enqueued", e.enqueued.length === 0);
  check("not-live: no deferred event (a plain skip, retried next tick)", events(e, "companion_alert_deferred").length === 0);
  cleanupEnv(e);
}

// --- 8. Rate-limit PARK: defers (once per streak), watermark held so the park-clear tick still fires ---
{
  const e = makeEnv({ parked: true });
  e.watcher.start(); e.watcher.stop();
  fire(e, "merge_rejected", e.mgrA);
  const t0 = new Date();
  e.watcher.tick(t0);
  e.watcher.tick(new Date(t0.getTime() + 60_000));
  e.watcher.tick(new Date(t0.getTime() + 120_000));
  check("park-defer: nothing enqueued while parked", e.enqueued.length === 0);
  check("park-defer: exactly ONE deferred event across the whole streak", events(e, "companion_alert_deferred").length === 1);
  check("park-defer: reason is rate-limited", events(e, "companion_alert_deferred")[0].detail.reason === "rate-limited");
  e.db.setRateLimitedUntil(e.sessId, null, null);
  e.watcher.tick(new Date(t0.getTime() + 180_000));
  check("park-defer: watermark was held — the SAME event fires once the park clears", e.enqueued.length === 1);
  cleanupEnv(e);
}

// --- 9. No-stacking: a 2nd qualifying event while one is still pending defers, watermark held ---
{
  const e = makeEnv();
  e.watcher.start(); e.watcher.stop();
  fire(e, "merge_rejected", e.mgrA);
  e.watcher.tick(new Date());
  check("no-stack: first tick pushes", e.enqueued.length === 1);
  fire(e, "merge_rejected", e.mgrA); // a 2nd qualifying event, but the first alert is still pending/unconsumed
  e.watcher.tick(new Date());
  check("no-stack: a 2nd alert is NOT stacked while one is pending", e.enqueued.length === 1);
  check("no-stack: the suppression is a deferred(pending) event", events(e, "companion_alert_deferred").some((ev) => ev.detail.reason === "pending"));
  // Consuming the pending turn lets the held 2nd event push on the next tick.
  e.clearPending();
  e.watcher.tick(new Date());
  check("no-stack: once consumed, the held event pushes", e.enqueued.length === 2);
  cleanupEnv(e);
}

// --- 10. Union-merge (Lead fork 4): alertClasses UNION across granted projects, distinct classes each ---
{
  const e = makeEnv({
    configA: { alertClasses: ["merge-gate"] },
    configB: { alertClasses: ["worker-blocked"] },
  });
  e.watcher.start(); e.watcher.stop();
  fire(e, "merge_rejected", e.mgrA);   // subscribed via project A's config
  fire(e, "worker_stuck", e.mgrB, { minutesBusy: 5 }); // subscribed via project B's config
  e.watcher.tick(new Date());
  check("union-merge: BOTH classes fire (union across granted projects, not session-level-only)", e.enqueued.length === 2);
  cleanupEnv(e);
}

// --- 11. Digest mode (Lead fork 5, re-scan buffer): 1st flush is immediate, later ones wait the MIN cadence ---
{
  const e = makeEnv({
    configA: { alertClasses: ["merge-gate"], digestMinutes: 30 },
    configB: { alertClasses: ["worker-blocked"], digestMinutes: 10 }, // MIN across granted projects ⇒ 10
  });
  e.watcher.start(); e.watcher.stop();
  const t0 = new Date();
  fire(e, "merge_rejected", e.mgrA);
  fire(e, "merge_request", e.mgrA);
  e.watcher.tick(t0); // first-ever flush is immediate (no prior lastDigestFlushAt to wait on)
  check("digest: first flush is immediate and bundles both events into ONE turn", e.enqueued.length === 1);
  check("digest: the digest turn is framed + bulleted", e.enqueued[0].text.startsWith(ALERT_TAG) && e.enqueued[0].text.includes("•"));
  check("digest: 2 companion_alert_pushed rows recorded (one per source, even though one turn was sent)", events(e, "companion_alert_pushed").length === 2);
  e.clearPending();

  // Within the MIN digestMinutes window (10) — accumulates, does not flush yet.
  fire(e, "worker_stuck", e.mgrB, { minutesBusy: 2 });
  e.watcher.tick(new Date(t0.getTime() + 5 * 60_000));
  check("digest: within the cadence window — accumulates, no flush", e.enqueued.length === 1);

  // A 2nd new event lands; still within the window from the FIRST flush.
  fire(e, "worker_stuck", e.mgrB, { minutesBusy: 3 });
  e.watcher.tick(new Date(t0.getTime() + 9 * 60_000));
  check("digest: still within the cadence window with 2 buffered — still no flush", e.enqueued.length === 1);

  // Past the MIN cadence (10 min) — flushes the accumulated buffer as ONE bundled turn.
  e.watcher.tick(new Date(t0.getTime() + 11 * 60_000));
  check("digest: past the cadence — flushes the buffered events as one turn", e.enqueued.length === 2);
  check("digest: total companion_alert_pushed rows now 4 (2 + 2)", events(e, "companion_alert_pushed").length === 4);
  cleanupEnv(e);
}

// --- 12. NO-STALL REGRESSION (immediate mode): ≥EVENT_TAIL_LIMIT leading non-qualifying events must NOT
//     permanently wedge the watermark — a build-review-caught bug where only DELIVERED rows advanced it,
//     so an all-non-qualifying 200-row scan window left `qualifying` empty and the watermark stuck forever,
//     silencing attention-push permanently once ≥200 unsubscribed events landed ahead of a real one. ---
{
  const e = makeEnv({ configA: { alertClasses: ["merge-gate"] } }); // worker/context signals NOT subscribed
  e.watcher.start(); e.watcher.stop();
  for (let i = 0; i < 250; i++) fire(e, "context_escalated", e.mgrA); // 250 > EVENT_TAIL_LIMIT (200), all dropped by classify()
  fire(e, "merge_rejected", e.mgrA); // the ONE subscribed event, landing AFTER the noise
  e.watcher.tick(new Date()); // tick 1: scans rows 1..200 — pure noise, nothing qualifies
  check("no-stall (immediate): a pure-noise first window pushes nothing", e.enqueued.length === 0);
  e.watcher.tick(new Date()); // tick 2: scans rows 201..251 — the watermark MUST have advanced past the noise
  check("no-stall (immediate): the watermark advanced past the noise — the subscribed alert now fires", e.enqueued.length === 1);
  check("no-stall (immediate): it's the right alert", e.enqueued[0]?.text.startsWith(ALERT_TAG) && e.enqueued[0]?.text.includes("merge rejected"));
  cleanupEnv(e);
}

// --- 13. NO-STALL REGRESSION (digest mode): the re-scan buffer must ALSO consume leading non-qualifying
//     rows past the tail limit, or a burst of unsubscribed noise ahead of a real signal would wedge the
//     digest buffer exactly like the immediate-mode case above. ---
{
  const e = makeEnv({ configA: { alertClasses: ["merge-gate"], digestMinutes: 10 } });
  e.watcher.start(); e.watcher.stop();
  for (let i = 0; i < 250; i++) fire(e, "context_escalated", e.mgrA); // leading noise past EVENT_TAIL_LIMIT
  fire(e, "merge_rejected", e.mgrA);
  e.watcher.tick(new Date()); // tick 1: pure-noise window — advances past it, nothing to buffer/flush yet
  check("no-stall (digest): a pure-noise first window flushes nothing", e.enqueued.length === 0);
  e.watcher.tick(new Date()); // tick 2: the qualifying row is now in range and flushes (first-ever ⇒ immediate)
  check("no-stall (digest): the watermark advanced past the noise — the buffered event now flushes", e.enqueued.length === 1);
  check("no-stall (digest): it's a bundled digest turn", e.enqueued[0]?.text.startsWith(ALERT_TAG) && e.enqueued[0]?.text.includes("•"));
  cleanupEnv(e);
}

// --- 14. HARD-DELETE-REUSE REGRESSION (the CR's blocking bug): sqlite REUSES a rowid once the row holding
//     the table's current max is hard-deleted (exactly what deleteProject/deleteSession cascades do). The
//     `seq` cursor (a separate, never-reused AUTOINCREMENT-backed column) must survive this — a real event
//     landing at a REUSED rowid must still be delivered, never silently dropped. Manipulates the SAME sqlite
//     file via a second raw better-sqlite3 connection (mirrors questions-legacy-boot.mjs's pattern) to force
//     the exact rowid-reuse sqlite performs on a real cascade delete. ---
{
  const e = makeEnv({ configA: { alertClasses: ["merge-gate"] } });
  e.watcher.start(); e.watcher.stop(); // baseline seed — this db has no events yet, watermark = 0

  fire(e, "merge_rejected", e.mgrA); // seq 1 / rowid 1 (fresh table, both start at 1 and stay in lockstep)
  fire(e, "merge_rejected", e.mgrA); // seq 2 / rowid 2
  fire(e, "merge_rejected", e.mgrA); // seq 3 / rowid 3 — the CURRENT max rowid AND max seq
  e.watcher.tick(new Date());
  check("hard-delete-reuse: all 3 pre-delete events deliver, watermark advances to seq 3", e.enqueued.length === 3);

  // Simulate a project/session cascade delete removing the row that happens to hold the table's max
  // rowid (deleteProject/deleteSession do exactly this — they don't know or care which row is the rowid
  // max; they just delete every event scoped to the deleted project/session).
  const raw = new Database(e.dbFile);
  raw.pragma("journal_mode = WAL");
  const maxRowidBefore = raw.prepare("SELECT MAX(rowid) AS m FROM orchestration_events").get().m;
  const deleted = raw.prepare("DELETE FROM orchestration_events WHERE rowid = ?").run(maxRowidBefore);
  check("hard-delete-reuse: setup — deleted exactly the row holding the max rowid", deleted.changes === 1);
  raw.close();

  // A genuinely NEW event lands after the delete — sqlite's rowid-selection algorithm REUSES a freed rowid
  // (it picks "one more than the largest ROWID CURRENTLY in the table", and the row that used to hold that
  // slot is gone now), but this event's `seq` comes from the separate, delete-immune
  // orchestration_event_seq counter, so it is still STRICTLY GREATER than the watermark (3), never
  // colliding with a value already handed out. Under the OLD (buggy) rowid-keyed cursor a reused rowid
  // could land at or below the watermark, so `listEventsSince` would NEVER return it — a silently,
  // permanently dropped alert. Clear the pending queue first — the no-stacking guard (a SEPARATE, correct
  // discipline) would otherwise defer this tick regardless of the seq fix, since the 3 turns delivered
  // above are still sitting unconsumed in the test's pty stub.
  e.clearPending();
  fire(e, "merge_rejected", e.mgrA);
  e.watcher.tick(new Date());
  check("hard-delete-reuse: the post-delete event STILL delivers despite landing at a REUSED rowid", e.enqueued.length === 4);
  cleanupEnv(e);
}

// --- 15. IMMEDIATE-MODE BURST CAP (CR fold-in [3]): a single tick with MORE than IMMEDIATE_BURST_CAP (10)
//     qualifying events coalesces into ONE turn instead of one companion turn PER event. ---
{
  const e = makeEnv({ configA: { alertClasses: ["merge-gate"] } });
  e.watcher.start(); e.watcher.stop();
  for (let i = 0; i < 11; i++) fire(e, "merge_rejected", e.mgrA); // 11 > IMMEDIATE_BURST_CAP (10)
  e.watcher.tick(new Date());
  check("burst-cap: >10 qualifying events in ONE tick coalesce into a SINGLE turn (not 11 separate turns)", e.enqueued.length === 1);
  check("burst-cap: the coalesced turn is bulleted (digest-shaped)", e.enqueued[0]?.text.startsWith(ALERT_TAG) && e.enqueued[0]?.text.includes("•") && e.enqueued[0]?.text.includes("11 alerts"));
  check("burst-cap: still ONE companion_alert_pushed row PER underlying source event", events(e, "companion_alert_pushed").length === 11);
  // A batch AT the cap (10, not over it) still delivers as separate per-event turns — the cap is "more than".
  const e2 = makeEnv({ configA: { alertClasses: ["merge-gate"] } });
  e2.watcher.start(); e2.watcher.stop();
  for (let i = 0; i < 10; i++) fire(e2, "merge_rejected", e2.mgrA);
  e2.watcher.tick(new Date());
  check("burst-cap: exactly 10 (at the cap, not over) still delivers as 10 separate turns", e2.enqueued.length === 10);
  cleanupEnv(e);
  cleanupEnv(e2);
}

// --- 16. ALERT-LINE LENGTH BOUND (CR fold-in [5]): an unbounded source field (question_ask's `title`) can
//     never produce a pathologically long chat line. ---
{
  const e = makeEnv({ configA: { alertClasses: ["decision-pending"] } });
  e.watcher.start(); e.watcher.stop();
  const hugeTitle = "x".repeat(5000);
  e.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: e.mgrA, kind: "question_asked", detail: { questionId: "q1", title: hugeTitle } });
  e.watcher.tick(new Date());
  check("line-bound: a 5000-char title still produces ONE bounded turn", e.enqueued.length === 1);
  check("line-bound: the rendered line is capped well under the raw title length", e.enqueued[0].text.length < 300);
  // Card e9688b1b DoD-1/3: the truncated title still carries the FULL questionId (not an 8-char slice)
  // and explicitly flags the cut — never a silent "…" a recipient could mistake for a genuinely short ask.
  check("line-bound: carries the FULL questionId for decisions_list, not a truncated slice", e.enqueued[0].text.includes("question:q1"));
  check("line-bound: explicitly flags the title as TRUNCATED", /truncated/i.test(e.enqueued[0].text));
  cleanupEnv(e);
}

// --- 16b. NEGATIVE CONTROL: a SHORT title (under ALERT_TITLE_MAX_CHARS) is NOT flagged truncated — proves
//     the [title TRUNCATED] marker is genuinely conditional, not an always-on decoration that would make
//     test 16's positive assertion meaningless. ---
{
  const e = makeEnv({ configA: { alertClasses: ["decision-pending"] } });
  e.watcher.start(); e.watcher.stop();
  e.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: e.mgrA, kind: "question_asked", detail: { questionId: "q-short", title: "short question" } });
  e.watcher.tick(new Date());
  check("line-bound (negative control): a short title still carries the questionId", e.enqueued[0].text.includes("question:q-short"));
  check("line-bound (negative control): a short title is NOT flagged truncated", !/truncated/i.test(e.enqueued[0].text));
  cleanupEnv(e);
}

// --- 16c. POSITIVE CONTROL (card e9688b1b DoD-4): a question whose title EXCEEDS the cap arrives
//     truncated + flagged, but the FULL questionId carried in the alert line lets the recipient retrieve
//     the whole record (title/body/options) BEFORE answering — via db.getQuestion(questionId), the exact
//     row `decisions_list` (companion/capabilities.ts) itself reads and returns in full. This proves the
//     fetch path actually resolves the full body, not just that an id is present in the string. ---
{
  const e = makeEnv({ configA: { alertClasses: ["decision-pending"] } });
  e.watcher.start(); e.watcher.stop();
  const fullTitle = "Should we deploy the new worktree provisioning path to production tonight, given the risk of a partial rollout affecting in-flight worker sessions across every project? ".repeat(1) + "Please advise.";
  check("positive-control setup: the real title exceeds ALERT_TITLE_MAX_CHARS (100)", fullTitle.length > 100);
  const qId = `q-${randomUUID()}`;
  const now = new Date().toISOString();
  e.db.insertQuestion({
    id: qId, sessionId: e.mgrA, projectId: e.projA, title: fullTitle, body: "Full body: rollback plan attached; risk assessed low if staged.",
    options: ["deploy now", "wait for morning"], recommendation: "wait for morning", state: "pending",
    chosenOption: null, note: null, createdAt: now, answeredAt: null, consumedAt: null,
  });
  e.db.appendEvent({ id: randomUUID(), ts: now, managerSessionId: e.mgrA, kind: "question_asked", detail: { questionId: qId, title: fullTitle } });
  e.watcher.tick(new Date());
  const pushedText = e.enqueued[0]?.text ?? "";
  check("positive-control: the pushed alert's title is actually cut short of the real title", pushedText.length > 0 && !pushedText.includes(fullTitle));
  check("positive-control: the pushed alert explicitly flags the cut", /truncated/i.test(pushedText));
  check("positive-control: the pushed alert carries the FULL questionId", pushedText.includes(`question:${qId}`));
  // Extract the carried id and use it to fetch the full record — exactly what a decisions-relay-granted
  // recipient does via decisions_list before answering.
  const carriedId = pushedText.match(/question:(\S+?)\)/)?.[1];
  check("positive-control: the carried id round-trips exactly (no mangling)", carriedId === qId);
  const fetched = e.db.getQuestion(carriedId);
  check("positive-control: the full record is fetchable by that id", !!fetched);
  check("positive-control: the fetched title is the COMPLETE, untruncated text", fetched?.title === fullTitle);
  check("positive-control: the fetched body/options are also available (not just the title)", fetched?.body?.includes("rollback plan") && Array.isArray(fetched?.options) && fetched.options.length === 2);
  cleanupEnv(e);
}

// --- 16d. Same explicit-truncation discipline applied to platform_escalate (DoD-3 is general, not
//     question_asked-only) — a long escalation title is flagged, a short one is not. ---
{
  const longTitle = "x".repeat(200);
  const lineLong = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-abcdef01", taskId: "task-1", kind: "platform_escalate", detail: { title: longTitle } }, "escalation", "Proj A");
  check("platform_escalate: a long title is explicitly flagged truncated", /truncated/i.test(lineLong));
  const lineShort = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-abcdef01", taskId: "task-1", kind: "platform_escalate", detail: { title: "short" } }, "escalation", "Proj A");
  check("platform_escalate: a short title is NOT flagged truncated", !/truncated/i.test(lineShort));
}

// --- 17. classify()/alertLine() sanity — the exported helpers used by the tick loop above ---
{
  check("classify: worker_report(blocked) → worker-blocked", classify("worker_report", { status: "blocked" }) === "worker-blocked");
  check("classify: worker_report(other status) → null (not subscribed)", classify("worker_report", { status: "done" }) === null);
  check("classify: idle_report(waiting) → null (not a manager-idle alert)", classify("idle_report", { state: "waiting" }) === null);
  check("classify: idle_report(done) → manager-idle", classify("idle_report", { state: "done" }) === "manager-idle");
  check("classify: platform_escalate → escalation", classify("platform_escalate", { title: "x" }) === "escalation");
  // Card e2a3c613 round 2: claude_boot_dialog_stuck is gated strictly on detail.parentNudged === false —
  // reclassified from "worker-crashed" (a FLEET_OPS_ALERT_CLASSES member, excluded from Companion
  // lead-mode's "*" wildcard) to "escalation" (not FLEET_OPS) so the wildcard still reaches it; this event
  // is by definition the no-manager-addressed case, so excluding it from lead-mode would defeat "always
  // routed to the owner."
  check("classify: claude_boot_dialog_stuck(parentNudged:true) → null (a covered case; the parent's own nudge handles it)",
    classify("claude_boot_dialog_stuck", { parentNudged: true, role: "worker" }) === null);
  check("classify: claude_boot_dialog_stuck(parentNudged:false) → escalation (nobody else was addressed)",
    classify("claude_boot_dialog_stuck", { parentNudged: false, role: "manager" }) === "escalation");
  check("classify: claude_boot_dialog_stuck(no parentNudged field) → null (defensive default, never a false positive)",
    classify("claude_boot_dialog_stuck", { role: "worker" }) === null);
  // Card b1da256d: the RESOLVE half of the pair above is NEVER an owner alert — it clears an
  // already-filed one, it is never itself a fresh one. web/attention.ts derives its own "cleared" state
  // from this same event independently; this module must never ALSO push it as a new alert.
  check("classify: claude_boot_dialog_resolved → null (a resolve clears an alert, never a fresh one)",
    classify("claude_boot_dialog_resolved", {}) === null);
  // Card ab3c965d: manager_kickoff_dropped — same shape/gate as claude_boot_dialog_stuck immediately
  // above (a manager always sets parentNudged:false, since it never has a parent at all).
  check("classify: manager_kickoff_dropped(parentNudged:false) → escalation (nobody else was addressed)",
    classify("manager_kickoff_dropped", { parentNudged: false, role: "manager" }) === "escalation");
  check("classify: manager_kickoff_dropped(no parentNudged field) → null (defensive default, never a false positive)",
    classify("manager_kickoff_dropped", { role: "manager" }) === null);
  // Card 5c2f8108: widened to also cover role "platform" — the gate itself is role-agnostic
  // (parentNudged, not role), so a Platform Lead's own drop classifies identically to a manager's.
  check("classify: manager_kickoff_dropped(parentNudged:false, role:platform) → escalation too",
    classify("manager_kickoff_dropped", { parentNudged: false, role: "platform" }) === "escalation");
  // Card 5c2f8108: the RESOLVE half of this pair is NEVER an owner alert either, same reasoning as
  // claude_boot_dialog_resolved above.
  check("classify: manager_kickoff_dropped_resolved → null (a resolve clears an alert, never a fresh one)",
    classify("manager_kickoff_dropped_resolved", {}) === null);
  // Card 015fdb23: "assistant" is the one locked role that runs in an ordinary, worker-writable user
  // project — its spawn-time skill-permission-frontmatter warning gets the owner-visible push
  // ("escalation"); every other in-scope role's is "notice" (durable, not pushed by default).
  check("classify: skill_permission_frontmatter_warning(role:assistant) → escalation",
    classify("skill_permission_frontmatter_warning", { role: "assistant" }) === "escalation");
  check("classify: skill_permission_frontmatter_warning(role:worker) → notice (quieter — not the one exposed locked role)",
    classify("skill_permission_frontmatter_warning", { role: "worker" }) === "notice");
  check("classify: skill_permission_frontmatter_warning(role:setup) → notice too",
    classify("skill_permission_frontmatter_warning", { role: "setup" }) === "notice");
  // Card 979f29b9: isRepeat (stamped by SessionService.handleSkillPermissionFrontmatterWarning's own
  // dedupe decision, never re-derived here) suppresses the owner push on a repeat of the SAME content.
  check("classify: skill_permission_frontmatter_warning(role:assistant, isRepeat:true) → notice (push suppressed on a repeat)",
    classify("skill_permission_frontmatter_warning", { role: "assistant", isRepeat: true }) === "notice");
  check("classify: skill_permission_frontmatter_warning(role:assistant, isRepeat:false) → escalation still (a genuine change re-alerts)",
    classify("skill_permission_frontmatter_warning", { role: "assistant", isRepeat: false }) === "escalation");
  check("classify: skill_permission_frontmatter_warning(role:assistant, no isRepeat field) → escalation (defensive default: never silently suppressed)",
    classify("skill_permission_frontmatter_warning", { role: "assistant" }) === "escalation");
  {
    const skillEvt = {
      id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-abcdef01", workerSessionId: "w-12345678",
      taskId: "task-1", kind: "skill_permission_frontmatter_warning",
      detail: { role: "assistant", scope: "<cwd>/.claude/skills", findings: [{ name: "sketchy-skill", fields: ["allowed-tools", "hooks"] }] },
    };
    const skillLine = alertLine(skillEvt, "escalation", "Proj A");
    check("alertLine: skill_permission_frontmatter_warning names the role, the flagged skill, and the scope limit",
      skillLine.includes("assistant") && skillLine.includes("sketchy-skill") && skillLine.includes("<cwd>/.claude/skills"));
    check("alertLine: skill_permission_frontmatter_warning stays within ALERT_LINE_MAX_CHARS even with many findings",
      alertLine({ ...skillEvt, detail: { ...skillEvt.detail, findings: Array.from({ length: 40 }, (_, i) => ({ name: `skill-${i}`, fields: ["hooks"] })) } }, "escalation", "Proj A").length <= 200);

    // Card f39341d5, item 4: the line must name WHICH vector(s) each flagged skill carries, not just the
    // skill name — the owner couldn't previously tell "odd syntax" from "hooks" from this line alone.
    check("alertLine: skill_permission_frontmatter_warning names both of sketchy-skill's own vectors",
      skillLine.includes("allowed-tools:") && skillLine.includes("hooks:"));
    const unrecognizedOnlyLine = alertLine(
      { ...skillEvt, detail: { ...skillEvt.detail, findings: [{ name: "odd-syntax-skill", fields: ["frontmatter-unrecognized"] }] } },
      "escalation", "Proj A",
    );
    const hooksOnlyLine = alertLine(
      { ...skillEvt, detail: { ...skillEvt.detail, findings: [{ name: "hook-skill", fields: ["hooks"] }] } },
      "escalation", "Proj A",
    );
    check("alertLine: a frontmatter-unrecognized-only finding names 'unrecognized frontmatter syntax', never 'hooks:'",
      unrecognizedOnlyLine.includes("unrecognized frontmatter syntax") && !unrecognizedOnlyLine.includes("hooks:"));
    check("alertLine: a hooks-only finding names 'hooks:', never 'unrecognized frontmatter syntax' — the owner can "
        + "now tell these two apart, which was this card's whole point",
      hooksOnlyLine.includes("hooks:") && !hooksOnlyLine.includes("unrecognized frontmatter syntax"));
    // Negative control: an empty fields array (defensive — the real producer always sets it) falls back
    // to the bare skill name, same as before this card, rather than rendering an empty "()" suffix.
    const noFieldsLine = alertLine(
      { ...skillEvt, detail: { ...skillEvt.detail, findings: [{ name: "bare-skill", fields: [] }] } },
      "escalation", "Proj A",
    );
    // (the line's own trailing "(<scope>, unmanaged by Loom)" clause always follows the name with a
    // space+paren regardless, so the control checks for the EXACT unlabelled join to the scope clause,
    // never a bare "name (" substring — which the scope clause would satisfy vacuously either way)
    check("alertLine: a finding with no fields renders the bare skill name, no vector-label suffix inserted",
      noFieldsLine.includes("frontmatter in bare-skill (<cwd>/.claude/skills, unmanaged by Loom)"));

    // CR round 4, item 5: a TRUNCATION-only event (no real findings — the `truncNote` branch) was
    // untested before this round. The line must name the affected skill(s) (bounded) and skippedCount —
    // a bare "scan truncated at its X cap" told the owner nothing about WHICH skill(s) or how many.
    const truncOnlyEvt = {
      id: "x2", ts: new Date().toISOString(), managerSessionId: "mgr-abcdef01", workerSessionId: "w-12345678",
      taskId: "task-1", kind: "skill_permission_frontmatter_warning",
      detail: {
        role: "assistant", scope: "<cwd>/.claude/skills", findings: [],
        truncated: [{ cap: "entries", names: ["zzz-evil", "yyy-bad"], skippedCount: 9 }],
      },
    };
    const truncOnlyLine = alertLine(truncOnlyEvt, "escalation", "Proj A");
    check("alertLine (truncation-only): names the cap kind", truncOnlyLine.includes("entries"));
    check("alertLine (truncation-only): names the affected skill(s)", truncOnlyLine.includes("zzz-evil") && truncOnlyLine.includes("yyy-bad"));
    check("alertLine (truncation-only): carries the skippedCount", truncOnlyLine.includes("9"));
    check("alertLine (truncation-only): never claims a real finding ('permission-widening frontmatter in' is findings-only phrasing)",
      !truncOnlyLine.includes("permission-widening frontmatter in"));

    // CR round 4, item 5 (names bound): a pathological names list must not blow the line budget — only
    // TRUNC_NOTE_NAMES_MAX are shown, with a "+N more" tail, and the overall ALERT_LINE_MAX_CHARS cap
    // still holds regardless.
    const manyNamesEvt = {
      ...truncOnlyEvt,
      detail: { ...truncOnlyEvt.detail, truncated: [{ cap: "entries", names: Array.from({ length: 50 }, (_, i) => `skill-${i}`), skippedCount: 50 }] },
    };
    const manyNamesLine = alertLine(manyNamesEvt, "escalation", "Proj A");
    check("alertLine (truncation-only, many names): stays within ALERT_LINE_MAX_CHARS", manyNamesLine.length <= 200);
    check("alertLine (truncation-only, many names): names only a bounded prefix, with a '+N more' tail",
      manyNamesLine.includes("skill-0") && /\+\d+ more/.test(manyNamesLine));

    // Round 4, item 2's own owner-facing surface: an INCOMPLETE scan (no findings, no truncation) must
    // also say so, never render as the generic bare fallback.
    const incompleteEvt = { ...truncOnlyEvt, detail: { role: "assistant", scope: "<cwd>/.claude/skills", findings: [], incomplete: true } };
    const incompleteLine = alertLine(incompleteEvt, "escalation", "Proj A");
    check("alertLine (incomplete-only): says the scan was incomplete", /incomplete/i.test(incompleteLine));

    // CR fix round, MAJOR (card f39341d5): reproduces the CR's own worst case — a realistic long(ish)
    // project name, 3+ real findings spanning EVERY scanned vector, plus an incomplete scan. Before the
    // fix, the unbounded names+labels segment pushed the who id (and sometimes the incomplete note
    // itself) past the final ALERT_LINE_MAX_CHARS trim; both must now ALWAYS survive regardless of how
    // many findings/vectors are in play.
    const everyVectorEvt = {
      id: "x3", ts: new Date().toISOString(), managerSessionId: "mgr-abcdef01",
      kind: "skill_permission_frontmatter_warning",
      detail: {
        role: "manager", scope: "<cwd>/.claude/skills", incomplete: true,
        findings: [
          { name: "deploy-helper", fields: ["allowed-tools", "hooks"] },
          { name: "lint-runner", fields: ["frontmatter-unrecognized"] },
          { name: "auth-bootstrap", fields: ["frontmatter-fence-unrecognized"] },
        ],
      },
    };
    const everyVectorLine = alertLine(everyVectorEvt, "escalation", "Northwind Trading Platform");
    check("alertLine (every scanned vector + incomplete, long project name): stays within ALERT_LINE_MAX_CHARS",
      everyVectorLine.length <= 200);
    check("alertLine (every scanned vector + incomplete, long project name): the manager session id still survives",
      everyVectorLine.includes("m:mgr-abcd"));
    check("alertLine (every scanned vector + incomplete, long project name): the incomplete note still survives",
      everyVectorLine.includes("may be missing a finding"));

    // Round 3 (second Code Review, both blocking Majors): a "(label, label)"-shaped run with NOTHING
    // before it — namesOut empty, labelsSuffix non-empty — is the smoking gun of Major 1 (labels fitted
    // first, starving names). Structurally impossible now (fitNamesAndLabels never emits labelsSuffix
    // when namesOut is falsy), checked directly against the reported repro shape: 3 findings spanning
    // every one of the 4 scanned vectors (3 shown + "+1 more"), a `w:… task:…` who.
    const noLabelsWithoutNamesRe = /in\s{2}\(|found\s{2}\(/; // "...in  (" / "...found  (" — empty name before the paren
    const labelStarveRepro = {
      id: "x5", ts: new Date().toISOString(), managerSessionId: "mgr-abcdef01", workerSessionId: "w-fedcba98", taskId: "task-starve",
      kind: "skill_permission_frontmatter_warning",
      detail: {
        role: "worker", scope: "<cwd>/.claude/skills",
        findings: [
          { name: "skill-one", fields: ["allowed-tools", "hooks"] },
          { name: "skill-two", fields: ["frontmatter-unrecognized"] },
          { name: "skill-three", fields: ["frontmatter-fence-unrecognized"] },
        ],
      },
    };
    const labelStarveLine = alertLine(labelStarveRepro, "escalation", "Northwind Trading Platform");
    check("alertLine round3 (label-starve repro): names at least one skill, not just labels",
      labelStarveLine.includes("skill-one") || /\+\d+ more/.test(labelStarveLine));
    check("alertLine round3 (label-starve repro): never renders a labels-only '( label, label )' with no name before it",
      !noLabelsWithoutNamesRe.test(labelStarveLine));

    // Round 3: both `who` shapes (m: only, and w:+task:), crossed with a baseline/69-char/134-char/non-
    // ASCII project name. Two separate guarantees, tested separately because they're mathematically
    // distinct (card f39341d5 round 3 self-check, below): (A) WITHOUT an incomplete-scan note, there is
    // always enough budget left for at least one skill name (or a "+N more" tail) to survive alongside
    // the who id, however long/non-ASCII the project name. (B) WITH an incomplete-scan note (the
    // heaviest fixed-text case this line ever renders), the who id and the incomplete note are
    // STRUCTURALLY guaranteed to survive (placed before every free-text part) regardless of project-
    // name length — but the lead decision's guarantee is "names take priority over labels WITHIN
    // whatever free-text budget remains", never "free-text budget is always non-zero"; this case's own
    // fixed overhead (the full incomplete-note text + the scope-clause suffix + the "permission-widening
    // frontmatter in" phrase alone run ~130 chars) can legitimately leave zero room for a name, and the
    // pre-existing `everyVectorLine` check above (baseline project name) already demonstrates exactly
    // that — it has never asserted name survival, deliberately.
    const threeFindingNoIncomplete = {
      id: "x3b", ts: new Date().toISOString(), managerSessionId: "mgr-abcdef01",
      kind: "skill_permission_frontmatter_warning",
      detail: { role: "manager", scope: "<cwd>/.claude/skills", findings: everyVectorEvt.detail.findings },
    };
    for (const [whoLabel, whoOverrides] of [
      ["m: only", {}],
      ["w: + task:", { workerSessionId: "w-fedcba98", taskId: "task-round3" }],
    ]) {
      const expectedWho = whoOverrides.workerSessionId
        ? `w:${whoOverrides.workerSessionId.slice(0, 8)} task:${whoOverrides.taskId.slice(0, 8)}`
        : "m:mgr-abcd";
      for (const [pnLabel, pName] of [
        ["baseline", "Northwind Trading Platform"],
        ["69-char project name", "N".repeat(69)],
        ["134-char project name", "N".repeat(134)],
        ["non-ASCII project name", "北方貿易プラットフォーム株式会社－オフィス移転プロジェクト"],
      ]) {
        // (A) no incomplete note — a skill name must survive.
        const evtA = { ...threeFindingNoIncomplete, ...whoOverrides };
        const renderedA = alertLine(evtA, "escalation", pName);
        check(`alertLine round3-A (${whoLabel}, ${pnLabel}): stays within ALERT_LINE_MAX_CHARS`, renderedA.length <= 200);
        check(`alertLine round3-A (${whoLabel}, ${pnLabel}): the who id survives`, renderedA.includes(expectedWho));
        check(`alertLine round3-A (${whoLabel}, ${pnLabel}): at least one skill name (or a preceding name + "+N more") survives`,
          renderedA.includes("deploy-helper") || /\+\d+ more/.test(renderedA));
        check(`alertLine round3-A (${whoLabel}, ${pnLabel}): never renders a labels-only '( label, label )' with no name before it`,
          !noLabelsWithoutNamesRe.test(renderedA));

        // (B) incomplete:true (everyVectorEvt) — who + incomplete note must survive (name not required).
        const evtB = { ...everyVectorEvt, ...whoOverrides };
        const renderedB = alertLine(evtB, "escalation", pName);
        check(`alertLine round3-B (${whoLabel}, ${pnLabel}): stays within ALERT_LINE_MAX_CHARS`, renderedB.length <= 200);
        check(`alertLine round3-B (${whoLabel}, ${pnLabel}): the who id survives`, renderedB.includes(expectedWho));
        check(`alertLine round3-B (${whoLabel}, ${pnLabel}): the incomplete note survives`, renderedB.includes("may be missing a finding"));
        check(`alertLine round3-B (${whoLabel}, ${pnLabel}): never renders a labels-only '( label, label )' with no name before it`,
          !noLabelsWithoutNamesRe.test(renderedB));
      }
    }

    // Round 3 (second Code Review, Major 2): `detail.scope` is deliberately left uncapped ("low risk" —
    // ordinarily a short, fixed string) — but a pathological long scope must still never cost the who id
    // or the incomplete note, which is exactly what the STRUCTURAL placement (not the caps above) is for.
    // This is the one scenario the two caps alone (projectName/truncNote names) cannot protect against.
    const longScopeEvt = {
      id: "x6", ts: new Date().toISOString(), managerSessionId: "mgr-abcdef01", workerSessionId: "w-fedcba98", taskId: "task-round3",
      kind: "skill_permission_frontmatter_warning",
      detail: { role: "manager", scope: "x".repeat(100), incomplete: true, findings: everyVectorEvt.detail.findings },
    };
    const longScopeLine = alertLine(longScopeEvt, "escalation", "Northwind Trading Platform");
    check("alertLine round3 (pathological long scope): stays within ALERT_LINE_MAX_CHARS", longScopeLine.length <= 200);
    check("alertLine round3 (pathological long scope): the who id survives", longScopeLine.includes("w:w-fedcba task:task-rou"));
    check("alertLine round3 (pathological long scope): the incomplete note survives", longScopeLine.includes("may be missing a finding"));

    // Round 3 (second Code Review, Major 2): a truncNote carrying two pathologically long (~80-char)
    // skill-directory names must not, on its own, push the who id past the final trim — and at least one
    // (capped) truncNote name must still be nameable, not just the who id.
    const longTruncNamesEvt = {
      id: "x4", ts: new Date().toISOString(), managerSessionId: "mgr-abcdef01", workerSessionId: "w-12345678", taskId: "task-1",
      kind: "skill_permission_frontmatter_warning",
      detail: {
        role: "assistant", scope: "<cwd>/.claude/skills", findings: [],
        truncated: [{ cap: "entries", names: ["a".repeat(80), "b".repeat(80)], skippedCount: 2 }],
      },
    };
    const longTruncNamesLine = alertLine(longTruncNamesEvt, "escalation", "Proj A");
    check("alertLine round3 (truncNote, two 80-char names): stays within ALERT_LINE_MAX_CHARS", longTruncNamesLine.length <= 200);
    check("alertLine round3 (truncNote, two 80-char names): the who id survives",
      longTruncNamesLine.includes("w:w-123456") && longTruncNamesLine.includes("task:task-1"));
    check("alertLine round3 (truncNote, two 80-char names): a capped truncNote name (not the raw 80-char name) survives",
      longTruncNamesLine.includes("a".repeat(20)) && !longTruncNamesLine.includes("a".repeat(30)));
  }
  // Card ab3c965d: confirms the pre-existing session_message_gave_up kind (the WORKER-scoped sibling of
  // manager_kickoff_dropped — see that kind's own doc in shared/src/types.ts) still classifies exactly as
  // before this card — null, the same as any other kind with no case in classify()'s switch. This kind has
  // its own manager-targeted push path (sessions/service.ts's enqueueSystemNudge), never attention-push.
  check("classify: session_message_gave_up(outcome:parked) → null (unchanged by this card — has its own manager-targeted push path, not attention-push)",
    classify("session_message_gave_up", { outcome: "parked", rootMsgId: "r1" }) === null);
  check("classify: an unrelated kind → null", classify("spawn_worker", {}) === null);
  // Card 68f27faf: a type:"notice" question_asked is its OWN class ("notice"), never "decision-pending" —
  // discriminated purely on the event's own detail.type (stamped at the one filing site), never re-derived.
  check("classify: question_asked(type:'notice') → notice", classify("question_asked", { title: "t", type: "notice" }) === "notice");
  check("classify: question_asked(type:'decision') → decision-pending (unchanged)", classify("question_asked", { title: "t", type: "decision" }) === "decision-pending");
  check("classify: question_asked(no type field) → decision-pending (every pre-card event, defensive default)", classify("question_asked", { title: "t" }) === "decision-pending");
  const line = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind: "context_escalated", detail: {} }, "context-overflow", "Proj Z");
  check("alertLine: terse, names the project + an m: id slice", line.includes("Proj Z") && line.includes("m:mgr-1234"));
  const noticeLine = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind: "question_asked", detail: { title: "deploy done", questionId: "q1" } }, "notice", "Proj Z");
  check("alertLine: a notice renders 'FYI', never 'decision needed' (nothing is pending for it)",
    noticeLine.includes("FYI") && !/decision needed/.test(noticeLine) && noticeLine.includes("deploy done") && noticeLine.includes("question:q1"));
  const decisionLine = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind: "question_asked", detail: { title: "pick a plan", questionId: "q2" } }, "decision-pending", "Proj Z");
  check("alertLine: an ordinary decision still renders 'decision needed' (unchanged)", /decision needed/.test(decisionLine) && !decisionLine.includes("FYI"));
  // Card 5c2f8108: alertLine's manager_kickoff_dropped case reads detail.role so a Platform Lead's own
  // dropped kickoff isn't misreported as a manager's.
  const mgrKickoffLine = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind: "manager_kickoff_dropped", detail: { role: "manager" } }, "escalation", "Proj Z");
  check("alertLine: manager_kickoff_dropped(role:manager) names \"manager's\"", mgrKickoffLine.includes("manager's turn-1 kickoff"));
  const platformKickoffLine = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "lead-12345678", kind: "manager_kickoff_dropped", detail: { role: "platform" } }, "escalation", "Proj Z");
  check("alertLine: manager_kickoff_dropped(role:platform) names \"Platform Lead's\", never \"manager's\"",
    platformKickoffLine.includes("Platform Lead's turn-1 kickoff") && !platformKickoffLine.includes("manager's"));
  // Card 96c8bd32: a lost first prompt names a restart only when there was one.
  const firstPromptLine = (detail) => alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "aud-12345678", kind: "manager_kickoff_dropped", detail: { firstPrompt: true, role: "auditor", state: "lost", ...detail } }, "escalation", "Proj Z");
  check("alertLine: a first prompt lost to a restart says so", firstPromptLine({ cause: "restart" }).includes("auditor session lost its first prompt to a daemon restart"), firstPromptLine({ cause: "restart" }));
  check("alertLine: without a restart none is claimed", firstPromptLine({ cause: "stop" }).includes("did not get its first prompt") && !firstPromptLine({ cause: "stop" }).includes("restart"), firstPromptLine({ cause: "stop" }));
  check("alertLine: an unchecked one is not called lost", firstPromptLine({ cause: "restart", state: "unchecked" }).includes("could not be checked for its first prompt after a daemon restart"), firstPromptLine({ cause: "restart", state: "unchecked" }));
  cleanupEnv({ db: { close() {} }, dbFile: "" }); // no-op cleanup (nothing to remove) — keeps the block shape uniform
}

// --- 18. FIX: platform_escalate carries a READABLE payload (title/summary), not an opaque line ---
{
  const detail = { originProjectId: "pOrd", severity: "high", platformProjectId: "pHome", title: "worker_merge gate hangs on a slow build" };
  const line = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-abcdef01", kind: "platform_escalate", detail }, "escalation", "Proj A");
  check("platform_escalate alert line: non-empty", line.length > 0);
  check("platform_escalate alert line: carries the escalation's title (not just 'escalated to platform')", line.includes("worker_merge gate hangs on a slow build"));
  check("platform_escalate alert line: still names the project + a manager id slice", line.includes("Proj A") && line.includes("m:mgr-abcd"));
  // A missing/malformed title degrades to a labeled placeholder rather than throwing or going blank.
  const lineNoTitle = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-abcdef01", kind: "platform_escalate", detail: {} }, "escalation", "Proj A");
  check("platform_escalate alert line: a missing title degrades to 'untitled', never blank", lineNoTitle.includes("untitled") && lineNoTitle.length > 0);
  // Companion re-delivery card: the FULL taskId (not an 8-char slice) so a board-reach-granted companion
  // can board_get the exact card for the full body — symptom (c), title-only leaks.
  const lineWithTask = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-abcdef01", taskId: "task-full-uuid-1234", kind: "platform_escalate", detail }, "escalation", "Proj A");
  check("platform_escalate alert line: carries the FULL taskId for board_get, not a truncated slice", lineWithTask.includes("task:task-full-uuid-1234"));
  const lineNoTask = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-abcdef01", kind: "platform_escalate", detail }, "escalation", "Proj A");
  check("platform_escalate alert line: a missing taskId omits the ref rather than throwing", !lineNoTask.includes("task:") && lineNoTask.length > 0);
}

// --- 19. END-TO-END: a real platform_escalate event ticks through the watcher and pushes a turn whose
//     body carries the escalation's title (not just an opaque "escalated to platform" line). The home
//     project is this session's OWN bound project (e.projA) — a companion literally hosted on the
//     Platform home board — so the taskId is genuinely resolvable via its own plain loom-tasks router;
//     see 19b/19c below for the cross-project (card 91b9105e) resolvability cases. ---
{
  const e = makeEnv({ configA: { alertClasses: ["escalation"] } });
  e.watcher.start(); e.watcher.stop();
  fire(e, "platform_escalate", e.mgrA, { originProjectId: e.projA, severity: "high", platformProjectId: e.projA, title: "worker_merge gate hangs on a slow build" }, { taskId: "task-xyz" });
  e.watcher.tick(new Date());
  check("platform_escalate e2e: enqueues ONE turn", e.enqueued.length === 1);
  check("platform_escalate e2e: framed [loom:alert]", e.enqueued[0].text.startsWith(ALERT_TAG));
  check("platform_escalate e2e: the pushed turn carries the escalation's title", e.enqueued[0].text.includes("worker_merge gate hangs on a slow build"));
  check("platform_escalate e2e: own-project home ⇒ the pushed turn carries the taskId for board_get", e.enqueued[0].text.includes("task:task-xyz"));
  cleanupEnv(e);
}

// --- 19b. CARD 91b9105e — THE BUG: a platform_escalate event's taskId lives on the Platform HOME
//     project, never the escalating manager's own origin project. A companion granted attention-push
//     scoped to the ORIGIN project (projA) — matching what the per-event scope filter checks — but with
//     NO way to read the home project (not its own bound project, no board-reach grant covering it)
//     must NOT be handed an id it is structurally forbidden to resolve. This is the negative case the
//     card's own DoD requires: a happy-path-only test would pass before this fix too and prove nothing —
//     this one fails on unfixed code (pre-fix it asserted `.includes("task:task-unreachable")`). ---
{
  const e = makeEnv({ configA: { alertClasses: ["escalation"] } });
  const unreachableHome = `unreachable-home-${randomUUID()}`; // not e.projA, no board-reach grant for it
  e.watcher.start(); e.watcher.stop();
  fire(e, "platform_escalate", e.mgrA, { originProjectId: e.projA, severity: "high", platformProjectId: unreachableHome, title: "unresolvable-id regression" }, { taskId: "task-unreachable" });
  e.watcher.tick(new Date());
  check("91b9105e negative: the escalation still fires (owner still learns about it)", e.enqueued.length === 1 && e.enqueued[0].text.includes("unresolvable-id regression"));
  check("91b9105e negative: the pushed turn does NOT carry an id this recipient cannot resolve", !e.enqueued[0].text.includes("task:task-unreachable") && !e.enqueued[0].text.includes("task:"));
  cleanupEnv(e);
}

// --- 19c. CARD 91b9105e — the board-reach escape hatch: a companion whose board-reach grant's OWN scope
//     covers the Platform home project CAN resolve the id (option (2) from the card, exercised per-
//     recipient rather than widened globally) — the taskId is carried again. Proves the check
//     discriminates on the grant, not merely a hardcoded "always suppress" regression. ---
{
  const e = makeEnv({ configA: { alertClasses: ["escalation"] } });
  const homeProjectId = `platform-home-${randomUUID()}`;
  seedProject(e.db, homeProjectId, "Loom Platform");
  e.db.upsertCompanionCapabilityGrant({ sessionId: e.sessId, capability: "board-reach", projectId: homeProjectId, mode: "read", config: {} });
  e.watcher.start(); e.watcher.stop();
  fire(e, "platform_escalate", e.mgrA, { originProjectId: e.projA, severity: "high", platformProjectId: homeProjectId, title: "board-reach-resolvable escalation" }, { taskId: "task-reachable" });
  e.watcher.tick(new Date());
  check("91b9105e board-reach: the pushed turn carries the taskId once the grant can resolve it", e.enqueued.length === 1 && e.enqueued[0].text.includes("task:task-reachable"));
  cleanupEnv(e);
}

// --- 19d. CARD f8abb6fb — the rendered ref names the board: `task:<id>@<homeProjectId>`. Only where the
//     task ref itself renders (unreachable home ⇒ neither id nor board); no stamped home ⇒ bare id. ---
{
  const mk = (detail, taskId) => alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-abcdef01", taskId, kind: "platform_escalate", detail }, "escalation", "Proj A");
  const l1 = mk({ title: "t", platformProjectId: "home-proj-1234" }, "task-full-1");
  check("f8abb6fb: line carries task:<id>@<homeProjectId>", l1.includes("(task:task-full-1@home-proj-1234)"));
  const l2 = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-abcdef01", taskId: "task-full-1", kind: "platform_escalate", detail: { title: "t", platformProjectId: "home-proj-1234" } }, "escalation", "Proj A", false);
  check("f8abb6fb: unreachable id ⇒ neither task id nor board rendered", !l2.includes("task:") && !l2.includes("home-proj-1234"));
  const l3 = mk({ title: "t" }, "task-full-1");
  check("f8abb6fb: no stamped home id ⇒ bare task id, no '@'", l3.includes("(task:task-full-1)") && !l3.includes("@"));
  const l4 = mk({ title: "t", platformProjectId: "home-proj-1234" }, undefined);
  check("f8abb6fb: no taskId ⇒ no board either", !l4.includes("home-proj-1234"));
}

// --- 19e. CARD 16cf2365 — fresh / follow-up-open / follow-up-terminal (stamp), plus the delivery-time
//     re-read: a card that went terminal AFTER the event was stamped is downgraded when delivered; a
//     card that is gone at delivery renders the safe form. Negative controls: fresh + open follow-up must
//     keep the plain "escalated to platform" wording. ---
{
  const termKey = columnKeyForRole(resolveConfig(undefined).kanbanColumns, "terminal");
  const landKey = columnKeyForRole(resolveConfig(undefined).kanbanColumns, "defaultLanding");
  const e = makeEnv({ configA: { alertClasses: ["escalation"] } });
  const mkTask = (id, columnKey) => { const now = new Date().toISOString(); e.db.insertTask({ id, projectId: e.projA, title: id, body: "", columnKey, position: 1, priority: "p2", createdAt: now, updatedAt: now, version: 1 }); };
  mkTask("t-open", landKey); mkTask("t-closed-later", termKey);
  e.watcher.start(); e.watcher.stop();
  const base = { originProjectId: e.projA, severity: "high", platformProjectId: e.projA };
  fire(e, "platform_escalate", e.mgrA, { ...base, title: "fresh one" }, { taskId: "t-open" });
  fire(e, "platform_escalate", e.mgrA, { ...base, title: "follow-up open", followedUp: true }, { taskId: "t-open" });
  fire(e, "platform_escalate", e.mgrA, { ...base, title: "follow-up stamped terminal", followedUp: true, targetWasTerminal: true }, { taskId: "t-open" });
  fire(e, "platform_escalate", e.mgrA, { ...base, title: "queued then closed", followedUp: true }, { taskId: "t-closed-later" });
  fire(e, "platform_escalate", e.mgrA, { ...base, title: "card vanished", followedUp: true }, { taskId: "t-gone" });
  e.watcher.tick(new Date());
  const txt = (needle) => (e.enqueued.map((x) => x.text).find((t) => t.includes(needle)) ?? "");
  check("16cf2365: all five delivered (immediate mode, ≤ burst cap)", e.enqueued.length === 5);
  check("16cf2365 fresh: plain 'escalated to platform'", /escalated to platform \(task:/.test(txt("fresh one")) && !/closed/.test(txt("fresh one")));
  check("16cf2365 follow-up on OPEN card: still plain 'escalated to platform'", /escalated to platform \(task:/.test(txt("follow-up open")) && !/closed/.test(txt("follow-up open")));
  check("16cf2365 follow-up stamped terminal: 'update on a closed platform escalation'", txt("stamped terminal").includes("update on a closed platform escalation") && !txt("stamped terminal").includes("escalated to platform"));
  check("16cf2365 delivery-time re-read: card terminal NOW (no stamp) ⇒ downgraded", txt("queued then closed").includes("update on a closed platform escalation"));
  check("16cf2365 card not found at delivery ⇒ safe plain form, no crash", /escalated to platform \(task:t-gone/.test(txt("card vanished")));
  cleanupEnv(e);
}

// --- 19f. CARD f8abb6fb/16cf2365 round 2 — the title is sized against the room LEFT after the longer prefix
//     (verb + task ref + @home id) and the `(m:…)` suffix, so a title UNDER the 100-char title cap is never
//     silently chopped by the 200-char line cap: a cut title carries the flag, and `(m:` always survives.
//     Also: non-follow-up closed-at-delivery branch, a THROWING db read (⇒ plain form), the re-read through
//     the digest and burst-cap call sites, and the closed-follow-up dedup signature (owner decision). ---
{
  const mgr = "mgr-abcdef01";
  const taskId = randomUUID(), homeId = randomUUID();
  const title90 = "T".repeat(88) + "XY"; // 90 chars: under the 100-char title cap
  const mk = (detail, opts) => alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: mgr, taskId, kind: "platform_escalate", detail: { severity: "high", platformProjectId: homeId, title: title90, ...detail } }, "escalation", "Fire Studio", true, { canFetchDecision: false, lastReadAt: null, ...(opts ?? {}) });
  const forms = {
    "open @home form": mk({}),
    "closed non-follow-up form": mk({}, { taskTerminalNow: true }),
    "closed follow-up form": mk({ followedUp: true }, { taskTerminalNow: true }),
    "closed follow-up (stamped) form": mk({ followedUp: true, targetWasTerminal: true }),
  };
  for (const [name, line] of Object.entries(forms)) {
    check(`f8abb6fb room [${name}]: line ≤ 200 chars`, line.length <= 200);
    check(`f8abb6fb room [${name}]: a cut title carries [title TRUNCATED] (never a silent cut)`, line.includes("[title TRUNCATED]"));
    check(`f8abb6fb room [${name}]: the trailing (m:…) survives`, line.includes("(m:mgr-abcd"));
    check(`f8abb6fb room [${name}]: task ref + home id survive`, line.includes(`(task:${taskId}@${homeId})`));
  }
  const shortLine = mk({ title: "short title" });
  check("f8abb6fb room: a title that fits is NOT flagged and is intact", !shortLine.includes("TRUNCATED") && shortLine.includes('"short title"') && shortLine.includes("(m:mgr-abcd"));
}
{
  const termKey = columnKeyForRole(resolveConfig(undefined).kanbanColumns, "terminal");
  const landKey = columnKeyForRole(resolveConfig(undefined).kanbanColumns, "defaultLanding");
  const e = makeEnv({ configA: { alertClasses: ["escalation"] } });
  const mkTask = (id, columnKey) => { const now = new Date().toISOString(); e.db.insertTask({ id, projectId: e.projA, title: id, body: "", columnKey, position: 1, priority: "p2", createdAt: now, updatedAt: now, version: 1 }); };
  mkTask("t-closed-fresh", termKey); mkTask("t-throws", termKey);
  e.watcher.start(); e.watcher.stop();
  const base = { originProjectId: e.projA, severity: "high", platformProjectId: e.projA };
  const txt = (needle) => (e.enqueued.map((x) => x.text).find((t) => t.includes(needle)) ?? "");
  // (a) a FRESH (non-follow-up) event whose card is terminal at delivery.
  fire(e, "platform_escalate", e.mgrA, { ...base, title: "fresh but closed now" }, { taskId: "t-closed-fresh" });
  e.watcher.tick(new Date());
  check("16cf2365 non-follow-up, card terminal at delivery ⇒ 'escalated to platform (card since closed)'",
    txt("fresh but closed now").includes("escalated to platform (card since closed)") && !txt("fresh but closed now").includes("update on a closed"));
  e.clearPending();
  // (b) a db whose getTask THROWS ⇒ plain form, tick does not crash.
  const realGetTask = e.db.getTask.bind(e.db);
  e.db.getTask = () => { throw new Error("boom"); };
  fire(e, "platform_escalate", e.mgrA, { ...base, title: "reader throws", followedUp: true }, { taskId: "t-throws" });
  let threw = false;
  try { e.watcher.tick(new Date()); } catch { threw = true; }
  e.db.getTask = realGetTask;
  check("16cf2365 throwing getTask: tick does not crash and delivers the plain form",
    !threw && /escalated to platform \(task:t-throws/.test(txt("reader throws")) && !/closed/.test(txt("reader throws")));
  cleanupEnv(e);
}
{
  // The re-read also runs through the DIGEST call site and the BURST-CAP call site.
  const termKey = columnKeyForRole(resolveConfig(undefined).kanbanColumns, "terminal");
  const mkEnv = (cfg) => {
    const e = makeEnv({ configA: cfg });
    const now = new Date().toISOString();
    e.db.insertTask({ id: "t-dg", projectId: e.projA, title: "t-dg", body: "", columnKey: termKey, position: 1, priority: "p2", createdAt: now, updatedAt: now, version: 1 });
    e.watcher.start(); e.watcher.stop();
    return e;
  };
  const base = (e) => ({ originProjectId: e.projA, severity: "high", platformProjectId: e.projA });
  const d = mkEnv({ alertClasses: ["escalation"], digestMinutes: 10 });
  fire(d, "platform_escalate", d.mgrA, { ...base(d), title: "digest closed follow-up", followedUp: true }, { taskId: "t-dg" });
  d.watcher.tick(new Date());
  check("16cf2365 digest call site: delivery-time re-read ⇒ 'update on a closed platform escalation'",
    d.enqueued.length === 1 && d.enqueued[0].text.includes("update on a closed platform escalation"));
  cleanupEnv(d);
  const b2 = mkEnv({ alertClasses: ["escalation"] });
  const now2 = new Date().toISOString();
  for (let i = 0; i < 11; i++) {
    b2.db.insertTask({ id: `t-bc-${i}`, projectId: b2.projA, title: `t-bc-${i}`, body: "", columnKey: termKey, position: 1, priority: "p2", createdAt: now2, updatedAt: now2, version: 1 });
    fire(b2, "platform_escalate", b2.mgrA, { ...base(b2), title: `burst closed ${i}`, followedUp: true }, { taskId: `t-bc-${i}` });
  }
  b2.watcher.tick(new Date());
  check("16cf2365 burst-cap call site: 11 distinct closed follow-ups ⇒ ONE coalesced turn with all 11 lines re-read as closed",
    b2.enqueued.length === 1 && (b2.enqueued[0].text.match(/update on a closed platform escalation/g) ?? []).length === 11);
  cleanupEnv(b2);
}
{
  // ROUND 3 — structural fit: for every project-name length the verb, FULL task ref + home id, the cut flag
  // (whenever the title was cut) and the `(m:…)` suffix survive, and the line is ≤ 200 BY CONSTRUCTION.
  const mgr = "mgr-abcdef01";
  const taskId = randomUUID(), homeId = randomUUID(), qid = randomUUID();
  const mkEv = (kind, detail) => ({ id: "x", ts: new Date().toISOString(), managerSessionId: mgr, taskId, kind, detail });
  const escForms = {
    "open": [{}, {}],
    "card since closed": [{}, { taskTerminalNow: true }],
    "closed follow-up (live)": [{ followedUp: true }, { taskTerminalNow: true }],
    "closed follow-up (stamped)": [{ followedUp: true, targetWasTerminal: true }, {}],
  };
  for (const n of [11, 30, 40, 60, 300]) {
    const pname = "P".repeat(n);
    for (const tlen of [5, 90, 400]) {
      const title = "T".repeat(tlen);
      const cut = tlen > 100;
      const verify = (label, line, hasM, ref) => {
        check(`r3 fit [${label}, name ${n}, title ${tlen}]: ≤ 200`, line.length <= 200);
        if (hasM) check(`r3 fit [${label}, name ${n}, title ${tlen}]: (m: survives`, line.includes("(m:mgr-abcd)") || line.includes("(m:mgr-abcd"));
        if (ref) check(`r3 fit [${label}, name ${n}, title ${tlen}]: full ref intact`, line.includes(ref));
        if (cut) check(`r3 fit [${label}, name ${n}, title ${tlen}]: cut ⇒ flag present`, line.includes("[title TRUNCATED"));
        if (!cut && tlen === 5) check(`r3 fit [${label}, name ${n}, title ${tlen}]: short title intact, unflagged`, line.includes(`"${title}"`) && !line.includes("TRUNCATED"));
      };
      for (const [name, [d, o]] of Object.entries(escForms)) {
        const line = alertLine(mkEv("platform_escalate", { severity: "high", platformProjectId: homeId, title, ...d }), "escalation", pname, true, { canFetchDecision: false, lastReadAt: null, ...o });
        verify(`escalate ${name}`, line, true, `(task:${taskId}@${homeId})`);
        const verb = name === "open" ? "escalated to platform" : name === "card since closed" ? "escalated to platform (card since closed)" : "update on a closed platform escalation";
        check(`r3 fit [escalate ${name}, name ${n}, title ${tlen}]: verb intact`, line.includes(`: ${verb}`));
      }
      verify("question_asked", alertLine(mkEv("question_asked", { title, questionId: qid }), "decision-pending", pname, true, { canFetchDecision: true }), true, `(question:${qid})`);
      verify("question_asked notice", alertLine(mkEv("question_asked", { title, questionId: qid }), "notice", pname), true, `(question:${qid})`);
      verify("request_escalated", alertLine(mkEv("request_escalated", { title, questionId: qid, ageMinutes: 3000 }), "escalation", pname, true, { canFetchDecision: true, lastReadAt: "2026-11-09T10:00:00Z" }), false, `(question:${qid})`);
    }
  }
}
{
  // ROUND 3 — escalationSignature keys on the filing-time STAMP only. An open-time follow-up (no stamp)
  // suppressed against its earlier delivery must STAY suppressed once the card is terminal at a later scan
  // (incl. a restart reseed) — the live re-read is for rendering, not for the dedup signature.
  const termKey = columnKeyForRole(resolveConfig(undefined).kanbanColumns, "terminal");
  const e = makeEnv({ configA: { alertClasses: ["escalation"] } });
  const now = new Date().toISOString();
  e.db.insertTask({ id: "t-sigstamp", projectId: e.projA, title: "t", body: "", columnKey: termKey, position: 1, priority: "p2", createdAt: now, updatedAt: now, version: 1 });
  e.watcher.start(); e.watcher.stop();
  const detail = { originProjectId: e.projA, severity: "high", platformProjectId: e.projA, title: "open-time recurrence" };
  const t = { taskId: "t-sigstamp" };
  fire(e, "platform_escalate", e.mgrA, detail, t);
  e.watcher.tick(new Date());
  check("r3 sig: first escalation delivered", e.enqueued.length === 1);
  e.clearPending();
  fire(e, "platform_escalate", e.mgrA, { ...detail, followedUp: true }, t); // filed while OPEN (no stamp); card is terminal NOW
  e.watcher.tick(new Date());
  check("r3 sig: unstamped follow-up stays suppressed although the card is terminal at scan time", e.enqueued.length === 1);
  const fresh = e.freshWatcher();
  fresh.start(); fresh.stop();
  fire(e, "platform_escalate", e.mgrA, { ...detail, followedUp: true }, t);
  fresh.tick(new Date());
  check("r3 sig: ...and after a restart reseed", e.enqueued.length === 1);
  fire(e, "platform_escalate", e.mgrA, { ...detail, followedUp: true, targetWasTerminal: true }, t);
  fresh.tick(new Date());
  check("r3 sig: a stamp-terminal follow-up is still delivered once", e.enqueued.length === 2 && e.enqueued[1].text.includes("update on a closed platform escalation"));
  e.clearPending();
  fire(e, "platform_escalate", e.mgrA, { ...detail, followedUp: true, targetWasTerminal: true }, t);
  fresh.tick(new Date());
  check("r3 sig: ...then deduped", e.enqueued.length === 2);
  cleanupEnv(e);
}
{
  // Owner decision: a follow-up on a CLOSED card is NOT suppressed by an earlier OPEN escalation with the
  // same title|severity — but ordinary repeats of an open escalation stay suppressed, and a repeated closed
  // follow-up is itself deduped after its first delivery.
  const e = makeEnv({ configA: { alertClasses: ["escalation"] } });
  e.watcher.start(); e.watcher.stop();
  const detail = { originProjectId: e.projA, severity: "high", platformProjectId: "pHome", title: "recurring issue" };
  const t = { taskId: "task-closed-sig" };
  fire(e, "platform_escalate", e.mgrA, detail, t);
  e.watcher.tick(new Date());
  check("closed-followup-sig: first open escalation pushes", e.enqueued.length === 1);
  e.clearPending(); // no-stacking: a prior unconsumed [loom:alert] would defer the next tick
  fire(e, "platform_escalate", e.mgrA, detail, t);
  e.watcher.tick(new Date());
  check("closed-followup-sig: ordinary repeat of an OPEN escalation stays suppressed", e.enqueued.length === 1);
  fire(e, "platform_escalate", e.mgrA, { ...detail, followedUp: true, targetWasTerminal: true }, t);
  e.watcher.tick(new Date());
  check("closed-followup-sig: follow-up on a CLOSED card (same title|severity) is NOT suppressed",
    e.enqueued.length === 2 && e.enqueued[1].text.includes("update on a closed platform escalation"));
  e.clearPending();
  fire(e, "platform_escalate", e.mgrA, { ...detail, followedUp: true, targetWasTerminal: true }, t);
  e.watcher.tick(new Date());
  check("closed-followup-sig: a repeat of the closed follow-up is suppressed after its first delivery", e.enqueued.length === 2);
  const fresh = e.freshWatcher();
  fresh.start(); fresh.stop();
  fire(e, "platform_escalate", e.mgrA, { ...detail, followedUp: true, targetWasTerminal: true }, t);
  fresh.tick(new Date());
  check("closed-followup-sig: restart reseed keeps the closed-follow-up signature (still suppressed)", e.enqueued.length === 2);
  cleanupEnv(e);
}

// --- 20. ESCALATION RE-DELIVERY SUPPRESSION (companion re-delivery card, defense-in-depth): a SECOND
//     platform_escalate event for the SAME taskId with an UNCHANGED title+severity is suppressed (never
//     pushed again to this recipient) — but a genuinely changed one (different title/severity) for the
//     SAME taskId still pushes, and it's per-recipient (survives a restart via the durable log). ---
{
  const e = makeEnv({ configA: { alertClasses: ["escalation"] } });
  e.watcher.start(); e.watcher.stop();
  const detail = { originProjectId: e.projA, severity: "high", platformProjectId: "pHome", title: "same issue, still open" };
  fire(e, "platform_escalate", e.mgrA, detail, { taskId: "task-dup-1" });
  e.watcher.tick(new Date());
  check("escalation-dedup: first occurrence pushes", e.enqueued.length === 1);
  e.clearPending();

  // A second, genuinely distinct orchestration_event for the SAME taskId with the SAME title+severity
  // (simulates whatever future/edge path might re-fire for an already-open escalation) — must be suppressed.
  fire(e, "platform_escalate", e.mgrA, detail, { taskId: "task-dup-1" });
  e.watcher.tick(new Date());
  check("escalation-dedup: an unchanged repeat for the SAME taskId is suppressed, not re-pushed", e.enqueued.length === 1);
  check("escalation-dedup: no companion_alert_pushed row for the suppressed repeat", events(e, "companion_alert_pushed").length === 1);

  // A genuinely CHANGED escalation for the SAME taskId (different severity) is NOT suppressed.
  fire(e, "platform_escalate", e.mgrA, { ...detail, severity: "critical" }, { taskId: "task-dup-1" });
  e.watcher.tick(new Date());
  check("escalation-dedup: a genuinely changed escalation (severity bump) for the same taskId still pushes", e.enqueued.length === 2);
  e.clearPending();

  // Restart-safety: a FRESH watcher instance (re-seeded from the durable log) still suppresses the
  // now-unchanged (critical severity) repeat — the per-recipient map survives a restart via
  // companion_alert_pushed's escalationTaskId/escalationSignature, mirroring the watermark's own reseed.
  const fresh = e.freshWatcher();
  fresh.start(); fresh.stop();
  fire(e, "platform_escalate", e.mgrA, { ...detail, severity: "critical" }, { taskId: "task-dup-1" });
  fresh.tick(new Date());
  check("escalation-dedup: a fresh (restarted) watcher still suppresses an unchanged repeat via the durable log", e.enqueued.length === 2);

  // A DIFFERENT taskId with the exact same title/severity is its OWN escalation — never suppressed by
  // another task's signature (the map is keyed by taskId, not by title/severity alone).
  fire(e, "platform_escalate", e.mgrA, { ...detail, severity: "critical" }, { taskId: "task-dup-2" });
  fresh.tick(new Date());
  check("escalation-dedup: a different taskId with the same content is NOT suppressed", e.enqueued.length === 3);
  cleanupEnv(e);
}

// --- 21. FIX (card 9e4205f5): a fleet-resume failure has a real owner in the shipped (non-LOOM_DEV)
//     product, where no `role === "platform"` session can ever exist to receive the identified
//     `[loom:fleet-resume-failure]` nudge sessions/service.ts sends when a Lead IS live. classify()/
//     alertLine() sanity for the new "fleet_resume_failed" kind — mirrors section 17's shape. ---
{
  check("classify: fleet_resume_failed → worker-crashed (same family as session_recovery_abandoned)",
    classify("fleet_resume_failed", { count: 1, failed: [] }) === "worker-crashed");
  const detail = {
    count: 2,
    failed: [
      { sessionId: "dead-session-aaaaaaaa", role: "worker", projectId: "proj-other-bbbbbbbb", taskId: "task-cccccccc", wasBusy: true, reason: "session is no longer resumable (engine transcript missing)" },
      { sessionId: "dead-session-dddddddd", role: "manager", projectId: "proj-other-eeeeeeee", taskId: null, wasBusy: false },
    ],
  };
  const line = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind: "fleet_resume_failed", detail }, "worker-crashed", "Proj Z");
  check("fleet_resume_failed alert line: names the project + accurate count", line.includes("Proj Z") && line.includes("2 session(s) elsewhere in the fleet failed to resume"));
  // DoD-4: assert the alert is ACTUALLY RAISED WITH THE IDENTITY IN IT — a test asserting only "no crash"
  // or "a warning exists" would pass identically against the broken (count-only, unowned) behaviour.
  check("fleet_resume_failed alert line: carries the failed sessions' cross-project identity (role@project/session)",
    line.includes("worker@proj-oth/dead-ses") && line.includes("manager@proj-oth/dead-ses"));
  // Card ee05750e (DoD-1/4 RED assertion): the entry carrying a `reason` renders it; the sibling with NO
  // `reason` (a caller that only ever returns a bare boolean) must not render the literal word "undefined".
  check("fleet_resume_failed alert line: carries the failure REASON when the entry has one (card ee05750e)",
    line.includes("engine transcript missing"));
  check("fleet_resume_failed alert line: an entry with no reason renders no 'undefined' artifact",
    !line.includes("undefined"));
  // A malformed/missing detail degrades to the count alone, never throws.
  const lineNoIdentity = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind: "fleet_resume_failed", detail: { count: 3 } }, "worker-crashed", "Proj Z");
  check("fleet_resume_failed alert line: a missing `failed` array degrades to count-only, never throws", lineNoIdentity.includes("3 session(s)") && !lineNoIdentity.includes("undefined"));
  // Card ee05750e (Code Review S4 — the ORIGINAL version of this check here was non-discriminating: a
  // 500-char reason can never appear verbatim in a <=200-char line REGARDLESS of the local 60-char
  // ALERT_RESUME_REASON_MAX_CHARS bound, since the outer ALERT_LINE_MAX_CHARS cap alone already forbids
  // it — deleting the local bound would still pass that assertion). What the local bound + S2's reordering
  // actually BUY, reproduced with the SAME shape the reviewer measured: 4 failed sessions (so a "+1 more"
  // tail exists) with the two PREVIEWED-but-not-first entries carrying the longest allowlisted reason —
  // under the OLD per-entry-interleaved placement this pushed the 3rd id and the "+1 more" tail past
  // ALERT_LINE_MAX_CHARS entirely; S2's fix (ids+more computed complete BEFORE any reason is appended)
  // must keep every previewed id and the count intact regardless of reason length.
  const LONGEST_SAFE_REASON = "session was administratively retired (its recycle successor was superseded by the predecessor) — only a manual (human) resume may force it";
  const detailFourFailures = {
    count: 4,
    failed: [
      { sessionId: "sess-one-aaaaaaaa", role: "worker", projectId: "proj-x-11111111", taskId: null, wasBusy: false, reason: LONGEST_SAFE_REASON },
      { sessionId: "sess-two-bbbbbbbb", role: "worker", projectId: "proj-y-22222222", taskId: null, wasBusy: false, reason: LONGEST_SAFE_REASON },
      { sessionId: "sess-thr-cccccccc", role: "manager", projectId: "proj-z-33333333", taskId: null, wasBusy: false },
      { sessionId: "sess-fou-dddddddd", role: "manager", projectId: "proj-w-44444444", taskId: null, wasBusy: false },
    ],
  };
  const lineFourFailures = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind: "fleet_resume_failed", detail: detailFourFailures }, "worker-crashed", "Proj Z");
  check("fleet_resume_failed alert line: S4 — ALL THREE previewed ids render even with 2 of them carrying the longest allowlisted reason",
    lineFourFailures.includes("worker@proj-x-1/sess-one") && lineFourFailures.includes("worker@proj-y-2/sess-two") && lineFourFailures.includes("manager@proj-z-3/sess-thr"));
  check("fleet_resume_failed alert line: S4 — the '+1 more' count tail also survives (this is exactly what the reviewer measured lost)",
    lineFourFailures.includes("+1 more"));
  check("fleet_resume_failed alert line: S4 — the reason itself is still visibly shortened by ALERT_RESUME_REASON_MAX_CHARS (the raw ~140-char message does not appear whole)",
    !lineFourFailures.includes(LONGEST_SAFE_REASON) && lineFourFailures.includes("…"));
}

// --- 22. END-TO-END (card 9e4205f5, DoD-4 — the LOOM_DEV=0, no-live-Lead path): a real fleet_resume_failed
//     event — for a failed session in a DIFFERENT project than the companion's own grant — ticks through
//     the watcher and pushes a turn naming that cross-project identity. This is the exact configuration a
//     real (non-dev) end user runs: no platform-role session ever exists, so this attention-push surface
//     is the ONLY owner a fleet-resume failure has at all. ---
{
  const e = makeEnv({ configA: { alertClasses: ["worker-crashed"] } });
  e.watcher.start(); e.watcher.stop();
  // Filed under mgrA (Proj A, the restart requester) but naming a failed session that lived in Proj B —
  // mirrors sessions/service.ts's real emission (managerSessionId: reqId, detail.failed carries whatever
  // OTHER project's session actually failed to resume).
  fire(e, "fleet_resume_failed", e.mgrA, {
    count: 1,
    failed: [{ sessionId: e.mgrB, role: "manager", projectId: e.projB, taskId: null, wasBusy: true }],
  });
  e.watcher.tick(new Date());
  check("e2e: a fleet_resume_failed event pushes exactly one turn", e.enqueued.length === 1);
  check("e2e: framed [loom:alert]", e.enqueued.length === 1 && e.enqueued[0].text.startsWith(ALERT_TAG));
  check("e2e: the pushed turn names the accurate count", e.enqueued.length === 1 && e.enqueued[0].text.includes("1 session(s) elsewhere in the fleet failed to resume"));
  // DoD-4, concretely: the identity (the OTHER project's failed session) actually reaches the human —
  // proving this path OWNS the failure, not just that a generic alert fired.
  check("e2e: the pushed turn identifies the failed session's role and (8-char) id — this IS the ownership fix",
    e.enqueued.length === 1 && e.enqueued[0].text.includes("manager@") && e.enqueued[0].text.includes(e.mgrB.slice(0, 8)));
  const pushed = events(e, "companion_alert_pushed");
  check("e2e: emits one companion_alert_pushed audit row", pushed.length === 1 && pushed[0].detail.sourceKind === "fleet_resume_failed");
  cleanupEnv(e);
}

// --- 23. FIX (card e07b1b1a, Code Review round 2 m2): recycle_fleet_resolved (a late-but-genuine recycle
//     success AFTER an "unresolved" push already fired for the same recycle) must reach the same human
//     surface as its two siblings — classify() previously fell through to `default: null`, silently
//     dropping the resolution. classify()/alertLine() sanity for all three recycle_fleet_* kinds. ---
{
  check("classify: recycle_fleet_recovered → worker-crashed (same family as fleet_resume_failed)",
    classify("recycle_fleet_recovered", { deadSuccessorId: "s-1", oldStillLive: true }) === "worker-crashed");
  check("classify: recycle_fleet_unresolved → worker-crashed",
    classify("recycle_fleet_unresolved", { deadSuccessorId: "s-1", oldStillLive: true, reason: "timeout" }) === "worker-crashed");
  // THE FIX: before this card, recycle_fleet_resolved fell through classify()'s default case (null) — a
  // human who got the "unresolved" push for this recycle never heard it was later resolved.
  check("classify: recycle_fleet_resolved → worker-crashed (FIX — was null, silently dropped, before this card)",
    classify("recycle_fleet_resolved", { successorId: "s-2" }) === "worker-crashed");

  const resolvedLine = alertLine(
    { id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind: "recycle_fleet_resolved", detail: { successorId: "succ-87654321" } },
    "worker-crashed", "Proj Z");
  check("recycle_fleet_resolved alert line: named explicitly as a recycle resolution, not generic 'worker-crashed' text",
    resolvedLine.includes("recycle resolved late") && resolvedLine.includes("successor took over"));
  check("recycle_fleet_resolved alert line: names the project + the predecessor's (8-char) id",
    resolvedLine.includes("Proj Z") && resolvedLine.includes("mgr-1234"));
}

// --- 23b. Card 91ac2b79: recycle_fleet_unresolved's THIRD reason, "halted-waiting-crash-recovery" — a
//     halted successor that reached SessionStart, completed a turn, and then died while durably resumable;
//     the predecessor is ALWAYS still live (the halt branch never stops it) and crash recovery is expected
//     to resume it automatically. Must get its OWN accurate text — never the "timeout" (fate unknown)
//     wording, and never the "successor died before SessionStart ... unowned" wording (that branch is
//     for a case where the predecessor is ALSO not live, which can never be true here). ---
{
  const haltedWaitingLine = alertLine(
    { id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind: "recycle_fleet_unresolved", detail: { deadSuccessorId: "succ-87654321", oldStillLive: true, reason: "halted-waiting-crash-recovery" } },
    "worker-crashed", "Proj Z");
  check("recycle_fleet_unresolved (halted-waiting-crash-recovery) alert line: names the actual expected outcome — durably resumable, awaiting automatic crash recovery",
    haltedWaitingLine.includes("completed a turn") && haltedWaitingLine.includes("durably resumable") && haltedWaitingLine.includes("awaiting automatic crash recovery"));
  check("recycle_fleet_unresolved (halted-waiting-crash-recovery) alert line: never the stale 'died before SessionStart ... unowned' wording — the successor DID reach SessionStart and the predecessor IS still live",
    !haltedWaitingLine.includes("successor died before SessionStart") && !haltedWaitingLine.includes("unowned"));
  check("recycle_fleet_unresolved (halted-waiting-crash-recovery) alert line: never the 'fate never confirmed' wording either — this fate IS characterized",
    !haltedWaitingLine.includes("successor's fate never confirmed"));
  check("recycle_fleet_unresolved (halted-waiting-crash-recovery) alert line: names the project + the predecessor's (8-char) id",
    haltedWaitingLine.includes("Proj Z") && haltedWaitingLine.includes("mgr-1234"));
}

// --- 24. Card 08c81809 (Code Review finding 6): recycle_fleet_stranded_across_restart — fired only when
//     a daemon restart lost the settle loop entirely AND the boot-time reconcile found NO possible
//     automatic owner (neither the successor nor the predecessor could be resumed). Same worker-crashed
//     family as its three recycle_fleet_* siblings above, but with its OWN distinct wording — never
//     folded into recycle_fleet_unresolved's text, since that case still has a live predecessor watching
//     and the settle loop still running; this one has neither. ---
{
  check("classify: recycle_fleet_stranded_across_restart → worker-crashed (same family as its recycle_fleet_* siblings)",
    classify("recycle_fleet_stranded_across_restart", { deadSuccessorId: "s-1" }) === "worker-crashed");

  const strandedLine = alertLine(
    { id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind: "recycle_fleet_stranded_across_restart", detail: { deadSuccessorId: "succ-87654321" } },
    "worker-crashed", "Proj Z");
  check("recycle_fleet_stranded_across_restart alert line: named explicitly as a lost-to-restart strand, distinct from recycle_fleet_unresolved's wording",
    strandedLine.includes("daemon restart") && strandedLine.includes("no automatic owner") && !strandedLine.includes("successor's fate never confirmed"));
  check("recycle_fleet_stranded_across_restart alert line: names the project + the predecessor's (8-char) id",
    strandedLine.includes("Proj Z") && strandedLine.includes("mgr-1234"));
}

// --- 25. Card 0c90ebe4: manager_crash_resume_failed — recoverCrashOrphanedWorkers's crash-path sibling of
//     fleet_resume_failed (section 21/22 above). Same worker-crashed family, but filed PER MANAGER (not
//     aggregated) and carrying only that manager's OWN project's stranded workers — never cross-project
//     identity like fleet_resume_failed's `detail.failed`. ---
{
  check("classify: manager_crash_resume_failed → worker-crashed (same family as fleet_resume_failed)",
    classify("manager_crash_resume_failed", { workerCount: 1, workers: [] }) === "worker-crashed");

  const detail = {
    workerCount: 2,
    // Card ee05750e: the MANAGER's own resume-failure reason (not per-worker — its workers were never
    // individually attempted once the manager itself failed to resume).
    reason: "session has no engine id to resume",
    workers: [
      // N1 fix: `projectId` is NOT part of this kind's real `detail.workers[]` shape (unlike
      // fleet_resume_failed's `detail.failed[]` above) — planting one here makes the "never a project"
      // check below DISCRIMINATING: if alertLine's manager_crash_resume_failed case were ever changed to
      // render `d.projectId`, this fixture value would show up in `line` and the check would catch it.
      // Before this fix the check asserted `!line.includes("proj-")` against fixture ids that never
      // contained that substring at all, so it could never fail either way.
      { workerSessionId: "wkr-aaaaaaaa", taskId: "task-bbbbbbbb", reportedState: null, awaitingReview: false, projectId: "proj-should-never-render" },
      { workerSessionId: "wkr-cccccccc", taskId: null, reportedState: "done", awaitingReview: true },
    ],
  };
  const line = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind: "manager_crash_resume_failed", detail }, "worker-crashed", "Proj Z");
  check("manager_crash_resume_failed alert line: names the project + accurate worker count + the manager's own id",
    line.includes("Proj Z") && line.includes("2 in-flight worker(s) stranded") && line.includes("mgr-1234"));
  check("manager_crash_resume_failed alert line: carries the stranded workers' (8-char) ids + task",
    line.includes("w:wkr-aaaa/task:task-bb") && line.includes("w:wkr-cccc"));
  check("manager_crash_resume_failed alert line: never renders a per-worker projectId, even when the input detail carries one (this kind is NOT cross-project, unlike fleet_resume_failed's detail.failed[] above)",
    !line.includes("proj-should-never-render"));
  // Card ee05750e (DoD-1/4 RED assertion): the exact motivating gap named by the card — "could not be
  // resumed" with no reason — now carries the real reason.
  check("manager_crash_resume_failed alert line: carries the manager's own failure REASON (card ee05750e — this IS the motivating gap)",
    line.includes("session has no engine id to resume"));
  // A malformed/missing detail degrades to the count alone, never throws — mirrors fleet_resume_failed's
  // own degrade-gracefully check above.
  const lineNoWorkers = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind: "manager_crash_resume_failed", detail: { workerCount: 3 } }, "worker-crashed", "Proj Z");
  check("manager_crash_resume_failed alert line: a missing `workers` array degrades to count-only, never throws",
    lineNoWorkers.includes("3 in-flight worker(s)") && !lineNoWorkers.includes("undefined"));
  // Card ee05750e (Code Review S4 — same non-discriminating defect + fix as fleet_resume_failed's own
  // check above: a 500-char reason can never appear verbatim in a <=200-char line regardless of the
  // local 60-char bound, so that alone proves nothing about what the local bound buys). Reproduced with
  // the SAME shape the reviewer measured: 4 stranded workers (so a "+1 more" tail exists) + the longest
  // allowlisted reason — under the OLD placement (reason inserted BEFORE the worker-count clause and the
  // id preview) this could push the previewed ids + "+1 more" tail past ALERT_LINE_MAX_CHARS; S2's fix
  // (reason appended AFTER the full id preview) must keep every previewed id and the count intact.
  const longestSafeReason2 = "session was administratively retired (its recycle successor was superseded by the predecessor) — only a manual (human) resume may force it";
  const detailLongReasonFourWorkers = {
    workerCount: 4,
    reason: longestSafeReason2,
    workers: [
      { workerSessionId: "wkr-first111", taskId: null, reportedState: null, awaitingReview: false },
      { workerSessionId: "wkr-second22", taskId: null, reportedState: null, awaitingReview: false },
      { workerSessionId: "wkr-third333", taskId: null, reportedState: null, awaitingReview: false },
      { workerSessionId: "wkr-fourth44", taskId: null, reportedState: null, awaitingReview: false },
    ],
  };
  const lineLongReasonFourWorkers = alertLine(
    { id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind: "manager_crash_resume_failed", detail: detailLongReasonFourWorkers },
    "worker-crashed", "Proj Z",
  );
  check("manager_crash_resume_failed alert line: S4 — all three previewed worker ids render even with the longest allowlisted reason",
    lineLongReasonFourWorkers.includes("w:wkr-firs") && lineLongReasonFourWorkers.includes("w:wkr-seco") && lineLongReasonFourWorkers.includes("w:wkr-thir"));
  check("manager_crash_resume_failed alert line: S4 — the '+1 more' count tail also survives",
    lineLongReasonFourWorkers.includes("+1 more"));
  check("manager_crash_resume_failed alert line: S4 — the reason itself is still visibly shortened by ALERT_RESUME_REASON_MAX_CHARS",
    !lineLongReasonFourWorkers.includes(longestSafeReason2) && lineLongReasonFourWorkers.includes("…"));
}

// --- 26. END-TO-END (card 0c90ebe4): a real manager_crash_resume_failed event, filed under the
//     companion's OWN granted manager (mgrA/projA) — unlike fleet_resume_failed's cross-project e2e
//     (section 22), this event is filed under the SAME project it describes, so there is no "other
//     project's session" to relay; the manager's own id + its stranded workers reach the human directly. ---
{
  const e = makeEnv({ configA: { alertClasses: ["worker-crashed"] } });
  e.watcher.start(); e.watcher.stop();
  fire(e, "manager_crash_resume_failed", e.mgrA, {
    workerCount: 1,
    workers: [{ workerSessionId: "wkr-e2e-11111111", taskId: "task-e2e-22222222", reportedState: null, awaitingReview: false }],
  });
  e.watcher.tick(new Date());
  check("e2e: a manager_crash_resume_failed event pushes exactly one turn", e.enqueued.length === 1);
  check("e2e: framed [loom:alert]", e.enqueued.length === 1 && e.enqueued[0].text.startsWith(ALERT_TAG));
  check("e2e: the pushed turn names the manager could not be resumed after a crash",
    e.enqueued.length === 1 && e.enqueued[0].text.includes("manager could not be resumed after a crash"));
  check("e2e: the pushed turn identifies the stranded worker's (8-char) id",
    e.enqueued.length === 1 && e.enqueued[0].text.includes("wkr-e2e-"));
  const pushed = events(e, "companion_alert_pushed");
  check("e2e: emits one companion_alert_pushed audit row", pushed.length === 1 && pushed[0].detail.sourceKind === "manager_crash_resume_failed");
  cleanupEnv(e);
}

// --- 27. Card e2a3c613 round 2: claude_boot_dialog_stuck (parentNudged:false) end-to-end — pushes through
//     the "escalation" class and the alert line names the role + signature, unlike the generic fallback. ---
{
  const e = makeEnv({ configA: { alertClasses: ["escalation"] } });
  e.watcher.start(); e.watcher.stop();
  fire(e, "claude_boot_dialog_stuck", e.mgrA, { timeoutMs: 150_000, signatureName: "external-imports", role: "manager", parentNudged: false }, { workerSessionId: "wkr-e2e-boot-stuck" });
  e.watcher.tick(new Date());
  check("e2e: a claude_boot_dialog_stuck(parentNudged:false) event pushes exactly one turn", e.enqueued.length === 1);
  check("e2e: framed [loom:alert]", e.enqueued.length === 1 && e.enqueued[0].text.startsWith(ALERT_TAG));
  check("e2e: the pushed turn names the role + recognized signature, not a generic fallback line",
    e.enqueued.length === 1 && e.enqueued[0].text.includes("manager never reached SessionStart") && e.enqueued[0].text.includes("external-imports"));
  const pushed = events(e, "companion_alert_pushed");
  check("e2e: emits one companion_alert_pushed audit row", pushed.length === 1 && pushed[0].detail.sourceKind === "claude_boot_dialog_stuck");
  cleanupEnv(e);
}

// --- 28. Card e2a3c613 round 2: claude_boot_dialog_stuck(parentNudged:true) never reaches the owner —
//     the parent's own nudge (sessions/service.ts) handles this case; attention-push must stay silent. ---
{
  const e = makeEnv({ configA: { alertClasses: ["escalation"] } });
  e.watcher.start(); e.watcher.stop();
  fire(e, "claude_boot_dialog_stuck", e.mgrA, { timeoutMs: 150_000, signatureName: "external-imports", role: "worker", parentNudged: true }, { workerSessionId: "wkr-e2e-covered" });
  e.watcher.tick(new Date());
  check("e2e negative: a covered (parentNudged:true) case pushes nothing", e.enqueued.length === 0);
  check("e2e negative: no companion_alert_pushed row for the covered case", events(e, "companion_alert_pushed").length === 0);
  cleanupEnv(e);
}

// --- 29. Card e2a3c613 round 3 (item 2): claude_boot_dialog_stuck shares the "escalation" CLASS with
//     platform_escalate (test 20 above), but its detail carries no title/severity — escalationSignature
//     always returns the constant "|" for it. The pre-fix dedup was keyed on `cls === "escalation"`, so a
//     worker's FIRST boot-stuck episode would stamp taskId → "|" and silently suppress every LATER episode
//     for that SAME taskId forever (unlike platform_escalate, where an unchanged repeat for the same
//     taskId SHOULD be suppressed — test 20's own point). Two boot-stuck episodes, same taskId: BOTH must
//     push, proving the dedup is scoped to `e.kind === "platform_escalate"` and never reaches this kind. ---
{
  const e = makeEnv({ configA: { alertClasses: ["escalation"] } });
  e.watcher.start(); e.watcher.stop();
  fire(e, "claude_boot_dialog_stuck", e.mgrA, { timeoutMs: 150_000, signatureName: "external-imports", role: "manager", parentNudged: false }, { workerSessionId: "wkr-e2e-boot-dedup", taskId: "task-boot-dedup" });
  e.watcher.tick(new Date());
  check("boot-stuck-not-deduped: the first episode pushes", e.enqueued.length === 1);
  e.clearPending();

  // A second, independent episode for the SAME taskId (e.g. the session was resumed and got stuck again)
  // — must ALSO push. A pre-fix dedup keyed on `cls` would have silently suppressed this.
  fire(e, "claude_boot_dialog_stuck", e.mgrA, { timeoutMs: 150_000, signatureName: "external-imports", role: "manager", parentNudged: false }, { workerSessionId: "wkr-e2e-boot-dedup", taskId: "task-boot-dedup" });
  e.watcher.tick(new Date());
  check("boot-stuck-not-deduped: a SECOND episode for the SAME taskId still pushes — never suppressed", e.enqueued.length === 2);
  check("boot-stuck-not-deduped: two companion_alert_pushed rows recorded, one per episode", events(e, "companion_alert_pushed").filter((ev) => ev.detail.sourceKind === "claude_boot_dialog_stuck").length === 2);
  cleanupEnv(e);
}

// --- 29b. Card ab3c965d: manager_kickoff_dropped (parentNudged:false) end-to-end — pushes through the
//     "escalation" class, same as claude_boot_dialog_stuck (test 27). Code Review 5f95e7a1 gave it its
//     own alertLine case (sibling to claude_boot_dialog_stuck's), so the specific line renders now, never
//     the generic `${projectName}: escalation — ${who}` fallback. ---
{
  const e = makeEnv({ configA: { alertClasses: ["escalation"] } });
  e.watcher.start(); e.watcher.stop();
  fire(e, "manager_kickoff_dropped", e.mgrA, { msgId: "m1", rootMsgId: "r1", role: "manager", parentNudged: false, leadNotified: false });
  e.watcher.tick(new Date());
  check("e2e: a manager_kickoff_dropped(parentNudged:false) event pushes exactly one turn", e.enqueued.length === 1);
  check("e2e: framed [loom:alert]", e.enqueued.length === 1 && e.enqueued[0].text.startsWith(ALERT_TAG));
  check("e2e: the pushed turn names the never-confirmed kickoff and the dropped manager (specific alertLine case)",
    e.enqueued.length === 1 && e.enqueued[0].text.includes("never confirmed delivered") && e.enqueued[0].text.includes(e.mgrA.slice(0, 8)));
  const pushed = events(e, "companion_alert_pushed");
  check("e2e: emits one companion_alert_pushed audit row", pushed.length === 1 && pushed[0].detail.sourceKind === "manager_kickoff_dropped");
  cleanupEnv(e);
}

// --- 29c. Card ab3c965d: manager_kickoff_dropped — the ordinary, pre-existing session_message_gave_up
//     kind (fired for a WORKER's own kickoff drop, never a manager's) must NOT also push through
//     attention-push — it has its own manager-targeted push path (sessions/service.ts's
//     enqueueSystemNudge) and no case in classify()'s switch, unchanged by this card. ---
{
  const e = makeEnv({ configA: { alertClasses: ["escalation"] } });
  e.watcher.start(); e.watcher.stop();
  fire(e, "session_message_gave_up", e.mgrA, { msgId: "m2", rootMsgId: "r2", outcome: "parked", origin: "kickoff" }, { workerSessionId: "wkr-e2e-gave-up" });
  e.watcher.tick(new Date());
  check("e2e negative: session_message_gave_up pushes nothing through attention-push", e.enqueued.length === 0);
  check("e2e negative: no companion_alert_pushed row for it", events(e, "companion_alert_pushed").length === 0);
  cleanupEnv(e);
}

// --- 30. Card c5415a04: fleet_resume_entry_failed — resumeFleetOnBoot's per-entry sibling of
//     fleet_resume_failed. Gated on `detail.resumeFailed`, NEVER on matching `detail.reason`'s free
//     text — a GENUINE resume failure (resumeFailed:true) alerts as worker-crashed; a resumed-but-
//     nudge-not-delivered entry (resumeFailed:false) is a live, healthy session and must NOT alert. ---
{
  check("classify: fleet_resume_entry_failed(resumeFailed:true) → worker-crashed (genuine failure)",
    classify("fleet_resume_entry_failed", { role: "worker", reason: "unexpected error during resume", resumeFailed: true }) === "worker-crashed");
  check("classify: fleet_resume_entry_failed(resumeFailed:false) → null (resumed, nudge just didn't deliver — not a crash)",
    classify("fleet_resume_entry_failed", { role: "worker", reason: "resumed, but its continuation nudge could not be delivered", resumeFailed: false }) === null);
  check("classify: fleet_resume_entry_failed with resumeFailed omitted entirely → null (fail-closed, never infer from reason text)",
    classify("fleet_resume_entry_failed", { role: "worker", reason: "unexpected error during resume" }) === null);

  const line = alertLine(
    { id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", workerSessionId: "wkr-87654321", taskId: "task-aaaaaaaa", kind: "fleet_resume_entry_failed", detail: { role: "worker", reason: "unexpected error during resume", resumeFailed: true } },
    "worker-crashed", "Proj Z",
  );
  check("fleet_resume_entry_failed alert line: names the project, the role, the worker id + task, and the reason",
    line.includes("Proj Z") && line.includes("worker entry failed to resume") && line.includes("w:wkr-8765") && line.includes("task:task-aaa") && line.includes("unexpected error during resume"));
  // A missing/malformed detail degrades to a bare role fallback + no reason suffix, never throws.
  const lineNoDetail = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind: "fleet_resume_entry_failed", detail: {} }, "worker-crashed", "Proj Z");
  check("fleet_resume_entry_failed alert line: a missing role/reason degrades to 'plain', never throws",
    lineNoDetail.includes("plain entry failed to resume") && !lineNoDetail.includes("undefined"));
}

// --- 31. END-TO-END (card c5415a04): a real fleet_resume_entry_failed event with resumeFailed:true pushes
//     a turn; the resumeFailed:false sibling (a healthy, resumed entry) must NOT push anything at all. ---
{
  const e = makeEnv({ configA: { alertClasses: ["worker-crashed"] } });
  e.watcher.start(); e.watcher.stop();
  fire(e, "fleet_resume_entry_failed", e.mgrA, { role: "worker", reason: "unexpected error during resume", resumeFailed: true }, { workerSessionId: "wkr-e2e-crashed1" });
  e.watcher.tick(new Date());
  check("e2e: a genuine fleet_resume_entry_failed(resumeFailed:true) event pushes exactly one turn", e.enqueued.length === 1);
  check("e2e: framed [loom:alert]", e.enqueued.length === 1 && e.enqueued[0].text.startsWith(ALERT_TAG));
  check("e2e: the pushed turn identifies the worker entry + its failure", e.enqueued.length === 1 &&
    e.enqueued[0].text.includes("worker entry failed to resume") && e.enqueued[0].text.includes("wkr-e2e-"));

  fire(e, "fleet_resume_entry_failed", e.mgrA, { role: "worker", reason: "resumed, but its continuation nudge could not be delivered", resumeFailed: false }, { workerSessionId: "wkr-e2e-healthy1" });
  e.watcher.tick(new Date());
  check("e2e: a resumeFailed:false fleet_resume_entry_failed event pushes NOTHING (it is a healthy, resumed session)", e.enqueued.length === 1);
  cleanupEnv(e);
}

// --- 32. Card 4775165f: recycle_split_lineage_consolidated — a halted recycle's both-dead lineage (`a4c5f234`)
//     consolidated onto the predecessor at boot. Same worker-crashed family as its recycle_fleet_* siblings,
//     but named distinctly from recycle_fleet_stranded_across_restart (section 24): that case lost its
//     settle loop to a daemon restart; this one never had a resumable owner on either side to begin with. ---
{
  check("classify: recycle_split_lineage_consolidated → worker-crashed (same family as its recycle_fleet_* siblings)",
    classify("recycle_split_lineage_consolidated", { deadSuccessorId: "s-1", childSessionCount: 2 }) === "worker-crashed");

  const consolidatedLine = alertLine(
    { id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind: "recycle_split_lineage_consolidated", detail: { deadSuccessorId: "succ-87654321", childSessionCount: 3 } },
    "worker-crashed", "Proj Z");
  check("recycle_split_lineage_consolidated alert line: named explicitly as a both-dead consolidation, distinct from recycle_fleet_stranded_across_restart's wording",
    consolidatedLine.includes("lineage consolidated") && consolidatedLine.includes("no automatic owner") && !consolidatedLine.includes("daemon restart"));
  check("recycle_split_lineage_consolidated alert line: names the project + the predecessor's (8-char) id + the dead successor's (8-char) id",
    consolidatedLine.includes("Proj Z") && consolidatedLine.includes("mgr-1234") && consolidatedLine.includes("succ-876"));
  check("recycle_split_lineage_consolidated alert line: carries the child session count, worded 'child session(s)' (card 54434e27 — never 'worker(s)', which overclaims a role/task-state precision the count doesn't carry)",
    consolidatedLine.includes("3 child session(s)"));

  // A missing/malformed detail degrades gracefully — never throws, never renders "undefined".
  const lineNoDetail = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind: "recycle_split_lineage_consolidated", detail: {} }, "worker-crashed", "Proj Z");
  check("recycle_split_lineage_consolidated alert line: a missing deadSuccessorId/childSessionCount degrades to '?' + no count, never throws",
    lineNoDetail.includes("successor ? is unresumable") && !lineNoDetail.includes("child session(s)") && !lineNoDetail.includes("undefined"));
}

// --- 33. END-TO-END (card 4775165f): a real recycle_split_lineage_consolidated event, filed under the
//     companion's OWN granted predecessor (mgrA/projA), pushes exactly one turn. ---
{
  const e = makeEnv({ configA: { alertClasses: ["worker-crashed"] } });
  e.watcher.start(); e.watcher.stop();
  fire(e, "recycle_split_lineage_consolidated", e.mgrA, { deadSuccessorId: "succ-e2e-11111111", childSessionCount: 1 });
  e.watcher.tick(new Date());
  check("e2e: a recycle_split_lineage_consolidated event pushes exactly one turn", e.enqueued.length === 1);
  check("e2e: framed [loom:alert]", e.enqueued.length === 1 && e.enqueued[0].text.startsWith(ALERT_TAG));
  check("e2e: the pushed turn names the lineage consolidation + the dead successor's id",
    e.enqueued.length === 1 && e.enqueued[0].text.includes("lineage consolidated") && e.enqueued[0].text.includes("succ-e2e"));
  const pushed = events(e, "companion_alert_pushed");
  check("e2e: emits one companion_alert_pushed audit row, carrying the dedupe key", pushed.length === 1 &&
    pushed[0].detail.sourceKind === "recycle_split_lineage_consolidated" &&
    pushed[0].detail.consolidatedLineageKey === `${e.mgrA}|succ-e2e-11111111`);
  cleanupEnv(e);
}

// --- 34. Card 4775165f DoD: "exactly one page per lineage" — a GENUINE duplicate filing of the SAME
//     lineage (same predecessor + same deadSuccessorId) must push only ONCE, never twice. Defense in depth
//     per the Lead's ruling: the source event is believed to fire at most once ever, but that is NOT a
//     safe assumption to build the companion push on — a future re-run of the boot phase that files it
//     (in-flight card 54434e27) must not double-page the owner. ---
{
  const e = makeEnv({ configA: { alertClasses: ["worker-crashed"] } });
  e.watcher.start(); e.watcher.stop();
  fire(e, "recycle_split_lineage_consolidated", e.mgrA, { deadSuccessorId: "succ-dup-11111111", childSessionCount: 1 });
  fire(e, "recycle_split_lineage_consolidated", e.mgrA, { deadSuccessorId: "succ-dup-11111111", childSessionCount: 1 });
  e.watcher.tick(new Date());
  check("dedupe: two identical recycle_split_lineage_consolidated events for the SAME lineage push exactly ONE turn", e.enqueued.length === 1);
  check("dedupe: exactly one companion_alert_pushed row recorded, not two", events(e, "companion_alert_pushed").filter((ev) => ev.detail.sourceKind === "recycle_split_lineage_consolidated").length === 1);

  // Negative control / discrimination check: a DIFFERENT lineage (different deadSuccessorId) under the
  // SAME predecessor must still push — proves the key is (predecessorId, deadSuccessorId), not predecessorId
  // alone, and that the dedupe doesn't over-suppress a genuinely distinct lineage.
  e.clearPending();
  fire(e, "recycle_split_lineage_consolidated", e.mgrA, { deadSuccessorId: "succ-dup-22222222", childSessionCount: 1 });
  e.watcher.tick(new Date());
  check("dedupe: a DIFFERENT lineage (same predecessor, different deadSuccessorId) still pushes — key is scoped to the pair, not the predecessor alone", e.enqueued.length === 2);

  // Restart-safety: a FRESH watcher instance (re-seeded from the durable log) must also decline to
  // re-push the original, already-surfaced lineage — mirrors section 3's restart-safety pattern, but for
  // the dedupe set rather than the watermark.
  e.clearPending();
  const fresh = e.freshWatcher();
  fresh.start(); fresh.stop();
  fire(e, "recycle_split_lineage_consolidated", e.mgrA, { deadSuccessorId: "succ-dup-11111111", childSessionCount: 1 });
  fresh.tick(new Date());
  check("dedupe restart-safety: a fresh watcher instance does not re-push an already-surfaced lineage after reseeding", e.enqueued.length === 2);
  cleanupEnv(e);
}

// --- 35. Card 4775165f DoD: "no page when nothing was consolidated" — a tick with NO
//     recycle_split_lineage_consolidated event anywhere in the scanned window pushes nothing attributed to
//     it, even while the SAME "worker-crashed" class is actively firing from an unrelated sibling kind
//     (manager_crash_resume_failed) — proves this is a genuine negative result, not an artifact of the
//     class being unsubscribed or the watcher being otherwise idle. ---
{
  const e = makeEnv({ configA: { alertClasses: ["worker-crashed"] } });
  e.watcher.start(); e.watcher.stop();
  fire(e, "manager_crash_resume_failed", e.mgrA, { workerCount: 1, workers: [] });
  e.watcher.tick(new Date());
  check("no-consolidation: the watcher IS live and DOES push for an unrelated worker-crashed sibling kind", e.enqueued.length === 1);
  check("no-consolidation: but nothing was ever consolidated, so no recycle_split_lineage_consolidated-attributed row exists",
    events(e, "companion_alert_pushed").filter((ev) => ev.detail.sourceKind === "recycle_split_lineage_consolidated").length === 0);
  cleanupEnv(e);
}

// --- 36. CARD 3d5fcd00 — idle_report(done) EPISODE DEDUPE: `idle_report` is agent-filed, so a drained
//     manager re-files `state:"done"` on every nudge cycle. Collapse that to ONE push per episode — but,
//     per Code Review 10713b51's MAJOR on an earlier version of this fix, NEVER via the web's
//     `idleDoneEpisodeStarts` (a CURRENT-run, level-triggered read of the whole history as of now): a
//     digest's not-yet-due re-scan, a no-stacking/rate-limit defer, or two events landing in one
//     tail-scan window can all let a run-breaking event land durably BEFORE a still-unclassified `done`
//     is ever looked at, so a current-run read reports no active run and SILENTLY DROPS a real drain
//     that was never actually pushed. The fix is POSITIONAL instead (`getLatestIdleEpisodeEventBefore`,
//     db.ts): push `e` unless the latest idle_report/idle_escalated for the SAME manager strictly BEFORE
//     `e` (by `seq`, never rowid) is itself an idle_report(done) — a question about `e`'s own fixed
//     position, never invalidated by anything landing after it. Record: docs/decisions/3d5fcd00-*.md. ---
{
  const e = makeEnv({ configA: { alertClasses: ["manager-idle"] } });
  e.watcher.start(); e.watcher.stop();

  // 36a. N re-filed `done` reports for the SAME drained episode ⇒ exactly ONE push.
  fire(e, "idle_report", e.mgrA, { state: "done" }); // the episode's starter
  e.watcher.tick(new Date());
  check("idle-episode: the FIRST done in a drained episode pushes", e.enqueued.length === 1);
  e.clearPending();
  fire(e, "idle_report", e.mgrA, { state: "done" }); // re-filed on the next nudge cycle — SAME episode
  e.watcher.tick(new Date());
  check("idle-episode: a 2nd done re-filed for the SAME unbroken episode is suppressed, not re-pushed", e.enqueued.length === 1);
  e.clearPending();
  fire(e, "idle_report", e.mgrA, { state: "done" }); // a 3rd re-file — still the same episode
  e.watcher.tick(new Date());
  check("idle-episode: a 3rd re-file of the SAME episode is STILL suppressed", e.enqueued.length === 1);
  check("idle-episode: only ONE companion_alert_pushed row exists for the whole run, not three", events(e, "companion_alert_pushed").length === 1);

  // 36b. done → working → done: `working` breaks the run, so the NEXT done starts a genuinely NEW
  // episode and pushes again (a second push, not a suppressed repeat).
  e.clearPending();
  fire(e, "idle_report", e.mgrA, { state: "working" }); // breaks the run (classify() → null, never pushed itself)
  e.watcher.tick(new Date());
  check("idle-episode: a 'working' report itself never pushes (not a manager-idle alert)", e.enqueued.length === 1);
  fire(e, "idle_report", e.mgrA, { state: "done" }); // a NEW episode, after the break
  e.watcher.tick(new Date());
  check("idle-episode: a done AFTER a working break starts a new episode and pushes a 2nd turn", e.enqueued.length === 2);
  cleanupEnv(e);
}

// --- 36c. idle_escalated ALSO breaks the run (same as a 'working'/'waiting' idle_report) — and, being
//     the owner's own once-per-episode escalation (not an idle_report at all), it is never itself
//     suppressed by this check: it always pushes its own turn regardless of any prior done-run state. ---
{
  const e = makeEnv({ configA: { alertClasses: ["manager-idle"] } });
  e.watcher.start(); e.watcher.stop();
  fire(e, "idle_report", e.mgrA, { state: "done" }); // starter of run #1
  e.watcher.tick(new Date());
  check("idle-escalated-break: the starter pushes", e.enqueued.length === 1);
  e.clearPending();
  fire(e, "idle_escalated", e.mgrA, {}); // breaks run #1 — and is itself a genuine (never-suppressed) push
  e.watcher.tick(new Date());
  check("idle-escalated-break: idle_escalated is never suppressed by the idle_report episode check — it pushes on its own", e.enqueued.length === 2);
  check("idle-escalated-break: the unanswered-cap wording is the default", e.enqueued[1].text.includes("unanswered idle nudges") && !e.enqueued[1].text.includes("delivery held"));
  e.clearPending();
  fire(e, "idle_escalated", e.mgrA, { reason: "nudge_delivery_held" }); // card 907f4aea: a stuck queue, not an unanswered cap
  e.watcher.tick(new Date());
  check("idle-escalated-held: a nudge_delivery_held escalation reads 'delivery held', not 'unanswered idle nudges'", e.enqueued.length === 3 && e.enqueued[2].text.includes("delivery held") && !e.enqueued[2].text.includes("unanswered idle nudges"));
  e.clearPending();
  fire(e, "idle_report", e.mgrA, { state: "done" }); // starter of a genuinely NEW run #2, after the escalation
  e.watcher.tick(new Date());
  check("idle-escalated-break: a done AFTER idle_escalated starts a new episode and pushes again", e.enqueued.length === 4);
  cleanupEnv(e);
}

// --- 36d. RESTART MID-RUN: a daemon restart (fresh watcher instance, re-seeded watermark) partway
//     through an already-surfaced episode must NOT re-push the still-ongoing run's later re-files — the
//     fresh instance's watermark seeds past the STARTER event (the only one ever actually pushed/stamped),
//     so an in-memory-only "first done I've ever seen ⇒ treat it as the starter" rule would wrongly
//     re-push the very next scanned done. The fix re-derives the starter from durable history every time,
//     never from this watcher instance's own state, so it must stay correctly suppressed. ---
{
  const e = makeEnv({ configA: { alertClasses: ["manager-idle"] } });
  e.watcher.start(); e.watcher.stop();
  fire(e, "idle_report", e.mgrA, { state: "done" }); // D1 — the run's starter; the ONLY event ever pushed
  e.watcher.tick(new Date());
  check("restart-mid-run: D1 (the starter) pushes", e.enqueued.length === 1);
  e.clearPending();
  fire(e, "idle_report", e.mgrA, { state: "done" }); // D2 — same run, suppressed by the ORIGINAL watcher
  e.watcher.tick(new Date());
  check("restart-mid-run: D2 (same run) is suppressed by the original watcher", e.enqueued.length === 1);
  e.clearPending();
  fire(e, "idle_report", e.mgrA, { state: "done" }); // D3 — same run, also suppressed by the ORIGINAL watcher
  e.watcher.tick(new Date());
  check("restart-mid-run: D3 (same run) is also suppressed by the original watcher", e.enqueued.length === 1);

  // Simulate the daemon restart: a FRESH watcher instance re-seeds its watermark from the durable log —
  // to MAX(sourceSeq) across companion_alert_pushed rows, i.e. D1's seq (the only event ever pushed), so
  // it will scan D2 and D3 as "new" on its very first tick, having never itself observed D1.
  e.clearPending();
  const fresh = e.freshWatcher();
  fresh.start(); fresh.stop();
  fresh.tick(new Date());
  // `enqueued` is a CUMULATIVE record across this whole block (clearPending only resets the pty's own
  // pending-turn queue, used by the no-stacking guard) — it already sat at 1 from D1's own push above, so
  // "does not re-push" means it STAYS at 1, never that it resets to 0.
  check("restart-mid-run: a FRESH (post-restart) watcher does NOT re-push D2/D3 of the already-surfaced episode",
    e.enqueued.length === 1);
  check("restart-mid-run: no new companion_alert_pushed row was recorded for the restart tick", events(e, "companion_alert_pushed").length === 1);

  // And the run is still genuinely live afterward: a break + a new done still pushes normally post-restart.
  fire(e, "idle_report", e.mgrA, { state: "working" });
  fresh.tick(new Date());
  fire(e, "idle_report", e.mgrA, { state: "done" }); // a genuinely new episode, observed by the fresh watcher
  fresh.tick(new Date());
  check("restart-mid-run: a fresh watcher still correctly starts + pushes a genuinely NEW episode afterward", e.enqueued.length === 2);
  cleanupEnv(e);
}

// --- 36e. A DIGEST/BURST MUST NOT COUNT A SUPPRESSED ROW EITHER: a pile of `done` re-files for the SAME
//     unbroken episode, all landing in ONE scanned window, must still count as exactly ONE qualifying
//     event — never inflate the immediate-mode burst coalesce or a digest's bundled line count. A
//     pre-fix implementation that only suppressed at a later stage (or not at all) would either push once
//     per repeat, or wrongly coalesce many repeats into one digest-style "N alerts" turn whose N counts
//     the suppressed rows too. ---
{
  // Immediate mode: more than IMMEDIATE_BURST_CAP (10) repeats of the SAME unbroken episode in ONE tick
  // must still resolve to exactly ONE qualifying event — never trip the burst-coalesce path (which would
  // mis-render as "11 alerts:" etc. if the suppressed repeats were still being counted).
  const eBurst = makeEnv({ configA: { alertClasses: ["manager-idle"] } });
  eBurst.watcher.start(); eBurst.watcher.stop();
  for (let i = 0; i < 15; i++) fire(eBurst, "idle_report", eBurst.mgrA, { state: "done" }); // 15 repeats, one episode, one tick
  eBurst.watcher.tick(new Date());
  check("idle-episode burst: 15 repeats of ONE unbroken episode in one tick still push exactly once",
    eBurst.enqueued.length === 1);
  check("idle-episode burst: the single push is an ordinary per-event alert, never a coalesced 'N alerts' digest turn",
    eBurst.enqueued[0]?.text.startsWith(ALERT_TAG) && !/\d+ alerts?:/.test(eBurst.enqueued[0]?.text ?? ""));
  check("idle-episode burst: exactly ONE companion_alert_pushed row recorded, not fifteen", events(eBurst, "companion_alert_pushed").length === 1);
  cleanupEnv(eBurst);

  // Digest mode: the same pile, under digestMinutes>0 — the bundled flush must carry exactly ONE line for
  // this episode, not N, and the audit trail must likewise carry exactly one row.
  const eDigest = makeEnv({ configA: { alertClasses: ["manager-idle"], digestMinutes: 10 } });
  eDigest.watcher.start(); eDigest.watcher.stop();
  for (let i = 0; i < 5; i++) fire(eDigest, "idle_report", eDigest.mgrA, { state: "done" }); // 5 repeats, one episode
  eDigest.watcher.tick(new Date()); // first-ever flush is immediate
  check("idle-episode digest: 5 repeats of ONE unbroken episode flush as exactly ONE bundled line",
    eDigest.enqueued.length === 1 && eDigest.enqueued[0].text.includes("1 alert:"));
  check("idle-episode digest: exactly ONE companion_alert_pushed row recorded for the whole run, not five",
    events(eDigest, "companion_alert_pushed").length === 1);
  cleanupEnv(eDigest);
}

// --- 36f. CODE REVIEW 10713b51 MAJOR, REPRODUCED DIRECTLY: a `done` A immediately followed by a
//     run-breaking `working` B, BOTH ALREADY DURABLE before the watcher ever ticks, in ONE scanned
//     window. A current-run read (idleDoneEpisodeStarts over the FULL history) would see A set the
//     run's starter and then B break it in the SAME replay — leaving NO entry for this manager — so A's
//     own id never matches "the current starter" and A is silently dropped, even though nothing before
//     A ever surfaced it. The positional fix looks only BACKWARD from A's own position (nothing there),
//     so A must still push exactly once; B (classify() → null) never pushes on its own. ---
{
  const e = makeEnv({ configA: { alertClasses: ["manager-idle"] } });
  e.watcher.start(); e.watcher.stop();
  fire(e, "idle_report", e.mgrA, { state: "done" }); // A — never ticked yet
  fire(e, "idle_report", e.mgrA, { state: "working" }); // B — lands durably BEFORE A is ever classified
  e.watcher.tick(new Date()); // scans [A, B] together
  check("MAJOR repro: A still pushes even though a run-breaking B already landed before A was classified",
    e.enqueued.length === 1 && e.enqueued[0].text.includes("manager queue drained"));
  check("MAJOR repro: exactly one companion_alert_pushed row (A's), B never pushes on its own",
    events(e, "companion_alert_pushed").length === 1);
  cleanupEnv(e);
}

// --- 36g. CODE REVIEW 10713b51 MAJOR, THE DIGEST SHAPE: `done` A is buffered (not yet due to flush),
//     then a run-breaking `working` B lands BEFORE the flush fires. A must still be IN the digest when
//     it finally flushes — the positional check re-evaluates A on every re-scan from A's own fixed
//     position, so B landing later (and being re-scanned alongside A) must never retroactively drop A. ---
{
  const e = makeEnv({ configA: { alertClasses: ["manager-idle", "merge-gate"], digestMinutes: 10 } });
  e.watcher.start(); e.watcher.stop();
  const t0 = new Date();
  // Seed an unrelated first-ever flush (merge-gate) so idle_report's own later flush is NOT the
  // first-ever one — that one bundles the SAME tick's own non-idle qualifying events alongside
  // whatever idle state had already landed by t0 (fine either way; isolated below).
  fire(e, "merge_rejected", e.mgrA);
  e.watcher.tick(t0); // first-ever flush is immediate
  check("digest MAJOR repro setup: the seed merge_rejected flushed immediately", e.enqueued.length === 1);
  e.clearPending();

  // `enqueued` is CUMULATIVE for this whole block (clearPending only resets the pty's own pending-turn
  // queue) — it already sits at 1 from the seed flush above, so "still buffered" means it STAYS at 1.
  fire(e, "idle_report", e.mgrA, { state: "done" }); // A
  e.watcher.tick(new Date(t0.getTime() + 2 * 60_000)); // within the 10min cadence — buffers, does not flush
  check("digest MAJOR repro: A alone, within cadence, buffers (no flush yet)", e.enqueued.length === 1);

  fire(e, "idle_report", e.mgrA, { state: "working" }); // B — breaks the run BEFORE the flush
  e.watcher.tick(new Date(t0.getTime() + 3 * 60_000)); // still within cadence — re-scans [A, B], still buffers
  check("digest MAJOR repro: still buffered after B lands (still not due)", e.enqueued.length === 1);

  e.watcher.tick(new Date(t0.getTime() + 11 * 60_000)); // past cadence — flushes
  check("digest MAJOR repro: the flush fires", e.enqueued.length === 2);
  check("digest MAJOR repro: A survived into the flushed digest despite B landing first", e.enqueued[1]?.text.includes("manager queue drained") === true);
  cleanupEnv(e);
}

// --- 36h. done → idle_escalated IN ONE WINDOW (never across separate ticks): both must push — A because
//     nothing precedes it, the escalation because it is never suppressed by this check at all (kind-
//     scoped to idle_report only). Proves the same-tick interleaving doesn't regress the non-suppression
//     half either. ---
{
  const e = makeEnv({ configA: { alertClasses: ["manager-idle"] } });
  e.watcher.start(); e.watcher.stop();
  fire(e, "idle_report", e.mgrA, { state: "done" }); // A
  fire(e, "idle_escalated", e.mgrA, {}); // C — same window, no tick in between
  e.watcher.tick(new Date());
  check("same-window done+escalated: BOTH push (2 turns from one tick)", e.enqueued.length === 2);
  check("same-window done+escalated: two companion_alert_pushed rows, one per source", events(e, "companion_alert_pushed").length === 2);
  cleanupEnv(e);
}

// --- 36i. TWO MANAGERS INTERLEAVED IN ONE WINDOW: the positional lookup is manager-scoped
//     (`WHERE manager_session_id = ?`), so one manager's idle-episode timeline must never see — or be
//     broken by — a DIFFERENT manager's events landing in between, however they interleave. ---
{
  const e = makeEnv({
    configA: { alertClasses: ["manager-idle"] },
    configB: { alertClasses: ["manager-idle"] },
  });
  e.watcher.start(); e.watcher.stop();
  fire(e, "idle_report", e.mgrA, { state: "done" }); // A1 — mgrA's starter
  fire(e, "idle_report", e.mgrB, { state: "done" }); // B1 — mgrB's starter, interleaved
  fire(e, "idle_report", e.mgrA, { state: "done" }); // A2 — mgrA repeat, must suppress regardless of B1 in between
  fire(e, "idle_report", e.mgrB, { state: "working" }); // breaks mgrB's run
  fire(e, "idle_report", e.mgrB, { state: "done" }); // B2 — mgrB's genuinely new episode
  e.watcher.tick(new Date()); // all five in ONE scanned window
  check("interleaved managers: exactly 3 pushes (A1, B1, B2) — A2 suppressed, mgrB's working never pushes",
    e.enqueued.length === 3);
  check("interleaved managers: 3 companion_alert_pushed rows, matching the 3 real pushes", events(e, "companion_alert_pushed").length === 3);
  cleanupEnv(e);
}

// --- 37. SELF-ALERT SKIP: an exhausted Companion's OWN watcher must not enqueue an alert about itself;
//     a DIFFERENT healthy Companion's watcher still gets it (control). ---
{
  const e = makeEnv({ configA: { alertClasses: ["context-overflow"] } });
  e.watcher.start(); e.watcher.stop();
  fire(e, "assistant_context_exhausted", e.sessId, { noticeId: "n" }); // the watcher's OWN session is the subject
  e.watcher.tick(new Date());
  check("self-alert: own assistant_context_exhausted enqueues nothing", e.enqueued.length === 0);
  check("self-alert: …and records no companion_alert_pushed", events(e, "companion_alert_pushed").length === 0);

  // control: another Companion in the same project, with its own watcher, still gets an alert about e.sessId.
  const otherId = `cs2-${randomUUID()}`;
  seedSession(e.db, otherId, e.projA, "assistant");
  e.db.upsertCompanionCapabilityGrant({ sessionId: otherId, capability: "attention-push", projectId: e.projA, mode: "read", config: { alertClasses: ["context-overflow"] } });
  const otherEnq = [];
  const otherPty = { isAlive: (id) => id === otherId, enqueueStdin: (id, text) => { otherEnq.push({ id, text }); return { delivered: false, position: 1 }; }, getPending: () => [] };
  const other = new AttentionPushWatcher({ db: e.db, pty: otherPty, sessionId: otherId });
  // Baseline the other watcher BEFORE the event (start() seeds the watermark), then fire a fresh one.
  other.start(); other.stop();
  fire(e, "assistant_context_exhausted", e.sessId, { noticeId: "n2" });
  other.tick(new Date());
  check("self-alert control: a DIFFERENT Companion's watcher still gets the alert", otherEnq.length === 1 && /Companion/.test(otherEnq[0].text));
  cleanupEnv(e);
}

// --- 38. alertLine: explicit cases for the two context-exhausted kinds (not the bare default) ---
{
  const mk = (kind) => ({ id: "x", ts: new Date().toISOString(), managerSessionId: "sess-12345678", kind, detail: {} });
  const asst = alertLine(mk("assistant_context_exhausted"), "context-overflow", "Proj Z");
  const mgr = alertLine(mk("manager_context_exhausted"), "context-overflow", "Proj Z");
  check("alertLine: assistant_context_exhausted names a Companion and the session", /Companion/.test(asst) && asst.includes("m:sess-123"));
  check("alertLine: manager_context_exhausted is not the bare default", /ran out of context/.test(mgr) && !/^Proj Z: context-overflow —/.test(mgr));
}

// --- card c64c1e7d: reminder alert wording ("listed before at"), title-cut marker, decision_get hint gating ---
{
  const ts = "2026-11-05T10:00:00.000Z";
  const qid = "11111111-2222-3333-4444-555555555555";
  const ev = (title, kind = "request_escalated") => ({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind, detail: { questionId: qid, title, ageMinutes: 3000 } });
  const opts = { canFetchDecision: true, lastReadAt: ts };
  let neverSilent = true;
  for (let n = 1; n <= 100; n++) {
    const t = "T".repeat(n);
    const line = alertLine(ev(t), "decision-pending", "Proj A", true, opts);
    // either the FULL title survives, or the TRUNCATED marker is present — never a silent cut
    if (!(line.includes(`"${t}"`) || line.includes("[title TRUNCATED"))) neverSilent = false;
    if (line.length > 200) neverSilent = false;
  }
  check("reminder+note: every title length 1..100 -> full title or TRUNCATED marker, line <= 200", neverSilent);
  // A long project name pushes even the bare line past the cap: the title must shrink WITH the marker.
  let longProjSilent = false;
  for (let n = 30; n <= 100; n += 5) {
    const t = "T".repeat(n);
    const line = alertLine(ev(t), "decision-pending", "P".repeat(60), true, opts);
    if (!(line.includes(`"${t}"`) || line.includes("[title TRUNCATED")) || line.length > 200) longProjSilent = true;
  }
  check("reminder+note: long project name -> still full title or TRUNCATED marker, line <= 200", !longProjSilent);
  const mid = alertLine(ev("T".repeat(60)), "decision-pending", "Proj A", true, opts);
  check("reminder+note: a 60-char title survives whole OR is flagged (never silent)", mid.includes(`"${"T".repeat(60)}"`) || mid.includes("[title TRUNCATED"));
  check("reminder: note reads 'listed before at', is AFTER the title, and never claims a read",
    mid.includes(`[listed before at ${ts}]`) && mid.indexOf(`[listed before at`) > mid.indexOf(`TT"`) &&!mid.includes("last read"));
  const noGrant = alertLine(ev("T".repeat(150)), "decision-pending", "Proj A", true, { lastReadAt: ts });
  check("no decisions-relay grant: no decision_get named, no listed-before note", !noGrant.includes("decision_get") && !noGrant.includes("listed before") && noGrant.includes("[title TRUNCATED]"));
  const granted = alertLine(ev("T".repeat(150)), "decision-pending", "Proj A", true, { canFetchDecision: true });
  check("granted + cut title: marker names decision_get", granted.includes("with decision_get"));
  const notice = alertLine(ev("N".repeat(150), "question_asked"), "notice", "Proj A", true, { canFetchDecision: true });
  check("notice alert: marker present but decision_get NOT named (it refuses notices)", notice.includes("[title TRUNCATED]") && !notice.includes("decision_get"));
}

// --- round 4 (cards f8abb6fb + 16cf2365): request_escalated over-budget priority is hint+ref > TITLE > note > tail,
// and the final end-trim is never what keeps the line <= 200 (UUID question id, name at/over the 30-char cap) ---
{
  const qid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const tailTxt = " — please answer or dismiss it";
  let bad = [];
  let minTitleChars = Infinity;
  let n = 0;
  for (const nameLen of [30, 45]) for (const tl of [60, 90, 400]) for (const ageMinutes of [5, 3000, 600000]) for (const lastReadAt of [null, "2026-11-05T10:00:00.000Z"]) {
    const rawTitle = "W".repeat(tl);
    const line = alertLine({ id: "x", ts: new Date().toISOString(), managerSessionId: "mgr-12345678", kind: "request_escalated", detail: { questionId: qid, title: rawTitle, ageMinutes } },
      "decision-pending", "N".repeat(nameLen), true, { canFetchDecision: true, lastReadAt });
    n++;
    const tag = `name${nameLen}/title${tl}/age${ageMinutes}/read${lastReadAt ? 1 : 0}`;
    const m = line.match(/ — "(W*…?)"/);
    const survived = m ? m[1].replace("…", "").length : 0;
    minTitleChars = Math.min(minTitleChars, survived);
    const wellEnded = line.endsWith('"') || line.endsWith(tailTxt) || line.endsWith("]");
    // the end-trim is a plain slice, so a line that was cut by it ends exactly at the cap; ours must be inside it with the structure intact
    if (line.length > 200) bad.push(`${tag}: over cap (${line.length})`);
    if (!wellEnded) bad.push(`${tag}: ends mid-word`);
    if (survived < 18 && !(tl <= 60 && survived === tl)) bad.push(`${tag}: only ${survived} title chars (<18 + ellipsis)`);
    if (!line.includes(`(question:${qid})`)) bad.push(`${tag}: question ref damaged`);
    if (tl > 60 || survived < tl) { if (!line.includes("[title TRUNCATED — fetch it with decision_get before answering]")) bad.push(`${tag}: hint missing`); }
    if (!/ — "W+…?"/.test(line)) bad.push(`${tag}: title missing`);
    // priority: a line that dropped the note must not have kept the boilerplate tail while the title was cut
    if (line.includes("TRUNCATED") && line.endsWith(tailTxt)) bad.push(`${tag}: tail kept ahead of a cut title`);
  }
  check(`request_escalated over-budget matrix (${n} cases): <=200, well-ended, >=18 title chars + ellipsis, hint + ref intact, tail never ahead of a cut title`, bad.length === 0);
  if (bad.length) console.log(bad.slice(0, 8).join("\n"));
  console.log(`  (min title chars surviving: ${minTitleChars})`);
  // The worst case is genuinely over budget (proves the matrix exercises the drop path, not just fits-whole lines)
  const worst = alertLine({ id: "x", ts: "t", managerSessionId: "mgr-12345678", kind: "request_escalated", detail: { questionId: qid, title: "W".repeat(400), ageMinutes: 600000 } },
    "decision-pending", "N".repeat(30), true, { canFetchDecision: true, lastReadAt: "2026-11-05T10:00:00.000Z" });
  check("worst case drops BOTH the tail and the note (title kept instead)", !worst.includes("please answer") && !worst.includes("listed before") && worst.endsWith('…"'));
}

// --- card c64c1e7d: watcher wiring of the per-event alert options on all delivery paths + degrade ---
{
  const ts = "2026-11-05T09:00:00.000Z";
  const qId = `q-${randomUUID()}`;
  const mk = (opts = {}) => {
    const e = makeEnv({ configA: { alertClasses: ["decision-pending"], ...(opts.digestMinutes ? { digestMinutes: opts.digestMinutes } : {}) } });
    if (opts.relay !== false) e.db.upsertCompanionCapabilityGrant({ sessionId: e.sessId, capability: "decisions-relay", projectId: e.projA, mode: "read" });
    e.db.insertQuestion({ id: qId, sessionId: e.mgrA, projectId: e.projA, type: "decision", title: "Pick", body: "b", options: null, recommendation: null, state: "pending", chosenOption: null, note: null, createdAt: ts, answeredAt: null, consumedAt: null });
    e.db.markQuestionSurfaced(qId, "sig", ts);
    e.watcher.start(); e.watcher.stop();
    return e;
  };
  const fireEsc = (e, n = 1) => { for (let i = 0; i < n; i++) e.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: e.mgrA, kind: "request_escalated", detail: { questionId: qId, title: "Pick", ageMinutes: 3000 } }); };
  const note = `[listed before at ${ts}]`;

  { const e = mk(); fireEsc(e); e.watcher.tick(new Date());
    check("watcher immediate path: reminder carries the listed-before note", e.enqueued.length === 1 && e.enqueued[0].text.includes(note)); cleanupEnv(e); }
  { const e = mk(); fireEsc(e, 11); e.watcher.tick(new Date());
    check("watcher burst-digest path: reminder lines carry the note", e.enqueued.length === 1 && e.enqueued[0].text.includes(note)); cleanupEnv(e); }
  { const e = mk({ digestMinutes: 10 }); fireEsc(e); e.watcher.tick(new Date());
    check("watcher digest-flush path: reminder carries the note", e.enqueued.length === 1 && e.enqueued[0].text.includes(note)); cleanupEnv(e); }
  { const e = mk({ relay: false }); fireEsc(e); e.watcher.tick(new Date());
    check("watcher: no decisions-relay grant -> no note, no decision_get", e.enqueued.length === 1 && !e.enqueued[0].text.includes("listed before") && !e.enqueued[0].text.includes("decision_get")); cleanupEnv(e); }
  { const e = mk(); e.db.getQuestionLastSurfacedAt = () => { throw new Error("boom"); }; fireEsc(e); e.watcher.tick(new Date());
    check("watcher: a throwing getQuestionLastSurfacedAt degrades to no note and STILL delivers", e.enqueued.length === 1 && !e.enqueued[0].text.includes("listed before") && e.enqueued[0].text.includes(`question:${qId}`)); cleanupEnv(e); }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — AttentionPushWatcher stays DEFAULT-OFF with no grant, never replays backlog, pushes exactly the granted-project/subscribed-class events once each, survives a restart without re-pushing, respects rate-limit park + no-stacking (watermark held, one deferred event per streak), union-merges alertClasses/digestMinutes across granted projects, bundles a digest under its MIN cadence, renders a platform_escalate alert with a readable title instead of an opaque line, gives a fleet-resume failure a real human owner (fleet_resume_failed → worker-crashed) even with no live platform Lead, a late-resolved manager/Lead recycle (recycle_fleet_resolved) reaches the same human surface as its unresolved sibling instead of being silently dropped, and claude_boot_dialog_stuck reaches the owner via the non-FLEET_OPS 'escalation' class exactly when nobody else was addressed (parentNudged:false), never otherwise."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
