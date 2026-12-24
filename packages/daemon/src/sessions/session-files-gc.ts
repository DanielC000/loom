import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { LOGS_DIR } from "../paths.js";
import type { Db } from "../db.js";
import { killRemoveChild } from "../git/worktrees.js";
import { runBootScratchGcSweep, isSessionFilePathWedged, markSessionFilePathWedged, type ScratchGcDeps } from "./scratch-gc.js";

/**
 * @decision 7fa86dc2 — per-session log + scratch retention. Never touch a live/protected session; key on the
 * row's `lastActivity` (mtime only for a NO-ROW log). Never retry a hung removal, and never do log-tree fs
 * work on the libuv threadpool: every readdir/stat/unlink runs in a killable child process.
 *
 * Record: docs/decisions/7fa86dc2-session-files-retention.md.
 */

/** `<v4-uuid>.log` or `<v4-uuid>.log.1` — the ONLY shapes of `LOGS_DIR` entry this ever considers, so
 *  `daemon-output.log*`, `self-update.log`, `shutdown-watchdog.json` etc. are untouched by construction. */
const SESSION_LOG_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.log(\.1)?$/i;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Per-pass cap on session ids whose logs are removed — the 13k-file backlog drains over several ticks. */
export const SESSION_LOG_GC_MAX_SESSIONS_PER_PASS = 2000;
/** Per-pass cap on scratch dirs removed (each is a separate OS removal process). */
export const SESSION_SCRATCH_GC_MAX_DIRS_PER_PASS = 300;
/** One bounded timeout per log child (the enumeration child and the unlink child each get one). */
const LOG_CHILD_LIST_TIMEOUT_MS = 30_000;
const LOG_CHILD_UNLINK_TIMEOUT_MS = 60_000;
/** The transcript-gone scratch arm lists the whole of `~/.claude/projects`; run it at most this often. */
export const TRANSCRIPT_ARM_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * The child's whole program (plain JS, run via `node -e`): `list` prints `<name>\t<mtimeMs>` per session-log-shaped
 * entry; `unlink` reads a JSON array of `[name, mtimeMs]` pairs on stdin and prints
 * `<name>\t<ok|skipped:changed|err:CODE>` per file as it goes (so a kill mid-way still tells the daemon which file
 * it was stuck on). A file whose CURRENT mtime differs from the listed one is left alone (`skipped:changed`): a
 * session resumed in the window reopened it in append mode, and unlinking would orphan its new log handle. The
 * child re-validates every name against the same regex and refuses anything that is not a bare basename.
 */
const LOG_CHILD_SCRIPT = [
  'const fs=require("fs"),path=require("path");',
  'const mode=process.argv[1],dir=process.argv[2],re=new RegExp(process.argv[3],"i");',
  'if(mode==="list"){',
  ' let names=[];try{names=fs.readdirSync(dir);}catch(e){if(!e||e.code!=="ENOENT")throw e;}',
  ' let out="";',
  ' for(const n of names){if(!re.test(n))continue;try{out+=n+"\\t"+fs.statSync(path.join(dir,n)).mtimeMs+"\\n";}catch(e){}}',
  ' process.stdout.write(out);',
  '}else{',
  ' let buf="";process.stdin.setEncoding("utf8");process.stdin.on("data",d=>{buf+=d;});',
  ' process.stdin.on("end",()=>{for(const [n,mt] of JSON.parse(buf)){let r="ok";',
  '  if(typeof n!=="string"||!re.test(n)||n!==path.basename(n)){r="err:BADNAME";}',
  '  else{try{const p=path.join(dir,n);if(fs.statSync(p).mtimeMs!==mt){r="skipped:changed";}else{fs.unlinkSync(p);}}catch(e){if(!e||e.code!=="ENOENT")r="err:"+(e&&e.code);}}',
  '  process.stdout.write(n+"\\t"+r+"\\n");}});',
  '}',
].join("\n");

