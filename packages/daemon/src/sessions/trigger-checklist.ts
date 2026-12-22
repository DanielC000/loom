import { randomUUID } from "node:crypto";
import {
  TRIGGER_CHECKLIST_LIMITS, TRIGGER_PATTERN_LIMITS, capTriggerSubject, compileTriggerPattern, matchTriggerPattern, resolveConfig,
} from "@loom/shared";
import type { OrchestrationEvent, Project, TriggerChecklist } from "@loom/shared";
import type { Db } from "../db.js";
import { resolveRepoByKey } from "../projects/resolve-repo.js";
import {
  kickoffPlanFilePathProblem, neutraliseLoomFrames, neutraliseOneLineText, readConfinedRepoFile, sliceByCodePoints, unavailableClassOf,
} from "./current-plan.js";

/**
 * Trigger checklists (`orchestration.triggerChecklists`): when a worker report DELIVERED to a manager matches a project-
 * configured trigger, the SAME delivery carries the project's playbook, and the manager is asked for one structured
 * `checklist_answer`. Config contract: `OrchestrationConfig.triggerChecklists` (shared/config.ts). This module owns
 * matching, the fenced block, the open-state derivation and the gate/answer rules; `SessionService` only calls it.
 *
 * Open state is DERIVED from `trigger_checklist_fired` / `_answered` events (no table): a firing is open while no answered
 * row names its id AND its worker is not `exited`. The read the gate runs on every worker_message/redirect is
 * `Db.listTriggerChecklistEventsForWorker` (indexed, bounded).
 *
 * @decision bf484ea2 — never add a second file reader, a table/index for open state, or a gate on any tool beyond worker_message/worker_redirect.
 */

export interface ChecklistSkip { triggerId: string; reason: "step-budget" | "report-budget" }
export interface ChecklistMatches { matches: Array<{ trigger: TriggerChecklist }>; skipped: ChecklistSkip[] }

/** The configured triggers (none/corrupt => nothing) whose pattern matches this report's summary + needs. Never throws. A
 *  pattern that no longer compiles (hand-edited row) does not match. A trigger that exhausts its OWN step budget, or that finds
 *  the report's AGGREGATE budget already spent, is NOT a silent no-match: it is returned in `skipped` for the caller to record.
 *  (Compiling is `compileTriggerPattern`, memoised by pattern text.) */
export function matchTriggerChecklists(project: Project, report: { summary: string; needs?: string }): ChecklistMatches {
  const none: ChecklistMatches = { matches: [], skipped: [] };
  let triggers: TriggerChecklist[];
  try { triggers = resolveConfig(project.config).orchestration.triggerChecklists; } catch { return none; }
  if (!Array.isArray(triggers) || triggers.length === 0) return none;
  const subject = capTriggerSubject(report.needs ? `${report.summary}\n${report.needs}` : report.summary);
  const out: ChecklistMatches = { matches: [], skipped: [] };
  let remaining: number = TRIGGER_PATTERN_LIMITS.reportStepBudget;
  for (const trigger of triggers) {
    const c = compileTriggerPattern(trigger.pattern);
    if (!c.ok) continue;
    if (remaining <= 0) { out.skipped.push({ triggerId: trigger.id, reason: "report-budget" }); continue; }
    const r = matchTriggerPattern(c.program, subject, Math.min(TRIGGER_PATTERN_LIMITS.stepBudget, remaining));
    remaining -= r.steps;
    if (r.matched) out.matches.push({ trigger });
    else if (r.budgetExceeded) out.skipped.push({ triggerId: trigger.id, reason: remaining <= 0 ? "report-budget" : "step-budget" });
  }
  return out;
}

