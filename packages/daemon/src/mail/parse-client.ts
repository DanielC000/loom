/**
 * Runs attacker-controlled mail parsing OFF the event loop with a per-message wall-clock budget.
 *
 * Every message the mail tools parse goes through here: one reusable worker thread (never more than one), requests
 * serialised so each one's budget starts when it is actually sent. If a parse exceeds its budget the thread is
 * terminated and the message is returned as `(unreadable: parse timeout)` — the failure is per MESSAGE, never per
 * call — and the next request starts a fresh thread. The main thread never runs the parser, so a hostile message
 * can cost at most one budget of one worker's CPU, never a frozen daemon.
 *
 * @decision dd0f334b — never parse a raw mail message on the main thread (no direct `parseMessage`/`parseHeaders`
 * call from access.ts); a "linear" claim about the parsers was wrong twice, the thread boundary is the backstop.
 */
import { Worker, type WorkerOptions } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import type { ParsedHeaders, ParsedMessage } from "./message.js";

/** Wall-clock budget for parsing one message. Real mail parses in well under 150 ms; this only ever fires on abuse. */
export const PARSE_BUDGET_MS = 2500;

/**
 * Defence in depth for the parse thread: a heap ceiling so a hostile message that balloons memory kills ONE worker
 * (its error event fails the pending request) instead of pressing on the daemon's own heap. Measured against the 2 MiB
 * hostile shapes in test/mail-hostile-input.mjs / mail-parse-worker.mjs (see the decision record for the numbers).
 */
export const WORKER_RESOURCE_LIMITS = { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 } as const;

interface Pending { worker: Worker; resolve: (r: { ok: true; result: unknown } | { ok: false; timeout: boolean }) => void; timer: NodeJS.Timeout }

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();
let chain: Promise<unknown> = Promise.resolve();

function failPendingOf(w: Worker): void {
  for (const [id, p] of pending) {
    if (p.worker !== w) continue;
    clearTimeout(p.timer);
    pending.delete(id);
    p.resolve({ ok: false, timeout: false });
  }
}

/**
 * How to start the worker thread for the module at `selfUrl`: the compiled `parse-worker.js` sibling from `dist/`, or —
 * when this module itself is running as TypeScript source (the documented dev daemon, `tsx watch src/index.ts`, where no
 * `.js` sibling exists) — a tiny eval bootstrap that registers tsx's loader inside the worker and then imports the
 * `.ts` sibling. (Measured: tsx 4.22 / node 22 — inheriting or passing `execArgv` `--import tsx` does NOT make a Worker
 * entry load a `.ts` file; it dies with ERR_UNKNOWN_FILE_EXTENSION. The register-then-import bootstrap does.)
 */
export function resolveParseWorkerEntry(selfUrl: string = import.meta.url): { target: URL | string; options: WorkerOptions } {
  const fromSource = /\.[cm]?ts$/.test(new URL(selfUrl).pathname);
  const options: WorkerOptions = { resourceLimits: { ...WORKER_RESOURCE_LIMITS } };
  if (!fromSource) return { target: new URL("./parse-worker.js", selfUrl), options };
  const tsxApi = import.meta.resolve("tsx/esm/api");
  const entry = new URL("./parse-worker.ts", selfUrl).href;
  return { target: `const { register } = await import(${JSON.stringify(tsxApi)}); register(); await import(${JSON.stringify(entry)});`, options: { ...options, eval: true } };
}

/** Content-free diagnostics: a fixed event label and an error class/code only — never a path, message text or any mail content. */
const LOG_EVERY_MS = 30_000;
const lastLogged = new Map<string, number>();
/** Test seam: forget the throttle state. */
export function resetWorkerLogThrottle(): void { lastLogged.clear(); }

function logWorker(event: string, e?: unknown): void {
  // A broken worker fails EVERY message of every call: one line per event kind per window, not one per message.
  const kind = event.split(" ")[0] ?? event;
  const now = Date.now();
  const prev = lastLogged.get(kind);
  if (prev !== undefined && now - prev < LOG_EVERY_MS) return;
  lastLogged.set(kind, now);
  const code = e && typeof e === "object" && "code" in e && typeof (e as { code: unknown }).code === "string" ? ` code=${(e as { code: string }).code}` : "";
  const cls = e && typeof e === "object" && "name" in e && typeof (e as { name: unknown }).name === "string" ? ` class=${(e as { name: string }).name}` : "";
  console.warn(`[mail] parse worker ${event}${cls}${code}`);
}

