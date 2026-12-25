/**
 * Who else holds a worker's folder or card, and what its card says, asked by `resume()` before it starts that worker.
 *
 * @decision 717ac173 — never let a resume, by anyone, bring a worker in beside a live, parked, pause-held or
 * waiting one outside its fork family, and never treat a read that fails as "nobody there": it refuses.
 */
import path from "node:path";
import type { Session } from "@loom/shared";
import type { Db } from "../db.js";
import { containmentForms, normForCompare } from "../git/worktrees.js";
import { isSupersededByRecycle } from "../orchestration/crash-orphaned-workers.js";
import { resolveRepoByKey, UnknownRepoKeyError } from "../projects/resolve-repo.js";
import { NOTICE_PREFIX } from "./first-prompt.js";

/** What a card can say against bringing its worker back, the final ones first: only a hold can pass. */
export type CardState = "gone" | "moved-project" | "moved-repo" | "done" | "held";

const CARD_SAYS: Record<CardState, string> = {
  gone: "is gone (the card was deleted)",
  "moved-project": "was moved to another project",
  "moved-repo": "was moved to another repository",
  done: "is finished (its card is in the done column)",
  held: "is on hold (the owner's brake)",
};

/**
 * Everything the worker's card says, empty for a worker without one. A missing row is "gone"; a read that fails
 * THROWS and is never "gone".
 */
export function cardState(session: Session, db: Db): CardState[] {
  if (!session.taskId) return [];
  const task = db.getTask(session.taskId);
  if (!task) return ["gone"];
  const out: CardState[] = [];
  if (task.projectId !== session.projectId) out.push("moved-project");
  if ((task.repoKey ?? "primary") !== (session.repoKey ?? "primary")) out.push("moved-repo");
  if (db.isSessionCardDone(session)) out.push("done");
  if (task.held === true) out.push("held");
  return out;
}

/** For a resume by hand that goes ahead: what the card says, in words. Never throws. */
export function cardWarning(session: Session, db: Db): string | undefined {
  try {
    const states = cardState(session, db);
    if (states.length === 0) return undefined;
    // A wake is an automatic start: a hold keeps it, every other state refuses it for good, also after this resume.
    const wakes = states.some((s) => s !== "held")
      ? "its own wakes will not start it again while that is so: resume it by hand again"
      : "its own wakes are kept and start it once the hold is lifted";
    return `its task ${states.map((s) => CARD_SAYS[s]).join(" and ")}; ${wakes}`;
  } catch (e) {
    console.warn(`[resume-hold] ${session.id}: ${(e as Error)?.message ?? e}`);
    return "its card could not be read";
  }
}

export interface ResumeHold {
  message: string;
  /** Can a later look answer differently? False when a newer worker has taken the card over. */
  transient: boolean;
  holderId?: string;
  /** For a newer worker that took the card over: when it last took it. */
  since?: number;
  /** Should the refused worker's manager (or, without one, the owner's side) be told? */
  tell?: boolean;
  /** The card is what refuses: its state, or "unread" when it could not be read. */
  card?: CardState | "unread";
}

export interface ResumeHoldDeps {
  db: Db;
  isAlive(sessionId: string): boolean;
  /** Every session listed as waiting to be resumed, and of those the ones whose wait still counts. */
  listed: ReadonlySet<string>;
  waiting: ReadonlySet<string>;
  /** Was this session running (or waiting) when the daemon stopped? */
  wasRunning(sessionId: string): boolean;
  /** Forks of one conversation and their source: they never hold a folder or card against each other. */
  sameForkFamily(a: Session, b: Session): boolean;
  /** When it last took its card: its spawn, or the latest time the owner or its manager resumed it by hand. */
  claimedAt(s: Session): number;
}

export interface ResumeAsk {
  /** The owner or the worker's manager asked, by hand. */
  by?: "owner" | "manager";
  /** It was working when the daemon stopped (or is working now): bringing it back changes nothing. */
  wasRunning?: boolean;
}

type HolderKind = "live" | "parked" | "held" | "waiting";

export const UNCHECKED_HOLD = "could not check who holds its folder; nothing was changed, try again";

const unchecked = (session: Session, e: unknown): ResumeHold => {
  console.warn(`[resume-hold] ${session.id}: ${(e as Error)?.message ?? e}`);
  return { message: UNCHECKED_HOLD, transient: true, tell: true };
};