export type LogChildMode = "list" | "unlink";
/** Spawns the log child. Default runs {@link LOG_CHILD_SCRIPT} under this process's own node; a test substitutes a real hanging process. */
export type SpawnLogChild = (mode: LogChildMode, dir: string) => ChildProcess;

export function defaultSpawnLogChild(mode: LogChildMode, dir: string): ChildProcess {
  return spawn(process.execPath, ["-e", LOG_CHILD_SCRIPT, mode, dir, SESSION_LOG_RE.source], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
}

interface LogChildRun { killed: boolean; failed: boolean; stdout: string }

/** Run one log child to completion, bounded by `timeoutMs`; on timeout the child is force-killed (same helper as `killableRemoveDir`). Never throws. */
function runLogChild(spawnChild: SpawnLogChild, mode: LogChildMode, dir: string, input: string | null, timeoutMs: number): Promise<LogChildRun> {
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (killed: boolean, failed: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ killed, failed, stdout: out });
    };
    let child: ChildProcess;
    try { child = spawnChild(mode, dir); } catch { finish(false, true); return; }
    timer = setTimeout(() => { killRemoveChild(child); finish(true, false); }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => { out += d; });
    child.on("error", () => finish(false, true));
    child.on("close", (code) => finish(false, code !== 0));
    child.stdin?.on("error", () => { /* child died before reading stdin — surfaces via close */ });
    child.stdin?.end(input ?? "");
  });
}

export interface SessionLogGcDeps {
  logsDir?: string;
  nowMs?: number;
  /** Bounds EACH child (enumeration, unlink). */
  timeoutMs?: number;
  spawnChild?: SpawnLogChild;
}

export interface SessionLogGcResult {
  /** Session ids with at least one `<id>.log[.1]` file considered. */
  scanned: number;
  /** Files removed. */
  removedFiles: number;
  /** Session ids whose queued files were all removed. */
  removedSessions: number;
  skippedLive: number;
  skippedProtected: number;
  skippedYoung: number;
  /** A row-less log whose newest mtime is younger than the retention. */
  skippedNoRowYoung: number;
  /** Files skipped because an earlier pass of THIS process wedged on them. */
  skippedWedged: number;
  /** Files the unlink child left alone because their mtime moved since enumeration (a resumed session reopened them). */
  skippedChanged: number;
  deferredByCap: number;
  /** Children killed on timeout (enumeration or unlink). */
  wedged: number;
  errors: number;
}

/**
 * One bounded pass over `LOGS_DIR`'s per-session logs. A log is reaped iff ALL hold:
 *  - its name is `<v4-uuid>.log[.1]`;
 *  - no live pty holds the id (human REST shells have NO row, so this applies to a no-row log too);
 *  - WITH a row: `exited` (anything else counts as live, as in the worktree sweep), not in `protectedIds`, and
 *    `lastActivity` ≥ retention old;
 *  - WITHOUT a row: the id's newest file mtime ≥ retention old (the only signal there is).
 * ALL filesystem work runs in a killable child (enumeration+stat, then unlink); the daemon only filters. A
 * child that exceeds its timeout is killed and counted `wedged`; a file the unlink child was stuck on is
 * remembered for the daemon's lifetime and never offered again. Liveness is re-checked right before the
 * unlink child is spawned.
 */
