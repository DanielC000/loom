/**
 * Did a session's first prompt reach it, and what is said when it did not (card 96c8bd32). A first prompt is held
 * in memory only, so it can be lost. The record is the `first_prompts` table: times and states, never text.
 *
 * @decision 96c8bd32 — judge only here, from facts, and never state a loss that was not seen.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { Session } from "@loom/shared";
import type { Db, FirstPromptRow } from "../db.js";
import { firstUserTurnSince } from "../pty/claude-transcript.js";
import { isValidEngineSessionId } from "../pty/engine-session-id.js";
import type { FirstPromptEntry, FirstPromptHostEvent, PtyHostEvents } from "../pty/host.js";
import { resolveTranscriptFile, TranscriptLook, type TranscriptSubject } from "./transcript.js";

/** `lost`: seen not to have arrived. `unchecked`: nobody can tell. */
export type FirstPromptVerdict = "lost" | "unchecked";

type Judged = Pick<Session, "id" | "role" | "harness" | "cwd" | "engineSessionId"> & Pick<TranscriptSubject, "turnSeq" | "ctxUpdatedAt">;

/** A look for one pass. A pass over many sessions shares one: the folders are listed at most once. */
export const transcriptLookFor = (db: Db): TranscriptLook => new TranscriptLook((h) => db.listStoredEngineSessionIds?.(h) ?? []);

/**
 * Is there a conversation a resume could continue. The shared look answers; an empty file is none.
 * @decision c4734171 — "none" only on the look's `absent` or a 0-byte file; a failed look or stat is "unknown".
 */
export function conversationState(s: Judged, look: TranscriptLook): "some" | "none" | "unknown" {
  if (!s.engineSessionId || !isValidEngineSessionId(s.engineSessionId)) return "none";
  try {
    const verdict = look.of(s);
    if (verdict.state !== "present") return verdict.state === "absent" ? "none" : "unknown";
    const file = resolveTranscriptFile(s.cwd, s.engineSessionId, s.harness);
    if (!file) return "unknown";
    const found = fs.statSync(file);
    return !found.isFile() ? "unknown" : found.size === 0 ? "none" : "some";
  } catch {
    return "unknown";
  }
}

/** A conversation exists that a resume could continue, or one that cannot be ruled out. */
export function hasConversation(s: Judged, look: TranscriptLook): boolean {
  return conversationState(s, look) !== "none";
}

export function evidence(s: Judged, look: TranscriptLook, since: string, before?: string | null): "turn" | "none" | "unknown" {
  if (s.harness === "codex") return "unknown";
  const state = conversationState(s, look);
  if (state !== "some") return state;
  try {
    const found = firstUserTurnSince(s.cwd, s.engineSessionId!, since, before);
    return found === "command" ? "unknown" : found;
  } catch {
    return "unknown";
  }
}

/**
 * THE judge. `carried`: a copy of this very first prompt can still be delivered, so nothing is claimed.
 * `alive`: the session has a process. Writes the verdict; a NEW verdict clears `toldAt`, so it is told.
 * Returns null when there is nothing to say.
 */
