// Hermetic unit test for the web-side fleet roll-up + archived-fold logic in src/lib/fleet.ts — the pure,
// JSX-free helpers behind the compact FleetCard (components/fleet.tsx). It covers the "both-in-one" fix:
// a project's ARCHIVED (exited) sessions fold into the card's worker buckets as muted/offline history, the
// fold is CAPPED so a big archive can't flood the composition bar, and the live roll-up severity is driven
// by the running set only. No daemon, no claude, no React: it imports the TS source directly via Node's
// type stripping and asserts on plain objects, so it exercises the REAL shipped helpers.
//
// Like companion.mjs/diff.mjs, the web package has no test runner, so this is a self-contained node script,
// wired into @loom/web's `build` script (which CI runs via `pnpm build`). Run it standalone with:
//   node --experimental-strip-types packages/web/test/fleet.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  ARCHIVED_FOLD_CAP, capArchived, fleetRollup, workerBuckets,
  isStuckBusy, hasSupervisedWorkers, isActiveWaitingSnooze, STUCK_BUSY_MS,
  isBailed, isRateLimited, showsAsRateLimited, rateLimitBailedDismissKey,
  activeBootStuckAlerts, activeKickoffDroppedAlerts, activeContextExhaustedAlerts, deriveContextExhaustedAlerts, activeVaultLockAlerts, activeVaultAncestorRefusals, buildLatestMergeMap, activeCodexIsolationGapAlerts,
  activeCrashLoopAbandonments, activeRecycleLineageConsolidatedAlerts,
  resolveAttentionProjectId, attentionItemInProject,
} from "../src/lib/fleet.ts";

let pass = 0;
const check = (name, fn) => { fn(); pass++; console.log(`ok   ${name}`); };

// Minimal session factory — only the fields the roll-up helpers read (role/processState/busy/rateLimitedUntil).
let seq = 0;
const s = (o = {}) => ({
  id: `sess-${++seq}`,
  role: o.role ?? "worker",
  processState: o.processState ?? "live",
  busy: o.busy ?? false,
  rateLimitedUntil: o.rateLimitedUntil ?? null,
  rateLimitBailedAt: o.rateLimitBailedAt ?? null,
});
const running = (o) => s({ processState: "live", ...o });
const archivedSess = (o) => s({ processState: "exited", ...o }); // ArchivedSessionListItem is exited on the wire
const future = () => new Date(Date.now() + 60_000).toISOString();

// ── The cap (display-only: bounds how many archived rows feed the card) ───────────────────────────────

check("capArchived defaults to ARCHIVED_FOLD_CAP and never returns more", () => {
  const many = Array.from({ length: 20 }, () => archivedSess());
  assert.equal(capArchived(many).length, ARCHIVED_FOLD_CAP, "a big archive is capped to the fold cap");
  assert.ok(ARCHIVED_FOLD_CAP >= 5 && ARCHIVED_FOLD_CAP <= 8, "the cap is a sane 5–8 rows");
});

check("capArchived returns everything when under the cap, and honors an explicit cap", () => {
  const three = Array.from({ length: 3 }, () => archivedSess());
  assert.equal(capArchived(three).length, 3, "under the cap → unchanged");
  assert.equal(capArchived(three, 2).length, 2, "an explicit cap wins");
  assert.equal(capArchived([]).length, 0, "empty stays empty");
});

// ── The merged running+archived worker buckets (archived land in `offline`, rendered muted) ───────────

check("workerBuckets folds capped archived workers into the offline bucket alongside live workers", () => {
  const liveWorkers = [running({ busy: true }), running({ busy: false })]; // 1 busy, 1 idle
  const archivedWorkers = Array.from({ length: 4 }, () => archivedSess());
  const buckets = workerBuckets([...liveWorkers, ...capArchived(archivedWorkers)]);
  assert.deepEqual(buckets, { busy: 1, idle: 1, rl: 0, offline: 4, waiting: 0, total: 6 });
});

check("a large archive is capped BEFORE it reaches the buckets, so offline can't run away", () => {
  const liveWorkers = [running({ busy: false })];
  const archivedWorkers = Array.from({ length: 30 }, () => archivedSess());
  const buckets = workerBuckets([...liveWorkers, ...capArchived(archivedWorkers)]);
  assert.equal(buckets.offline, ARCHIVED_FOLD_CAP, "offline is bounded by the fold cap, not the raw count");
  assert.equal(buckets.idle, 1);
  assert.equal(buckets.total, 1 + ARCHIVED_FOLD_CAP);
});

// ── The roll-up severity: LIVE state only — a finished session must never drive the card's status ──────

check("fleetRollup(running) reads live state — a live manager with idle workers is 'idle'", () => {
  const set = [running({ role: "manager" }), running({ busy: false })];
  assert.deepEqual(fleetRollup(set), { tone: "live", label: "idle" });
});

check("fleetRollup escalates to busy on any live busy session, and red on a live rate-limit", () => {
  assert.equal(fleetRollup([running({ role: "manager" }), running({ busy: true })]).label, "working");
  assert.equal(fleetRollup([running({ role: "manager", rateLimitedUntil: future() })]).label, "rate-limited");
});

// Card d2a44f7b: a session holding a PENDING owner Request it filed is "waiting on you" (solid attn), not
// green idle and not "working". Precedence: rate-limited > waiting on you > working > idle. The waiting
// set is the pending-decision map keyed by the asking session id; anything with `has(id)` fits.
check("fleetRollup: a live session waiting on the owner outranks working and idle, but not a rate-limit", () => {
  const mgr = running({ role: "manager" });
  const worker = running({ busy: true });
  const waiting = new Set([mgr.id]);
  assert.deepEqual(fleetRollup([mgr, worker], waiting), { tone: "attn", label: "waiting on you", solid: true });
  // Negative control: the SAME set with nobody waiting reads "working", so the set is what flipped it.
  assert.equal(fleetRollup([mgr, worker], new Set()).label, "working");
  assert.equal(fleetRollup([mgr, worker]).label, "working", "the waiting set defaults to nobody");
  // An exited session's stale pending request never drives the live roll-up.
  const gone = archivedSess({ role: "manager" });
  assert.equal(fleetRollup([gone, running({ role: "manager" })], new Set([gone.id])).label, "idle");
  // A rate-limit still wins: it is the more severe state.
  const rl = running({ role: "manager", rateLimitedUntil: future() });
  assert.equal(fleetRollup([rl], new Set([rl.id])).label, "rate-limited");
});

check("workerBuckets: a waiting worker lands in `waiting`, ahead of busy, behind rate-limited and offline", () => {
  const w1 = running({ busy: true });
  const w2 = running({ busy: false });
  const w3 = running({ rateLimitedUntil: future() });
  const w4 = archivedSess({});
  const b = workerBuckets([w1, w2, w3, w4], new Set([w1.id, w3.id, w4.id]));
  assert.deepEqual({ waiting: b.waiting, busy: b.busy, idle: b.idle, rl: b.rl, offline: b.offline },
    { waiting: 1, busy: 0, idle: 1, rl: 1, offline: 1 });
  assert.equal(workerBuckets([w1, w2]).waiting, 0, "no waiting set → nobody waiting");
});

// Card dfef375f round 3 item 1: a BAILED session (auto-resume abandoned — rateLimitedUntil already
// nulled by the bail) must be just as visible as an ordinary rate-limited one, not invisible to isBailed
// or the roll-up/bucket helpers that key on isRateLimited alone.
check("isBailed is true only once rateLimitBailedAt is set, independent of rateLimitedUntil", () => {
  assert.equal(isBailed(running()), false, "negative control: an ordinary session is not bailed");
  assert.equal(isBailed(running({ rateLimitedUntil: future() })), false, "a plain park is not a bail");
  assert.equal(isBailed(running({ rateLimitBailedAt: new Date().toISOString() })), true);
});

// Card dfef375f round 4 item 4: a session can carry BOTH a future rateLimitedUntil AND a (stale,
// not-yet-cleared) rateLimitBailedAt at once — a re-cap landing after a bail, before the next resume's
// onFreshLive clears the marker (see pty/host.ts's own doc). attention.ts's RATE-LIMITED loop filters on
// `showsAsRateLimited` (THIS exact function, not a re-derived copy) so the AUTO-RESUME ABANDONED row
// (which filters on isBailed alone) is the only one that renders for such a session — never both.
check("showsAsRateLimited is false once a session is ALSO bailed — only the bailed row renders", () => {
  const bothSet = running({ rateLimitedUntil: future(), rateLimitBailedAt: new Date().toISOString() });
  assert.equal(isRateLimited(bothSet), true, "setup: the park itself is still genuinely in the future");
  assert.equal(isBailed(bothSet), true, "setup: the stale bail marker is still set");
  assert.equal(showsAsRateLimited(bothSet), false, "the RATE-LIMITED row's own guard must exclude it");
  // Negative control: an ordinary park (never bailed) is NOT excluded — the guard only fires on the
  // overlap, not on every rate-limited session.
  const parkOnly = running({ rateLimitedUntil: future() });
  assert.equal(showsAsRateLimited(parkOnly), true, "negative control: a plain park still shows its own row");
});

check("fleetRollup is red on a live BAIL too, even though rateLimitedUntil is null (the bail nulled it)", () => {
  const bailedAt = new Date().toISOString();
  const rolled = fleetRollup([running({ role: "manager", rateLimitBailedAt: bailedAt, rateLimitedUntil: null })]);
  assert.equal(rolled.tone, "danger");
  assert.equal(rolled.label, "auto-resume abandoned");
});

check("workerBuckets counts a bailed worker into `rl`, same bucket as an ordinary rate-limited one", () => {
  const bailedAt = new Date().toISOString();
  const buckets = workerBuckets([running({ rateLimitBailedAt: bailedAt }), running({ busy: false })]);
  assert.deepEqual(buckets, { busy: 0, idle: 1, rl: 1, offline: 0, waiting: 0, total: 2 });
});