function spawnWorker(): Worker {
  const entry = resolveParseWorkerEntry();
  // Test seam (LOOM_TEST=1 only): start a different worker entry, so a test can exercise the spawn/exit failure paths.
  const override = process.env.LOOM_TEST === "1" ? process.env.LOOM_TEST_MAIL_PARSE_WORKER : undefined;
  const w = override ? new Worker(pathToFileURL(override), { resourceLimits: { ...WORKER_RESOURCE_LIMITS } }) : new Worker(entry.target, entry.options);
  w.unref(); // a parse thread must never keep the daemon alive
  w.on("message", (m: { id: number; ok: boolean; result?: unknown }) => {
    const p = pending.get(m.id);
    if (!p || p.worker !== w) return;
    clearTimeout(p.timer);
    pending.delete(m.id);
    p.resolve(m.ok ? { ok: true, result: m.result } : { ok: false, timeout: false });
  });
  const gone = () => { if (worker === w) worker = null; failPendingOf(w); };
  w.on("error", (e) => { logWorker("error", e); gone(); });
  // (An exit with nothing pending is our own terminate() after a timeout, or shutdown: not worth a line.)
  w.on("exit", (code) => { if (pendingOf(w) > 0) logWorker(`exited-mid-request exitCode=${code}`); gone(); });
  return w;
}

function pendingOf(w: Worker): number {
  let n = 0;
  for (const p of pending.values()) if (p.worker === w) n++;
  return n;
}

function runOnce(op: "message" | "headers", raw: Buffer, budgetMs: number, spinMs?: number): Promise<{ ok: true; result: unknown } | { ok: false; timeout: boolean }> {
  return new Promise((resolve) => {
    let w: Worker;
    try {
      w = (worker ??= spawnWorker());
    } catch (e) {
      logWorker("spawn-failed", e); // the message becomes `(unreadable: parse failed)`; the call itself never throws
      resolve({ ok: false, timeout: false });
      return;
    }
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      if (worker === w) worker = null; // the next request starts a fresh thread
      void w.terminate().catch(() => {});
      resolve({ ok: false, timeout: true });
    }, budgetMs);
    pending.set(id, { worker: w, resolve, timer });
    try {
      w.postMessage({ id, op, raw: new Uint8Array(raw), spinMs });
    } catch {
      clearTimeout(timer);
      pending.delete(id);
      resolve({ ok: false, timeout: false });
    }
  });
}

function serialised<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => undefined);
  return p;
}

const EMPTY_HEADERS: ParsedHeaders = { from: [], to: [], cc: [], subject: "", date: "", messageId: "", read: null, deleted: false };

function unreadableHeaders(timeout: boolean): ParsedHeaders {
  return { ...EMPTY_HEADERS, subject: timeout ? "(unreadable: parse timeout)" : "(unreadable: parse failed)", unreadable: true };
}

export interface ParseOptions {
  /** Override the wall-clock budget (tests). */
  budgetMs?: number;
  /** Test seam: make the worker busy-loop this long before parsing (honoured only when LOOM_TEST=1). */
  spinMs?: number;
}

/** Test seam (LOOM_TEST=1 only): env-supplied default spin/budget so a test can slow every parse made by MailService. */
function testSeam(o?: ParseOptions): { budgetMs: number; spinMs: number | undefined } {
  const on = process.env.LOOM_TEST === "1";
  const envNum = (k: string) => { const n = Number(process.env[k]); return on && Number.isFinite(n) && n > 0 ? n : undefined; };
  return { budgetMs: o?.budgetMs ?? envNum("LOOM_TEST_MAIL_PARSE_BUDGET_MS") ?? PARSE_BUDGET_MS, spinMs: o?.spinMs ?? envNum("LOOM_TEST_MAIL_PARSE_SPIN_MS") };
}

export async function parseMessageSafe(raw: Buffer, o?: ParseOptions): Promise<ParsedMessage> {
  const t = testSeam(o);
  const r = await serialised(() => runOnce("message", raw, t.budgetMs, t.spinMs));
  if (r.ok) return r.result as ParsedMessage;
  return { ...unreadableHeaders(r.timeout), bodyText: "", attachments: [] };
}

export async function parseHeadersSafe(raw: Buffer, o?: ParseOptions): Promise<ParsedHeaders> {
  const t = testSeam(o);
  const r = await serialised(() => runOnce("headers", raw, t.budgetMs, t.spinMs));
  if (r.ok) return r.result as ParsedHeaders;
  return unreadableHeaders(r.timeout);
}

/** Terminate the parse thread (tests / orderly shutdown). A later request starts a new one. */
export async function shutdownParseWorker(): Promise<void> {
  const w = worker;
  worker = null;
  if (w) { failPendingOf(w); await w.terminate().catch(() => {}); }
}