export function judgeFirstPrompt(db: Db, s: Judged, carried: boolean, alive = true, look = transcriptLookFor(db)): FirstPromptVerdict | null {
  const row = db.getFirstPrompt(s.id);
  if (!row || s.role === "run" || row.state === "ended") return null;
  // @decision c4734171 — `lostAt` is the FIRST filing and is kept when `unchecked` becomes `lost`: Loom's notices
  // since then are turns, and must never read as turns from before the loss.
  const mark = (state: FirstPromptVerdict): FirstPromptVerdict => {
    db.updateFirstPrompt(s.id, { state, lostAt: row.lostAt ?? new Date().toISOString(), toldAt: null, toldVia: null, toldTo: null, askedAt: null });
    return state;
  };
  if (row.state === "lost") {
    // @decision c4734171 — a lost row is looked at again: the transcript folder may have been away or replaced. Only
    // a user turn BEFORE the loss closes it (Loom's notice and later lines are turns too).
    if (!row.writtenAt || !row.lostAt || evidence(s, look, row.writtenAt, row.lostAt) !== "turn") return "lost";
    // @decision 8ce9aece — with another turn on record the one found may be either: "no trace" is no longer true,
    // and nothing says the first prompt arrived.
    if (row.otherTurnAt) return mark("unchecked");
    db.closeFirstPrompt(s.id, "delete");
    return null;
  }
  // Was a "lost" READ from a transcript, or said because there was nothing to look at? Kept for resume-hold.
  const noteBasis = (): void => {
    if (!row.writtenAt) return;
    if (hasConversation(s, look)) appendWorkerEvent(db, s.id, "first_prompt_lost_read", { logicalId: row.logicalId });
    else noteMayHaveWorked(db, s.id);
  };
  const since = row.writtenAt ?? row.givenAt;
  const arrived = (): null => { db.closeFirstPrompt(s.id, "delete"); return null; };
  if (row.state === "taken") {
    const found = evidence(s, look, since);
    if (found === "turn" && !row.otherTurnAt) return arrived();
    // @decision c4734171 — the hook is not a saved prompt: a DOWN session with nothing stored lost it. That is
    // recorded first: it may as well be a transcript folder that was replaced, and it is never worded as unstarted.
    if (found === "none" && !alive && s.engineSessionId) {
      appendSessionEvent(db, s.id, "first_prompt_lost_after_taken", { logicalId: row.logicalId });
      return mark("lost");
    }
    // Otherwise the engine took it, so it is never called lost later: dropping the write time says so.
    db.updateFirstPrompt(s.id, { writtenAt: null });
    return mark("unchecked");
  }
  // @decision 96c8bd32 — after another turn was confirmed, a user turn proves nothing: never "arrived", never "lost".
  const proof = (from: string, before?: string | null) => (row.otherTurnAt ? "unknown" : evidence(s, look, from, before));
  if (row.state === "unchecked") {
    if (!row.writtenAt) return proof(since, row.lostAt) === "turn" ? arrived() : "unchecked";
    // Against turns from before the filing: Loom's own later notice is a turn too.
    const found = proof(since, row.lostAt);
    if (found === "none") noteBasis();
    return found === "turn" ? arrived() : found === "none" ? mark("lost") : "unchecked";
  }
  if (carried) return null;
  if (!row.writtenAt) return mark("lost"); // never typed anywhere: no transcript needed
  const found = proof(row.writtenAt);
  if (found === "none") noteBasis();
  return found === "turn" ? arrived() : mark(found === "none" ? "lost" : "unchecked");
}

/**
 * At a boot, for a restart intent's copy of a first prompt, BEFORE it is replayed: `drop` it (taken, or the
 * transcript shows it) or `carry` it. A carried one not seen to have arrived counts as not written yet.
 */
export function adoptCarriedFirstPrompt(db: Db, s: Judged, look = transcriptLookFor(db)): { drop: true } | { drop: false; logicalId: string } {
  const row = db.getFirstPrompt(s.id);
  if (!row || row.state === "taken") return { drop: true };
  if (row.writtenAt && !row.otherTurnAt) {
    const found = evidence(s, look, row.writtenAt);
    if (found === "turn") {
      db.closeFirstPrompt(s.id, "delete");
      return { drop: true };
    }
    // @decision 96c8bd32 — only a transcript with no turn empties the write time; unanswerable keeps it.
    if (found === "none") {
      // Emptying the write time would read as "never typed": keep that a prompt was, when nothing could be read.
      if (!hasConversation(s, look)) noteMayHaveWorked(db, s.id);
      db.updateFirstPrompt(s.id, { writtenAt: null });
    }
  }
  return { drop: false, logicalId: row.logicalId };
}

/** The identity a notice typed into the session travels under, so its turn can be recognised later. */
export const firstPromptNoticeId = (row: FirstPromptRow): string => `${NOTICE_PREFIX}${row.logicalId}:${randomUUID()}`;
export const NOTICE_PREFIX = "first-prompt-notice:";
/** A notice about ONE session, typed into it: it never moves to another. */
export const isFirstPromptNotice = (rootId: unknown): boolean => typeof rootId === "string" && rootId.startsWith(NOTICE_PREFIX);
/** A notice to a manager about its workers. It moves on a recycle like any other message. */
export const REPORT_PREFIX = "first-prompt-report:";
export const firstPromptReportId = (): string => `${REPORT_PREFIX}${randomUUID()}`;