const DEFAULT_SECTION = "Entscheidung";
const HEADING_RE = /^(#{1,6})[ \t]+(.*?)[ \t#]*$/;

/** The body of the first level-2 section titled `heading` (case-insensitive), up to the next heading of level <= 2; `null`
 *  when there is none. A `#` line inside a fenced code block is not a heading. */
export function extractPlaybookSection(text: string, heading: string): string | null {
  const want = heading.trim().toLowerCase();
  const lines = text.split("\n");
  let inFence = false;
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s{0,3}(```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const m = HEADING_RE.exec(line);
    if (!m) continue;
    const level = m[1]!.length;
    if (start === -1) { if (level === 2 && m[2]!.trim().toLowerCase() === want) start = i + 1; }
    else if (level <= 2) return lines.slice(start, i).join("\n").trim();
  }
  return start === -1 ? null : lines.slice(start).join("\n").trim();
}

const FRAME =
  "A report just delivered to you matches this project's trigger for this situation, so the project's playbook follows (read live " +
  "from the primary checkout). Open and follow it BEFORE you decide anything about this worker, then answer with ONE " +
  "`checklist_answer` call carrying the firingId below and one entry for every required field.";

export const TRIGGER_CHECKLIST_CLOSE = "[/loom:trigger-checklist]";

/** The `questionId` tag a firing's turn-end nudge is queued under, so `checklist_answer` can purge it. */
export const checklistNudgeTag = (firingId: string): string => `checklist-nudge:${firingId}`;

export interface BuiltChecklistBlock { text: string; playbook: "section" | "file" | "unavailable" }

/** The fenced block for one firing. Never throws: an unreadable playbook still fires, with a one-line unavailable note. */
export async function buildChecklistBlock(project: Project, t: TriggerChecklist, firingId: string): Promise<BuiltChecklistBlock> {
  const gate = t.gate ?? "soft";
  const fields = neutraliseOneLineText(t.requiredFields.join(", "));
  const gateLine = gate === "hard"
    ? "Gate: HARD — worker_message and worker_redirect to this worker are refused until you answer (worker_stop and worker_park stay available for an urgent hold)."
    : "Gate: soft — messaging this worker before you answer is allowed but warned.";
  const tail = `Required fields: ${fields}\n${gateLine}\n${TRIGGER_CHECKLIST_CLOSE}`;
  const shownFile = kickoffPlanFilePathProblem(t.file) ? "<unprintable path>" : t.file;
  let r: Awaited<ReturnType<typeof readConfinedRepoFile>>;
  try {
    r = await readConfinedRepoFile(resolveRepoByKey(project, null).path, t.file);
  } catch {
    r = `[loom:current-plan ${shownFile} unavailable: unreadable]`;
  }
  const stamp = `[loom:trigger-checklist ${t.id} · firing ${firingId} · gate ${gate}`;
  if (typeof r === "string") {
    return { text: `${stamp} · ${shownFile} unavailable: ${unavailableClassOf(r)}] ${FRAME}\n\n${tail}`, playbook: "unavailable" };
  }
  const section = extractPlaybookSection(r.text, t.section ?? DEFAULT_SECTION);
  const source = section !== null && section !== "" ? section : r.text;
  let body = source;
  const max = TRIGGER_CHECKLIST_LIMITS.blockMaxChars;
  if (source.length > max || (section === null && r.oversize)) {
    const kept = sliceByCodePoints(source, max);
    body = `${kept}\n[truncated: showing ${kept.length} of ${source.length}${section === null && r.oversize ? "+" : ""} chars]`;
  }
  body = neutraliseLoomFrames(body); // strip → select → cap → neutralise, same order as the current-plan block
  return {
    text: `${stamp} · ${shownFile} · mtime ${r.mtime.toISOString()}] ${FRAME}\n\n${body}\n${tail}`,
    playbook: section !== null && section !== "" ? "section" : "file",
  };
}

// --------------------------------------------------------------------------------------------- open state

export interface Firing { firingId: string; triggerId: string; gate: "soft" | "hard"; workerSessionId: string; managerSessionId: string; taskId: string | null; ts: string; fields: string[]; answered: boolean }

function firingsOf(events: OrchestrationEvent[]): Firing[] {
  const answered = new Set<string>();
  for (const e of events) if (e.kind === "trigger_checklist_answered" && typeof e.detail?.firingId === "string") answered.add(e.detail.firingId);
  const out: Firing[] = [];
  for (const e of events) {
    if (e.kind !== "trigger_checklist_fired") continue;
    const d = e.detail ?? {};
    out.push({
      firingId: e.id, triggerId: typeof d.triggerId === "string" ? d.triggerId : "?", gate: d.gate === "hard" ? "hard" : "soft",
      workerSessionId: e.workerSessionId ?? "", managerSessionId: e.managerSessionId, taskId: e.taskId ?? null, ts: e.ts,
      fields: Array.isArray(d.requiredFields) ? d.requiredFields.filter((f): f is string => typeof f === "string") : [],
      answered: answered.has(e.id),
    });
  }
  return out;
}

const MAX_LINEAGE = 16;
/** `id` followed by its `recycledFrom` ancestors, nearest first (bounded, cycle-safe). */
function lineageIds(db: Db, id: string): string[] {
  const out: string[] = [];
  let cur: string | null | undefined = id;
  while (cur && out.length < MAX_LINEAGE && !out.includes(cur)) { out.push(cur); cur = db.getSession(cur)?.recycledFrom; }
  return out;
}

/**
 * Firings still awaiting an answer for this worker AND its recycle predecessors (worker not exited). An open firing FOLLOWS THE
 * TASK LINEAGE: a `worker_recycle` successor inherits it, so a recycle-with-handoff cannot route direction around a hard gate
 * (`worker_recycle` itself stays ungated). One indexed bounded read per lineage member (lineage <= 16).
 */
export function openFiringsForWorker(db: Db, workerSessionId: string): Firing[] {
  const w = db.getSession(workerSessionId);
  if (!w || w.processState === "exited") return [];
  const events = lineageIds(db, workerSessionId).flatMap((id) => db.listTriggerChecklistEventsForWorker(id));
  return firingsOf(events).filter((f) => !f.answered);
}

/** Dedupe: the most recent firing of `triggerId` for this worker inside the window, if any (open or answered). */
export function recentFiring(db: Db, workerSessionId: string, triggerId: string, nowMs: number): Firing | undefined {
  const cutoff = nowMs - TRIGGER_CHECKLIST_LIMITS.dedupeMinutes * 60_000;
  return firingsOf(db.listTriggerChecklistEventsForWorker(workerSessionId))
    .filter((f) => f.triggerId === triggerId && Date.parse(f.ts) >= cutoff)
    .at(-1);
}

export function dedupeStub(triggerId: string, f: Firing): string {
  return `[loom:trigger-checklist ${triggerId} · already shown for this worker at ${f.ts} · firing ${f.firingId} · ${f.answered ? "answered" : "still open"}]`;
}

/** What the gate says about messaging/redirecting `workerSessionId` right now. `refusal` only for an open HARD firing. */
export function checklistGate(db: Db, workerSessionId: string): { refusal?: string; warning?: string } {
  const open = openFiringsForWorker(db, workerSessionId);
  if (open.length === 0) return {};
  const hard = open.find((f) => f.gate === "hard");
  const names = open.map((f) => `${neutraliseOneLineText(f.triggerId)} (firingId ${f.firingId})`).join(", ");
  if (hard) {
    return { refusal: `REFUSED: this worker has an unanswered trigger checklist — ${names}. Answer it with ONE checklist_answer call (firingId + one answer per required field: ${neutraliseOneLineText(hard.fields.join(", "))}), then resend. worker_stop and worker_park remain available if you need to hold the worker urgently.` };
  }
  return { warning: `unanswered trigger checklist for this worker: ${names}. A playbook matched its last report and you have not answered it yet — call checklist_answer (a soft gate: this message was still sent).` };
}

/** Append the `trigger_checklist_fired` row. Its id IS the firingId; call BEFORE the block is enqueued. */
export function recordFiring(
  db: Db, t: TriggerChecklist, built: BuiltChecklistBlock,
  ctx: { managerSessionId: string; workerSessionId: string; taskId: string | null; reportEventId: string }, firingId: string,
): string {
  db.appendEvent({
    id: firingId, ts: new Date().toISOString(), managerSessionId: ctx.managerSessionId, workerSessionId: ctx.workerSessionId, taskId: ctx.taskId,
    kind: "trigger_checklist_fired",
    detail: { firingId, triggerId: t.id, file: t.file, gate: t.gate ?? "soft", requiredFields: t.requiredFields, reportEventId: ctx.reportEventId, playbook: built.playbook },
  });
  return firingId;
}

export type AnswerResult =
  | { ok: true; firingId: string; triggerId: string; latencyMs: number; alreadyAnswered?: true }
  | { ok: false; error: string };

/** The manager's `checklist_answer`. The caller must be the worker's current manager (or the one it fired for) in the same project. */
export function answerChecklist(db: Db, caller: { id: string; projectId: string }, firingId: string, answers: unknown): AnswerResult {
  const fired = db.getOrchestrationEvent(firingId);
  if (!fired || fired.kind !== "trigger_checklist_fired" || !fired.workerSessionId) return { ok: false, error: "no such trigger checklist firing" };
  const worker = db.getSession(fired.workerSessionId);
  if (!worker || worker.projectId !== caller.projectId) return { ok: false, error: "no such trigger checklist firing" };
  // The caller is the worker's manager, the manager the firing was filed for, or a manager-recycle SUCCESSOR of either (its own
  // recycledFrom chain reaches them) — a firing outlives both a manager recycle and (via lineage) a worker recycle.
  const callerLineage = lineageIds(db, caller.id);
  const authorised = worker.parentSessionId === caller.id || fired.managerSessionId === caller.id
    || (!!worker.parentSessionId && callerLineage.includes(worker.parentSessionId)) || callerLineage.includes(fired.managerSessionId);
  // ...or the CURRENT parent of a LIVE session whose recycle lineage contains the firing's worker: the exited predecessor is never
  // reparented, so after a manager dies before ready and its fleet is moved back, only the live carried successor still points here.
  const carriedSuccessorOfCaller = !authorised && db.listChildSessions(caller.id).some((c) => c.processState !== "exited" && lineageIds(db, c.id).includes(fired.workerSessionId!));
  if (!authorised && !carriedSuccessorOfCaller) return { ok: false, error: "not your worker's checklist" };
  const f = firingsOf([fired, ...db.listTriggerChecklistEventsForWorker(fired.workerSessionId).filter((e) => e.kind === "trigger_checklist_answered")])[0]!;
  const triggerId = f.triggerId;
  if (f.answered) return { ok: true, firingId, triggerId, latencyMs: 0, alreadyAnswered: true };
  if (typeof answers !== "object" || answers === null || Array.isArray(answers)) return { ok: false, error: "answers must be an object mapping each required field to your answer text" };
  const given = answers as Record<string, unknown>;
  const L = TRIGGER_CHECKLIST_LIMITS;
  const out: Record<string, string> = {};
  const missing: string[] = [];
  for (const field of f.fields) {
    const v = given[field];
    if (typeof v !== "string" || v.trim() === "") missing.push(field);
    else if (v.length > L.maxAnswerChars) return { ok: false, error: `answer for "${neutraliseOneLineText(field)}" is longer than ${L.maxAnswerChars} characters` };
    else out[field] = v;
  }
  const fieldList = neutraliseOneLineText(f.fields.join(", "));
  if (missing.length > 0) return { ok: false, error: `missing or blank answer for: ${neutraliseOneLineText(missing.join(", "))} (required fields: ${fieldList})` };
  const extra = Object.keys(given).filter((k) => !f.fields.includes(k));
  if (extra.length > 0) return { ok: false, error: `unknown answer field(s): ${neutraliseOneLineText(extra.join(", "))} (required fields: ${fieldList})` };
  const nowIso = new Date().toISOString();
  const latencyMs = Math.max(0, Date.parse(nowIso) - Date.parse(fired.ts));
  db.appendEvent({
    id: randomUUID(), ts: nowIso, managerSessionId: caller.id, workerSessionId: fired.workerSessionId, taskId: fired.taskId ?? null,
    kind: "trigger_checklist_answered",
    detail: { firingId, triggerId, answers: out, latencyMs },
  });
  return { ok: true, firingId, triggerId, latencyMs };
}