export function findResumeHold(session: Session, deps: ResumeHoldDeps, ask: ResumeAsk = {}): ResumeHold | undefined {
  try {
    const listed = deps.listed.has(session.id);
    const mates = others(session, deps); // read once: both questions are about the same rows
    const holder = holderOf(session, deps, listed, mates);
    if (holder) return holder;
    // @decision 4f72d214 — never ask the card about the owner or about what was running: neither is ever held back by it.
    if (ask.by === "owner" || ask.wasRunning) return undefined;
    const newer = ask.by || listed ? undefined : newerWorker(session, deps, mates);
    if (!newer) return cardHold(session, deps, ask.by ?? (listed ? "waiting" : "automatic"));
    const id = newer.worker.id;
    const byHand = "only the owner or its manager can resume this one, by hand";
    // A message still on its way passes: it is delivered or closed, and then the question is asked again.
    return newer.queued
      ? { message: `has a newer worker (${id}) with a message still waiting for it; ${byHand}`, transient: true, holderId: id, tell: true }
      : { message: `has a newer worker (${id}) that took over its card or folder; ${byHand}`, transient: false, holderId: id, since: deps.claimedAt(newer.worker), tell: true };
  } catch (e) {
    return unchecked(session, e);
  }
}

/**
 * The card's own say: a manager is held back by a hold only, a waiting worker by a finished card only, every
 * automatic start by all of it. A retired or recycled worker is refused but not reported: `resume()` refuses it anyway.
 *
 * @decision 4f72d214 — never read a failed look at the card as "gone": it refuses for now, and the wake is kept.
 */
function cardHold(session: Session, deps: ResumeHoldDeps, who: "manager" | "waiting" | "automatic"): ResumeHold | undefined {
  let states: CardState[];
  try {
    states = cardState(session, deps.db);
  } catch (e) {
    console.warn(`[resume-hold] ${session.id}: ${(e as Error)?.message ?? e}`);
    return { message: "card could not be read; nothing was changed, try again", transient: true, card: "unread", tell: true };
  }
  const card = states.find((s) => who === "automatic" || s === (who === "manager" ? "held" : "done"));
  if (!card) return undefined;
  const tell = !deps.db.isWorkerRetirementActive(session.id) && !isSupersededByRecycle(deps.db, session.id);
  return { message: `${CARD_SAYS[card]}; it was not resumed`, transient: card === "held", card, tell };
}

/**
 * A newer worker of the card or the folder that took it over, also one that has exited. Never one of the same fork
 * family. A fork has no card, so only the folder match can find the one that took over from it. `queued`: all that
 * says so is a message still waiting for it.
 */
export function newerWorker(session: Session, deps: ResumeHoldDeps, mates: Session[] = others(session, deps)): { worker: Session; queued: boolean } | undefined {
  const mine = deps.claimedAt(session);
  let queued: Session | undefined;
  for (const o of mates) {
    if (!(deps.claimedAt(o) > mine)) continue;
    const took = tookOver(o, deps.db);
    if (took === "yes") return { worker: o, queued: false };
    if (took === "queued") queued ??= o;
  }
  return queued ? { worker: queued, queued: true } : undefined;
}

/**
 * Did this worker take over the folder it was given? Yes, unless the contrary is proven: it got no folder, or it shows
 * no turn, no report and nothing besides its first prompt, AND one of these: it was never ready and nothing was typed;
 * its first prompt was never typed; or that prompt is lost, by a transcript that was read, and no repeat is queued.
 *
 * @decision 717ac173 — never read a missing first-prompt record, a prompt typed and not confirmed, or a loss nobody
 * read in a transcript as "did nothing": only a positive proof lets an older worker back into the folder by itself.
 */
function tookOver(o: Session, db: Db): "yes" | "no" | "queued" {
  if (!o.worktreePath) return "no";
  if ((o.turnSeq ?? 0) > 0) return "yes";
  if (db.listEventsForWorkerKinds(o.id, ["worker_report", "worker_report_rejected"]).length > 0) return "yes";
  const first = db.getFirstPrompt(o.id);
  if (first?.otherTurnAt || db.hasWorkerEventKind(o.id, "worker_may_have_worked")) return "yes";
  // Never ready, nothing typed. A row older than the first readiness ever recorded cannot show that it was not ready.
  const recordedFrom = db.firstReachedReadyAt();
  if (!o.reachedReadyAt && !first?.writtenAt && !!recordedFrom && o.createdAt >= recordedFrom) return "no";
  if (first?.state === "given") return first.writtenAt ? "yes" : "no";
  if (first?.state !== "lost") return "yes";
  if (first.writtenAt && !db.listEventsForWorkerKinds(o.id, ["first_prompt_lost_read"])
    .some((e) => (e.detail as { logicalId?: unknown } | undefined)?.logicalId === first.logicalId)) return "yes";
  return hasQueuedRepeat(o.id, db) ? "queued" : "no";
}

/** Is anything but Loom's own first-prompt notice still on its way to this session? */
function hasQueuedRepeat(sessionId: string, db: Db): boolean {
  return db.listUndeliveredQueuedMessages().some((e) => e.workerSessionId === sessionId
    && !String((e.detail as { rootMsgId?: unknown } | undefined)?.rootMsgId ?? "").startsWith(NOTICE_PREFIX));
}