export async function sweepSessionLogs(
  db: Db,
  opts: { retentionMs: number; protectedIds: ReadonlySet<string>; isPtyAlive: (id: string) => boolean; maxSessions?: number },
  deps: SessionLogGcDeps = {},
): Promise<SessionLogGcResult> {
  const result: SessionLogGcResult = {
    scanned: 0, removedFiles: 0, removedSessions: 0, skippedLive: 0, skippedProtected: 0, skippedYoung: 0,
    skippedNoRowYoung: 0, skippedWedged: 0, skippedChanged: 0, deferredByCap: 0, wedged: 0, errors: 0,
  };
  if (!(opts.retentionMs > 0)) return result;
  const dir = deps.logsDir ?? LOGS_DIR;
  const nowMs = deps.nowMs ?? Date.now();
  const spawnChild = deps.spawnChild ?? defaultSpawnLogChild;

  const listed = await runLogChild(spawnChild, "list", dir, null, deps.timeoutMs ?? LOG_CHILD_LIST_TIMEOUT_MS);
  if (listed.killed) { result.wedged++; return result; } // hung enumeration: child killed; the NEXT tick may try again (a child, not a threadpool slot)
  if (listed.failed) { result.errors++; return result; }

  const byId = new Map<string, { name: string; mtimeMs: number }[]>();
  for (const line of listed.stdout.split("\n")) {
    const [name, mtime] = line.split("\t");
    const m = name ? SESSION_LOG_RE.exec(name) : null;
    if (!m) continue;
    const id = m[1]!.toLowerCase();
    const files = byId.get(id) ?? [];
    files.push({ name: name!, mtimeMs: Number(mtime) });
    byId.set(id, files);
  }
  result.scanned = byId.size;

  const queue: { id: string; files: { name: string; mtimeMs: number }[] }[] = [];
  for (const [id, allFiles] of byId) {
    const files = allFiles.filter((f) => {
      if (isSessionFilePathWedged(path.join(dir, f.name))) { result.skippedWedged++; return false; }
      return true;
    });
    if (files.length === 0) continue;
    if (queue.length >= (opts.maxSessions ?? Infinity)) { result.deferredByCap++; continue; }
    if (opts.isPtyAlive(id)) { result.skippedLive++; continue; }
    const row = db.getSession(id);
    if (row) {
      if (row.processState !== "exited") { result.skippedLive++; continue; }
      if (opts.protectedIds.has(id)) { result.skippedProtected++; continue; }
      const last = Date.parse(row.lastActivity);
      if (!Number.isFinite(last) || nowMs - last < opts.retentionMs) { result.skippedYoung++; continue; }
    } else {
      const newest = Math.max(...files.map((f) => f.mtimeMs));
      if (!Number.isFinite(newest) || nowMs - newest < opts.retentionMs) { result.skippedNoRowYoung++; continue; }
    }
    queue.push({ id, files });
  }

  // Re-check liveness IMMEDIATELY before handing anything to the unlink child (selection may be many awaits old).
  const approved = queue.filter(({ id }) => {
    const fresh = db.getSession(id);
    if (opts.isPtyAlive(id) || (fresh && fresh.processState !== "exited")) { result.skippedLive++; return false; }
    return true;
  });
  const approvedFiles = approved.flatMap((q) => q.files);
  const names = approvedFiles.map((f) => f.name);
  if (names.length === 0) return result;

  const unlinked = await runLogChild(spawnChild, "unlink", dir, JSON.stringify(approvedFiles.map((f) => [f.name, f.mtimeMs])), deps.timeoutMs ?? LOG_CHILD_UNLINK_TIMEOUT_MS);
  const status = new Map<string, string>();
  for (const line of unlinked.stdout.split("\n")) {
    const [name, r] = line.split("\t");
    if (name && r) status.set(name, r);
  }
  for (const { files: qf } of approved) {
    let all = true;
    for (const { name: n } of qf) {
      const r = status.get(n);
      if (r === "ok") result.removedFiles++;
      else if (r === "skipped:changed") { all = false; result.skippedChanged++; }
      else { all = false; if (r) result.errors++; }
    }
    if (all) result.removedSessions++;
  }
  if (unlinked.killed) {
    result.wedged++;
    // Files are processed in order, so the first one with no result line is the one the child was stuck on. A merely SLOW
    // child that hits the timeout is treated the same way: its in-progress file stays marked wedged until a restart.
    const stuck = names.find((n) => !status.has(n));
    if (stuck) markSessionFilePathWedged(path.join(dir, stuck));
  } else if (unlinked.failed) {
    result.errors++;
  }
  return result;
}

export interface SessionFilesGcDeps { logs?: SessionLogGcDeps; scratch?: ScratchGcDeps }