/** What the session is told. `restart`: the prompt was given before this daemon started. */
export function sessionFirstPromptNotice(verdict: FirstPromptVerdict, isWorker: boolean, restart: boolean): string {
  const waiting = isWorker
    ? "call worker_report with status blocked, then wait for your manager"
    : "say that your instructions did not arrive, then wait";
  if (verdict === "unchecked") {
    return `[loom:first-prompt-unchecked] Loom could not check whether your first instructions reached you. If this ` +
      `conversation holds no instructions for you, do not guess what they were and change nothing: ${waiting}.`;
  }
  return `[loom:first-prompt-lost] Your first instructions did not reach you: this conversation holds no trace of them. ` +
    `A message queued ${restart ? "before the restart" : "earlier"} is not your first instructions. ` +
    `Do not guess what they were and change nothing: ${waiting}.`;
}

/** The other half of every spawn advice: what to do when its condition does not hold. */
export const NO_SPAWN_IF = "If work is there, or another worker already has the card, do not spawn: ask the owner how to go on.";

/** One sentence for a worker's manager, built from the worker's state NOW. Every argument is safe to relay. */
export function workerFirstPromptLine(verdict: FirstPromptVerdict, w: {
  name: string; taskId: string | null; sessionId: string; predecessorId: string | null; conversation: boolean; alive: boolean;
  takenThenGone: boolean;
}): string {
  const who = `worker "${w.name}" (${w.taskId ? `card ${w.taskId}, ` : ""}session ${w.sessionId})`;
  const handoff = w.predecessorId ? ` It replaced session ${w.predecessorId}, whose transcript holds the handoff.` : "";
  // @decision c4734171 — a down session without a conversation can't be resumed: never advise that, or sending to it.
  // A spawn is advised for `lost` only, and only after a look at what is there; never for `unchecked`.
  if (verdict === "lost" && !w.conversation && !w.alive) {
    const what = w.takenThenGone
      ? `${who}: Loom had recorded its first prompt as taken, but no conversation is there now, so it cannot be resumed.`
      : `${who} never got its first prompt: it has no conversation to resume.`;
    return `${what} Look at its worktree and the commits on its branch first; only if nothing was done there, ` +
      `worker_spawn the same card again with its full direction (its folder is reused). ${NO_SPAWN_IF}${handoff}`;
  }
  if (verdict === "unchecked" && !w.conversation && !w.alive) {
    return `${who} could not be checked for its first prompt and has no conversation to resume. Loom cannot tell ` +
      `whether it did any work: look at its worktree and the commits on its branch, and ask the owner how to go on.${handoff}`;
  }
  if (verdict === "unchecked") {
    return `${who} could not be checked for its first prompt: read its worker_transcript and look at its worktree and ` +
      `commits, and if none of them shows the task or any work ` +
      `${w.alive ? "send the kickoff again with worker_message" : "worker_resume it, then send the kickoff"}.${handoff}`;
  }
  return `${who} holds no trace of its first prompt: ` +
    `${w.alive ? "send the kickoff again with worker_message" : "worker_resume it, then send the kickoff"}; ` +
    `do not respawn while the session lives.${handoff}`;
}

export function managerFirstPromptNotice(items: Array<{ verdict: FirstPromptVerdict; restart: boolean; line: string }>): string {
  const tag = items.some((i) => i.verdict === "lost") ? "lost" : "unchecked";
  return `[loom:first-prompt-${tag}] ${items.some((i) => i.restart) ? "After the restart: " : ""}${items.map((i) => i.line).join(" ")}`;
}

/** What a boot already knows of a session without reading it again. */
export type FirstPromptSubject = { role: string | null; parent: string | null };

/** One notice for all the workers of a manager that could not be checked. */
export function managerNotCheckedNotice(sessionIds: string[]): string {
  return `[loom:first-prompt-unchecked] Loom could not check the first prompt of these workers (${sessionIds.length}): ` +
    `${sessionIds.map((id) => `session ${id}`).join(", ")}. Read each one's worker_transcript and look at its worktree ` +
    `and commits; if none of them shows the task or any work, send the kickoff again with worker_message (worker_resume ` +
    `it first if it is not running). If it cannot be resumed, do not start its card again on this notice: ask the owner.`;
}

