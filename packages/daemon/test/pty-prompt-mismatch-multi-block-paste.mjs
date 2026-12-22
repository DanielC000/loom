// A long prompt that the engine reports back as SEVERAL consecutive `<pasted_content id>` blocks.
//
// Before this change `PASTED_CONTENT_WRAP_RE` knew only ONE block, so an N-block echo of an intact delivery
// fell through to the unmatched/"possible LOSS ... consider resending" path. Now the bodies of ALL
// consecutive blocks are concatenated and compared exactly like the single-block path (as-is / trimEnd /
// forward-escaped), and the unmatched sender notice carries an integrity verdict
// ("Received turn contains the intended text: yes|no|unknown") with the resend advice kept unless "yes".
//
// SPECIMEN PROVENANCE: no real multi-block echo specimen was available — the block structure here (the
// single-block wrap repeated, bodies split at 1024-char chunk boundaries, joined with NO separator) is built
// from the documented single-block wrap format. The engine's real split points / separators are UNVERIFIED.
//
// Real PtyHost state machine + a FAKE pty (createPty seam); SessionService half uses a stub pty. No daemon.
// RUN: node test/pty-prompt-mismatch-multi-block-paste.mjs (build first: pnpm build in packages/daemon).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-mb-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
delete process.env.LOOM_LOG_MESSAGE_CONTENT;

const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

class TestPtyHost extends createSeamHost(PtyHost) {
  createPty(opts) {
    const base = super.createPty(opts);
    return { ...base, write: () => {} };
  }
}
const pushed = [];
const events = {
  onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {},
  onPromptMismatchUnmatched(sid, info) { pushed.push({ sid, info }); },
};
const host = new TestPtyHost(events);

function newSession(name) {
  const sid = `sess-${name}`;
  host.spawn({ sessionId: sid, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  host.deliverHook(sid, { hook_event_name: "SessionStart" });
  return sid;
}
function captureLog(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (msg) => { if (typeof msg === "string") lines.push(msg); };
  try { fn(); } finally { console.log = orig; }
  return lines;
}
const block = (id, body) => `\n\n<pasted_content id="${id}">\n${body}\n</pasted_content id="${id}">\n`;
const chunks = (s, n) => { const out = []; for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n)); return out; };

// A 2500-char kickoff-like text with no repeating period-1024 structure, ending in non-whitespace.
const INTENDED = Array.from({ length: 2500 }, (_, i) => String.fromCharCode(97 + ((i * 7 + (i >> 3)) % 26))).join("").slice(0, 2499) + "Z";
const [p1, p2, p3] = chunks(INTENDED, 1024);
check("setup: the fixture splits into exactly 3 bodies that rejoin to INTENDED", [p1, p2, p3].length === 3 && p1 + p2 + p3 === INTENDED);

const armLines = (lines) => lines.filter((l) => l.startsWith("[prompt-mismatch-arm] "));
const detectedLines = (lines) => lines.filter((l) => l.startsWith("[prompt-mismatch] "));

function run(name, intended, reported) {
  const sid = newSession(name);
  host.enqueueStdin(sid, intended);
  pushed.length = 0;
  const lines = captureLog(() => { host.deliverHook(sid, { hook_event_name: "UserPromptSubmit", prompt: reported }); });
  return { sid, lines, push: pushed.find((p) => p.sid === sid)?.info };
}