export interface SessionFilesGcSummary {
  logs: SessionLogGcResult | null;
  scratch: { scanned: number; reaped: number; reapedByAge: number; skippedLive: number; skippedWedged: number; deferredByCap: number; wedged: number; keptOnDoubt: number; transcriptArmSkipped?: string } | null;
  retentionDays: number;
}

/**
 * One full retention pass: per-session logs, then the scratch sweep (transcript-gone arm unchanged + the age
 * arm). `retentionDays <= 0` disables the AGE arms (logs + scratch age) only; the legacy transcript-gone
 * scratch arm still runs, exactly as the old boot-only sweep did. Logs ONE summary line. Never throws.
 */
export async function runSessionFilesGcPass(
  db: Db,
  opts: {
    retentionDays: number;
    protectedIds: ReadonlySet<string>;
    /** Passed to the scratch sweep: dirs neither arm may remove. */
    holdIds?: ReadonlySet<string>;
    isPtyAlive: (id: string) => boolean;
    /** False on ticks where the (whole-listing) transcript-gone scratch arm should be skipped. */
    includeTranscriptArm: boolean;
    log?: (line: string) => void;
  },
  deps: SessionFilesGcDeps = {},
): Promise<SessionFilesGcSummary> {
  const retentionMs = opts.retentionDays > 0 ? opts.retentionDays * DAY_MS : 0;
  const summary: SessionFilesGcSummary = { logs: null, scratch: null, retentionDays: opts.retentionDays };
  try {
    summary.logs = await sweepSessionLogs(
      db,
      { retentionMs, protectedIds: opts.protectedIds, isPtyAlive: opts.isPtyAlive, maxSessions: SESSION_LOG_GC_MAX_SESSIONS_PER_PASS },
      deps.logs,
    );
  } catch (e) {
    (opts.log ?? console.warn)(`[session-files-gc] log sweep failed: ${(e as Error).message}`);
  }
  const scratchDeps: ScratchGcDeps = {
    ...deps.scratch,
    isPtyAlive: opts.isPtyAlive,
    ...(opts.holdIds ? { holdIds: opts.holdIds } : {}),
    skipTranscriptArm: !opts.includeTranscriptArm,
    maxDirs: SESSION_SCRATCH_GC_MAX_DIRS_PER_PASS,
    ...(retentionMs > 0 ? { ageArm: { retentionMs, protectedIds: opts.protectedIds } } : {}),
  };
  const r = await runBootScratchGcSweep(db, scratchDeps); // never rejects; null = failed (already warned)
  if (r) {
    summary.scratch = {
      scanned: r.scanned, reaped: r.reaped.length, reapedByAge: r.reapedByAge.length,
      skippedLive: r.skippedLive, skippedWedged: r.skippedWedged, deferredByCap: r.deferredByCap, wedged: r.wedged.length,
      keptOnDoubt: r.keptOnDoubt, ...(r.transcriptArmSkipped !== undefined ? { transcriptArmSkipped: r.transcriptArmSkipped } : {}),
    };
  }
  const l = summary.logs;
  const s = summary.scratch;
  (opts.log ?? console.log)(
    `[session-files-gc] retention=${opts.retentionDays}d logs: ${l ? `scanned ${l.scanned} sessions, removed ${l.removedFiles} files (${l.removedSessions} sessions), skipped live=${l.skippedLive} protected=${l.skippedProtected} young=${l.skippedYoung} no-row-young=${l.skippedNoRowYoung} wedged-before=${l.skippedWedged} changed=${l.skippedChanged}, deferred=${l.deferredByCap}, wedged=${l.wedged}, errors=${l.errors}` : "failed"}; `
    + `scratch: ${s ? `scanned ${s.scanned} dirs, reaped ${s.reaped} (${s.reapedByAge} by age), skipped live=${s.skippedLive} wedged-before=${s.skippedWedged}, deferred=${s.deferredByCap}, wedged=${s.wedged}, kept-on-doubt=${s.keptOnDoubt}${s.transcriptArmSkipped ? `, transcript-arm-skipped=${s.transcriptArmSkipped}` : ""}` : "failed"}`,
  );
  return summary;
}