/** Is `senderId` this session's superior: platform, the owner's Companion, or its manager or one it replaced. */
function isSuperior(db: Db, s: Session, senderId: string): boolean {
  const role = db.getSession(senderId)?.role;
  if (role === "platform" || role === "assistant") return true;
  const seen = new Set<string>();
  for (let p = s.parentSessionId ?? null; p && !seen.has(p); p = db.getSession(p)?.recycledFrom ?? null) {
    if (p === senderId) return true;
    seen.add(p);
  }
  return false;
}

/** New direction from the owner or a superior. A worker's report, a peer, a heartbeat or a wake is not. */
function isNewDirection(db: Db, s: Session, e: FirstPromptEntry, lostAt: string): boolean {
  if (e.kind !== "agent" || (e.bornAt !== undefined && e.bornAt <= Date.parse(lostAt))) return false;
  return e.ownerText !== undefined || (!!e.senderId && isSuperior(db, s, e.senderId));
}

/** The rows a launch replaced, until it is known to have come up. In memory: a failed launch is seen here. */
const replacedRows = new WeakMap<Db, Map<string, FirstPromptRow | null>>();

/** Apply what the pty host saw. Judges entries by identity and sender, never by their text. */
export function applyFirstPromptEvent(db: Db, sessionId: string, e: FirstPromptHostEvent): void {
  const replaced = replacedRows.get(db) ?? new Map<string, FirstPromptRow | null>();
  replacedRows.set(db, replaced);
  if (e.type === "given") {
    if (db.getSession(sessionId)?.role === "run") return;
    replaced.set(e.logicalId, db.getFirstPrompt(sessionId) ?? null);
    db.putFirstPrompt(sessionId, e.logicalId, new Date().toISOString());
    return;
  }
  if (e.type === "launch-failed") {
    // @decision 96c8bd32 — a launch that failed leaves the record as it was: the old conversation is what runs.
    const before = replaced.get(e.logicalId);
    if (before === undefined || db.getFirstPrompt(sessionId)?.logicalId !== e.logicalId) return;
    replaced.delete(e.logicalId);
    if (before) db.restoreFirstPrompt(before);
    else db.closeFirstPrompt(sessionId, "delete");
    return;
  }
  if (e.type === "written") for (const id of e.logicalIds) replaced.delete(id);
  if (e.type === "confirmed") {
    // @decision 96c8bd32 — a manager is told only once the turn carrying its notice is confirmed.
    for (const r of db.listFirstPrompts()) {
      if (r.toldVia && !r.toldAt && e.logicalIds.includes(r.toldVia)) db.updateFirstPrompt(r.sessionId, { toldAt: new Date().toISOString() });
    }
  }
  const row = db.getFirstPrompt(sessionId);
  if (!row || row.state === "ended") return;
  if (e.type === "written") {
    // Something else typed while the first prompt is lost, or was never typed: that one again counts when it is lost.
    if (e.logicalIds.some((id) => !id.startsWith(NOTICE_PREFIX)
      && (row.state === "lost" || (row.state === "given" && !row.writtenAt && id !== row.logicalId)))) noteMayHaveWorked(db, sessionId);
    if (row.state === "given" && !row.writtenAt && e.logicalIds.includes(row.logicalId)) db.updateFirstPrompt(sessionId, { writtenAt: new Date().toISOString() });
    // @decision 96c8bd32 — mark another's turn already when it is WRITTEN: its prompt hook may never come.
    else if (row.state === "given" && row.writtenAt && !e.logicalIds.includes(row.logicalId)) db.updateFirstPrompt(sessionId, { otherTurnAt: new Date().toISOString() });
    return;
  }
  if (e.type === "completed") {
    // @decision 96c8bd32 — an unchecked session is asked once: the completed turn that carried the question ends it.
    if (row.state === "taken" || (row.state === "unchecked" && row.askedAt)) db.closeFirstPrompt(sessionId, "delete");
    // @decision 96c8bd32 — the transcript may settle an unmarked row only because every other turn is marked first.
    else if (row.state === "given" && row.writtenAt && !row.otherTurnAt) {
      const s = db.getSession(sessionId);
      if (s && evidence(s, transcriptLookFor(db), row.writtenAt) === "turn") db.closeFirstPrompt(sessionId, "delete");
    }
    return;
  }
  if (e.logicalIds.includes(row.logicalId)) {
    // @decision 8ce9aece — `otherTurnAt` is kept: taken is not saved, and the other turn's record is in the transcript.
    db.updateFirstPrompt(sessionId, { state: "taken" });
    return;
  }
  // A turn began that is not the first prompt's, whoever typed it and also before that prompt was typed.
  if (row.state === "given" || row.state === "lost") noteMayHaveWorked(db, sessionId);
  // The host knows whose turn it was: not the written first prompt's. Its transcript record is no proof of it.
  if (row.state === "given" && row.writtenAt) db.updateFirstPrompt(sessionId, { otherTurnAt: new Date().toISOString() });
  if (row.state !== "lost" && row.state !== "unchecked") return;
  const s = db.getSession(sessionId);
  if (!s) return;
  if (e.typedByPerson || e.entries.some((x) => isNewDirection(db, s, x, row.lostAt!))) db.closeFirstPrompt(sessionId, "ended");
  else if (row.state === "unchecked" && e.logicalIds.some((id) => id.startsWith(`${NOTICE_PREFIX}${row.logicalId}:`))) {
    db.updateFirstPrompt(sessionId, { askedAt: new Date().toISOString() });
  }
}

