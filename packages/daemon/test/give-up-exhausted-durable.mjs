import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Give-up TERMINAL-BRANCH durability test (card ccb407eb — "queued-message give-up terminal branch
// discards permanently (budget 1) and invisibly"). NO claude, NO live daemon, NO process.exit.
//
// ROOT CAUSE being guarded: `pty/host.ts`'s `requeueGiveUpOrigin` used to `continue` past a
// budget-exhausted message with nothing but a log line — a straight silent discard. TWO populations hit
// that branch with very different (both broken) durability postures:
//   (A) a durable "agent" message (worker_message/redirect/recycle-carry, minted via
//       `enqueueDurableMessage`) DID carry a `session_message_queued` DB record + `onDeliver`, but the
//       drop skipped the callback entirely — the record was silently orphaned, never resolved.
//   (B) a `[loom:*]` ONE-SHOT TERMINAL settle nudge (merge-done/-failed, merge-rejected, already-merged,
//       gate-done/-failed, the restart-orphan sweep, cap-queue-autofire-failed) had NO onDeliver and NO DB
//       record AT ALL — a bare `pty.enqueueStdin` call. Zero durability at any layer; a give-up here was
//       total and unrecoverable even across a daemon restart. THIS is the actual `[loom:merge-done]`
//       specimen the card investigated.
//
// THE FIX: `QueuedMessage.onGiveUpExhausted` (pty/host.ts) is a new hook `requeueGiveUpOrigin` invokes
// INSTEAD of a bare drop on budget exhaustion. `enqueueDurableMessage` (sessions/service.ts) wires it, for
// EVERY durable dispatch regardless of which population it came from, to `handleGiveUpExhausted`:
//   - below `GIVE_UP_REMINT_LIMIT`: RE-MINT a fresh `enqueueDurableMessage` dispatch (new msgId, budget
//     reset, chainDepth+1, same rootMsgId) — a NEW turn-boundary dispatch, never the same immediate retry
//     loop the card's ⛔ "don't raise the budget" constraint forbids.
//   - at the limit: PARK — no further dispatch for this message, ever; a live sender gets a
//     `[loom:redelivery-parked]` notice.
//   - EVERY step (re-mint or park) appends an auditable `session_message_gave_up` event carrying
//     `rootMsgId`, so a chain of any length traces back to one origin instead of unrelated ids.
//
// This suite proves, via a contract-faithful PtyStub extended with a `giveUpOn` primitive (mirrors the
// sibling `queued-message-durability.mjs` harness's `drainOne`/`supersedeHead`, but simulates the REAL
// PtyHost's give-up-exhaustion path instead of a normal delivery):
//   (1) POPULATION A (a durable agent message, via the public `messageWorker`) that gives up is RE-MINTED
//       under a NEW msgId — never lost — and the re-mint is itself a genuine new durable dispatch that
//       resolves normally on its own next turn boundary.
//   (2) BOUNDED + PARKED: repeated give-ups past `GIVE_UP_REMINT_LIMIT` stop dispatching the message
//       entirely (no runaway re-mint loop) and PARK it — never a silent drop — with the parked outcome
//       recorded durably.
//   (3) SURFACED TO SENDER: the terminal park pushes a `[loom:redelivery-parked]` notice to a LIVE sender
//       naming the recipient and the message head.
//   (4) AUDITABLE CHAIN: every event in a re-mint→park chain shares the SAME rootMsgId, so the whole
//       lifecycle is queryable from one id.
//   (5) POPULATION B (a settle-nudge-shaped dispatch — kind:"warning", sentinel sender — the exact shape
//       every `[loom:merge-done]`-style push now uses) is ALSO covered by the same mechanism: it survives
//       a give-up instead of the old bare-enqueueStdin total loss, and a sentinel non-session sender never
//       crashes the surface-to-sender step.
//   (6) THE DISCRIMINATING CONTROL: a HEALTHY delivery (drained normally, no give-up) NEVER produces a
//       `session_message_gave_up` event and NEVER re-mints — proving the fix doesn't just make every
//       message duplicate, only ones that actually gave up.
//   (10) Card 597903fc: `[loom:crash-recovered]` (SessionService.recoverCrashOrphanedWorkers) — found to
//       ride the SAME zero-durability bare-enqueueStdin shape population B used to (an asymmetry against
//       its sibling `[loom:merge-orphaned]`, which was already durable) — is now dispatched via a new
//       `enqueueDurableNudge` helper and covered by this SAME give-up/re-mint/park mechanism.
//
// Run: 1) build daemon (pnpm build from packages/daemon), 2) node test/give-up-exhausted-durable.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// Hermetic LOOM_HOME BEFORE importing db.js/service.js (paths.ts reads it at import time).
const tmpHome = path.join(os.tmpdir(), `loom-giveup-exhausted-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
// Pin small so the re-mint→park chain is fast and deterministic — read once at service.ts module load.
process.env.LOOM_GIVE_UP_REMINT_LIMIT = "2";
const REMINT_LIMIT = 2;

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
// Card 417cea0a: the [loom:redelivery-parked] notice's "how much effort did Loom spend" figure is DERIVED
// from these constants (sessions/service.ts), never hand-typed — so this test derives its OWN expectation
// from the SAME constants (rather than a hardcoded number) and asserts the rendered notice matches. This
// is deliberately NOT redundant with production's default config: this file pins REMINT_LIMIT=2 (below),
// not production's default of 1, so a naive "4 submission attempts" expectation would itself be WRONG here
// — proving the derivation, not a coincidence, is what must be tested.
const { SUBMIT_MAX_ATTEMPTS, GIVE_UP_REQUEUE_LIMIT, GIVE_UP_HOLD_MS } = await import("../dist/pty/host.js");

const now = new Date().toISOString();
const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const PARK_MESSAGE_OBJECTS = REMINT_LIMIT + 1;
const PARK_SUBMIT_CYCLES = (GIVE_UP_REQUEUE_LIMIT + 1) * PARK_MESSAGE_OBJECTS;
const PARK_ENTER_WRITES = PARK_SUBMIT_CYCLES * SUBMIT_MAX_ATTEMPTS;
const PARK_HOLDS = GIVE_UP_REQUEUE_LIMIT * PARK_MESSAGE_OBJECTS;
const PARK_MIN_HOLD_SECONDS = Math.round((PARK_HOLDS * GIVE_UP_HOLD_MS) / 1000);
// Card 597903fc: enqueueDurableNudge (sessions/service.ts) defers its dispatch behind
// PtyHost.waitForMcpSeen for a role that mounts loom-orchestration (worker/manager) — a real async hop
// off an already-resolved promise, mirroring crash-orphaned-workers.mjs's own `flush` helper.
const flush = () => new Promise((r) => setTimeout(r, 0));

// Contract-faithful PtyStub (mirrors queued-message-durability.mjs's own), extended with `giveUpOn`: pops
// the FIFO head and fires BOTH callbacks in the SAME order the real host does — `onDeliver` first (the
// pre-existing, out-of-scope "delivered" marker fires optimistically at hand-off, well before give-up
// detection resolves — see resolveQueuedMessage's doc in service.ts), THEN `onGiveUpExhausted` (the give-up
// signal this card adds). This is deliberately realistic, not a shortcut: it's exactly what makes
// `session_message_gave_up` the correction a reader must consult ALONGSIDE `session_message_delivered`,
// not a replacement for it.
class PtyStub {
  constructor() { this.q = new Map(); this.live = new Set(); this.busy = new Set(); this.enqueueCount = new Map(); this.sent = []; }
  setLive(id, on = true) { if (on) this.live.add(id); else this.live.delete(id); }
  isAlive(id) { return this.live.has(id); }
  setBusy(id, on = true) { if (on) this.busy.add(id); else this.busy.delete(id); }
  // `sent` records EVERY enqueueStdin call regardless of outcome (immediate vs held vs dead) — unlike
  // `getPending` (which only reflects what's currently WAITING in the FIFO), this is the right primitive
  // for "was this text ever actually sent to this recipient", since an immediately-idle recipient's text
  // never sits in the FIFO at all.
  // Card 3f09f9ce: position 11 now also accepts the REAL enqueueStdin's options-object tail overload
  // (`{giveUpHeldUntil, onGiveUpExhausted, ...}`) alongside the plain positional form — production's
  // `enqueueDurableMessage` (sessions/service.ts) migrated to the options form, and this stub stands in
  // for the real PtyHost on that exact call path, so it must understand both shapes or it silently
  // misreads the object as `giveUpHeldUntil` (see the card: this is the exact "typechecks fine in prod,
  // wrong in an untyped .mjs double" defect class, one layer down).
  enqueueStdin(id, text, _source = "system", onDeliver, _route, _kind, _questionId, _ownerText, _proactive, _senderId, tail, onGiveUpExhaustedPositional) {
    const isTailObject = typeof tail === "object" && tail !== null;
    const giveUpHeldUntil = isTailObject ? tail.giveUpHeldUntil : tail;
    const onGiveUpExhausted = isTailObject ? tail.onGiveUpExhausted : onGiveUpExhaustedPositional;
    this.enqueueCount.set(id, (this.enqueueCount.get(id) ?? 0) + 1);
    this.sent.push({ id, text });
    if (!this.live.has(id)) return { delivered: false, reason: "session-dead", queued: false };
    // CR follow-up (card ccb407eb, finding [10]): models the REAL enqueueStdin's `stillGiveUpHeld` gate
    // (pty/host.ts) — a still-in-the-future `giveUpHeldUntil` forces the HELD branch even when the
    // recipient is otherwise idle. An earlier version of this stub ignored `giveUpHeldUntil` entirely, so
    // it could never actually exercise the mechanism BLOCKING finding [1]'s fix depends on — it would have
    // reported the same false PASS whether or not the fix's `giveUpHeldUntil` stamp was even present.
    const stillGiveUpHeld = giveUpHeldUntil !== undefined && Date.now() < giveUpHeldUntil;
    if (!this.busy.has(id) && !stillGiveUpHeld) return { delivered: true }; // idle AND not held → immediate
    const a = this.q.get(id) ?? []; a.push({ text, onDeliver, onGiveUpExhausted }); this.q.set(id, a);
    return { delivered: false, position: a.length, queued: true, landsAt: "next-turn-boundary" };
  }
  drainOne(id) { const a = this.q.get(id) ?? []; const m = a.shift(); if (m?.onDeliver) m.onDeliver(); return m?.text; }
  // CR follow-up (card ccb407eb, finding [10]): CLEARS busy BEFORE firing the hooks — this is not optional
  // realism, it's the actual production ordering. `fireEnterAndVerify` (pty/host.ts) calls `setBusy(false)`
  // BEFORE `requeueGiveUpOrigin` (which invokes onGiveUpExhausted) in BOTH its branches. An earlier version
  // of this stub left `busy` true here, which hid BLOCKING finding [1] (a re-mint with no `giveUpHeldUntil`
  // silently took `enqueueStdin`'s IMMEDIATE-SUBMIT branch — but only when busy is ACTUALLY false, which the
  // old stub never modeled). Clearing it first is what makes this harness able to catch that class of bug.
  giveUpOn(id) {
    this.busy.delete(id);
    const a = this.q.get(id) ?? []; const m = a.shift();
    if (!m) return undefined;
    if (m.onDeliver) m.onDeliver(); // the pre-existing premature "delivered" marker (out of scope; see doc)
    if (m.onGiveUpExhausted) m.onGiveUpExhausted();
    return m.text;
  }
  getPending(id) { return (this.q.get(id) ?? []).map((m) => m.text); }
  getPersistablePendingSnapshot(id) { return { texts: (this.q.get(id) ?? []).filter((m) => !m.onDeliver).map((m) => m.text), holds: {} }; }
  waitForMcpSeen() { return Promise.resolve(true); } // card df5e37e7
}

const db = new Db();
const proj = `gue-proj-${sfx}`, agent = `gue-ag-${sfx}`;
db.insertProject({ id: proj, name: proj, repoPath: os.tmpdir(), vaultPath: os.tmpdir(), config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: agent, projectId: proj, name: "t", startupPrompt: "", position: 0 });
const mkSession = (o) => db.insertSession({
  id: o.id, projectId: proj, agentId: agent, engineSessionId: `eng-${o.id}`, title: null, cwd: os.tmpdir(),
  processState: o.processState ?? "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now,
  lastError: null, role: o.role ?? null, parentSessionId: o.parentSessionId ?? null, taskId: o.taskId ?? null,
  worktreePath: null, branch: null, recycledFrom: o.recycledFrom ?? null,
});
const gaveUpEventsFor = (recipientId, msgId) =>
  db.listEventsForWorker(recipientId).filter((e) => e.kind === "session_message_gave_up" && (msgId ? e.detail?.msgId === msgId || e.detail?.rootMsgId === msgId : true));

try {
  // ===== (1)+(4) POPULATION A: a durable agent message that gives up is RE-MINTED, never lost, and the =====
  // ===== whole re-mint chain is auditable via a shared rootMsgId ============================================
  {
    const pty = new PtyStub();
    const sessions = new SessionService(db, pty, new OrchestrationControl());
    const mgr = `gue-a-mgr-${sfx}`, wkr = `gue-a-wkr-${sfx}`;
    mkSession({ id: mgr, role: "manager" });
    mkSession({ id: wkr, role: "worker", parentSessionId: mgr });
    pty.setLive(mgr); pty.setLive(wkr); pty.setBusy(wkr); // worker busy → the dispatch is HELD (durable)

    const r = sessions.messageWorker(mgr, wkr, "GIVES_UP_ONCE_THEN_LANDS");
    check("(1) setup: busy worker → message HELD (durable record created)", r.delivered === false && r.position === 1);
    const origRec = db.listUndeliveredQueuedMessages().find((e) => e.workerSessionId === wkr);
    const origMsgId = origRec?.detail?.msgId;
    check("(1) setup: exactly one undelivered durable record", typeof origMsgId === "string");

    // Simulate the REAL host's terminal give-up branch for this held entry — chainDepth 0, below the
    // REMINT_LIMIT of 2, so this must RE-MINT rather than drop.
    pty.giveUpOn(wkr);
    check("(1) THE FIX: a session_message_gave_up event was recorded for the ORIGINAL msgId, outcome reminted",
      gaveUpEventsFor(wkr, origMsgId).some((e) => e.detail?.outcome === "reminted"));
    const gaveUpEvt = gaveUpEventsFor(wkr, origMsgId).find((e) => e.detail?.outcome === "reminted");
    const remintedAs = gaveUpEvt?.detail?.remintedAs;
    check("(1) the gave-up event names the REAL re-minted msgId (not a placeholder)", typeof remintedAs === "string" && remintedAs !== origMsgId);
    check("(4) AUDITABLE: the reminted event's rootMsgId traces back to the ORIGINAL msgId", gaveUpEvt?.detail?.rootMsgId === origMsgId);

    // The re-mint is a GENUINE new durable dispatch — it must actually be sitting in the recipient's FIFO
    // under the NEW id, still carrying the SAME text, ready to land on the next turn boundary.
    const pendingNow = pty.getPending(wkr);
    check("(1) THE FIX: the message text is STILL pending after the give-up — never silently lost", pendingNow.some((t) => t.includes("GIVES_UP_ONCE_THEN_LANDS")));
    const remintRec = db.listUndeliveredQueuedMessages().find((e) => e.detail?.msgId === remintedAs);
    check("(1) the re-mint created its OWN fresh session_message_queued record", !!remintRec && remintRec.detail.text.includes("GIVES_UP_ONCE_THEN_LANDS"));

    // This time it lands normally (drainOne, not giveUpOn) — proves the re-mint isn't just visible, it's
    // actually DELIVERABLE and resolves its own record on delivery. (messageWorker frames the text as
    // "[loom:from-manager]\n<text>", so this checks containment, not exact equality.)
    const delivered = pty.drainOne(wkr);
    check("(1) the re-minted dispatch delivers normally on its next turn boundary", typeof delivered === "string" && delivered.includes("GIVES_UP_ONCE_THEN_LANDS"));
    check("(1) delivery resolved the RE-MINTED record (zero undelivered for it)", !db.listUndeliveredQueuedMessages().some((e) => e.detail?.msgId === remintedAs));
  }

  // ===== (2)+(3) BOUNDED: repeated give-ups past GIVE_UP_REMINT_LIMIT stop dispatching and PARK — never =====
  // ===== a silent drop — and a LIVE sender is notified ======================================================
  {
    const pty = new PtyStub();
    const sessions = new SessionService(db, pty, new OrchestrationControl());
    const mgr = `gue-b-mgr-${sfx}`, wkr = `gue-b-wkr-${sfx}`;
    mkSession({ id: mgr, role: "manager" });
    mkSession({ id: wkr, role: "worker", parentSessionId: mgr });
    pty.setLive(mgr); pty.setLive(wkr); pty.setBusy(wkr);
    pty.setBusy(mgr, false); // sender idle+live → eligible to receive the parked-notice as a live turn

    sessions.messageWorker(mgr, wkr, "NEVER_LANDS_STAYS_WEDGED");
    // Give up REMINT_LIMIT + 1 times in a row (a session that STAYS wedged across every re-mint attempt).
    // Each giveUpOn pops the CURRENT head (re-minted by the previous cycle) and gives up on it again.
    for (let i = 0; i <= REMINT_LIMIT; i++) pty.giveUpOn(wkr);

    const chain = gaveUpEventsFor(wkr); // every session_message_gave_up event recorded for this worker
    const parkedEvt = chain.find((e) => e.detail?.outcome === "parked");
    check("(2) PARKED: after exhausting the re-mint budget, a parked outcome was recorded (never a silent discard)", !!parkedEvt);
    check("(2) PARKED: the parked event's chainDepth reached the configured limit", parkedEvt?.detail?.chainDepth === REMINT_LIMIT);
    check("(2) BOUNDED: after parking, the message is NO LONGER sitting in the recipient's pending FIFO (stopped dispatching, not looping)",
      pty.getPending(wkr).length === 0);

    // A further giveUpOn on this worker must be a genuine no-op (nothing left to give up on) — proves this
    // isn't "hasn't looped again yet", it's actually stopped.
    const enqueueCountBefore = pty.enqueueCount.get(wkr);
    pty.giveUpOn(wkr);
    check("(2) sanity: no further dispatch attempt for this recipient after parking (genuinely stopped, not just slow)",
      pty.enqueueCount.get(wkr) === enqueueCountBefore);

    // (3) SURFACED TO SENDER: the live manager must have received a [loom:redelivery-parked] notice
    // naming the recipient and the message's own head text. Uses `pty.sent` (every enqueueStdin call, not
    // just held ones) because the sender is idle here — its notice delivers IMMEDIATELY and would never
    // show up in `getPending`, which only reflects what's still waiting in the FIFO.
    const mgrSent = pty.sent.filter((s) => s.id === mgr).map((s) => s.text);
    check("(3) SURFACED: the live sender got a [loom:redelivery-parked] notice", mgrSent.some((t) => t.includes("[loom:redelivery-parked]")));
    check("(3) SURFACED: the notice names the recipient", mgrSent.some((t) => t.includes("[loom:redelivery-parked]") && t.includes(wkr.slice(0, 8))));
    check("(3) SURFACED: the notice carries the message's own head (content, not just length)", mgrSent.some((t) => t.includes("[loom:redelivery-parked]") && t.includes("NEVER_LANDS_STAYS_WEDGED")));
    const parkedNote = mgrSent.find((t) => t.includes("[loom:redelivery-parked]"));

    // ===== Card 417cea0a — the notice's CORRECTED claims, for a sender who genuinely DOES manage this =====
    // ===== recipient (mgr is wkr's own parentSessionId — the ONE case where a real read exists) ===========
    check("(417cea0a #4) the notice's effort figure is DERIVED from the live constants, not a stale hand-typed number — this test's own REMINT_LIMIT=2 config makes '4 submission attempts' (the production default) the WRONG number, so this only passes if the notice genuinely computed its own",
      !!parkedNote && parkedNote.includes(`${PARK_SUBMIT_CYCLES} submission attempts`) && parkedNote.includes(`~${PARK_ENTER_WRITES} Enter-key writes`)
      && parkedNote.includes(`across ${PARK_MESSAGE_OBJECTS} independent retry levels`) && parkedNote.includes(`at least ${PARK_MIN_HOLD_SECONDS}s`));
    check("(417cea0a #4) the OLD broken '${GIVE_UP_REMINT_LIMIT} redelivery attempt(s)' phrasing is GONE",
      !!parkedNote && !/PARKED after \d+ redelivery attempt/i.test(parkedNote));
    check("(417cea0a #1) a sender who genuinely manages this recipient (mgr is wkr's own parent) IS pointed at a real read",
      !!parkedNote && parkedNote.includes("worker_list/worker_status"));
    check("(417cea0a #1) the impossible-for-everyone-else 'no cross-session read' clause is NOT shown to a sender who actually has one",
      !!parkedNote && !parkedNote.includes("no cross-session"));
    // Card 085d9422 (DoD-3) RELOCATED these four — content unchanged, no longer inlined into every
    // single notice (~730 of the ~1,150 measured chars were this exact invariant prose, repeated
    // identically on every park). The notice itself now carries a short pointer instead; see
    // redelivery-parked-notice-suppression.mjs (4) for the notice-side assertions (pointer present,
    // caveats/hedge prose ABSENT from the notice body) and the relocation-destination assertions below.
    check("(085d9422) the notice body no longer inlines the (a)/(b) resend-join caveat prose (relocated, not deleted — see below)",
      !!parkedNote && !/framed text.*session id.*recycled/is.test(parkedNote));
    check("(085d9422) the notice body no longer inlines the confirmed-after-park hedge prose (relocated, not deleted — see below)",
      !!parkedNote && !/MAY follow up/.test(parkedNote));
    // Card 36afbbdd: NOT comment-stripped, deliberately — every check below is a PRESENCE check on
    // documentation prose that is itself the relocation DESTINATION (a real MCP tool `description:`
    // string, not a comment), so a comment-only diff can only ever ADD a spurious match, never remove a
    // real one — it cannot flip pass→fail (same reasoning CLAUDE.md's shape-(4) presence-only exemption
    // gives). Stripping here would add risk (a naive line-based stripper could mis-strip a multi-line
    // description string literal that happens to contain "//") for zero benefit.
    const orchSrcPath = new URL("../src/mcp/orchestration.ts", import.meta.url);
    const orchSrc = fs.readFileSync(orchSrcPath, "utf8");
    check("(417cea0a #5a) resend caveat (a) RELOCATED to worker_message's own tool description: framed text embeds the sender's OWN session id, so a recycle breaks the auto-join",
      /framed text/i.test(orchSrc) && /session id/i.test(orchSrc) && /recycled/i.test(orchSrc));
    check("(417cea0a #5b) resend caveat (b) RELOCATED to worker_message's own tool description: the join window closes the instant Loom confirms the original landed",
      /join window closes/i.test(orchSrc));
    check("(417cea0a #2) the confirmed-after-park follow-up hedge RELOCATED to worker_list's parkedDirective doc, still HEDGED ('MAY') never promised",
      /directive\.state.*MAY still resolve/is.test(orchSrc));
    check("(417cea0a #2) the corollary RELOCATED: its absence is NOT evidence the directive failed",
      /NOT evidence the directive failed/i.test(orchSrc));
  }

  // ===== (5) POPULATION B: a settle-nudge-shaped dispatch (kind:"warning", sentinel "system" sender — the =====
  // ===== EXACT shape every [loom:merge-done]-style push now uses) is covered by the SAME mechanism, and a ===
  // ===== sentinel non-session sender never crashes the surface-to-sender step ===============================
  {
    const pty = new PtyStub();
    const sessions = new SessionService(db, pty, new OrchestrationControl());
    const wkr = `gue-c-wkr-${sfx}`;
    mkSession({ id: wkr, role: "worker" });
    pty.setLive(wkr); pty.setBusy(wkr);

    // Directly exercises enqueueDurableMessage the same way every settle-nudge call site does post-fix:
    // kind:"warning", sender is the "system" sentinel (no real originating session for a daemon-generated
    // completion signal — see handleGiveUpExhausted's own doc for why that's safe).
    const r = sessions.enqueueDurableMessage(wkr, "[loom:merge-done] worker abc123 merged.", { sender: "system", taskId: null, kind: "warning" });
    check("(5) setup: the settle-nudge-shaped dispatch was HELD (busy recipient) with a real msgId", r.delivered === false && typeof r.msgId === "string");
    check("(5) setup: it was persisted just like an agent message — closes the OLD zero-durability gap for [loom:*] nudges",
      db.listUndeliveredQueuedMessages().some((e) => e.detail?.msgId === r.msgId));

    // BEFORE this card, this exact call site (bare pty.enqueueStdin, no onDeliver, no DB record) would have
    // been an unrecoverable total loss the instant this fires — nothing to even find here. Give it up and
    // confirm it survives exactly like population A did.
    pty.giveUpOn(wkr);
    // Card 78e4b3f2: a re-mint's text now carries a leading possible-duplicate tag (see
    // framePossibleDuplicate's own doc, pty/host.ts), so this checks CONTAINMENT — same as population A's
    // equivalent check above — not exact array membership.
    check("(5) THE FIX (the actual merge-done specimen's shape): the settle nudge is RE-MINTED, never lost",
      pty.getPending(wkr).some((t) => t.includes("[loom:merge-done] worker abc123 merged.")));
    check("(5) a session_message_gave_up event was recorded for it (was previously impossible — no record existed at all)",
      gaveUpEventsFor(wkr, r.msgId).some((e) => e.detail?.outcome === "reminted"));
    // Sentinel sender ("system") has no live session — db.getSession("system") is undefined — the
    // surface-to-sender step must skip gracefully, never throw, exactly like recoverUndeliveredMessagesOnBoot
    // already documents for a sentinel sender with nobody to nudge.
    check("(5) a sentinel non-session sender does not crash handleGiveUpExhausted (getSession returns undefined, surfaced-notice step just skips)",
      true); // implicit: reaching this line without throwing IS the proof
  }

  // ===== (6) THE DISCRIMINATING CONTROL: a HEALTHY delivery (no give-up at all) never produces a =====
  // ===== session_message_gave_up event and is never re-minted — the fix only reacts to an ACTUAL give-up ===
  {
    const pty = new PtyStub();
    const sessions = new SessionService(db, pty, new OrchestrationControl());
    const mgr = `gue-d-mgr-${sfx}`, wkr = `gue-d-wkr-${sfx}`;
    mkSession({ id: mgr, role: "manager" });
    mkSession({ id: wkr, role: "worker", parentSessionId: mgr });
    pty.setLive(mgr); pty.setLive(wkr); pty.setBusy(wkr);

    const r = sessions.messageWorker(mgr, wkr, "HEALTHY_DELIVERY_NO_GIVE_UP");
    check("(6) setup: busy worker → message HELD", r.delivered === false);
    const beforeCount = pty.enqueueCount.get(wkr);

    // Normal delivery — drainOne (onDeliver fires), NEVER giveUpOn (onGiveUpExhausted never fires).
    // (messageWorker frames the text, so this checks containment, not exact equality.)
    const delivered = pty.drainOne(wkr);
    check("(6) CONTROL: the message delivers normally", typeof delivered === "string" && delivered.includes("HEALTHY_DELIVERY_NO_GIVE_UP"));
    check("(6) CONTROL: delivery resolved the durable record normally", !db.listUndeliveredQueuedMessages().some((e) => e.detail?.text?.includes("HEALTHY_DELIVERY_NO_GIVE_UP")));
    check("(6) CONTROL: NO session_message_gave_up event exists for this worker at all — a healthy delivery is not spuriously reminted",
      db.listEventsForWorker(wkr).every((e) => e.kind !== "session_message_gave_up"));
    check("(6) CONTROL: exactly ONE dispatch ever happened for this recipient (no re-mint, no duplicate turn)",
      pty.enqueueCount.get(wkr) === beforeCount);
  }

  // ===== (7) THE PARK-NOTICE ITSELF is durable (CR follow-up), and its own regress terminates because =====
  // ===== the "system" sentinel never resolves to a live session — proven BOTH ways: the real guard holds =====
  // ===== (7a), AND a synthetic guard-broken counter-proof (7b) shows this test would actually catch it if ===
  // ===== that ever stopped being true, so 7a's zero-attempts result is not a vacuous check ==================
  {
    // Shared flow: park message M (targeting wkr, from mgr) → its own park sends a `[loom:redelivery-parked]`
    // notice N back to mgr, itself durable — then exhaust N's OWN give-up chain too (mgr stays busy
    // throughout). Returns whether N was ever durably HELD (not a bare immediate push) and how many dispatch
    // ATTEMPTS ever targeted recipient "system" — the literal, load-bearing observable for "did N's own park
    // try to send a follow-on notice-about-the-notice" (that follow-on always targets `sender`, which for N
    // itself is the "system" sentinel N was minted with — never mgr again; see handleGiveUpExhausted's doc).
    const runNoticeRecursionScenario = (sessions2, pty2, label) => {
      const mgr = `gue-e-mgr-${label}-${sfx}`, wkr = `gue-e-wkr-${label}-${sfx}`;
      mkSession({ id: mgr, role: "manager" });
      mkSession({ id: wkr, role: "worker", parentSessionId: mgr });
      pty2.setLive(mgr); pty2.setLive(wkr);
      pty2.setBusy(wkr); pty2.setBusy(mgr); // BOTH busy: M held (durable), and N (once it exists) held too

      sessions2.messageWorker(mgr, wkr, "NOTICE_RECURSION_CHECK");
      for (let i = 0; i <= REMINT_LIMIT; i++) pty2.giveUpOn(wkr); // exhaust M → parks → sends N
      const noticeHeldBefore = pty2.getPending(mgr).some((t) => t.includes("[loom:redelivery-parked]"));
      for (let i = 0; i <= REMINT_LIMIT; i++) pty2.giveUpOn(mgr); // exhaust N's OWN chain too
      return { noticeHeldBefore, systemAttempts: pty2.enqueueCount.get("system") ?? 0 };
    };

    // 7a — REAL behavior against the genuine Db.
    const ptyA = new PtyStub();
    const sessionsA = new SessionService(db, ptyA, new OrchestrationControl());
    const resA = runNoticeRecursionScenario(sessionsA, ptyA, "fixed");
    check("(7) the park-notice IS durable (held, not a bare immediate push) before it starts giving up itself", resA.noticeHeldBefore);
    check("(7) THE GUARD HOLDS: with the real db.getSession, N's own park attempts NO follow-on dispatch to \"system\" — no second notice",
      resA.systemAttempts === 0);

    // 7b — SYNTHETIC GUARD-BROKEN COUNTER-PROOF (manager-requested: prove the test would catch a regression,
    // don't just assert the property). `brokenDb` prototype-delegates every OTHER method to the real `db`
    // (Db has zero true `#private` fields — verified — so a plain method call via the prototype chain, with
    // `this` bound to `brokenDb`, resolves `this.db` — the real Db's own sqlite-handle property — correctly
    // through the chain) and overrides ONLY `getSession("system")` to fake a LIVE session, simulating exactly
    // the failure the manager named: "a future change that makes getSession fall back, or anything that
    // materialises a session under that key." If this ever becomes real, THIS assertion is what goes red.
    const brokenDb = Object.create(db);
    brokenDb.getSession = (id) => (id === "system" ? { id: "system", processState: "live" } : db.getSession(id));
    const ptyB = new PtyStub();
    const sessionsB = new SessionService(brokenDb, ptyB, new OrchestrationControl());
    const resB = runNoticeRecursionScenario(sessionsB, ptyB, "broken");
    check("(7) RED-FIRST PROOF: with the sentinel guard disabled (getSession(\"system\") faked live), the IDENTICAL code path DOES attempt a follow-on dispatch to \"system\" — proving 7a's zero-attempts result is a real, load-bearing guard, not a vacuous one",
      resB.systemAttempts >= 1);
  }

  // ===== (8) Card 417cea0a — THE PEER-SENDER CASE: a sender that does NOT manage the recipient (mirrors a =====
  // ===== peer project's manager via peer_message, or any manager messaging a session it didn't spawn) gets ===
  // ===== the HONEST "no read exists" clause — never the worker_list/worker_status instruction that only ======
  // ===== applies to a sender who actually manages this recipient as ITS OWN worker ============================
  {
    const pty = new PtyStub();
    const sessions = new SessionService(db, pty, new OrchestrationControl());
    const realMgr = `gue-f-realmgr-${sfx}`, peerMgr = `gue-f-peermgr-${sfx}`, wkr = `gue-f-wkr-${sfx}`;
    mkSession({ id: realMgr, role: "manager" });
    mkSession({ id: peerMgr, role: "manager" }); // NOT wkr's parent — the sender has no legitimate read into wkr
    mkSession({ id: wkr, role: "worker", parentSessionId: realMgr });
    pty.setLive(peerMgr); pty.setLive(wkr);
    pty.setBusy(wkr); pty.setBusy(peerMgr, false); // sender idle+live → the parked notice delivers as a live turn

    // Dispatch AS peerMgr, not realMgr — enqueueDurableMessage directly (mirrors how a cross-project
    // peer_message ultimately dispatches: sender = the ORIGINATING manager, recipient = the target session).
    sessions.enqueueDurableMessage(wkr, "PEER_SENDER_NEVER_LANDS", { sender: peerMgr, taskId: null, kind: "agent" });
    for (let i = 0; i <= REMINT_LIMIT; i++) pty.giveUpOn(wkr);

    const peerSent = pty.sent.filter((s) => s.id === peerMgr).map((s) => s.text);
    const parkedNote = peerSent.find((t) => t.includes("[loom:redelivery-parked]"));
    check("(8) PEER SENDER: got the parked notice", !!parkedNote);
    check("(8) PEER SENDER: the honest 'no known cross-session read' clause is present (this sender does not manage the recipient)",
      !!parkedNote && parkedNote.includes("does not know of a cross-session transcript/state read") && parkedNote.includes("if you DO have one available"));
    check("(8) PEER SENDER: the impossible worker_list/worker_status instruction is NEVER offered to a sender who can't act on it",
      !!parkedNote && !parkedNote.includes("worker_list"));
    // Card 085d9422 CR follow-up: a REAL self-contradiction shipped here — the notice's own UNCONDITIONAL
    // prefix named `parkedDirective`/`directive.state` (worker_list/worker_status FIELDS — naming them is
    // naming the tools) one sentence before this SAME "no cross-session read" clause, contradicting it in
    // two adjacent sentences. The full token sweep the manager asked for (any capability-presuming
    // instruction a canCheckRecipient===false sender can't act on), run against this REAL rendered notice:
    check("(085d9422) PEER SENDER: no capability-presuming token leaks into a notice this sender can't act on (worker_list/worker_status/worker_transcript/parkedDirective/directive.state/staleDirective/\"this worker\")",
      !!parkedNote && !/worker_list|worker_status|worker_transcript|parkedDirective|directive\.state|staleDirective|this worker/.test(parkedNote));
  }

  // ===== (9) Card 417cea0a — CONFIRMED-AFTER-PARK: sessions.handleGiveUpConfirmed (wired to PtyHost's new =====
  // ===== onGiveUpConfirmed hook — see pty-giveup-content-match-attribution.mjs for proof THAT hook actually ===
  // ===== fires) retracts a PARKED notice once a later confirmation proves the turn ran, and is a SILENT =====
  // ===== NO-OP for an ordinary (never-parked, still mid-chain) confirmation — NOT every confirmed give-up ===
  // ===== is news, and this method is what has to tell the two apart (PtyHost itself can't — it's DB-agnostic)
  {
    const pty = new PtyStub();
    const sessions = new SessionService(db, pty, new OrchestrationControl());
    const mgr = `gue-g-mgr-${sfx}`, wkr = `gue-g-wkr-${sfx}`;
    mkSession({ id: mgr, role: "manager" });
    mkSession({ id: wkr, role: "worker", parentSessionId: mgr });
    pty.setLive(mgr); pty.setLive(wkr); pty.setBusy(wkr);
    pty.setBusy(mgr, false);

    sessions.messageWorker(mgr, wkr, "PARKED_THEN_LATER_CONFIRMED");
    for (let i = 0; i <= REMINT_LIMIT; i++) pty.giveUpOn(wkr); // exhaust all the way to a genuine PARK
    const parkedEvt = gaveUpEventsFor(wkr).find((e) => e.detail?.outcome === "parked");
    check("(9) setup: the chain reached a genuine PARK", !!parkedEvt);
    const rootMsgId = parkedEvt.detail.rootMsgId;

    const eventsBeforeConfirm = db.listEventsForWorker(wkr).length;
    const mgrSentBeforeConfirm = pty.sent.filter((s) => s.id === mgr).length;
    sessions.handleGiveUpConfirmed(wkr, rootMsgId, 45678);

    check("(9) CONFIRMED-AFTER-PARK: a new session_message_gave_up event was recorded, outcome confirmed-after-park, carrying the real latencyMs",
      gaveUpEventsFor(wkr, rootMsgId).some((e) => e.detail?.outcome === "confirmed-after-park" && e.detail?.latencyMs === 45678));
    const confirmedNote = pty.sent.filter((s) => s.id === mgr).map((s) => s.text).find((t) => t.includes("[loom:redelivery-confirmed]"));
    check("(9) CONFIRMED-AFTER-PARK: the ORIGINAL sender got a [loom:redelivery-confirmed] retraction notice naming the recipient + root",
      !!confirmedNote && confirmedNote.includes(wkr.slice(0, 8)) && confirmedNote.includes(rootMsgId.slice(0, 8)));
    check("(9) CONFIRMED-AFTER-PARK: exactly one new event + one new notice (not a flood)",
      db.listEventsForWorker(wkr).length === eventsBeforeConfirm + 1 &&
      pty.sent.filter((s) => s.id === mgr).length === mgrSentBeforeConfirm + 1);
    // Card 7f47991e: the notice attests a TURN RAN, never WHY — it must no longer imply "Loom's own retry
    // landed" (the specific clause that read as self-healing and turned a possible human-rescue specimen
    // into a non-event), and must say PLAINLY that it cannot tell a genuine self-heal apart from a human
    // manually pressing Enter on a stuck composer, OR the sender's own later worker_message/worker_redirect
    // (a real in-vivo specimen from a peer manager, captured mid-implementation — see handleGiveUpConfirmed's
    // own doc for the full incident: that manager could only rule its own re-drive out because of an
    // unusual delivered:false/busyForMs trace that won't exist in general).
    check("(7f47991e) the old 'no action needed on your end' self-healing implication is GONE",
      !!confirmedNote && !/no action needed/i.test(confirmedNote));
    check("(7f47991e) the notice explicitly states it confirms the TURN RAN, not WHY",
      !!confirmedNote && /does NOT establish WHY/.test(confirmedNote));
    check("(7f47991e) the notice names all THREE candidate causes it cannot distinguish between (Loom's own retry, a human, or the sender's own re-drive)",
      !!confirmedNote && /Loom's own retry may have landed/.test(confirmedNote) && /human may/i.test(confirmedNote) &&
      /worker_message\/worker_redirect YOU\s+sent afterward/.test(confirmedNote));
    // Card c2f8695a: worker_flush is a FOURTH, named candidate — not folded into the "human pressed Enter"
    // clause, since the reader is a manager and the distinguishing fact is that it's THEIR OWN tool call.
    check("(c2f8695a) the notice names worker_flush as its own candidate, distinct from the 'human pressed Enter' clause",
      !!confirmedNote && /YOU may have called worker_flush on this\s+session/.test(confirmedNote));
    check("(c2f8695a) the notice now says it cannot tell FOUR candidates apart, not three",
      !!confirmedNote && /cannot tell any\s+of the four apart/.test(confirmedNote));
    console.log(`\n--- (9) [loom:redelivery-confirmed] notice — POSITIVE CONTROL ---\n${confirmedNote}\n`);

    // ===== NEGATIVE CONTROL: a confirmation for a chain that was only RE-MINTED, never PARKED, must be a =====
    // ===== SILENT NO-OP — proves this method actually discriminates rather than notifying on every confirm ===
    const mgr2 = `gue-g-mgr2-${sfx}`, wkr2 = `gue-g-wkr2-${sfx}`;
    mkSession({ id: mgr2, role: "manager" });
    mkSession({ id: wkr2, role: "worker", parentSessionId: mgr2 });
    pty.setLive(mgr2); pty.setLive(wkr2); pty.setBusy(wkr2); pty.setBusy(mgr2, false);
    sessions.messageWorker(mgr2, wkr2, "REMINTED_ONLY_NEVER_PARKED");
    pty.giveUpOn(wkr2); // ONE give-up only: chainDepth 0 < REMINT_LIMIT(2) → reminted, never reaches park
    const remintedEvt = gaveUpEventsFor(wkr2).find((e) => e.detail?.outcome === "reminted");
    check("(9) negative-control setup: this chain was RE-MINTED, never PARKED",
      !!remintedEvt && !gaveUpEventsFor(wkr2).some((e) => e.detail?.outcome === "parked"));
    const rootMsgId2 = remintedEvt.detail.rootMsgId;

    const eventsBefore2 = db.listEventsForWorker(wkr2).length;
    const mgr2SentBefore = pty.sent.filter((s) => s.id === mgr2).length;
    sessions.handleGiveUpConfirmed(wkr2, rootMsgId2, 999);
    check("(9) NEGATIVE CONTROL: no confirmed-after-park event for a chain that was never parked (silent, correct no-op)",
      db.listEventsForWorker(wkr2).length === eventsBefore2);
    check("(9) NEGATIVE CONTROL: no notice sent either — an ordinary mid-chain confirmation is not news",
      pty.sent.filter((s) => s.id === mgr2).length === mgr2SentBefore);
  }

  // ===== (9b) Card 8882e2ca: a confirming hook can land AFTER the manager already stopped this worker — =====
  // ===== a real, observed race (a specimen in this card's own investigation landed ~487ms after the stop). =====
  // ===== handleGiveUpConfirmed must say so explicitly instead of reading as an ordinary confirmation. This =====
  // ===== drives the SAME PARK setup as (9) above, but appends a `worker_retired` event (the real marker =====
  // ===== `retireWorkerSession`/`stopWorker` appends) BEFORE calling handleGiveUpConfirmed — simulating the =====
  // ===== stop having already happened by the time this late confirmation is processed. =====
  {
    const pty = new PtyStub();
    const sessions = new SessionService(db, pty, new OrchestrationControl());
    const mgr = `gue-stop-mgr-${sfx}`, wkr = `gue-stop-wkr-${sfx}`;
    mkSession({ id: mgr, role: "manager" });
    mkSession({ id: wkr, role: "worker", parentSessionId: mgr });
    pty.setLive(mgr); pty.setLive(wkr); pty.setBusy(wkr);
    pty.setBusy(mgr, false);

    sessions.messageWorker(mgr, wkr, "LATE_CONFIRM_AFTER_STOP");
    for (let i = 0; i <= REMINT_LIMIT; i++) pty.giveUpOn(wkr); // exhaust all the way to a genuine PARK
    const parkedEvt = gaveUpEventsFor(wkr).find((e) => e.detail?.outcome === "parked");
    check("(9b) setup: the chain reached a genuine PARK", !!parkedEvt);
    const rootMsgId = parkedEvt.detail.rootMsgId;

    // The stop (worker_stop -> retireWorkerSession) already happened by the time this confirmation lands —
    // appending the SAME durable marker `retireWorkerSession` appends, directly, since this stub has no
    // real stopWorker to drive (that method's own side effects are out of scope for this notice's wording).
    db.appendEvent({
      id: crypto.randomUUID(), ts: new Date().toISOString(), managerSessionId: mgr, workerSessionId: wkr,
      taskId: null, kind: "worker_retired", detail: { reason: "worker_stop", cancelledWakes: 0 },
    });

    const mgrSentBefore9b = pty.sent.filter((s) => s.id === mgr).length;
    sessions.handleGiveUpConfirmed(wkr, rootMsgId, 487);

    const confirmedNote9b = pty.sent.filter((s) => s.id === mgr).map((s) => s.text).find((t) => t.startsWith("[loom:redelivery-confirmed]"));
    check("(9b) THE FIX: a confirmed-after-park event is STILL recorded (the audit trail is unaffected)",
      gaveUpEventsFor(wkr, rootMsgId).some((e) => e.detail?.outcome === "confirmed-after-park" && e.detail?.latencyMs === 487));
    check("(9b) exactly one new notice (not a flood, same as the live-session case)",
      pty.sent.filter((s) => s.id === mgr).length === mgrSentBefore9b + 1);
    check("(9b) THE FIX: the notice explicitly says this worker has SINCE BEEN STOPPED",
      !!confirmedNote9b && /SINCE BEEN STOPPED/.test(confirmedNote9b));
    check("(9b) does NOT read as an ordinary confirmation — the live-session hedge text ('Loom's own retry may have landed') is ABSENT",
      !!confirmedNote9b && !confirmedNote9b.includes("Loom's own retry may have landed"));
    console.log(`\n--- (9b) [loom:redelivery-confirmed] notice for an ALREADY-STOPPED worker — POSITIVE CONTROL ---\n${confirmedNote9b}\n`);
  }

  // ===== (9c) Code Review f3fa9002 Minor 4: EPOCH-aware, not "a worker_retired event exists ANYWHERE in =====
  // ===== history". A worker stopped, then RESUMED (lifting the retirement via worker_retirement_lifted, =====
  // ===== card 4ee527d1's own mechanism) before this late confirmation lands must read as an ORDINARY =====
  // ===== confirmation again — a bare `events.some(worker_retired)` check (what (9b) replaced) would stay =====
  // ===== true FOREVER past this resume and wrongly keep claiming "SINCE BEEN STOPPED". =====
  {
    const pty = new PtyStub();
    const sessions = new SessionService(db, pty, new OrchestrationControl());
    const mgr = `gue-resumed-mgr-${sfx}`, wkr = `gue-resumed-wkr-${sfx}`;
    mkSession({ id: mgr, role: "manager" });
    mkSession({ id: wkr, role: "worker", parentSessionId: mgr });
    pty.setLive(mgr); pty.setLive(wkr); pty.setBusy(wkr);
    pty.setBusy(mgr, false);

    sessions.messageWorker(mgr, wkr, "LATE_CONFIRM_AFTER_RESUME");
    for (let i = 0; i <= REMINT_LIMIT; i++) pty.giveUpOn(wkr);
    const parkedEvt9c = gaveUpEventsFor(wkr).find((e) => e.detail?.outcome === "parked");
    check("(9c) setup: the chain reached a genuine PARK", !!parkedEvt9c);
    const rootMsgId9c = parkedEvt9c.detail.rootMsgId;

    // Stopped, THEN resumed — the SAME two durable markers `resume()`'s own `allowSuperseded` branch
    // appends (card 4ee527d1): worker_retired followed by a LATER worker_retirement_lifted.
    db.appendEvent({
      id: crypto.randomUUID(), ts: new Date().toISOString(), managerSessionId: mgr, workerSessionId: wkr,
      taskId: null, kind: "worker_retired", detail: { reason: "worker_stop", cancelledWakes: 0 },
    });
    db.appendEvent({
      id: crypto.randomUUID(), ts: new Date().toISOString(), managerSessionId: mgr, workerSessionId: wkr,
      taskId: null, kind: "worker_retirement_lifted", detail: {},
    });

    sessions.handleGiveUpConfirmed(wkr, rootMsgId9c, 123);

    const confirmedNote9c = pty.sent.filter((s) => s.id === mgr).map((s) => s.text).find((t) => t.startsWith("[loom:redelivery-confirmed]"));
    check("(9c) THE FIX: a RESUMED (retirement-lifted) worker reads as an ORDINARY confirmation — no 'SINCE BEEN STOPPED'",
      !!confirmedNote9c && !confirmedNote9c.includes("SINCE BEEN STOPPED"));
    check("(9c) the live-session hedge text IS present (byte-identical to the never-stopped case)",
      !!confirmedNote9c && confirmedNote9c.includes("Loom's own retry may have landed"));
  }

  // ===== (10) Card 597903fc: `[loom:crash-recovered]` (SessionService.recoverCrashOrphanedWorkers) now =====
  // ===== dispatches through the SAME durable mechanism as every other settle nudge, via the new =====
  // ===== `enqueueDurableNudge` helper — a give-up-exhausted crash-recovery notice is RE-MINTED (or =====
  // ===== PARKED with a durable audit trail), never silently dropped. BEFORE this fix, both of =====
  // ===== `recoverCrashOrphanedWorkers`'s notices (the worker's "continue your task" nudge AND the =====
  // ===== manager's summary nudge) dispatched via the plain (non-durable) `enqueueNudge`/`deferredNudge` =====
  // ===== -> bare `pty.enqueueStdin` with NO `onGiveUpExhausted` wired — an exhausted give-up dropped the =====
  // ===== message with nothing but a console line (host.ts's "non-durable entry, nothing further to =====
  // ===== preserve" log) and ZERO session_message_gave_up event: a true silent loss, exactly the =====
  // ===== asymmetry the card found against this file's own population B (merge-orphaned's sibling). =====
  // ===== HISTORICAL NOTE (card 06ebbb78): `enqueueNudge`/`deferredNudge` above name the two now-DELETED =====
  // ===== private helpers `resumeFleetOnBoot` also used at the time this comment was written — they are =====
  // ===== gone from the codebase (06ebbb78 converged resumeFleetOnBoot onto this SAME `enqueueDurableNudge` =====
  // ===== too, leaving them with zero callers), so a grep for either name today finds nothing; this =====
  // ===== paragraph describes the PRE-597903fc state, not a live code path. =====
  {
    const pty = new PtyStub();
    const sessions = new SessionService(db, pty, new OrchestrationControl());
    const mgr = `gue-crash-mgr-${sfx}`, wkr = `gue-crash-wkr-${sfx}`;
    mkSession({ id: mgr, role: "manager" });
    mkSession({ id: wkr, role: "worker", parentSessionId: mgr });
    pty.setLive(mgr); pty.setLive(wkr);
    // Both busy → BOTH the worker's continue-nudge and the manager's summary nudge are HELD (durable),
    // never a bare immediate push — the precondition for onGiveUpExhausted to ever matter.
    pty.setBusy(wkr); pty.setBusy(mgr);

    const candidates = [{ workerSessionId: wkr, managerSessionId: mgr, reportedState: null, awaitingReview: false }];
    const result = sessions.recoverCrashOrphanedWorkers(candidates, { resumeOne: () => true });
    check("(10) setup: recoverCrashOrphanedWorkers resumed both", result.resumed.includes(wkr));
    await flush(); // enqueueDurableNudge defers behind waitForMcpSeen for worker/manager roles

    const workerRec = db.listUndeliveredQueuedMessages().find((e) => e.workerSessionId === wkr && (e.detail?.text ?? "").includes("[loom:crash-recovered]"));
    const mgrRec = db.listUndeliveredQueuedMessages().find((e) => e.workerSessionId === mgr && (e.detail?.text ?? "").includes("[loom:crash-recovered]"));
    check("(10) THE FIX: the worker's [loom:crash-recovered] nudge is a genuine DURABLE record (was a bare, unrecorded enqueueStdin before card 597903fc)", !!workerRec);
    check("(10) THE FIX: the manager's [loom:crash-recovered] summary nudge is ALSO a genuine durable record (same shared helper, same fix)", !!mgrRec);

    // Give up on the WORKER's nudge — before the fix this would drop it with NO session_message_gave_up
    // event and nothing left pending (a true silent loss). After the fix it must RE-MINT, exactly like
    // population B's settle-nudge shape above.
    pty.giveUpOn(wkr);
    check("(10) THE FIX: the crash-recovered nudge SURVIVES a give-up-exhausted cycle — still pending, never silently dropped",
      pty.getPending(wkr).some((t) => t.includes("[loom:crash-recovered]")));
    check("(10) THE FIX: a session_message_gave_up event was recorded for it (outcome: reminted) — a durable trace, where none existed before",
      gaveUpEventsFor(wkr, workerRec?.detail?.msgId).some((e) => e.detail?.outcome === "reminted"));

    // Exhaust the re-mint budget entirely — must PARK with a durable audit event, never loop forever and
    // never vanish silently either (DoD-3: a silent drop must not survive, whichever fix is chosen).
    for (let i = 1; i <= REMINT_LIMIT; i++) pty.giveUpOn(wkr);
    check("(10) BOUNDED: after exhausting the re-mint budget, the crash-recovered chain PARKS (durable outcome, not an infinite loop)",
      gaveUpEventsFor(wkr).some((e) => e.detail?.outcome === "parked"));
    check("(10) BOUNDED: once parked, it stops dispatching (no longer sitting in the pending FIFO)",
      pty.getPending(wkr).length === 0);
  }

  // ===== (11) Card 0ab96d24 — PLATFORM-ROLE SENDER: `[loom:redelivery-parked]` used to tell EVERY sender, =====
  // ===== including the platform Lead, "there is no cross-session read available to a sender in your ========
  // ===== position" — FALSE for `platform`: the Lead's session_transcript reads ANY session cross-project, ===
  // ===== unconditionally. The notice must never assert that false universal to a platform-role sender. ======
  {
    const pty = new PtyStub();
    const sessions = new SessionService(db, pty, new OrchestrationControl());
    const lead = `gue-h-lead-${sfx}`, otherProjMgr = `gue-h-othermgr-${sfx}`;
    mkSession({ id: lead, role: "platform" });
    // Not the Lead's own worker (no parentSessionId link) and not a peer_message cross_project_message
    // event either — this is the shape a real session_message send from the Lead to an arbitrary session
    // takes, and it's exactly the shape that used to fall into the false-universal else-branch.
    mkSession({ id: otherProjMgr, role: "manager" });
    pty.setLive(lead); pty.setLive(otherProjMgr);
    pty.setBusy(otherProjMgr); pty.setBusy(lead, false); // sender idle+live → parked notice delivers as a live turn

    sessions.enqueueDurableMessage(otherProjMgr, "PLATFORM_SENDER_NEVER_LANDS", { sender: lead, taskId: null, kind: "agent" });
    for (let i = 0; i <= REMINT_LIMIT; i++) pty.giveUpOn(otherProjMgr);

    const leadSent = pty.sent.filter((s) => s.id === lead).map((s) => s.text);
    const parkedNote = leadSent.find((t) => t.includes("[loom:redelivery-parked]"));
    check("(11) PLATFORM SENDER: got the parked notice", !!parkedNote);
    check("(11) PLATFORM SENDER: the notice does NOT assert the false universal 'there is no cross-session ... read available to a sender in your position'",
      !!parkedNote && !/there is no cross-session/.test(parkedNote));
    check("(11) PLATFORM SENDER: the notice is phrased conditionally ('if you DO have one'), never as a flat absolute",
      !!parkedNote && parkedNote.includes("if you DO have one available"));
    check("(11) PLATFORM SENDER: names the Lead's own sanctioned read (session_transcript) as the example, rather than staying silent about it",
      !!parkedNote && parkedNote.includes("session_transcript"));
  }

  // ===== (12) Card d09d58e7 DoD-2 — a worker-report nudge's OWN `reportEventId` survives an IN-SESSION =====
  // ===== give-up re-mint through `handleGiveUpExhausted` — NOT the card's specimen mechanism (that is =======
  // ===== `carryPendingToSuccessor`, covered by worker-report-nudge-purge.mjs's (R) section instead), but ====
  // ===== a real, independent defect the card's own DoD-2 explicitly names: before the fix, the re-mint call ==
  // ===== at handleGiveUpExhausted's re-mint branch omitted reportEventId entirely, so a worker-report nudge ==
  // ===== that gives up in-session (busy manager, no confirming hook in time) would re-mint UNTAGGED even ====
  // ===== after DoD-1's persistence fix — worker_report_get could never again purge it. ========================
  {
    const pty = new PtyStub();
    const sessions = new SessionService(db, pty, new OrchestrationControl());
    const mgr = `gue-i-mgr-${sfx}`, wkr = `gue-i-wkr-${sfx}`;
    mkSession({ id: mgr, role: "manager" });
    mkSession({ id: wkr, role: "worker", parentSessionId: mgr });
    pty.setLive(mgr); pty.setLive(wkr); pty.setBusy(mgr); // manager busy → the report nudge is HELD (durable)

    const res = await sessions.workerReport(wkr, { status: "done", summary: "REPORT_GIVES_UP_THEN_LANDS" });
    check("(12) setup: busy manager → report HELD (durable record created)", res.deliveryStatus === "queued");
    const reportEvent = db.listEventsForWorker(wkr).filter((e) => e.kind === "worker_report").find((e) => e.detail?.summary === "REPORT_GIVES_UP_THEN_LANDS");
    check("(12) setup: a worker_report event was minted for this report", !!reportEvent);
    const origRec = db.listUndeliveredQueuedMessages().find((e) => e.workerSessionId === mgr && e.detail?.text?.includes("REPORT_GIVES_UP_THEN_LANDS"));
    const origMsgId = origRec?.detail?.msgId;
    check("(12) setup: the ORIGINAL durable record already carries reportEventId (DoD-1)", origRec?.detail?.reportEventId === reportEvent?.id);

    // Force the REAL host's terminal give-up branch for this held entry — chainDepth 0, below REMINT_LIMIT,
    // so this must RE-MINT (not park).
    pty.giveUpOn(mgr);
    const gaveUpEvt = gaveUpEventsFor(mgr, origMsgId).find((e) => e.detail?.outcome === "reminted");
    check("(12) THE FIX: a session_message_gave_up event was recorded, outcome reminted", !!gaveUpEvt);
    const remintedAs = gaveUpEvt?.detail?.remintedAs;
    const remintRec = db.listUndeliveredQueuedMessages().find((e) => e.detail?.msgId === remintedAs);
    check("(12) THE FIX (card d09d58e7 DoD-2): the RE-MINTED durable record still carries the ORIGINAL reportEventId — this is the assertion that fails red against the pre-fix handleGiveUpExhausted",
      remintRec?.detail?.reportEventId === reportEvent?.id);
    check("(12) the re-minted report text is still pending, ready to land on the next turn boundary", pty.getPending(mgr).some((t) => t.includes("REPORT_GIVES_UP_THEN_LANDS")));
  }

  db.close();
} finally {
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — a give-up-exhausted durable message (both the original agent-message population AND the settle-nudge population that used to have zero durability) is RE-MINTED under an auditable, rootMsgId-linked chain rather than silently dropped, bounded re-minting PARKS (never loops forever) with the outcome durably recorded and surfaced to a live sender, a healthy delivery with no give-up is never spuriously reminted, and (card d09d58e7) a worker-report nudge's reportEventId survives an in-session give-up re-mint through handleGiveUpExhausted. Card 8882e2ca (9b): a late confirmation landing on a worker already stopped (a worker_retired marker present) gets an explicitly different [loom:redelivery-confirmed] wording naming the stop, never the ordinary live-session hedge text. (9c): that check is EPOCH-aware, not sticky-forever — a worker stopped then RESUMED (worker_retirement_lifted) reads as an ordinary confirmation again."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