check("rateLimitBailedDismissKey is stable within one bailed episode and differs across two", () => {
  const sess = running({ rateLimitBailedAt: "2026-11-03T20:00:00.000Z" });
  const k1 = rateLimitBailedDismissKey(sess);
  const k2 = rateLimitBailedDismissKey({ ...sess, rateLimitBailedAt: "2026-11-03T20:00:00.000Z" });
  const k3 = rateLimitBailedDismissKey({ ...sess, rateLimitBailedAt: "2026-11-03T21:00:00.000Z" });
  assert.equal(k1, k2, "same episode (same stamp) -> same key");
  assert.notEqual(k1, k3, "a new bail episode (a different stamp) -> a different key");
});

check("an archived-only project (no live manager) rolls up to 'no live manager', not a stale live status", () => {
  // Even a still-future rateLimitedUntil on an EXITED row must not paint the running roll-up red: the card
  // feeds fleetRollup the RUNNING set only, so archived history never drives severity.
  const archivedOnly = [archivedSess({ role: "manager", rateLimitedUntil: future() }), archivedSess()];
  const runningSet = []; // everything archived
  assert.deepEqual(fleetRollup(runningSet), { tone: "muted", label: "no live manager" });
  // Sanity: if those exited rows WERE (wrongly) merged into the roll-up set, it would flip red — proving
  // the running-only feed is load-bearing.
  assert.equal(fleetRollup(archivedOnly).label, "rate-limited");
});

// ── STUCK-BUSY heuristic + its false-positive exclusions (board card a1f06bcc) ─────────────────────────

const stale = () => new Date(Date.now() - (STUCK_BUSY_MS + 60_000)).toISOString();
const fresh = () => new Date().toISOString();

check("isStuckBusy flags a live+busy session with a stale lastActivity and no exclusion context (positive control)", () => {
  const sess = { ...running({ busy: true }), lastActivity: stale() };
  assert.equal(isStuckBusy(sess), true);
});

check("isStuckBusy does NOT flag a fresh-activity busy session (not stale long enough)", () => {
  const sess = { ...running({ busy: true }), lastActivity: fresh() };
  assert.equal(isStuckBusy(sess), false);
});

check("isStuckBusy does NOT flag an idle (busy:false) session regardless of staleness", () => {
  const sess = { ...running({ busy: false }), lastActivity: stale() };
  assert.equal(isStuckBusy(sess), false);
});

check("isStuckBusy excludes a manager supervising live/pending workers — it's parked, not stuck", () => {
  const sess = { ...running({ busy: true }), lastActivity: stale() };
  assert.equal(isStuckBusy(sess, { hasSupervisedWorkers: true }), false);
});

check("isStuckBusy excludes a session with an active waiting-snooze — it self-reported the park", () => {
  const sess = { ...running({ busy: true }), lastActivity: stale() };
  assert.equal(isStuckBusy(sess, { isWaitingSnoozed: true }), false);
});

check("hasSupervisedWorkers is true for a manager with a LIVE worker, false with only exited/other-manager workers", () => {
  const mgr = { id: "mgr-1" };
  const liveChild = { id: "w-1", role: "worker", parentSessionId: "mgr-1", processState: "live" };
  const startingChild = { id: "w-2", role: "worker", parentSessionId: "mgr-1", processState: "starting" };
  const exitedChild = { id: "w-3", role: "worker", parentSessionId: "mgr-1", processState: "exited" };
  const otherMgrChild = { id: "w-4", role: "worker", parentSessionId: "mgr-2", processState: "live" };
  assert.equal(hasSupervisedWorkers("mgr-1", [mgr, liveChild, otherMgrChild]), true, "a live child worker counts");
  assert.equal(hasSupervisedWorkers("mgr-1", [mgr, startingChild]), true, "a starting (dispatched, not yet live) child counts");
  assert.equal(hasSupervisedWorkers("mgr-1", [mgr, exitedChild, otherMgrChild]), false, "only exited/unrelated workers → false");
  assert.equal(hasSupervisedWorkers("mgr-1", [mgr]), false, "no children at all → false");
});

check("isActiveWaitingSnooze is true only for an unexpired idle_report('waiting') snooze", () => {
  const now = Date.now();
  const waitingActive = { kind: "idle_report", detail: { state: "waiting", snoozeUntil: new Date(now + 60_000).toISOString() } };
  const waitingExpired = { kind: "idle_report", detail: { state: "waiting", snoozeUntil: new Date(now - 60_000).toISOString() } };
  const workingState = { kind: "idle_report", detail: { state: "working" } };
  const idleEscalated = { kind: "idle_escalated", detail: { state: "waiting", snoozeUntil: new Date(now + 60_000).toISOString() } };
  assert.equal(isActiveWaitingSnooze(waitingActive, now), true);
  assert.equal(isActiveWaitingSnooze(waitingExpired, now), false, "a lapsed snooze no longer excludes");
  assert.equal(isActiveWaitingSnooze(workingState, now), false, "a non-waiting state never excludes");
  assert.equal(isActiveWaitingSnooze(idleEscalated, now), false, "only idle_report (not idle_escalated) carries a snooze");
  assert.equal(isActiveWaitingSnooze(undefined, now), false, "no event at all → not snoozed");
});

// ── BOOT STUCK pairing (card b1da256d round 2, item 3b) — extracted out of lib/attention.ts ────────────

let evSeq = 0;
const bootEv = (o = {}) => ({
  id: `ev-${++evSeq}`,
  ts: o.ts ?? new Date(evSeq).toISOString(), // monotonically increasing by default
  kind: o.kind ?? "claude_boot_dialog_stuck",
  workerSessionId: o.workerSessionId ?? "sess-stuck-1",
  managerSessionId: o.managerSessionId ?? "sess-stuck-1",
  taskId: o.taskId ?? null,
  detail: o.detail ?? { parentNudged: false },
});
const alwaysLive = () => true;
const alwaysDead = () => false;

check("activeBootStuckAlerts: a lone stuck event (nobody else addressed) on a LIVE session surfaces an alert", () => {
  const stuck = bootEv({ workerSessionId: "sess-a", managerSessionId: "sess-a" });
  const alerts = activeBootStuckAlerts([stuck], alwaysLive);
  assert.equal(alerts.length, 1, "stuck only ⇒ item");
  assert.equal(alerts[0].sessionId, "sess-a");
  assert.equal(alerts[0].event.id, stuck.id);
});

check("activeBootStuckAlerts: a stuck event followed by its resolved counterpart clears the alert", () => {
  const sid = "sess-b";
  const stuck = bootEv({ workerSessionId: sid, managerSessionId: sid, ts: "2026-01-01T00:00:00.000Z" });
  const resolved = bootEv({ workerSessionId: sid, managerSessionId: sid, kind: "claude_boot_dialog_resolved", detail: {}, ts: "2026-01-01T00:00:01.000Z" });
  const alerts = activeBootStuckAlerts([stuck, resolved], alwaysLive);
  assert.equal(alerts.length, 0, "stuck then resolved ⇒ none");
});

check("activeBootStuckAlerts: a resolved event followed by a NEW stuck episode re-surfaces the alert", () => {
  const sid = "sess-c";
  const resolved = bootEv({ workerSessionId: sid, managerSessionId: sid, kind: "claude_boot_dialog_resolved", detail: {}, ts: "2026-01-01T00:00:00.000Z" });
  const stuck = bootEv({ workerSessionId: sid, managerSessionId: sid, ts: "2026-01-01T00:00:01.000Z" });
  const alerts = activeBootStuckAlerts([resolved, stuck], alwaysLive);
  assert.equal(alerts.length, 1, "resolved then stuck ⇒ item — latest wins, in EITHER order in the input array");
  assert.equal(alerts[0].sessionId, sid);
});

check("activeBootStuckAlerts: a stuck session that's no longer live is dropped — nobody can act on it anymore", () => {
  const stuck = bootEv({ workerSessionId: "sess-d", managerSessionId: "sess-d" });
  const alerts = activeBootStuckAlerts([stuck], alwaysDead);
  assert.equal(alerts.length, 0, "a non-live session ⇒ none");
});

check("activeBootStuckAlerts: a stuck event where someone else WAS addressed (parentNudged:true) never surfaces", () => {
  const stuck = bootEv({ workerSessionId: "sess-e", managerSessionId: "sess-e", detail: { parentNudged: true } });
  const alerts = activeBootStuckAlerts([stuck], alwaysLive);
  assert.equal(alerts.length, 0, "parentNudged:true ⇒ none");
});

check("activeBootStuckAlerts: unsorted input is sorted internally — order of the array passed in doesn't matter", () => {
  const sid = "sess-f";
  const stuck = bootEv({ workerSessionId: sid, managerSessionId: sid, ts: "2026-01-01T00:00:00.000Z" });
  const resolved = bootEv({ workerSessionId: sid, managerSessionId: sid, kind: "claude_boot_dialog_resolved", detail: {}, ts: "2026-01-01T00:00:01.000Z" });
  // Pass resolved BEFORE stuck in array order — the function must sort by `ts`, not trust array order.
  const alerts = activeBootStuckAlerts([resolved, stuck], alwaysLive);
  assert.equal(alerts.length, 0, "still clears — sorted by ts internally, not by array position");
});