/**
 * Records that a worker whose first prompt is not known to have arrived may be at work anyway, or cannot be shown
 * not to have been: something else was typed or confirmed, or its loss was called with nothing to read.
 *
 * @decision 717ac173 — keep this mark apart from `otherTurnAt`, which decides what the transcript can prove.
 */
function noteMayHaveWorked(db: Db, sessionId: string): void {
  if (db.hasWorkerEventKind(sessionId, "worker_may_have_worked")) return;
  appendWorkerEvent(db, sessionId, "worker_may_have_worked", {});
}

function appendWorkerEvent(db: Db, sessionId: string, kind: "worker_may_have_worked" | "first_prompt_lost_read", detail: Record<string, unknown>): void {
  if (db.getSession(sessionId)?.role === "worker") appendSessionEvent(db, sessionId, kind, detail);
}

function appendSessionEvent(db: Db, sessionId: string, kind: "worker_may_have_worked" | "first_prompt_lost_read" | "first_prompt_lost_after_taken", detail: Record<string, unknown>): void {
  const s = db.getSession(sessionId);
  if (!s) return;
  db.appendEvent({
    id: randomUUID(), ts: new Date().toISOString(), managerSessionId: s.parentSessionId ?? s.id, workerSessionId: s.id,
    taskId: s.taskId ?? null, kind, detail,
  });
}

/** Was this session's stored first prompt recorded as taken before it was found lost. Such a session may have worked. */
export function lostAfterTaken(db: Db, sessionId: string): boolean {
  const logicalId = db.getFirstPrompt(sessionId)?.logicalId;
  return !!logicalId && db.listEventsForWorkerKinds(sessionId, ["first_prompt_lost_after_taken"])
    .some((e) => (e.detail as { logicalId?: unknown } | undefined)?.logicalId === logicalId);
}

/** The host events of the first-prompt record, wired by index.ts and by the test fixture alike. */
export function firstPromptHostEvents(sessions: () => {
  handleFirstPrompt(sessionId: string, e: FirstPromptHostEvent): void;
  releaseFirstPromptNotice(sessionId: string): ReturnType<NonNullable<PtyHostEvents["releaseFirstPromptNotice"]>>;
}): Pick<PtyHostEvents, "onFirstPrompt" | "releaseFirstPromptNotice"> {
  return {
    onFirstPrompt: (sessionId, e) => sessions().handleFirstPrompt(sessionId, e),
    releaseFirstPromptNotice: (sessionId) => sessions().releaseFirstPromptNotice(sessionId),
  };
}