try {
  // ===== SPECIMEN: a 3-block split of an intact delivery is recognized — no mismatch arm, no push. =====
  {
    const reported = block("a1b2", p1) + block("c3d4", p2) + block("e5f6", p3);
    const r = run("ThreeBlockIntact", INTENDED, reported);
    check("specimen: 3-block intact delivery raises NO [prompt-mismatch-arm]", armLines(r.lines).length === 0);
    check("specimen: nothing is pushed to the sender as a possible loss", r.push === undefined);
    check("specimen: the live session has no unmatched capture", host.getLastMismatchUnmatched(r.sid) === null);
  }

  // ===== trimEnd arm: intended ends in whitespace, the engine trims it off the last body. =====
  {
    const intendedWs = INTENDED + "\n";
    const reported = block("a1b2", p1) + block("c3d4", p2) + block("e5f6", p3);
    const r = run("ThreeBlockTrimEnd", intendedWs, reported);
    check("trimEnd: trailing-whitespace intended still recognized across 3 blocks", armLines(r.lines).length === 0 && r.push === undefined);
  }

  // ===== NEGATIVE CONTROL 1: one block missing (middle) — must stay loud, verdict "no". =====
  {
    const reported = block("a1b2", p1) + block("e5f6", p3);
    const r = run("MissingMiddleBlock", INTENDED, reported);
    check("neg1: missing middle block IS still classified (arm fires)", armLines(r.lines).length === 1);
    check("neg1: it is pushed to the sender", r.push !== undefined);
    check("neg1: verdict is exactly \"no\" — a real loss is never turned benign", r.push?.intendedTextInReport === "no");
  }

  // ===== NEGATIVE CONTROL 2: last block truncated by one char. =====
  {
    const reported = block("a1b2", p1) + block("c3d4", p2) + block("e5f6", p3.slice(0, -1));
    const r = run("TruncatedLastBlock", INTENDED, reported);
    check("neg2: truncated last block stays loud with verdict \"no\"", armLines(r.lines).length === 1 && r.push?.intendedTextInReport === "no");
  }

  // ===== NEGATIVE CONTROL 3: blocks out of order. =====
  {
    const reported = block("a1b2", p2) + block("c3d4", p1) + block("e5f6", p3);
    const r = run("OutOfOrderBlocks", INTENDED, reported);
    check("neg3: reordered blocks stay loud with verdict \"no\"", armLines(r.lines).length === 1 && r.push?.intendedTextInReport === "no");
  }

  // ===== NEGATIVE CONTROL 4: stray non-whitespace text between blocks is not a multi-block shape. =====
  {
    const reported = block("a1b2", p1) + "STRAY" + block("c3d4", p2) + block("e5f6", p3);
    const r = run("StrayBetweenBlocks", INTENDED, reported);
    check("neg4: stray text between blocks is NOT recognized (arm fires)", armLines(r.lines).length === 1);
    check("neg4: verdict is \"unknown\" (shape not understood), never \"yes\"", r.push?.intendedTextInReport === "unknown");
  }

  // ===== NEGATIVE CONTROL 5: mismatched id on a block's close tag (unterminated block). =====
  {
    const bad = `\n\n<pasted_content id="zz99">\n${p2}\n</pasted_content id="other">\n`;
    const reported = block("a1b2", p1) + bad + block("e5f6", p3);
    const r = run("MismatchedCloseId", INTENDED, reported);
    check("neg5: mismatched close id is NOT recognized and never yields \"yes\"", armLines(r.lines).length === 1 && r.push?.intendedTextInReport !== "yes");
  }

  // ===== "yes" verdict: blocks carry the whole intended text PLUS an extra trailing block => not an exact
  // ===== match (stays loud) but the sender is told the intended text IS present. =====
  {
    const extra = "X".repeat(300);
    const reported = block("a1b2", p1) + block("c3d4", p2) + block("e5f6", p3) + block("g7h8", extra);
    const r = run("ExtraTrailingBlock", INTENDED, reported);
    check("yes: extra trailing block is not an exact match (arm fires)", armLines(r.lines).length === 1);
    check("yes: verdict is \"yes\" — joined bodies contain the whole intended text", r.push?.intendedTextInReport === "yes");
  }

  // ===== SessionService half: the sender notice wording per verdict. =====
  {
    const db = new Db();
    const now = new Date().toISOString();
    const sfx = `${Date.now()}`;
    const proj = `mb-proj-${sfx}`, agent = `mb-ag-${sfx}`;
    db.insertProject({ id: proj, name: proj, repoPath: os.tmpdir(), vaultPath: os.tmpdir(), config: {}, createdAt: now, archivedAt: null });
    db.insertAgent({ id: agent, projectId: proj, name: "t", startupPrompt: "", position: 0 });
    const mk = (o) => db.insertSession({
      id: o.id, projectId: proj, agentId: agent, engineSessionId: `eng-${o.id}`, title: null, cwd: os.tmpdir(),
      processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now,
      lastError: null, role: o.role ?? null, parentSessionId: o.parentSessionId ?? null, taskId: null,
      worktreePath: null, branch: null, recycledFrom: null,
    });
    const mgr = `mb-mgr-${sfx}`;
    mk({ id: mgr, role: "manager" });
    const stub = { enqueued: [], enqueueStdin(sessionId, text) { this.enqueued.push({ sessionId, text }); return { delivered: true }; } };
    const sessions = new SessionService(db, stub, new OrchestrationControl());
    const base = { gen: 4, writtenHash: "cafebabe", reportedHash: "12345678", intendedLen: 2500, intendedText: "x", detectedAt: Date.now(), arm: "fallback-unrecognized", escalation: "single-event", unaccountedIntended: 2000 };
    const msgFor = (verdict) => {
      const w = `mb-wkr-${sfx}-${verdict ?? "absent"}`;
      mk({ id: w, role: "worker", parentSessionId: mgr });
      stub.enqueued.length = 0;
      sessions.handlePromptMismatchUnmatched(w, verdict === undefined ? base : { ...base, intendedTextInReport: verdict });
      return stub.enqueued.find((e) => e.sessionId === mgr)?.text ?? "";
    };
    const yes = msgFor("yes"), no = msgFor("no"), unknown = msgFor("unknown"), absent = msgFor(undefined);
    check("svc: yes — states \"contains the intended text: yes\" and does NOT advise resending", /contains the intended text: yes/.test(yes) && !/consider resending/.test(yes));
    check("svc: no — states \"...: no\" and KEEPS the resend advice", /contains the intended text: no/.test(no) && /consider resending/.test(no));
    check("svc: unknown — states \"...: unknown\" and KEEPS the resend advice", /contains the intended text: unknown/.test(unknown) && /consider resending/.test(unknown));
    check("svc: field absent behaves as unknown (resend advice kept)", /consider resending/.test(absent) && /contains the intended text: unknown/.test(absent));
  }
} finally {
  for (const sid of host.live.keys()) { try { host.kill?.(sid); } catch { /* best effort */ } }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