// Card 43084723 — M1 recycled → M2: the stuck worker's alert must persist while the worker is live and
// stuck, even though its FILING manager (M1) stopped being live. `activeBootStuckAlerts` itself was never
// the bug (it already keys/checks liveness by workerSessionId, proven above) — the bug lived entirely in
// WHICH events `lib/attention.ts`'s useAttention fed into it. `selectByOldPerManagerFanOut` below is the
// OLD, now-REMOVED selection logic (a `managerId`-keyed query per candidate, where a candidate was any
// PARENTLESS live session) kept here ONLY as a regression witness — it is not imported from source
// anymore (there is nothing left in attention.ts/fleet.ts to import; the real fix replaced it with ONE
// unconditional, kind-filtered fetch, which this test models as "no selection at all").
function selectByOldPerManagerFanOut(events, sessions) {
  const candidateIds = new Set(
    sessions.filter((s) => s.processState === "live" && !s.parentSessionId).map((s) => s.id));
  return events.filter((e) => candidateIds.has(e.managerSessionId));
}
check("card 43084723 — RED: the OLD per-manager fan-out drops W's stuck alert once its filing manager M1 is recycled away", () => {
  const sessions = [
    { id: "M1", role: "manager", processState: "exited", parentSessionId: null }, // recycled away
    { id: "M2", role: "manager", processState: "live", parentSessionId: null },   // W's new manager
    { id: "W", role: "worker", processState: "live", parentSessionId: "M2" },     // still live and stuck
  ];
  const stuck = bootEv({ workerSessionId: "W", managerSessionId: "M1" }); // filed before the recycle; never rewritten
  const oldSelection = selectByOldPerManagerFanOut([stuck], sessions);
  assert.equal(oldSelection.length, 0, "RED (reproduced): M1 is no longer a live candidate, so the old fan-out never fetches this row at all");
  const alertsFromOldSelection = activeBootStuckAlerts(oldSelection, alwaysLive);
  assert.equal(alertsFromOldSelection.length, 0, "RED (reproduced): with nothing selected, the alert never surfaces even though W is live and stuck");
});
check("card 43084723 — GREEN: the fix (one unconditional, kind-filtered fetch) keeps W's alert visible after M1 recycles", () => {
  const stuck = bootEv({ workerSessionId: "W", managerSessionId: "M1" });
  // The real fix: useAttention no longer selects by candidate/manager liveness at all — it fetches ALL
  // claude_boot_dialog_stuck/resolved rows across the fleet in one call and feeds them straight in.
  const alerts = activeBootStuckAlerts([stuck], (sessionId) => sessionId === "W"); // only W is live; M1 is not
  assert.equal(alerts.length, 1, "GREEN: W's alert surfaces — keyed/checked on W's OWN liveness, never M1's");
  assert.equal(alerts[0].sessionId, "W");
});

// ── KICKOFF DROPPED pairing (card 5c2f8108) — same latest-wins pairing shape as activeBootStuckAlerts =====
const kickoffEv = (o = {}) => ({
  id: `ev-${++evSeq}`,
  ts: o.ts ?? new Date(evSeq).toISOString(),
  kind: o.kind ?? "manager_kickoff_dropped",
  workerSessionId: o.workerSessionId ?? "sess-kd-1",
  managerSessionId: o.managerSessionId ?? "sess-kd-1",
  taskId: o.taskId ?? null,
  detail: o.detail ?? { parentNudged: false, role: "manager" },
});

check("activeKickoffDroppedAlerts: a lone drop event (nobody else addressed) on a LIVE session surfaces an alert", () => {
  const dropped = kickoffEv({ workerSessionId: "sess-a", managerSessionId: "sess-a" });
  const alerts = activeKickoffDroppedAlerts([dropped], alwaysLive);
  assert.equal(alerts.length, 1, "drop only ⇒ item");
  assert.equal(alerts[0].sessionId, "sess-a");
  assert.equal(alerts[0].event.id, dropped.id);
});

check("activeKickoffDroppedAlerts: a drop event followed by its resolved counterpart clears the alert (card 5c2f8108's own 'cleared' fix)", () => {
  const sid = "sess-b";
  const dropped = kickoffEv({ workerSessionId: sid, managerSessionId: sid, ts: "2026-01-01T00:00:00.000Z" });
  const resolved = kickoffEv({ workerSessionId: sid, managerSessionId: sid, kind: "manager_kickoff_dropped_resolved", detail: {}, ts: "2026-01-01T00:00:01.000Z" });
  const alerts = activeKickoffDroppedAlerts([dropped, resolved], alwaysLive);
  assert.equal(alerts.length, 0, "dropped then resolved ⇒ none — a content-matched confirmation of the drop's own rootMsgId cleared it");
});

check("activeKickoffDroppedAlerts: a resolved event followed by a NEW drop episode re-surfaces the alert", () => {
  const sid = "sess-c";
  const resolved = kickoffEv({ workerSessionId: sid, managerSessionId: sid, kind: "manager_kickoff_dropped_resolved", detail: {}, ts: "2026-01-01T00:00:00.000Z" });
  const dropped = kickoffEv({ workerSessionId: sid, managerSessionId: sid, ts: "2026-01-01T00:00:01.000Z" });
  const alerts = activeKickoffDroppedAlerts([resolved, dropped], alwaysLive);
  assert.equal(alerts.length, 1, "resolved then dropped ⇒ item — latest wins, in EITHER order in the input array");
  assert.equal(alerts[0].sessionId, sid);
});

check("activeKickoffDroppedAlerts: a dropped session that's no longer live is dropped — nobody can act on it anymore", () => {
  const dropped = kickoffEv({ workerSessionId: "sess-d", managerSessionId: "sess-d" });
  const alerts = activeKickoffDroppedAlerts([dropped], alwaysDead);
  assert.equal(alerts.length, 0, "a non-live session ⇒ none");
});

check("activeKickoffDroppedAlerts: a drop event where someone else WAS addressed (parentNudged:true) never surfaces", () => {
  const dropped = kickoffEv({ workerSessionId: "sess-e", managerSessionId: "sess-e", detail: { parentNudged: true, role: "manager" } });
  const alerts = activeKickoffDroppedAlerts([dropped], alwaysLive);
  assert.equal(alerts.length, 0, "parentNudged:true ⇒ none");
});

check("activeKickoffDroppedAlerts: a lost FIRST PROMPT stays for a session that is down, until resolved", () => {
  const sid = "sess-fp";
  const lost = kickoffEv({ workerSessionId: sid, managerSessionId: sid, ts: "2026-01-01T00:00:00.000Z", detail: { parentNudged: false, firstPrompt: true, role: "auditor" } });
  assert.equal(activeKickoffDroppedAlerts([lost], alwaysDead).length, 1, "a down session's lost first prompt still shows");
  const resolved = kickoffEv({ workerSessionId: sid, managerSessionId: sid, kind: "manager_kickoff_dropped_resolved", detail: {}, ts: "2026-01-01T00:00:01.000Z" });
  assert.equal(activeKickoffDroppedAlerts([lost, resolved], alwaysDead).length, 0, "the daemon's resolve clears it");
});

check("activeKickoffDroppedAlerts: the not-checked alert, filed under a key that is no session, shows and clears", () => {
  const key = "first-prompt-not-checked";
  const open = kickoffEv({ workerSessionId: key, managerSessionId: key, ts: "2026-01-01T00:00:00.000Z", detail: { parentNudged: false, firstPrompt: true, notChecked: true, sessionIds: ["s1"] } });
  assert.equal(activeKickoffDroppedAlerts([open], alwaysDead).length, 1);
  const resolved = kickoffEv({ workerSessionId: key, managerSessionId: key, kind: "manager_kickoff_dropped_resolved", detail: {}, ts: "2026-01-01T00:00:01.000Z" });
  assert.equal(activeKickoffDroppedAlerts([open, resolved], alwaysDead).length, 0);
});

check("activeKickoffDroppedAlerts: unsorted input is sorted internally — order of the array passed in doesn't matter", () => {
  const sid = "sess-f";
  const dropped = kickoffEv({ workerSessionId: sid, managerSessionId: sid, ts: "2026-01-01T00:00:00.000Z" });
  const resolved = kickoffEv({ workerSessionId: sid, managerSessionId: sid, kind: "manager_kickoff_dropped_resolved", detail: {}, ts: "2026-01-01T00:00:01.000Z" });
  const alerts = activeKickoffDroppedAlerts([resolved, dropped], alwaysLive);
  assert.equal(alerts.length, 0, "still clears — sorted by ts internally, not by array position");
});

check("activeKickoffDroppedAlerts: a PLATFORM Lead's own drop (role:\"platform\") surfaces exactly like a manager's", () => {
  const dropped = kickoffEv({ workerSessionId: "lead-a", managerSessionId: "lead-a", detail: { parentNudged: false, role: "platform", leadNotified: false } });
  const alerts = activeKickoffDroppedAlerts([dropped], alwaysLive);
  assert.equal(alerts.length, 1, "a platform-role drop surfaces too — this helper gates on parentNudged, never role");
  assert.equal(alerts[0].event.detail.role, "platform");
});

// ── CONTEXT EXHAUSTED pairing (card 66ff7321 round 3, CR finding #2) ───────────────────────────────────
// UNLIKE activeBootStuckAlerts/activeKickoffDroppedAlerts above, there is no second "resolved" event
// kind — the predicate re-checks the LIVE session's own state (contextExhaustedAt + liveness) directly.
const cxEv = (o = {}) => ({
  id: `ev-${++evSeq}`,
  ts: o.ts ?? new Date(evSeq).toISOString(),
  kind: "manager_context_exhausted",
  workerSessionId: null,
  managerSessionId: o.managerSessionId ?? "sess-cx-1",
  taskId: o.taskId ?? null,
  detail: o.detail ?? { error: "invalid_request" },
});
const alwaysExhausted = () => true;
const neverExhausted = () => false;

check("activeContextExhaustedAlerts: a lone exhaustion event on a session STILL exhausted surfaces an alert", () => {
  const ev = cxEv({ managerSessionId: "sess-a" });
  const alerts = activeContextExhaustedAlerts([ev], alwaysExhausted);
  assert.equal(alerts.length, 1, "exhausted ⇒ item");
  assert.equal(alerts[0].sessionId, "sess-a");
  assert.equal(alerts[0].event.id, ev.id);
});

check("activeContextExhaustedAlerts: a session that recovered in place (predicate now false) drops the item without any second event", () => {
  const ev = cxEv({ managerSessionId: "sess-b" });
  const alerts = activeContextExhaustedAlerts([ev], neverExhausted);
  assert.equal(alerts.length, 0, "predicate false ⇒ none, even though only ONE event kind exists for this alert");
});

