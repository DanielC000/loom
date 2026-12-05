import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card c0990900 — the session page's "why isn't this sending" readout. Three layers:
//   (1) PtyHost.getDrainBlock: one case per drain gate, on a REAL claude Live (seedCanned) whose fields are
//       set to each gate's state, plus the codex branch. Each "blocked" case is paired with the SAME entry
//       un-blocked reading null, so a classifier stuck on one answer cannot pass. Also: precedence (the modal
//       hold outranks busy; busy outranks the gates the drain checks after it), and that the read has NO side
//       effect (an expired human-submit deadline is left for the drain itself to clear).
//   (2) SessionService.peekDrainBlock wraps the reason as { reason } and tolerates a PtyHost without the method.
//   (3) The REST projections: GET /api/sessions rows and GET /api/sessions/:id/queue both carry drainBlock.
// HERMETIC + CLAUDE-FREE: no engine is spawned (seedCanned is an inert in-memory entry); Fastify inject only.
// RUN: pnpm build, then `node test/session-drain-block.mjs` from packages/daemon.
import fs from "node:fs";
import path from "node:path";
import { requireHermeticEnv } from "./_guard.mjs";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";

const TMP = mkdtempManaged("loom-drain-block-");
process.env.LOOM_HOME = TMP;
process.env.LOOM_PORT = "45477";
const sandboxHome = path.join(TMP, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
fs.mkdirSync(path.join(TMP, "logs"), { recursive: true }); // seedCanned opens a per-session log there
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
requireHermeticEnv();

const { PtyHost, HUMAN_COMPOSER_SENDER_ID } = await import("../dist/pty/host.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { Db } = await import("../dist/db.js");
const { buildServer } = await import("../dist/gateway/server.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// ---------- (1) PtyHost.getDrainBlock ----------
const host = new PtyHost({ onOutput() {}, onExit() {}, onBusy() {} });
const ID = "drain-block-s1";
host.seedCanned({ id: ID, cwd: TMP, geometry: { cols: 80, rows: 24 }, bytes: Buffer.from("canned\r\n") });
const live = host.live.get(ID);
check("(1) setup: seedCanned produced a live claude entry", !!live && live.alive === true && live.ready === true);

let seq = 0;
const entry = (over = {}) => ({ id: `m${++seq}`, text: `queued ${seq}`, source: "system", kind: "agent", senderId: "mgr-1", ...over });
// The un-blocked baseline every case starts from and returns to.
const baseline = () => {
  Object.assign(live, {
    ready: true, busy: false, stopping: false, midSessionModal: null, modalCandidate: null, role: null,
    sessionStartObserved: true, anyHookObserved: true, dialogStuckScan: "", startupCycleInFlight: false,
    rateLimited: false, humanSubmitHeldUntil: null, drainHeld: false, composerLen: 0, contextExhausted: false,
  });
  live.pending.splice(0, live.pending.length, entry());
};
const block = () => host.getDrainBlock(ID);

baseline();
check("(1) un-blocked with one queued message → null (the next drain submits)", block() === null);
live.pending.splice(0);
check("(1) nothing queued → null even when busy", (live.busy = true, block() === null));

const CASES = [
  ["starting", () => { live.ready = false; }],
  ["busy", () => { live.busy = true; }],
  ["stopping", () => { live.stopping = true; }],
  ["screen-prompt", () => { live.midSessionModal = { since: Date.now(), signature: "unknown-modal" }; }],
  ["boot-dialog", () => {
    live.role = "worker"; live.sessionStartObserved = false; live.anyHookObserved = false;
    live.dialogStuckScan = "Is this a project you trust?\n❯ 1. Yes, I trust this folder\n  2. No, exit\nEnter to confirm · Esc to cancel";
  }],
  ["boot-mode-cycle", () => { live.startupCycleInFlight = true; }],
  ["rate-limited", () => { live.rateLimited = true; }],
  ["human-submit", () => { live.humanSubmitHeldUntil = Date.now() + 60_000; }],
  ["drain-held", () => { live.drainHeld = true; }],
  ["human-draft", () => { live.composerLen = 7; }],
  ["retry-wait", () => { live.pending.splice(0, live.pending.length, entry({ giveUpHeldUntil: Date.now() + 60_000 })); }],
  ["context-exhausted", () => { live.contextExhausted = true; }],
];
for (const [reason, arm] of CASES) {
  baseline();
  arm();
  const got = block();
  check(`(1) ${reason}: the gate's state is named`, got === reason);
  if (got !== reason) console.log(`      got ${JSON.stringify(got)}`);
  baseline();
  check(`(1) ${reason}: control, the same entry un-blocked reads null`, block() === null);
}

// A modal candidate (detected, hold not yet engaged) on a past-boot detector-role session holds writes too.
baseline();
live.role = "worker";
live.modalCandidate = { since: Date.now(), tail: "", after: "", recent: "", frameReset: false };
check("(1) screen-prompt: a detected modal candidate on a past-boot worker holds writes", block() === "screen-prompt");
live.role = null;
check("(1) screen-prompt control: the same candidate on a role-less session does not", block() === null);

// Context exhausted lets the human's own composer turn through: no block while one is queued.
baseline();
live.contextExhausted = true;
live.pending.push(entry({ source: "human", senderId: HUMAN_COMPOSER_SENDER_ID }));
check("(1) context-exhausted: a queued human composer turn can still drain → null", block() === null);

// Retry-wait only when EVERY entry is held; one eligible entry still drains.
baseline();
live.pending.splice(0, live.pending.length, entry({ giveUpHeldUntil: Date.now() + 60_000 }), entry());
check("(1) retry-wait: one eligible entry behind a held one still drains → null", block() === null);

// Precedence.
baseline();
live.busy = true; live.midSessionModal = { since: Date.now(), signature: "unknown-modal" };
check("(1) precedence: a modal hold outranks busy (a held pane can read busy)", block() === "screen-prompt");
baseline();
live.busy = true; live.composerLen = 3; live.rateLimited = true;
check("(1) precedence: busy outranks the gates the drain checks after it", block() === "busy");
baseline();
live.rateLimited = true; live.composerLen = 3;
check("(1) precedence: rate-limited outranks a raw draft (drain order)", block() === "rate-limited");

// No side effect: an EXPIRED human-submit deadline is not a block, and the read leaves it for the drain.
baseline();
const expired = Date.now() - 1;
live.humanSubmitHeldUntil = expired;
check("(1) expired human-submit deadline → not a block", block() === null);
check("(1) the read did not clear the expired deadline (viewer reads never change delivery state)", live.humanSubmitHeldUntil === expired);
check("(1) the read did not drain the queue", live.pending.length === 1);

// Unknown / dead session.
check("(1) unknown session id → null", host.getDrainBlock("no-such-session") === null);
baseline();
live.alive = false;
check("(1) dead entry → null", block() === null);
live.alive = true;

// Codex branch (a minimal CodexLive: only the fields its drain reads).
const CX = "drain-block-codex";
const codex = { kind: "codex", alive: true, bootReady: true, stopping: false, drainHeld: false, busy: false, pending: [entry()] };
host.liveCodex.set(CX, codex);
check("(1) codex: un-blocked → null", host.getDrainBlock(CX) === null);
for (const [reason, field, value] of [["starting", "bootReady", false], ["stopping", "stopping", true], ["drain-held", "drainHeld", true], ["busy", "busy", true]]) {
  codex[field] = value;
  check(`(1) codex: ${reason}`, host.getDrainBlock(CX) === reason);
  codex[field] = !value;
}
codex.pending.splice(0);
codex.busy = true;
check("(1) codex: nothing queued → null even when busy", host.getDrainBlock(CX) === null);
host.liveCodex.delete(CX);

// ---------- (2) SessionService.peekDrainBlock ----------
const peek = SessionService.prototype.peekDrainBlock;
check("(2) wraps the reason as { reason }", JSON.stringify(peek.call({ pty: { getDrainBlock: () => "human-draft" } }, "x")) === JSON.stringify({ reason: "human-draft" }));
check("(2) null when nothing blocks", peek.call({ pty: { getDrainBlock: () => null } }, "x") === null);
check("(2) tolerates a PtyHost fake without getDrainBlock", peek.call({ pty: {} }, "x") === null);

// ---------- (3) the REST projections ----------
const db = new Db(path.join(TMP, "loom.db"));
const now = new Date().toISOString();
db.insertProject({ id: "p1", name: "Proj", repoPath: TMP, vaultPath: TMP, config: {}, createdAt: now, archivedAt: null, reserved: false });
db.insertAgent({ id: "a1", projectId: "p1", name: "Agent", startupPrompt: "x", position: 0, profileId: null });
for (const id of ["S-blocked", "S-free"]) {
  db.insertSession({
    id, projectId: "p1", agentId: "a1", engineSessionId: null, title: null, cwd: TMP, processState: "live",
    resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: null,
  });
}
const blockById = new Map([["S-blocked", { reason: "rate-limited" }]]);
const sessions = {
  peekPendingMerge: () => undefined,
  gatePhaseForOpId: () => null,
  peekModalHold: () => null,
  peekDrainBlock: (id) => blockById.get(id) ?? null,
};
const pty = { getPendingEntries: (id) => (id === "S-blocked" ? [{ id: "e1", text: "hi", source: "system", kind: "agent" }] : []) };
const app = await buildServer({
  db, pty, sessions, mcp: {}, orchMcp: {}, platformMcp: {}, auditMcp: {}, userAuditMcp: {},
  setupMcp: {}, runMcp: {}, control: {}, usageStatus: {}, requestShutdown: () => {},
});
try {
  await app.ready();
  const rows = (await app.inject({ method: "GET", url: "/api/sessions" })).json();
  const blocked = rows.find((r) => r.id === "S-blocked");
  const free = rows.find((r) => r.id === "S-free");
  check("(3) /api/sessions: a blocked row carries drainBlock", blocked?.drainBlock?.reason === "rate-limited");
  check("(3) /api/sessions: an un-blocked row carries drainBlock: null", free && "drainBlock" in free && free.drainBlock === null);
  const q = (await app.inject({ method: "GET", url: "/api/sessions/S-blocked/queue" })).json();
  check("(3) /queue: pending is unchanged in shape", Array.isArray(q.pending) && q.pending[0]?.id === "e1");
  check("(3) /queue: carries the fresh drainBlock", q.drainBlock?.reason === "rate-limited");
  blockById.set("S-blocked", { reason: "human-draft" });
  const q2 = (await app.inject({ method: "GET", url: "/api/sessions/S-blocked/queue" })).json();
  check("(3) /queue: re-reads the block on every poll (no caching)", q2.drainBlock?.reason === "human-draft");
  const qFree = (await app.inject({ method: "GET", url: "/api/sessions/S-free/queue" })).json();
  check("(3) /queue: null when nothing blocks", qFree.drainBlock === null);
} finally {
  await app.close();
  db.close?.();
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
await finishAndExit(failures === 0 ? 0 : 1);