/** The other workers of the card or the folder, outside this one's fork family. */
function others(session: Session, deps: ResumeHoldDeps): Session[] {
  const inFolder = sharesFolderWith(session, deps.db);
  const out: Session[] = [];
  for (const row of deps.db.listOtherWorkerFolders(session.id)) {
    if (!((session.taskId && row.taskId === session.taskId) || inFolder(row.worktreePath ?? row.cwd))) continue;
    const other = deps.db.getSession(row.id);
    if (other && !deps.sameForkFamily(session, other)) out.push(other);
  }
  return out;
}

/**
 * Is another row's folder this session's folder? Compared as the rest of Loom compares paths (`normForCompare`, then
 * `containmentForms` for links). NOT seen: a short (8.3) name or a link whose LAST part is spelled differently.
 */
function sharesFolderWith(session: Session, db: Db): (other: string) => boolean {
  const own = session.worktreePath ?? session.cwd;
  // The main checkout is nobody's worker folder: rows that name it share nothing by naming it.
  if (normForCompare(own) === mainCheckoutOf(session, db)) return () => false;
  const forms = new Set(containmentForms(own));
  // The last part of EVERY form: the own folder may be a link whose name differs from its target's.
  const lasts = new Set([...forms].map((f) => path.basename(f).toLowerCase()));
  return (other) => {
    // Cheap first: nearly every row differs in the last part, and need not be resolved at all.
    const raw = path.basename(other).toLowerCase();
    if (raw !== "." && raw !== ".." && !lasts.has(raw)) return false;
    const plain = normForCompare(other);
    return forms.has(plain) || containmentForms(other).some((f) => forms.has(f));
  };
}

function holderOf(session: Session, deps: ResumeHoldDeps, listed: boolean, mates: Session[]): ResumeHold | undefined {
  const holders: { other: Session; kind: HolderKind }[] = [];
  for (const other of mates) {
    const kind: HolderKind | undefined = deps.isAlive(other.id) ? "live"
      : deps.db.isWorkerParked(other.id) ? "parked"
      : deps.db.isWorkerPauseHeld(other.id) ? "held"
      : deps.waiting.has(other.id) ? "waiting"
      : undefined;
    if (kind) holders.push({ other, kind });
  }
  const describe = (holder: { other: Session; kind: HolderKind } | undefined): ResumeHold | undefined => {
    if (!holder) return undefined;
    const id = holder.other.id;
    const notYours = holder.other.parentSessionId === session.parentSessionId ? "" : " (it is not your worker: ask the owner to stop it)";
    const message = holder.kind === "live" ? `already has a live worker (${id}); stop or recycle it before resuming`
      : holder.kind === "parked" && deps.db.isWorkerParked(session.id) ? `has a PARKED worker (${id}) and this one is parked too; worker_stop one of them, then worker_unpark the other`
      : holder.kind === "parked" ? `has a PARKED worker (${id}); worker_unpark or worker_stop that one first`
      : holder.kind === "held" ? `has a worker (${id}) held since a pause; worker_resume or worker_stop that one first`
      : `has a worker (${id}) waiting to be resumed once its transcript can be read; worker_resume that one then, or worker_stop it first`;
    // The ordinary respawn: a newer worker, whether it runs, starts, is parked, held or waits, is what should be there.
    // Refused, not told: any way out named here would act on the healthy one for the sake of the replaced one.
    const respawn = deps.claimedAt(holder.other) > deps.claimedAt(session);
    return { message: message + notYours, transient: true, holderId: id, tell: !respawn };
  };
  if (!listed) return describe(holders[0]);
  // Of two that wait, the newest worker of the card comes back: the older one's work was handed on with its spawn.
  const age = (o: Session): number => deps.claimedAt(o) - deps.claimedAt(session);
  // Only one that was running or waiting with it ends this wait; a parked or held newer one just holds the folder.
  const newer = holders.find((h) => (h.kind === "waiting" || (h.kind === "live" && deps.wasRunning(h.other.id))) && !!session.taskId && h.other.taskId === session.taskId && age(h.other) > 0);
  if (newer) return { message: `has a newer worker (${newer.other.id}) that took over its card`, transient: false, holderId: newer.other.id };
  const unordered = holders.find((h) => h.kind === "waiting" && !(age(h.other) < 0));
  if (unordered) {
    return { message: `has a worker (${unordered.other.id}) waiting beside it and which of the two is newer cannot be told; worker_stop one of them`, transient: true, holderId: unordered.other.id, tell: true };
  }
  return describe(holders.find((h) => h.kind !== "waiting"));
}

function mainCheckoutOf(session: Session, db: Db): string | undefined {
  const project = db.getProject(session.projectId);
  if (!project) return undefined;
  try {
    return normForCompare(resolveRepoByKey(project, session.repoKey).path);
  } catch (e) {
    if (!(e instanceof UnknownRepoKeyError)) throw e;
    return normForCompare(project.repoPath);
  }
}