check("activeContextExhaustedAlerts: latest-wins per session — only the newest event's id is kept", () => {
  const sid = "sess-c";
  const older = cxEv({ managerSessionId: sid, ts: "2026-01-01T00:00:00.000Z" });
  const newer = cxEv({ managerSessionId: sid, ts: "2026-01-01T00:00:01.000Z" });
  const alerts = activeContextExhaustedAlerts([older, newer], alwaysExhausted);
  assert.equal(alerts.length, 1, "one session ⇒ one item");
  assert.equal(alerts[0].event.id, newer.id, "the NEWER event's id wins, not the older one");
});

check("activeContextExhaustedAlerts: unsorted input is sorted internally — order of the array passed in doesn't matter", () => {
  const sid = "sess-d";
  const older = cxEv({ managerSessionId: sid, ts: "2026-01-01T00:00:00.000Z" });
  const newer = cxEv({ managerSessionId: sid, ts: "2026-01-01T00:00:01.000Z" });
  const alerts = activeContextExhaustedAlerts([newer, older], alwaysExhausted);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].event.id, newer.id, "still the newer event's id, regardless of array order");
});

check("activeContextExhaustedAlerts: independent sessions are tracked separately — one exhausted, one recovered", () => {
  const evA = cxEv({ managerSessionId: "sess-e" });
  const evB = cxEv({ managerSessionId: "sess-f" });
  const alerts = activeContextExhaustedAlerts([evA, evB], (sid) => sid === "sess-e");
  assert.equal(alerts.length, 1, "only the still-exhausted session surfaces");
  assert.equal(alerts[0].sessionId, "sess-e");
});

check("activeContextExhaustedAlerts: a PLATFORM Lead's own exhaustion (managerSessionId is the Lead's own id) surfaces exactly like a manager's", () => {
  const ev = cxEv({ managerSessionId: "lead-a" });
  const alerts = activeContextExhaustedAlerts([ev], alwaysExhausted);
  assert.equal(alerts.length, 1, "this helper gates on the predicate alone, never role — a Lead's event is indistinguishable from a manager's by shape");
  assert.equal(alerts[0].sessionId, "lead-a");
});

check("activeContextExhaustedAlerts: an unrelated event kind is ignored entirely", () => {
  const unrelated = { ...cxEv({ managerSessionId: "sess-g" }), kind: "context_escalated" };
  const alerts = activeContextExhaustedAlerts([unrelated], alwaysExhausted);
  assert.equal(alerts.length, 0, "only manager_context_exhausted rows are considered");
});

// ── deriveContextExhaustedAlerts (card 5f825506, item 3) — the event-SOURCE choice + the liveness
// lookup as ONE testable unit, so a regression that narrows `allLiveSessions` to a role:"manager"-only
// list (reintroducing the round-3 bug this card's own test above could never have caught, since it
// calls activeContextExhaustedAlerts directly with a hand-supplied predicate) would fail THIS test.
check("deriveContextExhaustedAlerts: a PLATFORM Lead's event surfaces when sessions includes non-manager roles (role-agnostic source)", () => {
  const ev = cxEv({ managerSessionId: "lead-b" });
  // Deliberately NO role:"manager" session anywhere in this list — only a worker (irrelevant, proves
  // the mix is non-vacuous) and the Lead itself (role:"platform"). If `allLiveSessions` were ever
  // narrowed to role==="manager" before reaching this function, `lead-b` would not be found and the
  // alert would silently drop — exactly the round-3 bug this card's item 3 closes.
  const sessions = [
    { id: "wkr-irrelevant", role: "worker", processState: "live", contextExhaustedAt: null },
    { id: "lead-b", role: "platform", processState: "live", contextExhaustedAt: "2026-11-02T21:00:00.000Z" },
  ];
  const alerts = deriveContextExhaustedAlerts([ev], sessions);
  assert.equal(alerts.length, 1, "the Lead's own exhaustion surfaces despite no manager-role row existing");
  assert.equal(alerts[0].sessionId, "lead-b");
});

check("deriveContextExhaustedAlerts: a session recovered in place (contextExhaustedAt cleared) drops the item — the liveness lookup is live, not a frozen snapshot", () => {
  const ev = cxEv({ managerSessionId: "mgr-recovered" });
  const sessions = [{ id: "mgr-recovered", role: "manager", processState: "live", contextExhaustedAt: null }];
  const alerts = deriveContextExhaustedAlerts([ev], sessions);
  assert.equal(alerts.length, 0, "contextExhaustedAt null ⇒ recovered ⇒ no alert, even with the event still present");
});

check("deriveContextExhaustedAlerts: a session with no matching row at all (not in allLiveSessions) is NOT exhausted — fails closed, not open", () => {
  const ev = cxEv({ managerSessionId: "sess-missing" });
  const alerts = deriveContextExhaustedAlerts([ev], []);
  assert.equal(alerts.length, 0, "no row found ⇒ isStillExhausted returns false ⇒ no alert");
});

// ── card 5f825506 round 2, item 4 — the CALLER's own list choice, source-scanned ─────────────────────
// `deriveContextExhaustedAlerts` itself is role-agnostic by construction (proven directly above), but
// nothing in its own signature stops a CALLER from narrowing the list it's handed back down to a
// role:"manager"-only subset (e.g. attention.ts's own `managers` variable, line ~271) — that would
// reintroduce the exact round-3 bug this card's item 3 closed, invisibly to every test above, since
// none of them touch attention.ts's own call site at all. Can't be removed as a type-level choice (both
// `all` and `managers` are the SAME `SessionListItem[]` shape to the compiler) — so per this card's own
// fallback instruction, this is a source-scan pinning the call site's actual second argument.
// Card da8b2fc6 (item 3): the line-comment filter below (`//`-only) left a BLOCK-comment line (a
// `/** ... */` JSDoc line, including a ` * ...` continuation) unfiltered — a `.trim().startsWith("//")`
// check never matches a `*`-prefixed continuation line, so a JSDoc example mentioning this call in
// parenthesized form ahead of the real call site would still silently shadow it, exactly the hazard the
// comment-filtering was meant to close for `//` lines. Extracted as its own function so it can be unit-
// tested directly against a synthetic fixture, independent of attention.ts's own current content.
const stripCommentOnlyLines = (src) => src.split("\n").filter((line) => {
  const t = line.trim();
  return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
}).join("\n");

check("stripCommentOnlyLines: a JSDoc block-comment line mentioning the call in parenthesized form does not shadow the real call site", () => {
  const synthetic = [
    "/**",
    " * e.g. deriveContextExhaustedAlerts(events, managers) would be the bug this guards against.",
    " */",
    "deriveContextExhaustedAlerts(events, all)",
  ].join("\n");
  // Negative control, run against the OLD (`//`-only) filter — proves the fixture itself is a genuine
  // shadowing hazard for a filter that only strips `//` lines, not a vacuous setup.
  const oldFilterCodeOnly = synthetic.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
  const oldMatch = oldFilterCodeOnly.match(/deriveContextExhaustedAlerts\(\s*[^,]+,\s*([A-Za-z0-9_]+)\s*\)/);
  assert.equal(oldMatch?.[1], "managers", "the OLD //-only filter should still be shadowed by the JSDoc line — if this fails, the fixture no longer exercises the bug this fix closes");

  const codeOnly = stripCommentOnlyLines(synthetic);
  const m = codeOnly.match(/deriveContextExhaustedAlerts\(\s*[^,]+,\s*([A-Za-z0-9_]+)\s*\)/);
  assert.ok(m, "deriveContextExhaustedAlerts(...) call site not found after stripping comment-only lines");
  assert.equal(m[1], "all", `THE FIX: expected the real call site's 'all' argument, found '${m[1]}' instead — the JSDoc block-comment line was not correctly skipped`);
});

check("attention.ts's own deriveContextExhaustedAlerts(...) call site passes the role-INCLUSIVE `all` list, never the role:\"manager\"-only `managers` subset", () => {
  const attentionPath = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "lib", "attention.ts");
  const src = readFileSync(attentionPath, "utf8");
  // Card 5f825506 round 3 (nit): a comment-only line is never a candidate for the REAL call site — a
  // future doc comment mentioning this call in parenthesized form (e.g. illustrating the exact bug this
  // scan guards against) would otherwise silently shadow the actual call a few lines below it, since a
  // plain (non-global) `.match` always returns the FIRST hit in the whole file regardless of context.
  // Card da8b2fc6 (item 3): now also skips BLOCK-comment lines (`/*`, `*/`, a ` * ...` continuation),
  // not just `//` lines — see `stripCommentOnlyLines`'s own doc above for why.
  const codeOnly = stripCommentOnlyLines(src);
  const m = codeOnly.match(/deriveContextExhaustedAlerts\(\s*[^,]+,\s*([A-Za-z0-9_]+)\s*\)/);
  assert.ok(m, "deriveContextExhaustedAlerts(...) call site not found in attention.ts (comment-only lines excluded) — update this scan's regex if the call shape changed");
  assert.equal(m[1], "all", `expected the second argument to be the role-inclusive 'all' list, found '${m[1]}' instead — this would silently drop a non-manager session's (e.g. the platform Lead's) exhaustion alert, exactly the round-3 bug item 3 closed`);
});

// ── MERGE latest-wins pairing (card e5458ccd round 2, item 2) — extracted out of lib/attention.ts ──────
const mergeEv = (o = {}) => ({
  id: `ev-${++evSeq}`,
  ts: o.ts ?? new Date(evSeq).toISOString(),
  kind: o.kind ?? "merge_request",
  workerSessionId: o.workerSessionId ?? "worker-1",
  managerSessionId: o.managerSessionId ?? "mgr-1",
  taskId: o.taskId ?? "task-1",
  detail: o.detail ?? {},
});

check("buildLatestMergeMap: a lone merge_request surfaces as the latest for its task", () => {
  const req = mergeEv();
  const map = buildLatestMergeMap([req]);
  assert.equal(map.get("task-1")?.id, req.id);
});

check("buildLatestMergeMap: a LEGITIMATE later merge_done (no staleGenerationAttributed) correctly clears the pending request", () => {
  const req = mergeEv({ kind: "merge_request" });
  const done = mergeEv({ kind: "merge_done", detail: {} });
  const map = buildLatestMergeMap([req, done]);
  assert.equal(map.get("task-1")?.kind, "merge_done", "the real terminal event wins — this is NOT the bug being guarded against");
});

check("buildLatestMergeMap: a boot-time stale-generation attribution merge_done never clobbers the CURRENT generation's own live merge_request (card e5458ccd round 2, item 2)", () => {
  const liveRequest = mergeEv({ kind: "merge_request", workerSessionId: "worker-current" });
  const staleAttribution = mergeEv({
    kind: "merge_done", workerSessionId: "worker-stale", detail: { branch: null, staleGenerationAttributed: true, attributedLandedSha: "deadbeef" },
  });
  const map = buildLatestMergeMap([liveRequest, staleAttribution]);
  const result = map.get("task-1");
  assert.equal(result?.kind, "merge_request", "the stale attribution must be skipped — the live request stays the latest");
  assert.equal(result?.workerSessionId, "worker-current");
});

check("buildLatestMergeMap: a stale-generation attribution is the ONLY event for its task — the key is simply absent (no fabricated entry)", () => {
  const staleAttribution = mergeEv({ kind: "merge_done", detail: { branch: null, staleGenerationAttributed: true } });
  const map = buildLatestMergeMap([staleAttribution]);
  assert.equal(map.has("task-1"), false);
});

check("buildLatestMergeMap: unsorted input is sorted internally — order of the array passed in doesn't matter", () => {
  const req = mergeEv({ kind: "merge_request" });
  const staleAttribution = mergeEv({ kind: "merge_done", detail: { staleGenerationAttributed: true } });
  const map = buildLatestMergeMap([staleAttribution, req]); // stale attribution listed FIRST despite being later by ts
  assert.equal(map.get("task-1")?.kind, "merge_request");
});

check("buildLatestMergeMap: a later merge_landing_started (e.g. a stale re-tasked generation's own crashed landing attempt) never clobbers the CURRENT generation's own live merge_request (card 1ac74580)", () => {
  const liveRequest = mergeEv({ kind: "merge_request", workerSessionId: "worker-current" });
  const staleLandingStarted = mergeEv({ kind: "merge_landing_started", workerSessionId: "worker-stale", detail: { opId: "op-1" } });
  const map = buildLatestMergeMap([liveRequest, staleLandingStarted]);
  const result = map.get("task-1");
  assert.equal(result?.kind, "merge_request", "merge_landing_started is not in the allowlist — the live request stays the latest");
  assert.equal(result?.workerSessionId, "worker-current");
});

// ── VAULT LOCK pairing (card 227d9f0b round 2) — mirrors the BOOT STUCK pairing tests above, keyed by
// detail.repoPath instead of a session id, with NO liveness filter (a stale vault lock isn't owned by
// any live session). ──────────────────────────────────────────────────────────────────────────────────
let vlSeq = 0;
const vaultLockEv = (o = {}) => ({
  id: `vl-${++vlSeq}`,
  ts: o.ts ?? new Date(vlSeq).toISOString(),
  kind: o.kind ?? "vault_index_lock_stale",
  workerSessionId: null,
  managerSessionId: "",
  taskId: null,
  detail: o.detail ?? { repoPath: "/vault/a" },
});

check("activeVaultLockAlerts: a lone stale event surfaces an alert", () => {
  const stale = vaultLockEv({ detail: { repoPath: "/vault/a" } });
  const alerts = activeVaultLockAlerts([stale]);
  assert.equal(alerts.length, 1, "stale only ⇒ item");
  assert.equal(alerts[0].id, stale.id);
});

check("activeVaultLockAlerts: a stale event followed by its cleared counterpart clears the alert", () => {
  const stale = vaultLockEv({ detail: { repoPath: "/vault/b" }, ts: "2026-01-01T00:00:00.000Z" });
  const cleared = vaultLockEv({ kind: "vault_index_lock_cleared", detail: { repoPath: "/vault/b" }, ts: "2026-01-01T00:00:01.000Z" });
  const alerts = activeVaultLockAlerts([stale, cleared]);
  assert.equal(alerts.length, 0, "stale then cleared ⇒ none");
});

check("activeVaultLockAlerts: a cleared event followed by a NEW stale episode re-surfaces the alert", () => {
  const cleared = vaultLockEv({ kind: "vault_index_lock_cleared", detail: { repoPath: "/vault/c" }, ts: "2026-01-01T00:00:00.000Z" });
  const stale = vaultLockEv({ detail: { repoPath: "/vault/c" }, ts: "2026-01-01T00:00:01.000Z" });
  const alerts = activeVaultLockAlerts([cleared, stale]);
  assert.equal(alerts.length, 1, "cleared then stale ⇒ item — latest wins, in EITHER order in the input array");
  assert.equal(alerts[0].detail.repoPath, "/vault/c");
});

check("activeVaultLockAlerts: unsorted input is sorted internally — order of the array passed in doesn't matter", () => {
  const stale = vaultLockEv({ detail: { repoPath: "/vault/d" }, ts: "2026-01-01T00:00:00.000Z" });
  const cleared = vaultLockEv({ kind: "vault_index_lock_cleared", detail: { repoPath: "/vault/d" }, ts: "2026-01-01T00:00:01.000Z" });
  // Pass cleared BEFORE stale in array order — the function must sort by `ts`, not trust array order.
  const alerts = activeVaultLockAlerts([cleared, stale]);
  assert.equal(alerts.length, 0, "still clears — sorted by ts internally, not by array position");
});

check("activeVaultLockAlerts: independent repoPaths are tracked separately — one cleared, one still stale", () => {
  const staleA = vaultLockEv({ detail: { repoPath: "/vault/e" } });
  const staleB = vaultLockEv({ detail: { repoPath: "/vault/f" }, ts: "2026-01-01T00:00:00.000Z" });
  const clearedB = vaultLockEv({ kind: "vault_index_lock_cleared", detail: { repoPath: "/vault/f" }, ts: "2026-01-01T00:00:01.000Z" });
  const alerts = activeVaultLockAlerts([staleA, staleB, clearedB]);
  assert.equal(alerts.length, 1, "only the still-stale repoPath surfaces");
  assert.equal(alerts[0].detail.repoPath, "/vault/e");
});

check("activeVaultLockAlerts: an event with no detail.repoPath is dropped defensively, never crashes", () => {
  const malformed = vaultLockEv({ detail: {} });
  const alerts = activeVaultLockAlerts([malformed]);
  assert.equal(alerts.length, 0, "no repoPath to key on ⇒ dropped, not surfaced");
});

// ── VAULT ANCESTOR-ROOT REFUSAL (card f098fbd9) — latest-wins per detail.vaultPath, seed note is context only.
const arEv = (reason, detail = {}, ts) => ({
  id: `ar-${++vlSeq}`, ts: ts ?? new Date(1000 + vlSeq).toISOString(), kind: "vault_autocommit_refused_code_repo",
  workerSessionId: null, managerSessionId: "", taskId: null, detail: { reason, ...detail },
});
check("activeVaultAncestorRefusals: a refusal surfaces an alert naming vault + root", () => {
  const r = arEv("unrecognized-ancestor-root", { vaultPath: "/h/notes", commitPath: "/h" });
  const { alerts, seedNote } = activeVaultAncestorRefusals([r]);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].detail.commitPath, "/h");
  assert.equal(seedNote, null);
});
check("activeVaultAncestorRefusals: a later -cleared for the same vault drops it; a newer refusal re-surfaces it", () => {
  const r = arEv("unrecognized-ancestor-root", { vaultPath: "/h/notes", commitPath: "/h" }, "2026-01-01T00:00:00.000Z");
  const c = arEv("unrecognized-ancestor-root-cleared", { vaultPath: "/h/notes" }, "2026-01-01T00:00:01.000Z");
  const r2 = arEv("unrecognized-ancestor-root", { vaultPath: "/h/notes", commitPath: "/h" }, "2026-01-01T00:00:02.000Z");
  assert.equal(activeVaultAncestorRefusals([r, c]).alerts.length, 0);
  assert.equal(activeVaultAncestorRefusals([c, r, r2]).alerts.length, 1, "unsorted input, newer refusal wins");
});
check("activeVaultAncestorRefusals: a seed none/ambiguous event alone surfaces NO alert, but is reported as context", () => {
  const none = activeVaultAncestorRefusals([arEv("shared-roots-seed-none")]);
  assert.equal(none.alerts.length, 0);
  assert.equal(none.seedNote, "none");
  assert.equal(activeVaultAncestorRefusals([arEv("shared-roots-seed-ambiguous", { candidates: ["/a", "/b"] })]).seedNote, "ambiguous");
});
check("activeVaultAncestorRefusals: legacy code-repo-collision rows (no reason) and a refusal with no vaultPath are ignored", () => {
  const legacy = arEv(undefined, { vaultPath: "/v", commitPath: "/c", collidesWithProjectId: "p" });
  const noPath = arEv("unrecognized-ancestor-root", { commitPath: "/h" });
  assert.equal(activeVaultAncestorRefusals([legacy, noPath]).alerts.length, 0);
});
check("activeVaultAncestorRefusals: an untrusted-git-answer surfaces, clears on -cleared, and never clears an ancestor refusal", () => {
  const u = arEv("untrusted-git-answer", { vaultPath: "/h/notes", message: "m" }, "2026-01-01T00:00:00.000Z");
  const c = arEv("untrusted-git-answer-cleared", { vaultPath: "/h/notes" }, "2026-01-01T00:00:01.000Z");
  const r = arEv("unrecognized-ancestor-root", { vaultPath: "/h/notes", commitPath: "/h" }, "2026-01-01T00:00:00.500Z");
  assert.equal(activeVaultAncestorRefusals([u]).alerts.length, 1);
  assert.equal(activeVaultAncestorRefusals([u, c]).alerts.length, 0);
  assert.deepEqual(activeVaultAncestorRefusals([u, r, c]).alerts.map((e) => e.detail.reason), ["unrecognized-ancestor-root"]);
});
check("useAttention builds the VAULT NOT COMMITTING item from activeVaultAncestorRefusals (source wiring + no-restart wording)", () => {
  const att = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "lib", "attention.ts"), "utf8");
  assert.ok(att.includes("activeVaultAncestorRefusals(vaultAncestorEventsQuery.data"), "query result feeds the helper");
  assert.ok(att.includes('kind: "VAULT NOT COMMITTING"') && !att.includes("RESTART the daemon") && att.includes("no restart needed"), "item present and no longer tells the owner to restart");
});

check("activeVaultLockAlerts: an unrelated event kind is ignored", () => {
  const other = { ...vaultLockEv({ detail: { repoPath: "/vault/g" } }), kind: "merge_done" };
  const alerts = activeVaultLockAlerts([other]);
  assert.equal(alerts.length, 0, "a non-vault-lock kind never surfaces here");
});

// ── CODEX ISOLATION GAP (card ed0858dc) ────────────────────────────────────────────────────────────────
// The daemon files `codex_isolation_gap_disclosed` on every codex spawn that drops a claude-side
// protection, but nudges a recipient only when the session HAS a parent — so a parentless one (every agent
// run) reached nobody. These cases pin the two filters that discriminate the real gap from ordinary noise,
// and the per-(agent, item-set) keying. See @decision ed0858dc (src/lib/fleet.ts) for what must not change.
//
// `managerSessionId: o.managerSessionId ?? o.workerSessionId ?? "run-1"` mirrors the daemon's own
// `s?.parentSessionId ?? sessionId` — so the DEFAULT factory row is the PARENTLESS shape, and a managed row
// is made by passing a managerSessionId explicitly. Pinned daemon-side (with its own negative control) in
// packages/daemon/test/codex-permission-deny-disclosure.mjs section (6).
const GAP_ITEMS = [
  { id: "settingsDirReadDeny", reason: "claude denies Read() of <LOOM_HOME>/tmp/settings/** for every role" },
  { id: "permissionDeny", reason: "this project has 2 authored permission.deny rules that codex cannot honour" },
];
const gapEv = (o = {}) => ({
  id: `ev-${++evSeq}`,
  ts: o.ts ?? new Date(evSeq).toISOString(),
  kind: o.kind ?? "codex_isolation_gap_disclosed",
  workerSessionId: o.workerSessionId ?? "run-1",
  managerSessionId: o.managerSessionId ?? o.workerSessionId ?? "run-1",
  taskId: o.taskId ?? null,
  detail: {
    items: GAP_ITEMS, agentId: "agent-codex", lineageRootId: o.workerSessionId ?? "run-1",
    itemsKey: "permissionDeny,settingsDirReadDeny", nudged: false,
    ...(o.detail ?? {}),
  },
});

check("activeCodexIsolationGapAlerts: a parentless, un-nudged disclosure surfaces an alert", () => {
  const ev = gapEv();
  const alerts = activeCodexIsolationGapAlerts([ev]);
  assert.equal(alerts.length, 1, "parentless + nudged:false ⇒ item");
  assert.equal(alerts[0].sessionId, "run-1");
  assert.equal(alerts[0].event.id, ev.id);
  assert.equal(alerts[0].dedupKey, "agent-codex:permissionDeny,settingsDirReadDeny");
});

check("activeCodexIsolationGapAlerts: a MANAGED session's row never surfaces — its manager WAS nudged", () => {
  const ev = gapEv({ workerSessionId: "w-1", managerSessionId: "mgr-1", detail: { nudged: true } });
  assert.equal(activeCodexIsolationGapAlerts([ev]).length, 0, "nudged:true ⇒ a manager is the reader, not the human");
});

// THE discrimination this surface depends on, and the reason `nudged` alone is not enough: a managed
// worker's SECOND spawn in the same lineage re-files with nudged:false (deduped, not unreachable). Keying
// on nudged alone would surface it on every subsequent spawn forever — pure noise about a gap whose
// manager was already told. Only the id equality separates the two causes of nudged:false.
check("activeCodexIsolationGapAlerts: a MANAGED row with nudged:false (lineage-deduped) is still excluded", () => {
  const ev = gapEv({ workerSessionId: "w-2", managerSessionId: "mgr-1", detail: { nudged: false } });
  assert.equal(activeCodexIsolationGapAlerts([ev]).length, 0,
    "managerSessionId !== workerSessionId ⇒ there WAS a parent; nudged:false here means already-told, not unreachable");
});

check("activeCodexIsolationGapAlerts: N disclosures from ONE agent collapse to ONE item (latest wins)", () => {
  const first = gapEv({ workerSessionId: "run-a", ts: "2026-01-01T00:00:00.000Z" });
  const second = gapEv({ workerSessionId: "run-b", ts: "2026-01-01T00:00:01.000Z" });
  const third = gapEv({ workerSessionId: "run-c", ts: "2026-01-01T00:00:02.000Z" });
  const alerts = activeCodexIsolationGapAlerts([third, first, second]); // unsorted on purpose
  assert.equal(alerts.length, 1, "same (agent, item-set) ⇒ ONE decision, however many runs disclose it");
  assert.equal(alerts[0].sessionId, "run-c", "the LATEST run is the one the item points at, regardless of array order");
});

check("activeCodexIsolationGapAlerts: a DIFFERENT item-set for the same agent is its own item", () => {
  const base = gapEv({ workerSessionId: "run-d" });
  const wider = gapEv({ workerSessionId: "run-e", detail: { itemsKey: "permissionDeny,settingsDirReadDeny,transcriptRootReadDeny" } });
  const alerts = activeCodexIsolationGapAlerts([base, wider]);
  assert.equal(alerts.length, 2, "a newly-disclosed protection is a NEW decision, not a dismissed one");
});

check("activeCodexIsolationGapAlerts: two DIFFERENT agents never share a key", () => {
  const a = gapEv({ workerSessionId: "run-f", detail: { agentId: "agent-one" } });
  const b = gapEv({ workerSessionId: "run-g", detail: { agentId: "agent-two" } });
  assert.equal(activeCodexIsolationGapAlerts([a, b]).length, 2, "one row per misconfigured agent");
});

check("activeCodexIsolationGapAlerts: a null agentId degrades to lineageRootId, never a shared key", () => {
  const a = gapEv({ workerSessionId: "run-h", detail: { agentId: null, lineageRootId: "run-h" } });
  const b = gapEv({ workerSessionId: "run-i", detail: { agentId: null, lineageRootId: "run-i" } });
  const alerts = activeCodexIsolationGapAlerts([a, b]);
  assert.equal(alerts.length, 2, "two null-agent rows must NOT collapse onto one shared key");
  assert.equal(alerts[0].dedupKey, "run-h:permissionDeny,settingsDirReadDeny");
});

check("activeCodexIsolationGapAlerts: NO liveness filter — the alert outlives the session that disclosed it", () => {
  // Unlike activeBootStuckAlerts, this helper takes no liveness predicate at all: an agent run is
  // typically already over (and archived) by the time anyone looks, and the remedy is a profile-harness
  // change, not an intervention on the session. A liveness filter would hide every real instance.
  assert.equal(activeCodexIsolationGapAlerts.length, 1, "takes events only — no liveness predicate parameter exists to pass");
  const alerts = activeCodexIsolationGapAlerts([gapEv({ workerSessionId: "run-dead" })]);
  assert.equal(alerts.length, 1, "a long-exited run's gap still surfaces");
});

// The SUPERSEDE path, and the reason the parentless/nudged test runs AFTER the latest-wins fold rather
// than inside it. Testing inside the fold would make this alert permanent: the managed row below would be
// skipped instead of winning its key, so the human item would stay up forever even once the very same
// (agent, item-set) got routed to a manager.
check("activeCodexIsolationGapAlerts: a later MANAGED disclosure for the same (agent, item-set) CLEARS the item", () => {
  const parentless = gapEv({ workerSessionId: "run-m", ts: "2026-01-01T00:00:00.000Z" });
  const managed = gapEv({ workerSessionId: "w-m", managerSessionId: "mgr-1", detail: { nudged: true }, ts: "2026-01-01T00:00:01.000Z" });
  assert.equal(activeCodexIsolationGapAlerts([parentless]).length, 1, "control: parentless alone ⇒ item");
  assert.equal(activeCodexIsolationGapAlerts([parentless, managed]).length, 0,
    "the latest word on this configuration reached a manager ⇒ the human's copy is handed off");
});

check("activeCodexIsolationGapAlerts: a later lineage-DEDUPED managed disclosure also clears it", () => {
  const parentless = gapEv({ workerSessionId: "run-n", ts: "2026-01-01T00:00:00.000Z" });
  const managed = gapEv({ workerSessionId: "w-n", managerSessionId: "mgr-1", detail: { nudged: false }, ts: "2026-01-01T00:00:01.000Z" });
  assert.equal(activeCodexIsolationGapAlerts([parentless, managed]).length, 0,
    "nudged:false on a row that HAD a parent means this lineage already told its manager — addressed either way");
});

check("activeCodexIsolationGapAlerts: order matters the right way — an OLDER managed row never clears a NEWER gap", () => {
  const managed = gapEv({ workerSessionId: "w-o", managerSessionId: "mgr-1", detail: { nudged: true }, ts: "2026-01-01T00:00:00.000Z" });
  const parentless = gapEv({ workerSessionId: "run-o", ts: "2026-01-01T00:00:01.000Z" });
  const alerts = activeCodexIsolationGapAlerts([parentless, managed]); // unsorted on purpose
  assert.equal(alerts.length, 1, "the NEWEST disclosure is unaddressed ⇒ the item stands, whatever the array order");
  assert.equal(alerts[0].sessionId, "run-o");
});

check("activeCodexIsolationGapAlerts: a row with no itemsKey is dropped defensively, never crashes", () => {
  const malformed = gapEv({ workerSessionId: "run-j", detail: { itemsKey: undefined } });
  assert.equal(activeCodexIsolationGapAlerts([malformed]).length, 0, "no item-set to key on ⇒ dropped, not surfaced");
});

check("activeCodexIsolationGapAlerts: a row with no workerSessionId cannot establish parentlessness ⇒ dropped", () => {
  const noWorker = { ...gapEv(), workerSessionId: null, managerSessionId: "run-k" };
  assert.equal(activeCodexIsolationGapAlerts([noWorker]).length, 0,
    "parentlessness needs BOTH ids present and equal — a missing one is not defaulted into either answer");
});

check("activeCodexIsolationGapAlerts: an unrelated event kind is ignored", () => {
  const other = { ...gapEv({ workerSessionId: "run-l" }), kind: "codex_unsupported_capability" };
  assert.equal(activeCodexIsolationGapAlerts([other]).length, 0,
    "the sibling capability-drop kind is a DIFFERENT signal and never surfaces here");
});

// -- ATTENTION ITEM -> OWNING PROJECT (card 5ced500b) --------------------------------------------------
// The resolver both project-scoped readers of the attention queue share: the project Overview's
// `projAttention` LIST and Mission Control's per-project `attnByProject` COUNT. The defect it fixes is
// that both used to resolve an item SOLELY through the live session feed (`WHERE archived_at IS NULL`),
// so an item whose session had archived silently dropped off the project Overview.
//
// Every case below names which of the three resolution steps it exercises, and the negative controls are
// as load-bearing as the positive ones: a resolver that answered "yes, this project" unconditionally
// would satisfy every PRESENT assertion here forever.

const PROJ = "proj-alpha";
const OTHER_PROJ = "proj-beta";

/** The two lookups a caller supplies, built from plain maps (exactly how both pages build them). */
const lookupFor = (sessions = {}, agents = {}) => ({
  sessionProjectId: (id) => sessions[id],
  agentProjectId: (id) => agents[id],
});

// -- STEP 1: an explicit projectId off the item's own source row ---------------------------------------

check("step 1 - an explicit projectId resolves with NO session lookup at all", () => {
  // A VAULT LOCK STUCK item's shape: no sessionId whatsoever, project read off detail.projectId. Before
  // this card it resolved to nothing and showed on NO project Overview, ever.
  const item = { kind: "VAULT LOCK STUCK", projectId: PROJ };
  assert.equal(resolveAttentionProjectId(item, lookupFor()), PROJ);
  assert.equal(attentionItemInProject(item, PROJ, lookupFor()), true);
});

check("step 1 - a FOREIGN projectId rejects outright even though the sid WOULD resolve here", () => {
  // THE PRECEDENCE CONTROL. The item states another project, but its session id is one this reader can
  // resolve locally. A resolver that fell through to the session lookup would wrongly claim it - which is
  // exactly the drift that would let the Overview list and the Mission Control count disagree again.
  const item = { kind: "DECISION NEEDED", projectId: OTHER_PROJ, sessionId: "sess-1" };
  const lookup = lookupFor({ "sess-1": PROJ });
  assert.equal(resolveAttentionProjectId(item, lookup), OTHER_PROJ, "the STATED project wins over the lookup");
  assert.equal(attentionItemInProject(item, PROJ, lookup), false, "so it is rejected for this project");
  assert.equal(attentionItemInProject(item, OTHER_PROJ, lookup), true, "and accepted for its own");
});

// -- STEP 2: the session id, spanning the live feed AND the archived page ------------------------------

check("step 2 - a session id resolves via the caller's lookup (the pre-existing path, unchanged)", () => {
  const item = { kind: "STUCK-BUSY", sessionId: "sess-live" };
  assert.equal(resolveAttentionProjectId(item, lookupFor({ "sess-live": PROJ })), PROJ);
});

check("step 2 - an ARCHIVED session's item resolves, which is the whole defect this card fixed", () => {
  // The caller feeds its archived page into the SAME lookup, so an id absent from the live feed but
  // present in the archive still resolves. Modelled exactly as both pages build it: one merged map.
  const item = { kind: "CODEX ISOLATION GAP", sessionId: "sess-archived" };
  const liveOnly = lookupFor({ "sess-other": PROJ });
  assert.equal(resolveAttentionProjectId(item, liveOnly), undefined,
    "NEGATIVE CONTROL / the old behaviour: with the live feed alone it resolves to nothing");
  const liveAndArchived = lookupFor({ "sess-other": PROJ, "sess-archived": PROJ });
  assert.equal(resolveAttentionProjectId(item, liveAndArchived), PROJ,
    "with the archived page folded in, the same item resolves");
});

check("step 2 - workerSessionId is the fallback when sessionId is absent (MERGE REQUEST's shape)", () => {
  const item = { kind: "MERGE REQUEST", workerSessionId: "w-1" };
  assert.equal(resolveAttentionProjectId(item, lookupFor({ "w-1": PROJ })), PROJ);
  // sessionId WINS when both are present - the non-merge kinds carry sessionId and must not be re-routed.
  const both = { kind: "MERGE REQUEST", sessionId: "s-1", workerSessionId: "w-1" };
  assert.equal(resolveAttentionProjectId(both, lookupFor({ "s-1": PROJ, "w-1": OTHER_PROJ })), PROJ);
});

check("step 2 - a CROSS-PROJECT session rejects (the cross-project negative control)", () => {
  // A sibling project's live session is resolvable by this reader's GLOBAL feed, and must come back as
  // ITS OWN project - not as a match here. Pre-card this rejected only because the project-FILTERED feed
  // never contained it; now it rejects because the resolver answers honestly.
  const item = { kind: "STUCK-BUSY", sessionId: "sess-beta" };
  const lookup = lookupFor({ "sess-beta": OTHER_PROJ });
  assert.equal(resolveAttentionProjectId(item, lookup), OTHER_PROJ);
  assert.equal(attentionItemInProject(item, PROJ, lookup), false);
});

// -- STEP 3: the agent-to-project fallback ------------------------------------------------------------

check("step 3 - agentId resolves the project when the session is unresolvable entirely", () => {
  // A CODEX ISOLATION GAP whose run session has aged past the caller's bounded archive page. Agents are
  // project-scoped in Loom, so the agent id is still a sound key - and the agent's profile harness is the
  // very thing the human must edit.
  const item = { kind: "CODEX ISOLATION GAP", sessionId: "sess-gone", agentId: "agent-7" };
  assert.equal(resolveAttentionProjectId(item, lookupFor({}, { "agent-7": PROJ })), PROJ);
});

check("step 3 - the session lookup WINS over agentId when it can answer", () => {
  const item = { kind: "CODEX ISOLATION GAP", sessionId: "sess-known", agentId: "agent-7" };
  const lookup = lookupFor({ "sess-known": PROJ }, { "agent-7": OTHER_PROJ });
  assert.equal(resolveAttentionProjectId(item, lookup), PROJ, "step 2 answers first, so step 3 is not consulted");
});

check("step 3 - a FOREIGN agent rejects, so the fallback cannot launder a cross-project item in", () => {
  const item = { kind: "CODEX ISOLATION GAP", sessionId: "sess-gone", agentId: "agent-beta" };
  const lookup = lookupFor({}, { "agent-beta": OTHER_PROJ });
  assert.equal(resolveAttentionProjectId(item, lookup), OTHER_PROJ);
  assert.equal(attentionItemInProject(item, PROJ, lookup), false);
});

check("step 3 - omitting the agent lookup SKIPS the step rather than throwing (Mission Control's case)", () => {
  // Mission Control fetches no agents, so it passes no agentProjectId at all. That must degrade to
  // undefined, never crash the page's whole attention count.
  const item = { kind: "CODEX ISOLATION GAP", sessionId: "sess-gone", agentId: "agent-7" };
  assert.equal(resolveAttentionProjectId(item, { sessionProjectId: () => undefined }), undefined);
  assert.equal(resolveAttentionProjectId(item, {}), undefined, "no lookups at all is also safe");
  assert.equal(resolveAttentionProjectId(item), undefined, "and the whole argument may be omitted");
});

// -- THE UNRESOLVABLE CASE + the disclosed bound -------------------------------------------------------

check("an item that matches no step resolves to undefined and belongs to no project", () => {
  // The disclosed bound: a codex-gap row with a null agentId whose session has rolled past every bounded
  // archive page. Deliberately NOT closed (that would need a per-item archivedSessionById fetch), so this
  // asserts the honest answer rather than a guess.
  const item = { kind: "CODEX ISOLATION GAP", sessionId: "sess-gone", agentId: null };
  assert.equal(resolveAttentionProjectId(item, lookupFor()), undefined);
  assert.equal(attentionItemInProject(item, PROJ, lookupFor()), false);
});

check("an item with no project key of any kind resolves to undefined", () => {
  assert.equal(resolveAttentionProjectId({ kind: "RATE-LIMITED" }, lookupFor({ x: PROJ })), undefined,
    "no projectId, no sessionId, no workerSessionId, no agentId => nothing to resolve from");
});

check("attentionItemInProject rejects a null/undefined active project rather than matching anything", () => {
  // The Overview renders before `useActiveProject` resolves; a null projectId must not match an item
  // whose own resolution also came back undefined (undefined === undefined would otherwise be TRUE).
  const unresolvable = { kind: "CODEX ISOLATION GAP", sessionId: "sess-gone" };
  assert.equal(attentionItemInProject(unresolvable, null, lookupFor()), false);
  assert.equal(attentionItemInProject(unresolvable, undefined, lookupFor()), false);
  assert.equal(attentionItemInProject({ projectId: PROJ }, null, lookupFor()), false);
});

// -- EMPTY-STRING HYGIENE -----------------------------------------------------------------------------

check("an empty-string projectId is treated as absent, not as a project named empty", () => {
  // `vault_index_lock_stale` is filed `managerSessionId:""` daemon-global, so an empty string is a shape
  // that genuinely reaches this code - it must fall through to the session lookup, never match a project.
  const item = { kind: "VAULT LOCK STUCK", projectId: "", sessionId: "sess-1" };
  assert.equal(resolveAttentionProjectId(item, lookupFor({ "sess-1": PROJ })), PROJ,
    "the empty projectId is skipped and step 2 answers");
  assert.equal(attentionItemInProject({ projectId: "" }, "", lookupFor()), false,
    "and an empty active project never matches, even against an empty item");
});

// ── CRASH-LOOP ABANDONMENT (card 7be85378) ─────────────────────────────────────────────────────────────
// session_recovery_abandoned/session_recovered pairing, same stale/cleared fold shape as
// activeVaultLockAlerts above, keyed by session id, PLUS the dedupe against a caller-supplied
// liveSessionIds set (the all.filter(isCrashLooped) loop's own coverage — the all-derived case has no
// archived-survival problem at all, so this derivation must stay out of its way).
let clSeq = 0;
const crashLoopEv = (o = {}) => ({
  id: `cl-ev-${++clSeq}`,
  ts: o.ts ?? new Date(clSeq).toISOString(),
  kind: o.kind ?? "session_recovery_abandoned",
  workerSessionId: o.workerSessionId ?? "sess-cl-a",
  managerSessionId: o.managerSessionId ?? "mgr-cl-a",
  taskId: null,
  detail: o.detail ?? { role: "worker", attempts: 3, projectId: "proj-cl" },
});
const NO_LIVE = new Set();

check("activeCrashLoopAbandonments: a lone abandoned event for an ARCHIVED session surfaces an item", () => {
  const abandoned = crashLoopEv({ workerSessionId: "sess-cl-1" });
  const items = activeCrashLoopAbandonments([abandoned], [], NO_LIVE);
  assert.equal(items.length, 1, "abandoned only, session not live ⇒ item");
  assert.equal(items[0].sessionId, "sess-cl-1");
  assert.equal(items[0].event.id, abandoned.id);
});

check("activeCrashLoopAbandonments: DEDUPE — a session present in liveSessionIds is excluded even with an active abandoned event", () => {
  const abandoned = crashLoopEv({ workerSessionId: "sess-cl-2" });
  const items = activeCrashLoopAbandonments([abandoned], [], new Set(["sess-cl-2"]));
  assert.deepEqual(items, [], "the all.filter(isCrashLooped) loop already covers this session — no double-render");
});

check("activeCrashLoopAbandonments: CLEAR — a later session_recovered for the same session clears the item", () => {
  const abandoned = crashLoopEv({ workerSessionId: "sess-cl-3", ts: "2026-01-01T00:00:00.000Z" });
  const recovered = crashLoopEv({ kind: "session_recovered", workerSessionId: "sess-cl-3", ts: "2026-01-01T00:00:01.000Z" });
  const items = activeCrashLoopAbandonments([abandoned], [recovered], NO_LIVE);
  assert.deepEqual(items, [], "abandoned then recovered ⇒ none — covers BOTH auto-recovery-after-reset and a manual resume (resume() routes through the same watcher tick that eventually files session_recovered)");
});

check("activeCrashLoopAbandonments: a NEW episode (abandoned AFTER a recovered) re-shows", () => {
  const recovered = crashLoopEv({ kind: "session_recovered", workerSessionId: "sess-cl-4", ts: "2026-01-01T00:00:00.000Z" });
  const abandoned = crashLoopEv({ workerSessionId: "sess-cl-4", ts: "2026-01-01T00:00:01.000Z" });
  const items = activeCrashLoopAbandonments([abandoned], [recovered], NO_LIVE);
  assert.equal(items.length, 1, "recovered then a NEW abandoned ⇒ item — latest wins, in EITHER order in the input arrays");
  assert.equal(items[0].event.ts, "2026-01-01T00:00:01.000Z");
});

check("activeCrashLoopAbandonments: unsorted input is sorted internally — order of the arrays passed in doesn't matter", () => {
  const abandoned = crashLoopEv({ workerSessionId: "sess-cl-5", ts: "2026-01-01T00:00:00.000Z" });
  const recovered = crashLoopEv({ kind: "session_recovered", workerSessionId: "sess-cl-5", ts: "2026-01-01T00:00:01.000Z" });
  // Pass the clearing event as if it were fetched/ordered independently of the abandoning one.
  const items = activeCrashLoopAbandonments([abandoned], [recovered], NO_LIVE);
  assert.deepEqual(items, [], "still clears — sorted by ts internally, not by argument order");
});

check("activeCrashLoopAbandonments: independent sessions are tracked separately — one cleared, one still abandoned", () => {
  const abandonedX = crashLoopEv({ workerSessionId: "sess-cl-x" });
  const abandonedY = crashLoopEv({ workerSessionId: "sess-cl-y", ts: "2026-01-01T00:00:00.000Z" });
  const recoveredY = crashLoopEv({ kind: "session_recovered", workerSessionId: "sess-cl-y", ts: "2026-01-01T00:00:01.000Z" });
  const items = activeCrashLoopAbandonments([abandonedX, abandonedY], [recoveredY], NO_LIVE);
  assert.equal(items.length, 1, "only the still-abandoned session surfaces");
  assert.equal(items[0].sessionId, "sess-cl-x");
});

check("activeCrashLoopAbandonments: an event with neither workerSessionId nor managerSessionId is dropped defensively, never crashes", () => {
  const malformed = { ...crashLoopEv(), workerSessionId: null, managerSessionId: null };
  const items = activeCrashLoopAbandonments([malformed], [], NO_LIVE);
  assert.deepEqual(items, [], "no session id to key on ⇒ dropped, not surfaced");
});

check("activeCrashLoopAbandonments: an unrelated event kind is ignored", () => {
  const other = { ...crashLoopEv({ workerSessionId: "sess-cl-6" }), kind: "merge_done" };
  const items = activeCrashLoopAbandonments([other], [], NO_LIVE);
  assert.deepEqual(items, [], "a non-crash-loop kind never surfaces here");
});

check("activeCrashLoopAbandonments: a manager/platform with zero live workers (role-agnostic) surfaces the same way", () => {
  const abandoned = crashLoopEv({ workerSessionId: "sess-cl-mgr", detail: { role: "manager", attempts: 3, projectId: "proj-cl" } });
  const items = activeCrashLoopAbandonments([abandoned], [], NO_LIVE);
  assert.equal(items.length, 1, "the ruling scoped this role-agnostic, not worker-only");
  assert.equal(items[0].event.detail.role, "manager");
});

// ── RECYCLE LINEAGE CONSOLIDATED (card 65294dcc) — a both-dead halted-recycle lineage's consolidation
// banner (docs/decisions/a4c5f234), keyed by the predecessor's own session id. ──────────────────────────
let rlcSeq = 0;
const rlcEv = (o = {}) => ({
  id: `rlc-${++rlcSeq}`,
  ts: o.ts ?? new Date(rlcSeq).toISOString(),
  kind: o.kind ?? "recycle_split_lineage_consolidated",
  workerSessionId: null,
  managerSessionId: o.managerSessionId ?? "pred-a",
  taskId: null,
  detail: o.detail ?? { deadSuccessorId: "succ-a" },
});

check("activeRecycleLineageConsolidatedAlerts: a consolidated event surfaces an alert while the predecessor is still stranded", () => {
  const ev = rlcEv();
  const alerts = activeRecycleLineageConsolidatedAlerts([ev], () => true);
  assert.equal(alerts.length, 1, "still consolidated ⇒ item");
  assert.equal(alerts[0].predecessorId, "pred-a");
  assert.equal(alerts[0].event.id, ev.id);
});

check("activeRecycleLineageConsolidatedAlerts: clears once the predecessor is no longer stranded (isStillConsolidated:false)", () => {
  const ev = rlcEv();
  const alerts = activeRecycleLineageConsolidatedAlerts([ev], () => false);
  assert.deepEqual(alerts, [], "a human resumed/archived the predecessor (or a later banner superseded it) ⇒ none");
});

check("activeRecycleLineageConsolidatedAlerts: exactly one item per predecessor even with multiple events for it (latest wins)", () => {
  const first = rlcEv({ managerSessionId: "pred-b", ts: "2026-01-01T00:00:00.000Z" });
  const second = rlcEv({ managerSessionId: "pred-b", ts: "2026-01-01T00:00:01.000Z" });
  const alerts = activeRecycleLineageConsolidatedAlerts([first, second], () => true);
  assert.equal(alerts.length, 1, "one row per predecessor, not one per event");
  assert.equal(alerts[0].event.id, second.id, "latest event wins");
});

check("activeRecycleLineageConsolidatedAlerts: unsorted input is sorted internally — order of the array passed in doesn't matter", () => {
  const first = rlcEv({ managerSessionId: "pred-c", ts: "2026-01-01T00:00:00.000Z" });
  const second = rlcEv({ managerSessionId: "pred-c", ts: "2026-01-01T00:00:01.000Z" });
  const alerts = activeRecycleLineageConsolidatedAlerts([second, first], () => true); // passed out of order
  assert.equal(alerts[0].event.id, second.id, "still resolves to the later one regardless of array order");
});

check("activeRecycleLineageConsolidatedAlerts: independent predecessors are tracked separately — one cleared, one still open", () => {
  const evX = rlcEv({ managerSessionId: "pred-x" });
  const evY = rlcEv({ managerSessionId: "pred-y" });
  const alerts = activeRecycleLineageConsolidatedAlerts([evX, evY], (id) => id === "pred-x");
  assert.equal(alerts.length, 1, "only the still-stranded predecessor surfaces");
  assert.equal(alerts[0].predecessorId, "pred-x");
});

check("activeRecycleLineageConsolidatedAlerts: an event with no managerSessionId is dropped defensively, never crashes", () => {
  const malformed = { ...rlcEv(), managerSessionId: null };
  const alerts = activeRecycleLineageConsolidatedAlerts([malformed], () => true);
  assert.deepEqual(alerts, [], "no predecessor id to key on ⇒ dropped, not surfaced");
});

check("activeRecycleLineageConsolidatedAlerts: an unrelated event kind is ignored", () => {
  const other = { ...rlcEv(), kind: "recycle_fleet_recovered" };
  const alerts = activeRecycleLineageConsolidatedAlerts([other], () => true);
  assert.deepEqual(alerts, [], "a non-matching kind never surfaces here");
});

console.log(`\n${pass} passed`);
