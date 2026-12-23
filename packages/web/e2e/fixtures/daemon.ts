// The e2e harness foundation (card c3fd1d68): a worker-scoped fixture that boots ONE isolated, seeded
// Loom daemon per Playwright worker and serves both the API and the built web UI from it (single-process
// mode — see gateway/server.ts `resolveWebDistDir`). Every spec extends `test` from this file instead of
// `@playwright/test` directly, and reaches the running daemon only through `loomDaemon` — never a second
// process, never the owner's live :4317.
//
// Isolated + safe boot recipe (verified — see the [[loom-isolated-daemon-ui-review]] Obsidian vault
// memory + `Projects/Loom/Design/E2E Test Suite Design.md`):
//   1. `pnpm build` must already have run (this fixture only READS dist/ — it never builds).
//   2. Pre-stamp the first-run marker (prestamp.mjs, run as its own child process) so a fresh empty
//      LOOM_HOME never auto-launches the Setup Assistant — a REAL claude — on daemon boot.
//   3. Boot `packages/daemon/dist/index.js` with a scratch LOOM_HOME, `LOOM_PORT=0` (an OS-assigned
//      free port — collision-proof even across concurrent `playwright test` invocations, not just
//      concurrent workers within one run), LOOM_WEB_DIST pointed at the built web app, LOOM_DEV=0,
//      LOOM_SCHEDULER_ENABLED=0, LOOM_PYTHON_NO_PROVISION=1, LOOM_SUPPRESS_USAGE_POLLER=1 (so this
//      throwaway daemon never reads or serves the host's real Claude plan-usage). The daemon's own
//      listen line is parsed for the real bound URL — never assume the port bound.
//   4. Assert the boot log carries the listen line and NEVER `[pty] spawn` / `first-run: auto-launched`
//      — fail the fixture loudly if a real claude would have spawned, rather than let a spec run
//      against a compromised boot.
//   5. Teardown via `POST /internal/shutdown` (the same loopback-only hook `loom stop` uses), then a
//      hard-kill backstop, then remove the scratch dirs.
import { test as base, type Locator, type Page } from "@playwright/test";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Re-exported so a spec can `import { type Page } from "./fixtures/daemon"` without a second import
// from "@playwright/test" — several specs already did this even though it was never actually exported.
// `Locator` joins it for the same reason (a helper that takes a scope locator needs it, card d4350286);
// both are type-only, so this adds nothing to what the fixture actually runs.
export type { Locator, Page };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// packages/web/e2e/fixtures -> repo root is 4 levels up.
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
const DAEMON_INDEX = path.join(REPO_ROOT, "packages", "daemon", "dist", "index.js");
const WEB_DIST = path.join(REPO_ROOT, "packages", "web", "dist");
const PRESTAMP_SCRIPT = path.join(__dirname, "prestamp.mjs");

const BOOT_TIMEOUT_MS = 30_000;
// Extra time AFTER the listen line before we trust the "no first-run auto-launch" assertion — the
// daemon logs `[boot] first-run: auto-launched...` (if it were going to) AFTER the listen line, in the
// same synchronous boot continuation, so a short grace window is enough to catch it.
const POST_LISTEN_GRACE_MS = 1500;
const SHUTDOWN_TIMEOUT_MS = 8_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// The no-spawn guard: patterns that, if seen in the daemon's boot/session log, mean a REAL (metered)
// claude may have spawned — the wipe-prod class of accident this hermetic fixture exists to prevent.
// NOTE the WORD BOUNDARY on the first pattern (`spawn\b`, not a bare `spawn`): a real claude spawn logs
// `[pty] spawn <sessionId> …` (pty/host.ts) — "spawn" followed by a space. A benign LOCAL host shell
// (`POST /api/terminals`) logs `[pty] spawnShell <id> …` — "spawn" followed by "Shell", NO boundary — and
// is UNMETERED + local, so it must NOT trip the guard (it's exercised as a live ShellTile in
// sessions-terminals.spec.ts). `spawn\b` matches `spawn ` (→ boundary) but never `spawnShell` (n→S, no
// boundary), so a real claude spawn is STILL caught by construction while `spawnShell` is let through.
// This narrowing is regression-proofed by no-spawn-guard.spec.ts — do not widen it back to a bare `spawn`.
export const FORBIDDEN_LOG_PATTERNS: RegExp[] = [
  /\[pty\] spawn\b/,
  /first-run: auto-launched/,
];

export function assertNoRealClaudeSpawn(log: string, when: string): void {
  for (const pattern of FORBIDDEN_LOG_PATTERNS) {
    if (pattern.test(log)) {
      throw new Error(
        `isolated daemon fixture: boot log matched forbidden pattern ${pattern} (${when}) — ` +
          "a real claude session may have spawned. Refusing to hand this daemon to a spec.",
      );
    }
  }
}

function waitForListenLine(child: ChildProcess, getLog: () => string): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`daemon did not log a listen line within ${BOOT_TIMEOUT_MS}ms. Captured output:\n${getLog()}`));
    }, BOOT_TIMEOUT_MS);
    const onData = () => {
      const m = /listening on (https?:\/\/\S+)/.exec(getLog());
      // Group 1 is mandatory in the pattern above, so a match always carries it — but
      // noUncheckedIndexedAccess can't see that from RegExpExecArray's element type.
      if (m?.[1]) { cleanup(); resolve(m[1]); }
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`daemon process exited early (code ${code}) before it started listening. Captured output:\n${getLog()}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      child.stderr?.off("data", onData);
      child.off("exit", onExit);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", onExit);
  });
}

// Card 9ccedbee's loopback human-only-write guard requires `Authorization: Bearer <secret>` on every
// non-GET/HEAD /api/* write (see gateway/server.ts's guard hook). `currentLoopbackSecret`/
// `currentDaemonBaseURL` are set once, right after THIS worker's isolated daemon finishes booting
// (below) — module-level is safe because the harness runs a single Playwright worker with one daemon for
// the whole suite (playwright.config.ts: `workers: 1`), so there's never a second daemon's secret to
// conflict with.
//
// Card 783dca99: rather than threading the token through this fixture's own write helpers ONLY, patch
// the Node-side GLOBAL `fetch` once, here, so EVERY write this test process issues to the daemon carries
// it automatically — including the ~30 direct `fetch(loomDaemon.baseURL + ...)` calls specs already write
// themselves for setup/assertions the fixture's REST helpers don't cover (a stale-version conflict write,
// a hold/defer PATCH, a preset-prompt POST, an event-trigger DELETE, ...). Auditing and rewriting each of
// those individually would both miss the next spec that writes the same pattern and violate the DoD's own
// "no spec should have to know the guard exists" — a global wrapper is the one place that actually holds
// for all of them, present and future. This is DELIBERATELY scoped to Node's global fetch (the test
// runner's own HTTP client) — it has no effect on the BROWSER page's `window.fetch`, which api.ts drives
// off a token captured from localStorage instead (seeded by the `context` fixture below, from the SAME
// secret). A no-op (passthrough to the real fetch) until a daemon has actually booted and set the two
// vars below, so nothing here affects fetches issued before boot or fetches to any other host.
let currentLoopbackSecret: string | undefined;
let currentDaemonBaseURL: string | undefined;

(function installLoopbackAuthFetchPatch() {
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (
      currentDaemonBaseURL !== undefined && currentLoopbackSecret !== undefined &&
      url.startsWith(currentDaemonBaseURL) &&
      // Writes always; /internal/* any method (the daemon default-denies it — card a31b18fa).
      ((method !== "GET" && method !== "HEAD") || url.startsWith(`${currentDaemonBaseURL}/internal/`))
    ) {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (!headers.has("authorization")) headers.set("authorization", `Bearer ${currentLoopbackSecret}`);
      return realFetch(input, { ...init, headers });
    }
    return realFetch(input, init);
  }) as typeof fetch;
})();

async function apiPost<T>(baseURL: string, url: string, body: unknown): Promise<T> {
  const res = await fetch(baseURL + url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) throw new Error(`POST ${url} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

// The /internal/test/seed endpoint always echoes back one id per seeded item, so `arr[0]` on a
// single-item request is genuinely guaranteed present — but noUncheckedIndexedAccess can't know that
// from the array's element type alone. Asserting it here (rather than casting or non-null-asserting)
// means a seed endpoint that ever regressed to returning a short array fails loudly at the fixture
// boundary instead of handing a spec a silent `undefined`.
function firstOrThrow<T>(arr: T[], what: string): T {
  const v = arr[0];
  if (v === undefined) throw new Error(`e2e fixture: expected a seeded ${what}, got none back`);
  return v;
}

export interface SeededProject {
  id: string;
  name: string;
}

export interface SeededTask {
  id: string;
  title: string;
}

export interface SeededCompanion {
  projectId: string;
  agentId: string;
  sessionId: string;
  memoryName: string;
  reminderLabel: string;
}

/** A role for a seeded live session: "plain" is the role-less standalone session (stored as NULL role). */
export type SeededLiveRole = "plain" | "manager" | "worker" | "setup" | "workspace-auditor" | "auditor" | "platform" | "assistant";

/** The rows a {@link LoomDaemon.seedLiveSession} call created + the names/titles a spec asserts on. */
export interface SeededLiveSession {
  project: SeededProject;
  projectId: string;
  projectName: string;
  agentId: string;
  agentName: string;
  sessionId: string;
  role: SeededLiveRole;
  /** The bound board task (present only when `task` was requested) — its id + title for assertions. */
  taskId?: string;
  taskTitle?: string;
  /** The seeded wake's note (present only when `wake` was requested) — the SessionWakes chip text. */
  wakeNote?: string;
}

export interface LoomDaemon {
  /** The isolated daemon's actual bound origin, e.g. http://127.0.0.1:4399 — parsed from its boot log. */
  baseURL: string;
  /**
   * This daemon's scratch LOOM_HOME. Exposed for the ONE class of state a spec cannot otherwise build:
   * a skill's reference/script file has NO REST or agent write surface BY DESIGN (only SKILL.md does),
   * so a spec covering the per-file compare/resolve view (card c01fd791) must write such a file
   * directly, exactly as the out-of-band hand-edit it models. Prefer REST for anything REST can express
   * — reaching into the daemon's home to fake state REST owns would test a fiction.
   */
  loomHome: string;
  /**
   * Card 9ccedbee's loopback human-only-write guard secret, read from this daemon's own LOOM_HOME right
   * after boot. `loomPage` seeds it into the browser's localStorage (the same key api.ts's
   * `getLoopbackToken()` reads) so UI-DRIVEN writes — a spec clicking "Save", not just this fixture's own
   * REST helpers — carry it too; a real user gets the same token via `loom open`'s `?token=` URL param,
   * which api.ts captures into localStorage on first load.
   */
  loopbackSecret: string;
  /** Seed a project (with a real, empty git repo as repoPath + a plain dir as vaultPath) via REST. */
  createProject: (name?: string) => Promise<SeededProject>;
  /** Seed a board task on a project via REST — the same store the kanban UI and the MCP task tools share. */
  createTask: (
    projectId: string,
    task: { title: string; body?: string; columnKey?: string; priority?: "p0" | "p1" | "p2" | "p3" },
  ) => Promise<SeededTask>;
  /**
   * Seed project_memory (Memory) rows via the test-only POST /internal/test/seed (card 7ea6ce71) — the ONLY
   * way an e2e spec can put data on the /memory page, since project_memory has NO REST/agent write path (it's
   * written only by the memory MCP). Upserted via db.upsertProjectMemory (the memory_write path); each
   * entry's optional `retrievalCount` is applied as that many real retrieval-bumps so the recall badge +
   * magnitude meter render a non-zero usage signal. Returns the inserted row ids.
   */
  seedProjectMemory: (
    projectId: string,
    entries: { key: string; text: string; title?: string; pinned?: boolean; retrievalCount?: number }[],
  ) => Promise<string[]>;
  /**
   * Seed one `session_usage_samples` row via the test-only POST /internal/test/seed (card 32fd6f4c) — the
   * ONLY way an e2e spec can put data on the Usage page's "Interactive sessions" plane, since that table
   * is otherwise written ONLY by the internal daemon sampler. `LOOM_TEST=1` (set on this fixture's daemon)
   * is what mounts the endpoint; it's entirely absent on a real daemon. Returns the inserted sample id.
   */
  seedUsageSample: (sample: {
    projectId: string;
    sessionId?: string;
    agentId?: string;
    model?: string;
    inputTokens?: number;
    outputTokens?: number;
    cacheCreationTokens?: number;
    cacheReadTokens?: number;
    costUsd?: number;
    /** The DENORMALIZED task attribution (card 58d5a36f) — what the per-project Usage tab's `byTask`
     *  breakdown groups on. Omitted ⇒ null, and the read side then falls back to a live
     *  `sessions.task_id` join, which for the default minted `e2e-session-<uuid>` (no session row at
     *  all) resolves to nothing — i.e. the sample lands in `unattributed`. Pass a real board task id to
     *  attribute it; pass `sessionId` of a seeded manager-role session to land it in
     *  `orchestrationOverhead` instead, which the read side claims BY ROLE regardless of this field. */
    taskId?: string;
    /** The sample's ISO instant. Omitted ⇒ now, which is inside every window a spec would ask for. */
    ts?: string;
  }) => Promise<string>;
  /**
   * Seed a full companion (card 0954ed9c: the Companion Manage e2e spec) via the test-only
   * POST /internal/test/seed — a NOT-LIVE assistant-role session bound to a fresh project+agent, a
   * companion config row (with a bot token, so the Manage tab's masked read-back has something to mask),
   * one authored memory entry, and one reminder. NEVER calls `/api/companion/provision` (spawns a real
   * assistant session) or `/api/companion/config` (arms the runtime via `reconcile()`) — both would trip
   * this fixture's `[pty] spawn` no-spawn guard. Returns the ids the seeded rows carry, plus the seeded
   * memory/reminder's own names for spec assertions.
   *
   * Card e8282e02: `botToken` defaults to a FRESH, per-call unique token (not a shared constant) — so two
   * calls, in the same spec or across different specs on this shared worker daemon, can never collide at
   * `checkTokenCollision` (gateway/server.ts) regardless of seeding or cleanup order. Pass `botToken`
   * explicitly only to deliberately construct a collision (e.g. a negative-control test proving the guard
   * itself still fires). The row is also tracked for {@link LoomDaemon.deleteSeededCompanionConfigs},
   * which `autoIsolation` calls after every test — a spec no longer needs its own cleanup for this.
   */
  seedCompanion: (opts?: {
    name?: string;
    botToken?: string;
    allowedChatId?: string;
    memoryName?: string;
    memoryContent?: string;
    reminderLabel?: string;
    reminderPrompt?: string;
    /**
     * (card e2af6ad7) Register a canned, no-process pty for this companion's session — which also makes
     * its row LIVE — so the Companion page's own read-only Terminal genuinely ATTACHES. Without it the
     * seeded session is `exited`/`dead`, the terminal's `/ws/term` socket never opens, and
     * TerminalPane's stdin write is gated on `readyState === OPEN`: a spec asserting "typing put no
     * stdin frame on the wire" would then pass whether or not the watch-only guard works at all. Either
     * key alone is enough, same contract as {@link LoomDaemon.seedLiveSession}'s own pair.
     */
    ptyGeometry?: { cols: number; rows: number };
    ptyBytes?: string;
    /** (card 79e030d9) Stamp the session's context-exhaustion mark so the recycle control renders. */
    contextExhausted?: boolean;
  }) => Promise<SeededCompanion>;
  /**
   * Seed browsable companion conversation HISTORY (card 59e8e0c9: the conversation-history browser e2e) via
   * the test-only POST /internal/test/seed. Given a companion `sessionId` and an ORDERED list of
   * conversations (each an array of {author,text,viaVoice?,channel?} turns), inserts each conversation's
   * messages then archives it with a "/new" boundary — EXCEPT the last, which stays the OPEN/current one (the
   * live chat). So `[[…], [...]]` yields exactly one ARCHIVED conversation (browsable in the history rail) and
   * one current. Uses the real insertCompanionMessage + startNewCompanionConversation paths (NOT the live WS),
   * so no real companion/pty is needed. Sequential seed calls guarantee the archive lands BETWEEN batches.
   */
  /**
   * Drive a seeded companion's ZERO-REPLY detector by running `turns` REAL completed turns through
   * `incrementTurnSeq` + `checkCompanionReplyHealth` — the exact pair production's `onTurnCompleted` runs
   * (card 8bda9fc6). The ONLY way an e2e spec can reach the alert state: it is written off a completed pty
   * turn, and this fixture's no-spawn guard forbids a real pty. Nothing is hand-set — the spec drives the
   * real detector, so a broken detector fails the spec rather than being papered over by a seeded flag.
   * `turns` must exceed the detector's threshold (20) by ONE to alert: the very first completed turn is
   * consumed by the detector's lazy baseline, which seeds the streak start without alerting.
   */
  seedCompanionTurns: (sessionId: string, turns: number) => Promise<void>;
  /**
   * Land a genuine chat_reply for a companion — `db.recordChatReplyDelivered`, the exact writer
   * chat-gateway.ts calls on a successful delivery. ENDS any zero-reply streak in progress, so a spec can
   * prove the alert CLEARS rather than latching on (card 8bda9fc6).
   */
  seedCompanionReplyDelivered: (sessionId: string) => Promise<void>;
  /**
   * card 1b0df437: a DIRECT `db.setCompanionHome` write via the test-only POST /internal/test/seed,
   * bypassing `validateHomeTarget` (the REST `PUT /api/companion/home` route refuses a home with no live
   * binding, and every production write path either validates liveness up front or reconciles it away on
   * the next binding mutation) — the ONLY way an e2e spec can reach the "home set, no live binding backing
   * it" state the home-route-refused banner surfaces.
   */
  seedCompanionHome: (sessionId: string, home: { channel: string; chatId: string }) => Promise<void>;
  seedCompanionConversations: (
    sessionId: string,
    conversations: { author: "user" | "companion"; text: string; viaVoice?: boolean; channel?: string }[][],
  ) => Promise<void>;
  /**
   * Seed a LIVE-but-NO-PTY session (card d01311b6: the unified terminal / sessions e2e spec) via the
   * test-only POST /internal/test/seed — a `processState:"live"` session row inserted directly through
   * `deps.db.insertSession`, so it renders as live in the session list + the unified <TerminalCard> chrome
   * mounts, while the /ws/term attach is a genuine no-op (no pty). NEVER calls startSession (which spawns a
   * real claude and would trip this fixture's `[pty] spawn` no-spawn guard). By default it mints its OWN
   * fresh project + agent; pass `project`/`agentId` to place several sessions in ONE project (e.g. a manager
   * + its worker for the fleet grouping / role-scoped tabs). Optionally binds a board task (`task`, so the
   * SessionTaskCard sub-panel renders) and/or a pending wake (`wake`, so the SessionWakes sub-panel renders
   * — both draw nothing when empty). Returns the seeded ids + names/titles for assertions.
   *
   * `ptyGeometry`/`ptyBytes` (card a53e6bc9): register a canned, no-process pty entry (PtyHost.seedCanned)
   * alongside the DB row, so — UNLIKE a plain seeded session, whose `/ws/term` attach is a genuine no-op —
   * a client actually attaching this session's terminal WS replays the pinned cols/rows + the given bytes
   * verbatim. Lets a spec prove faithful terminal RENDERING (letterbox / oscillation bugs) with no real
   * claude spawn and no client-side monkeypatching. Either key alone is enough to register the entry;
   * omitted `ptyGeometry` falls back to the project's own resolved pty config.
   */
  seedLiveSession: (opts?: {
    project?: SeededProject;
    /** Override the minted session id. The default `e2e-live-<uuid>` makes EVERY seeded session render
     *  the same 8-char short id in the UI (`id.slice(0, 8)` → "e2e-live"), which two existing specs already
     *  had to route around — pass a distinct prefix when a spec needs to tell two seeded rows apart ON
     *  SCREEN. Omitted ⇒ the default mint, byte-identical to every existing call. */
    id?: string;
    agentId?: string;
    agentName?: string;
    role?: SeededLiveRole;
    busy?: boolean;
    parentSessionId?: string;
    branch?: string;
    title?: string;
    task?: { title?: string; body?: string; columnKey?: string; priority?: "p0" | "p1" | "p2" | "p3" };
    wake?: { note?: string };
    ptyGeometry?: { cols: number; rows: number };
    ptyBytes?: string;
    /** The model string ContextUsage resolves a context window against — set alongside `ctxInputTokens`
     *  so a spec's expected `%` is derivable rather than a magic number. */
    model?: string;
    /** Measured context occupancy (card b449be97). `0` is a legitimate MEASURED value (a real 0% meter),
     *  distinct from omitting this field entirely (renders as the archive's "never measured" dash) — the
     *  seed endpoint distinguishes the two via `??`, never `||`, so pass `0` explicitly to seed that case. */
    ctxInputTokens?: number;
    /** The pinned vendor CLI (card 8dfaf750). The ONLY way a hermetic spec can build a CODEX session:
     *  `harness` is pinned onto the row from the resolved Profile at spawn, and spawning is exactly what
     *  the no-spawn guard forbids. Omitted ⇒ NULL ⇒ "claude", byte-identical to every existing call. */
    harness?: "claude" | "codex";
    /** (card 65294dcc) Omitted ⇒ "live", byte-identical to every existing call. Pass "exited" to build a
     *  dead-but-visible row (e.g. for a lastError-prefix-keyed derivation like isOrphanedFleet). */
    processState?: "none" | "starting" | "live" | "exited";
    /** (card 65294dcc) Omitted ⇒ null. The ONLY way a spec can seed a row that matches a lastError-prefix-
     *  keyed web derivation (isOrphanedFleet/isCrashLooped in packages/web/src/lib/attention.ts). */
    lastError?: string;
    /** (card a56270da) The session-row connection grant — the only way a spec can give a seeded session a
     *  row-keyed tool such as `ssh_exec`. Omitted ⇒ none, byte-identical to every existing call. */
    connections?: string[];
    /** (card 158cb01a) Pin `restrictedTools: true` on the seeded row (agent resolves false => a loosening re-pin). */
    restrictedTools?: boolean;
  }) => Promise<SeededLiveSession>;
  /**
   * Enqueue a message straight onto a LIVE session's pty FIFO with a chosen source+kind via POST
   * /internal/test/seed — the ONLY way an e2e spec can seed a Loom `kind:"warning"` operational nudge
   * (e.g. [loom:worker-idle]) into a session's queue, since the human REST path (POST /input) only ever
   * produces source:"human" + kind:"agent" entries. Delegates to the same PtyHost.enqueueStdin the real
   * nudge watchers use, so delivered-vs-held tracks busy state exactly as in prod. Requires a live pty
   * entry — seed a `seedLiveSession({ ptyGeometry, ptyBytes })` canned session first, then arm busy with a
   * leading (delivered) entry so a trailing warning is HELD. Returns the enqueue outcome per entry.
   */
  /**
   * Card 019d2e7a — RESPAWN a seeded session's canned pty in place: drop the entry currently registered
   * under this session id and register a fresh one, exactly as a real Stop→Resume replaces a session's
   * `Live`. The session's DB row is untouched. This is how a spec drives the daemon's subscriber-migration
   * chokepoint (`PtyHost.adoptSubscribers`) from a real browser over a real `/ws/term` — a genuine respawn
   * would need a genuine spawn, which this fixture's no-spawn guard forbids by design, and the migration
   * runs through the SAME production code either way. Requires a session already seeded with
   * `ptyGeometry`/`ptyBytes`; the new bytes are what the surviving viewer must end up showing.
   */
  /** Card 55de3b68: flip a seeded session to `exited` through the daemon's own Db.setProcessState (what a real pty exit calls). */
  exitSeededSession: (sessionId: string) => Promise<void>;
  respawnSeededPty: (opts: {
    sessionId: string;
    ptyGeometry?: { cols: number; rows: number };
    ptyBytes?: string;
  }) => Promise<void>;
  enqueueMessage: (opts: {
    sessionId: string; text: string; source?: "human" | "system"; kind?: "warning" | "agent";
  }) => Promise<{ delivered: boolean; position?: number }>;
  /**
   * Seed a raw orchestration_events audit row via POST /internal/test/seed (card 12204d22) — the ONLY way
   * an e2e spec can drive an attention item that's derived from a manager's event stream (e.g. a
   * `merge_request`, which the project Overview's Attention section renders as a rich Review-queue card).
   * Inserted straight through the daemon's appendEvent writer; it NEVER runs a real review or merge.
   * Returns the inserted event id.
   *
   * A `session_recovery_abandoned` row is ALSO recorded for
   * {@link LoomDaemon.supersedeSeededCrashAbandonments} to clear after the test — see that method's doc for
   * why that one kind cannot self-clean the way `merge_request` does.
   */
  seedOrchestrationEvent: (evt: {
    managerSessionId: string; kind: string;
    workerSessionId?: string; taskId?: string; detail?: Record<string, unknown>;
  }) => Promise<string>;
  /**
   * Seed a schedule's DEFERRED state (card 53edd8d5: the Schedules-UI "deferred: <reason>" badge) via
   * POST /internal/test/seed — the ONLY way an e2e spec can drive it, since the real path is a
   * budget-gated Scheduler tick and the e2e daemon boots with LOOM_SCHEDULER_ENABLED=0 (no real tick ever
   * runs). Calls the SAME `db.markDeferred` the Scheduler itself uses, so the seeded schedule round-trips
   * through GET /api/schedules exactly as a real deferral would. Returns the scheduleId (echoed back).
   */
  seedScheduleDeferral: (d: { scheduleId: string; reason?: string; at?: string }) => Promise<string>;
  /**
   * Seed a mainline-watermark row (card 40646822's e2e: the REST git-commit mainline-trust-freeze
   * prompt) via POST /internal/test/seed — the ONLY way an e2e spec can establish Loom's own "trusted
   * mainline branch" baseline for a project/repoKey, since the real path is either an actual worker
   * landing or the boot-time first-sight sweep (which runs once, before a spec's own project exists) —
   * both unreachable from this hermetic, no-real-spawn fixture. Writes directly under the SAME
   * `mainlineWatermarkKey` shape `resetMainlineWatermark`/`checkMainlineMove` already read, so a seeded
   * row round-trips through the real `willFreezeMainlineTrust` check exactly as a real baseline would.
   * `repoKey` defaults to "primary". Returns the seeded key (`<projectId>:<repoKey>`, echoed back).
   */
  seedMainlineWatermark: (w: { projectId: string; repoKey?: string; branch: string; sha: string }) => Promise<string>;
  /**
   * Seed agent mail ledger rows (card 4e8d6e1c: the Connections page's agent mail log) via POST /internal/test/seed.
   * A real row is written only by MailSendService after real SMTP/IMAP, which this hermetic fixture never drives, so
   * the seed goes through the SAME ledger writers the service uses (reserve + finish, or the refusal writer). The
   * ledger has no delete path, so rows outlive the spec: assert on a spec-unique subject. Returns the row ids.
   */
  seedMailSendEvents: (rows: {
    sessionId: string; connectionId: string; profileId?: string | null; mode?: "send" | "draft";
    recipients?: string[]; subject?: string; outcome: string; accepted?: number; copy?: string; tsAgoMs?: number;
  }[]) => Promise<string[]>;
  /**
   * Seed a manager→human DECISION INBOX question (card 8701bdbb, child B e2e) via POST /internal/test/seed —
   * the ONLY way an e2e spec can drive the decision surfaces (the attention item, the /question/:id answer
   * page, the global inbox, the fleet affordance). Inserted straight through deps.db.insertQuestion (the
   * same writer question_ask uses); it NEVER runs a real ask. Point `sessionId` at a seeded live manager
   * session so the fleet affordance + "jump to live session" resolve. Returns the inserted question id.
   *
   * A PENDING seeded question renders a GLOBAL "DECISION NEEDED" notification toast (the attention plane is
   * daemon-wide, not per-page), so on the SHARED worker daemon it leaks into every LATER spec's page and its
   * toast stack overlays the bottom-right corner of the viewport — where e.g. the composer's "Preset prompts"
   * trigger lives, so a click there can punch through into a toast. `autoIsolation` therefore auto-resolves
   * every seeded question after each test (see {@link LoomDaemon.resolveSeededQuestions}); specs don't clean
   * up their own.
   */
  seedQuestion: (q: {
    sessionId: string; projectId: string; title?: string; body?: string;
    // Card 5b22b262 — the IMMUTABLE filer, distinct from `sessionId` (the MUTABLE routing target that
    // `reparentQuestions` rewrites on every recycle). Omit it and the daemon defaults it to `sessionId`,
    // exactly as a real ask does, so every existing spec is unchanged. Set it to a DIFFERENT session id
    // to seed the diverged row the Requests UI must render as "filed by X · now routed to Y"; set it to
    // explicit `null` to seed a legacy pre-column row, which must render "filer unknown".
    filedBySessionId?: string | null;
    // Requests-object generalization (card 695ebab0): `type` + its per-type ask-time payload. The daemon
    // seed handler already forwards all of these to insertQuestion; a spec that omits `type` gets the
    // default "decision" shape (byte-identical to before).
    type?: "decision" | "input" | "permission" | "credential" | "notice";
    options?: string[] | null; recommendation?: string | null; taskId?: string | null;
    permissionAction?: string | null; permissionScopeHint?: "once" | "standing" | null; permissionExpiresAt?: string | null;
    credentialEnvVar?: string | null;
    // Card 59fa6403 round 2 — "notice" widened in alongside the existing three. A self-terminal notice
    // seeded with `state:"notice"` needs createdAt/answeredAt passed explicitly (below) for an
    // age-dependent test (e.g. the Inbox's 7-day visibility window); the seed route never derives them
    // for this state the way it does for "answered"/"consumed".
    state?: "pending" | "answered" | "consumed" | "notice"; chosenOption?: string | null; note?: string | null;
    createdAt?: string; answeredAt?: string;
    // Stale-Request escalation (card 99d41588) + its durable snooze (card 889ae619, iii-a) — seed an
    // ALREADY-STALE (and optionally already-snoozed) pending row directly, since the real escalation path
    // is a staleRequestMinutes-gated IdleWatcher tick a spec can't wait out.
    escalatedAt?: string | null; acknowledgedUntil?: string | null;
    // Attachments (epic 7d1d66ab — the inbox manifest, card 19b7cf7a). The daemon seed writes REAL BYTES
    // into the same per-question store dir the serving route reads from, so `available` is derived by the
    // same live existsSync as a real attachment — never a hand-set flag. Give `content` (utf8, e.g. an
    // html mockup) or `contentBase64` (e.g. a real PNG); OMIT BOTH to seed the UNAVAILABLE row the
    // manifest must keep rendering struck through. `kind` defaults to the server's own extension
    // derivation over `label`, so a spec gets the real classification rather than one it asserted.
    attachments?: {
      label: string; kind?: "image" | "html" | "markdown" | "text" | "other"; content?: string; contentBase64?: string;
      sizeBytes?: number; imageDimensions?: { width: number; height: number } | null; openedAt?: string | null;
    }[];
  }) => Promise<string>;
  /**
   * Spawn ONE real, LIVE host shell via `POST /api/terminals` (card ShellTile-e2e) — the ONLY way to make a
   * live ShellTile render, since a raw shell is an ephemeral PtyHost process, not a DB Session row (so it can
   * NOT be seeded through /internal/test/seed like a live session). This logs `[pty] spawnShell …`, which the
   * narrowed no-spawn guard (`/\[pty\] spawn\b/`) DELIBERATELY lets through — a local host shell is unmetered
   * and benign, unlike a real claude `[pty] spawn …`. With no `command`, the daemon uses its detected default
   * shell (pwsh/cmd on win32, `$SHELL`/bash on POSIX), so this stays cross-platform. Tracks the id for
   * {@link LoomDaemon.killSpawnedShells}. Returns the spawned shell's id + the owning project (for filtering
   * the /terminals grid to this test's shell on the shared worker daemon).
   */
  spawnShell: (opts?: { project?: SeededProject; command?: string; label?: string }) => Promise<{
    id: string;
    project: SeededProject;
    projectName: string;
    label: string;
  }>;
  /**
   * Hard-kill (`DELETE /api/terminals/:id`) every shell spawned by {@link LoomDaemon.spawnShell} so far. The
   * `autoIsolation` auto fixture calls this after EVERY test, so specs no longer need their own afterEach: a
   * leaked live shell would keep a real host pty alive and pollute a sibling spec's Shells lane. Idempotent
   * (an already-gone id is a no-op on the daemon side).
   */
  killSpawnedShells: () => Promise<void>;
  /**
   * Archive every session seeded by {@link LoomDaemon.seedLiveSession} OR {@link LoomDaemon.seedCompanion} so
   * far (sets archived_at via the test-only seed endpoint), removing them from the session rail. The
   * `autoIsolation` auto fixture calls this after EVERY test, so specs no longer need their own afterEach:
   * the e2e worker daemon is SHARED across spec files, so a lingering session row (a `live` terminal OR a
   * non-archived exited companion) would pollute a LATER spec's global "no live sessions" empty-state — the
   * Usage page's Live-occupancy plane counts EVERY non-archived session, not just live ones. Idempotent (an
   * already-archived / unknown id is a no-op).
   */
  archiveSeededSessions: () => Promise<void>;
  /**
   * Delete every `companion_config` row seeded by {@link LoomDaemon.seedCompanion} so far, via the real
   * human-only `DELETE /api/companion/config/:sessionId` route (bearer-gated — carried automatically by
   * this fixture's global-fetch patch). The `autoIsolation` auto fixture calls this after EVERY test, so
   * specs no longer need their own afterEach for it: `companion_config` rows outlive session archival
   * (archiving the session alone leaves the config row — and its enabled bot token — live), and the shared
   * worker daemon's `checkTokenCollision` guard (gateway/server.ts) refuses ANY later config save that
   * arms a token an un-cleaned sibling's row still holds. Idempotent (the route returns `{ok:true}`
   * unconditionally, even for an already-deleted/unknown sessionId) and best-effort, same posture as
   * {@link LoomDaemon.killSpawnedShells}.
   */
  deleteSeededCompanionConfigs: () => Promise<void>;
  /**
   * Answer (pending → answered) every question seeded by {@link LoomDaemon.seedQuestion} so far, via the real
   * human-only `POST /api/questions/:id/answer` route. The `autoIsolation` auto fixture calls this after EVERY
   * test: a PENDING question stays a GLOBAL "DECISION NEEDED" attention item, so on the SHARED worker daemon it
   * would keep pushing notification toasts onto every LATER spec's page — and that toast stack overlays the
   * viewport's bottom-right corner, where a `force`-click on the composer's "Preset prompts" trigger could
   * punch through into a toast and navigate away. Answered questions leave the attention plane, closing that
   * forward leak centrally. Idempotent + best-effort: a question a spec already answered (decision-inbox) or an
   * unknown id just 400/404s and is ignored; the manager-nudge the route enqueues is a no-op for a seeded
   * no-pty session, so no real claude is ever spawned.
   */
  resolveSeededQuestions: () => Promise<void>;
  /**
   * File a superseding `session_recovered` row for every session {@link LoomDaemon.seedOrchestrationEvent}
   * seeded a `session_recovery_abandoned` for, so the global CRASH-LOOPED attention item that row derives
   * clears. The `autoIsolation` auto fixture calls this after EVERY test — a FIFTH forward leak, and the
   * one that does NOT look like one at the call site.
   *
   * @decision 2bbeed83 — never move this into the seeding spec's afterEach (the seeder is INCIDENTAL),
   * never widen it past the ids recorded at seed time, never downgrade the read-back from a throw.
   * Unlike `merge_request`, archival REVEALS this item rather than clearing it.
   */
  supersedeSeededCrashAbandonments: () => Promise<void>;
}

export const test = base.extend<{ loomPage: Page; autoIsolation: void }, { loomDaemon: LoomDaemon }>({
  // INVARIANT 1 — the first-run "Welcome to Loom" modal is dismissed for EVERY spec, baked in here so no
  // spec re-derives it. App.tsx › FirstRunWelcome (WELCOME_DISMISSED_KEY = "loom.setupWelcomeDismissed")
  // is a full-viewport overlay that intercepts pointer events on a fresh daemon (no ordinary projects)
  // until dismissed — an un-dismissed modal makes every spec's first click time out. Overriding `context`
  // (rather than each spec's own beforeEach) applies the init script to every page the context creates,
  // including the built-in `page` fixture derived from it. Specs must NOT depend on dismissing it
  // themselves.
  context: async ({ context, loomDaemon }, use) => {
    await context.addInitScript((loopbackToken: string) => {
      try {
        localStorage.setItem("loom.setupWelcomeDismissed", "1");
        // Card a53e6bc9: flip Terminal.tsx's xterm instances into screenReaderMode for e2e ONLY — prod
        // stays byte-identical (off). Read by Terminal.tsx before any WS/xterm setup, so it's live for
        // every terminal a spec's page ever mounts (incl. terminal-canned-pty.spec.ts's accessibility-tree
        // assertions).
        localStorage.setItem("loom.e2e", "1");
        // Card 783dca99: card 9ccedbee's loopback write guard requires this Bearer token on every
        // UI-driven write (a spec clicking "Save"), not just this fixture's own REST seed helpers. A real
        // user gets it via `loom open`'s `?token=` URL param, which api.ts's `getLoopbackToken()` captures
        // into this SAME localStorage key on first load — seeding it directly here is the harness's
        // equivalent, live from this context's very first page with no token-bearing navigation needed.
        localStorage.setItem("loom.loopbackToken", loopbackToken);
      } catch { /* storage may be unavailable */ }
    }, loomDaemon.loopbackSecret);
    await use(context);
  },

  // INVARIANT 2 — per-spec isolation cleanup, baked in as an auto fixture so it runs after EVERY test
  // without a spec writing its own afterEach. The `loomDaemon` is worker-scoped + SHARED across all spec
  // files (playwright.config.ts: workers:1, fullyParallel:false), so a session a spec seeds (a live
  // terminal OR an exited companion) lingers into the NEXT spec and pollutes its global-visible empty
  // states — the Usage page's Live-occupancy plane counts EVERY non-archived session, not just live ones
  // (the pre-existing companion→usage leak). A seeded PENDING question is a second forward leak: it stays a
  // GLOBAL "DECISION NEEDED" attention item whose toast stack overlays every later page's bottom-right corner
  // (it navigated a `force`-click on the composer's "Preset prompts" trigger straight into a toast). A
  // seeded companion_config row is a FOURTH leak, structurally fixed by card e8282e02: it outlives session
  // archival, and the shared daemon's `checkTokenCollision` guard refuses ANY later config save that arms a
  // token an un-cleaned sibling's row still holds — see {@link LoomDaemon.deleteSeededCompanionConfigs}'s
  // own doc. A seeded `session_recovery_abandoned` row is a FIFTH leak, and the only one archival makes
  // WORSE rather than better: its CRASH-LOOPED attention item has no liveness filter and no expiry, so
  // archiving the subject session REVEALS it daemon-wide instead of clearing it (card 2bbeed83) — see
  // {@link LoomDaemon.supersedeSeededCrashAbandonments}'s own doc. Archiving seeded sessions, hard-killing
  // spawned host shells, deleting seeded companion configs, answering seeded questions, AND superseding
  // seeded crash-loop abandonments after each test closes all five forward leaks centrally. Idempotent: an
  // already-archived / already-killed / already-deleted / already-answered / already-superseded id is a
  // no-op, so a spec that also cleans up explicitly is harmless.
  autoIsolation: [async ({ loomDaemon }, use) => {
    await use();
    await loomDaemon.killSpawnedShells();
    await loomDaemon.deleteSeededCompanionConfigs();
    await loomDaemon.archiveSeededSessions();
    await loomDaemon.resolveSeededQuestions();
    await loomDaemon.supersedeSeededCrashAbandonments();
  }, { auto: true }],

  // eslint-disable-next-line no-empty-pattern
  loomDaemon: [async ({}, use) => {
    if (!existsSync(DAEMON_INDEX)) {
      throw new Error(`daemon dist not found at ${DAEMON_INDEX} — run "pnpm build" first (turbo builds shared -> web -> daemon).`);
    }
    if (!existsSync(path.join(WEB_DIST, "index.html"))) {
      throw new Error(`web dist not found at ${WEB_DIST} — run "pnpm build" first.`);
    }

    const scratchRoot = mkdtempSync(path.join(tmpdir(), "loom-e2e-"));
    const loomHome = path.join(scratchRoot, "home");
    mkdirSync(loomHome, { recursive: true });
    const userHome = path.join(scratchRoot, "userhome");
    mkdirSync(userHome, { recursive: true });
    const seedRoot = path.join(scratchRoot, "seed");
    mkdirSync(seedRoot, { recursive: true });

    // Card dd0f334b: a SYNTHETIC Thunderbird profile (invented example.test names, empty mbox files) for the
    // Profiles mail-access picker spec, handed to the daemon via the human-only LOOM_THUNDERBIRD_PROFILE override
    // so `GET /api/mail/thunderbird` never touches a real profile. Inert for every other spec.
    const tbProfile = path.join(scratchRoot, "thunderbird-profile");
    mkdirSync(path.join(tbProfile, "ImapMail", "imap.example.test", "INBOX.sbd"), { recursive: true });
    writeFileSync(path.join(tbProfile, "prefs.js"), [
      'user_pref("mail.account.account1.server", "server1");',
      'user_pref("mail.server.server1.type", "imap");',
      'user_pref("mail.server.server1.hostname", "imap.example.test");',
      'user_pref("mail.server.server1.userName", "alice");',
      'user_pref("mail.server.server1.name", "Alice IMAP");',
      'user_pref("mail.server.server1.directory-rel", "[ProfD]ImapMail/imap.example.test");',
      "",
    ].join("\n"));
    for (const f of ["INBOX", "Secret", path.join("INBOX.sbd", "Receipts")]) writeFileSync(path.join(tbProfile, "ImapMail", "imap.example.test", f), "");

    // 1. Pre-stamp the first-run marker BEFORE the daemon ever boots against this LOOM_HOME.
    execFileSync(process.execPath, [PRESTAMP_SCRIPT], {
      env: { ...process.env, LOOM_HOME: loomHome, LOOM_TEST: "1" },
      stdio: "pipe",
    });

    // LOOM_PORT=0 asks the daemon to bind an OS-assigned free port — never a fixed number, so
    // concurrent `playwright test` invocations on the same machine (not just concurrent workers
    // within one run) can never collide on it. The daemon's listen line reports the real bound
    // port (index.ts logs fastify's resolved `listeningOrigin`, not the raw LOOM_PORT env value).

    let log = "";
    const child = spawn(process.execPath, [DAEMON_INDEX], {
      env: {
        ...process.env,
        // The Settings page reads the user-level Claude settings: never the host's real ones.
        CLAUDE_CONFIG_DIR: undefined,
        LOOM_HOME: loomHome,
        // Card dcc09144: sandbox the home dir too, so even a lost LOOM_HOME could never resolve to the real ~/.loom.
        HOME: userHome,
        USERPROFILE: userHome,
        LOOM_PORT: "0",
        LOOM_WEB_DIST: WEB_DIST,
        LOOM_THUNDERBIRD_PROFILE: tbProfile,
        LOOM_DEV: "0",
        LOOM_SCHEDULER_ENABLED: "0",
        LOOM_PYTHON_NO_PROVISION: "1",
        LOOM_SUPPRESS_USAGE_POLLER: "1",
        LOOM_TEST: "1",
        // A `seedCanned` entry (kind:"canned") has no hook relay (pty/host.ts only wires deliverHook for
        // kind:"claude"), so once a spec arms busy on one via a real enqueueStdin/submit() — the ONLY
        // documented way to do it (see `enqueue`'s doc above) — its Enter can never get `enterConfirmed`.
        // submit()'s own verify-and-retry loop doesn't special-case non-claude kinds, so left at its
        // default ~3.6s budget (SUBMIT_MAX_ATTEMPTS × SUBMIT_VERIFY_TIMEOUT_MS) it hits GIVE-UP RECOVERY
        // and re-queues that already-"delivered" text onto `live.pending` mid-spec — corrupting any
        // queue-count assertion that runs more than a few seconds after arming busy this way (found via
        // terminal-queue-ledger.spec.ts, which failed deterministically ~15s in). Stretch the verify
        // window far past any single spec's realistic runtime so give-up never fires against a canned
        // session for the life of this daemon; harmless for kind:"claude" too, since e2e never spawns one.
        LOOM_SUBMIT_VERIFY_TIMEOUT_MS: "600000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (c: Buffer) => { log += c.toString(); });
    child.stderr?.on("data", (c: Buffer) => { log += c.toString(); });

    let baseURL: string;
    try {
      baseURL = await waitForListenLine(child, () => log);
      await sleep(POST_LISTEN_GRACE_MS); // let the post-listen boot continuation (first-run check) finish
      assertNoRealClaudeSpawn(log, "post-boot");
    } catch (err) {
      try { child.kill(); } catch { /* best-effort */ }
      throw err;
    }

    // Card 9ccedbee generates this secret UNCONDITIONALLY before the gateway ever starts listening
    // (index.ts's `main()` calls getOrCreateLoopbackSecret() before buildServer()) — so it's already on
    // disk under this daemon's own LOOM_HOME by the time the listen line above resolves. Read it once so
    // every write helper below (and the browser page, via loomPage) can present it.
    const loopbackSecret = readFileSync(path.join(loomHome, "gateway-loopback.key"), "utf8").trim();
    currentLoopbackSecret = loopbackSecret;
    currentDaemonBaseURL = baseURL;

    const createProject = async (name?: string): Promise<SeededProject> => {
      const dirId = randomUUID();
      const repoPath = path.join(seedRoot, `repo-${dirId}`);
      const vaultPath = path.join(seedRoot, `vault-${dirId}`);
      mkdirSync(repoPath, { recursive: true });
      mkdirSync(vaultPath, { recursive: true });
      execFileSync("git", ["init", "-q", repoPath]);
      return apiPost<SeededProject>(baseURL, "/api/projects", {
        name: name ?? `e2e-${dirId.slice(0, 8)}`,
        repoPath,
        vaultPath,
      });
    };

    const createTask: LoomDaemon["createTask"] = (projectId, task) =>
      apiPost<SeededTask>(baseURL, `/api/projects/${projectId}/tasks`, task);

    // Track every seeded session id (live terminals + companions) so afterEach can archive them off the
    // shared daemon's rail (any non-archived row pollutes a later spec's global "no live sessions" state).
    const seededSessionIds: string[] = [];
    // Track every seeded question id so afterEach can answer them off the shared daemon's attention plane — a
    // lingering PENDING question keeps pushing a global "DECISION NEEDED" toast onto every later spec's page.
    const seededQuestionIds: string[] = [];
    // Card e8282e02: track every seeded companion's sessionId so afterEach can delete its companion_config
    // row — a row that outlives archival and keeps its (now unique-by-default) bot token enabled.
    const seededCompanionConfigSessionIds: string[] = [];
    // Card 2bbeed83: track the SUBJECT session of every seeded `session_recovery_abandoned` row so afterEach
    // can supersede it — its CRASH-LOOPED attention item has no liveness filter and no expiry, so archiving
    // the session reveals it daemon-wide rather than clearing it.
    const seededCrashAbandonmentSessionIds: string[] = [];

    const seedProjectMemory: LoomDaemon["seedProjectMemory"] = async (projectId, entries) => {
      const res = await apiPost<{ projectMemoryIds: string[] }>(baseURL, "/internal/test/seed", {
        projectMemory: entries.map((e) => ({ projectId, ...e })),
      });
      return res.projectMemoryIds;
    };

    const seedUsageSample: LoomDaemon["seedUsageSample"] = async (sample) => {
      const res = await apiPost<{ usageSampleIds: string[] }>(baseURL, "/internal/test/seed", {
        usageSamples: [{ sessionId: `e2e-session-${randomUUID()}`, ...sample }],
      });
      return firstOrThrow(res.usageSampleIds, "usageSampleId");
    };

    const seedCompanion: LoomDaemon["seedCompanion"] = async (opts = {}) => {
      // DELIBERATELY un-sliced — unlike seedLiveSession's/spawnShell's `.slice(0, 8)` project names, this
      // one keeps the FULL uuid (46 chars total). This worker-scoped daemon is shared across every spec in
      // the worker, and this project's name lingers in it (only sessions get archived in afterEach, not
      // projects) long enough for a LATER spec's Settings page to render it in the Project A/B `<select>`
      // (ProjectLinksPanel, Settings.tsx) — a native `<select>` auto-sizes its closed box to its widest
      // `<option>`, so this is the one fixture name long enough (past the ~38-char / ~8px-per-char
      // overflow threshold) to have caught the real overflow defect fixed under card 7539206b, exercised
      // by settings-narrow-viewport.spec.ts's page-wide overflow measurement. Slicing this to match its
      // siblings would leave that suite green while silently deleting the only fixture exercising the
      // long-name path — see card 1dc4199d. Do not shorten it.
      const project = await createProject(`companion-${randomUUID()}`);
      const name = opts.name ?? "Ada";
      // The agent's own `name` is what the Companion page's header label actually renders (via the
      // seeded session's `agentName`) — the companion CONFIG's own `name` field (below) is stored +
      // returned masked over REST but has no dedicated display in the Manage tab today. Using the same
      // name for both means a spec asserting "the companion's name is visible" holds either way.
      const agent = await apiPost<{ id: string }>(baseURL, `/api/projects/${project.id}/agents`, { name });
      const sessionId = `e2e-companion-${randomUUID()}`;
      const memoryName = opts.memoryName ?? "user-preferences";
      const reminderLabel = opts.reminderLabel ?? "Morning check-in";
      await apiPost(baseURL, "/internal/test/seed", {
        companionSessions: [{
          id: sessionId, projectId: project.id, agentId: agent.id,
          ...(opts.contextExhausted ? { contextExhausted: true } : {}),
          ...(opts.ptyGeometry ? { ptyGeometry: opts.ptyGeometry } : {}),
          ...(typeof opts.ptyBytes === "string" ? { ptyBytes: opts.ptyBytes } : {}),
        }],
        companionConfigs: [{
          sessionId, enabled: true, name,
          // Card e8282e02: a fresh token PER CALL by default — the shared constant this used to default
          // to is exactly what let one un-cleaned sibling poison every later spec's config save (see
          // checkTokenCollision, gateway/server.ts). Pass botToken explicitly only to deliberately
          // construct a collision (e.g. a negative control proving the guard still fires).
          botToken: opts.botToken ?? `123456:e2e-${randomUUID()}`,
          allowedChatId: opts.allowedChatId ?? "999",
        }],
        companionMemories: [{
          sessionId, name: memoryName,
          content: opts.memoryContent ?? "---\ndescription: seeded for the Companion Manage e2e spec\n---\nLikes concise answers.",
        }],
        companionReminders: [{ sessionId, label: reminderLabel, prompt: opts.reminderPrompt ?? "Anything worth surfacing?" }],
      });
      // Track for archiveSeededSessions: a seeded companion is a non-archived (exited) session row, so it too
      // counts in a later spec's global "no live sessions" plane if it isn't cleaned up.
      seededSessionIds.push(sessionId);
      // Track for deleteSeededCompanionConfigs: the companion_config row outlives session archival.
      seededCompanionConfigSessionIds.push(sessionId);
      return { projectId: project.id, agentId: agent.id, sessionId, memoryName, reminderLabel };
    };

    const seedCompanionTurns: LoomDaemon["seedCompanionTurns"] = async (sessionId, turns) => {
      await apiPost(baseURL, "/internal/test/seed", { companionTurns: [{ sessionId, turns }] });
    };

    const seedCompanionHome: LoomDaemon["seedCompanionHome"] = async (sessionId, home) => {
      await apiPost(baseURL, "/internal/test/seed", { companionHomes: [{ sessionId, ...home }] });
    };

    const seedCompanionReplyDelivered: LoomDaemon["seedCompanionReplyDelivered"] = async (sessionId) => {
      await apiPost(baseURL, "/internal/test/seed", { companionReplyDelivered: [sessionId] });
    };

    const seedCompanionConversations: LoomDaemon["seedCompanionConversations"] = async (sessionId, conversations) => {
      for (const [i, conversation] of conversations.entries()) {
        await apiPost(baseURL, "/internal/test/seed", {
          companionMessages: conversation.map((m) => ({ sessionId, ...m })),
        });
        // Archive every conversation but the last (the last stays open/current = the live chat). Each call is
        // a separate, sequential round trip, so the "/new" boundary reliably lands BETWEEN message batches.
        if (i < conversations.length - 1) {
          await apiPost(baseURL, "/internal/test/seed", { companionNewConversation: [sessionId] });
        }
      }
    };

    const seedLiveSession: LoomDaemon["seedLiveSession"] = async (opts = {}) => {
      const project = opts.project ?? await createProject(`live-${randomUUID().slice(0, 8)}`);
      const agentName = opts.agentName ?? "Seeded Agent";
      // A second session under the same name in one project is a second session OF THAT AGENT — two
      // workers of one "Dev" is exactly what a real fleet produces, and what some specs seed on purpose.
      // Reuse the project's existing agent of that name rather than minting another: the daemon refuses
      // a duplicate agent name per project (commit 4d5821f1), and a renamed copy ("Dev 2") would quietly
      // change what such a spec is about.
      const agentId = opts.agentId ?? await (async () => {
        const res = await fetch(`${baseURL}/api/projects/${project.id}/agents`);
        if (!res.ok) throw new Error(`GET /api/projects/${project.id}/agents -> ${res.status}: ${await res.text()}`);
        const existing = ((await res.json()) as { id: string; name: string }[]).find((a) => a.name === agentName);
        return existing?.id
          ?? (await apiPost<{ id: string }>(baseURL, `/api/projects/${project.id}/agents`, { name: agentName })).id;
      })();
      const role = opts.role ?? "plain";

      let taskId: string | undefined;
      let taskTitle: string | undefined;
      if (opts.task) {
        const t = await createTask(project.id, {
          title: opts.task.title ?? `bound-task-${randomUUID().slice(0, 8)}`,
          body: opts.task.body,
          columnKey: opts.task.columnKey ?? "in_progress",
          priority: opts.task.priority,
        });
        taskId = t.id;
        taskTitle = t.title;
      }

      const sessionId = opts.id ?? `e2e-live-${randomUUID()}`;
      const wakeNote = opts.wake ? (opts.wake.note ?? "seeded wake — e2e") : undefined;
      await apiPost(baseURL, "/internal/test/seed", {
        liveSessions: [{
          id: sessionId, projectId: project.id, agentId, role, busy: opts.busy ?? false,
          parentSessionId: opts.parentSessionId, taskId, branch: opts.branch, title: opts.title,
          ptyGeometry: opts.ptyGeometry, ptyBytes: opts.ptyBytes,
          model: opts.model, ctxInputTokens: opts.ctxInputTokens, harness: opts.harness,
          processState: opts.processState, lastError: opts.lastError, connections: opts.connections, restrictedTools: opts.restrictedTools,
        }],
        wakes: opts.wake ? [{ sessionId, note: wakeNote }] : [],
      });
      seededSessionIds.push(sessionId);
      return {
        project, projectId: project.id, projectName: project.name,
        agentId, agentName, sessionId, role, taskId, taskTitle, wakeNote,
      };
    };

    const exitSeededSession: LoomDaemon["exitSeededSession"] = async (sessionId) => {
      await apiPost(baseURL, "/internal/test/seed", { exitSessions: [sessionId] });
    };

    const respawnSeededPty: LoomDaemon["respawnSeededPty"] = async (opts) => {
      await apiPost<{ respawnedSessionIds: string[] }>(baseURL, "/internal/test/seed", { respawnPty: [opts] });
    };

    const enqueueMessage: LoomDaemon["enqueueMessage"] = async (opts) => {
      const res = await apiPost<{ enqueued: { delivered: boolean; position?: number }[] }>(baseURL, "/internal/test/seed", {
        enqueue: [{ sessionId: opts.sessionId, text: opts.text, source: opts.source, kind: opts.kind }],
      });
      return firstOrThrow(res.enqueued, "enqueue result");
    };

    const seedOrchestrationEvent: LoomDaemon["seedOrchestrationEvent"] = async (evt) => {
      const res = await apiPost<{ orchestrationEventIds: string[] }>(baseURL, "/internal/test/seed", {
        orchestrationEvents: [evt],
      });
      // Same per-session keying `activeCrashLoopAbandonments` itself uses (`workerSessionId ?? managerSessionId`),
      // so the supersede below lands on the row the attention derivation actually read.
      if (evt.kind === "session_recovery_abandoned") {
        seededCrashAbandonmentSessionIds.push(evt.workerSessionId ?? evt.managerSessionId);
      }
      return firstOrThrow(res.orchestrationEventIds, "orchestrationEventId");
    };

    const seedMainlineWatermark: LoomDaemon["seedMainlineWatermark"] = async (w) => {
      const res = await apiPost<{ mainlineWatermarkIds: string[] }>(baseURL, "/internal/test/seed", {
        mainlineWatermarks: [w],
      });
      return firstOrThrow(res.mainlineWatermarkIds, "mainlineWatermarkId");
    };

    const seedMailSendEvents: LoomDaemon["seedMailSendEvents"] = async (rows) => {
      const res = await apiPost<{ mailSendEventIds: string[] }>(baseURL, "/internal/test/seed", { mailSendEvents: rows });
      if (res.mailSendEventIds.length !== rows.length) throw new Error(`seedMailSendEvents: seeded ${res.mailSendEventIds.length} of ${rows.length}`);
      return res.mailSendEventIds;
    };

    const seedScheduleDeferral: LoomDaemon["seedScheduleDeferral"] = async (d) => {
      const res = await apiPost<{ scheduleDeferralIds: string[] }>(baseURL, "/internal/test/seed", {
        scheduleDeferrals: [d],
      });
      return firstOrThrow(res.scheduleDeferralIds, "scheduleDeferralId");
    };

    const seedQuestion: LoomDaemon["seedQuestion"] = async (q) => {
      const res = await apiPost<{ questionIds: string[] }>(baseURL, "/internal/test/seed", { questions: [q] });
      const id = firstOrThrow(res.questionIds, "questionId");
      seededQuestionIds.push(id);
      return id;
    };

    const archiveSeededSessions: LoomDaemon["archiveSeededSessions"] = async () => {
      if (seededSessionIds.length === 0) return;
      const ids = seededSessionIds.splice(0); // clear as we archive — already-archived ids are no-ops
      await apiPost(baseURL, "/internal/test/seed", { archiveSessions: ids });
    };

    const deleteSeededCompanionConfigs: LoomDaemon["deleteSeededCompanionConfigs"] = async () => {
      if (seededCompanionConfigSessionIds.length === 0) return;
      const ids = seededCompanionConfigSessionIds.splice(0); // clear as we delete — the route is idempotent
      for (const id of ids) {
        try { await fetch(`${baseURL}/api/companion/config/${id}`, { method: "DELETE" }); } catch { /* best-effort */ }
      }
    };

    const resolveSeededQuestions: LoomDaemon["resolveSeededQuestions"] = async () => {
      if (seededQuestionIds.length === 0) return;
      const ids = seededQuestionIds.splice(0); // clear as we go — an already-answered / unknown id just 400/404s
      // Answering clears a row's PENDING state but leaves `read_at` untouched, and the rail's own
      // unread badge (`loom-rail-badge-muted`, components/Sidebar.tsx) is driven by `read_at`, not by
      // pending. So a resolved-but-never-opened seeded row keeps adding an ELEMENT to the rail of
      // every later spec on this shared worker daemon — invisible until a spec fingerprints the shell
      // and reds for something it never did (measured on the since-deleted atlas-switch.spec.ts's BASELINE_SHELL, with
      // this very cleanup having already run). Mark read for EVERY type, not just the notice below.
      const markRead = async (id: string) => {
        await fetch(`${baseURL}/api/questions/mark-read`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ids: [id] }),
        });
      };
      for (const id of ids) {
        // Answer via the real human-only route. The answer SHAPE branches by the question's type (card
        // 695ebab0): credential → {secret}; permission → {decision}; decision/input → {note}. So we read
        // the type first, then send the matching body — otherwise a seeded permission/credential question
        // (whose route rejects a bare {note}) would stay pending and keep pushing a global toast onto every
        // later spec. A question already answered/consumed (or gone) just 400/404s and is ignored.
        // Best-effort — a torn-down daemon at teardown must never fail the test.
        try {
          const r = await fetch(`${baseURL}/api/questions/${id}`);
          const type = r.ok ? ((await r.json()) as { type?: string }).type : undefined;
          // Card 68f27faf: a "notice" is self-terminal (never pending) — POSTing /answer against one 400s
          // and, more importantly, leaves `read_at` untouched, so an UNREAD seeded notice would otherwise
          // leak forever into the shared e2e daemon's attention set (now that an unread notice is its own
          // attention item — see lib/attention.ts). Mark it READ instead, via the real human-only
          // mark-read route, which is this kind's actual "resolved" equivalent.
          if (type === "notice") {
            await markRead(id);
            // Card f549a0ae: a READ notice now stays in the default inbox until DISMISSED, so also dismiss
            // it — otherwise every seeded notice leaks into every later spec's inbox on this shared daemon.
            await fetch(`${baseURL}/api/questions/dismiss-notices`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ ids: [id] }),
            });
            continue;
          }
          const body =
            type === "credential" ? { secret: "e2e-cleanup-secret" }
              : type === "permission" ? { decision: "deny", note: "e2e cleanup — auto-resolved" }
                : { note: "e2e cleanup — auto-resolved" };
          await fetch(`${baseURL}/api/questions/${id}/answer`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          await markRead(id);
        } catch { /* best-effort — a torn-down daemon at teardown must never fail the test */ }
      }
    };

    const supersedeSeededCrashAbandonments: LoomDaemon["supersedeSeededCrashAbandonments"] = async () => {
      if (seededCrashAbandonmentSessionIds.length === 0) return;
      // Deduped: a spec may seed several abandonments for ONE session, and one superseding row clears them
      // all (latest-by-ts per session).
      const ids = [...new Set(seededCrashAbandonmentSessionIds.splice(0))];
      for (const sessionId of ids) {
        let newest: { kind: string } | undefined;
        try {
          // The SAME shape CrashRecoveryWatcher.tick's own stable-resume branch writes (managerSessionId:
          // parentSessionId ?? sessionId, workerSessionId: sessionId) — the real "it recovered" path, not a
          // fixture-only shortcut. Filed AFTER the abandoned row, so latest-by-ts clears the item.
          await seedOrchestrationEvent({
            managerSessionId: sessionId, workerSessionId: sessionId, kind: "session_recovered",
            detail: { afterAttempts: 1, e2eCleanup: true },
          });
          const r = await fetch(`${baseURL}/api/orchestration/events?kinds=session_recovery_abandoned,session_recovered`);
          if (!r.ok) continue; // the daemon is going away at teardown — nothing to verify against
          const rows = (await r.json()) as { kind: string; managerSessionId: string; workerSessionId: string | null }[];
          // The route orders ts DESC, rowid DESC, so the FIRST row keyed to this session is the newest.
          newest = rows.find((row) => (row.workerSessionId ?? row.managerSessionId) === sessionId);
        } catch {
          continue; // transport/teardown failure only — never a verified mismatch (that throws below)
        }
        // A VERIFIED mismatch throws: this cleanup's whole point is that a quiet no-op reds a LATER spec
        // for something it never did, and the blamed spec is never the one that caused it.
        if (newest?.kind !== "session_recovered") {
          throw new Error(
            `e2e fixture cleanup: expected session_recovered to supersede session_recovery_abandoned for ` +
            `${sessionId}, got ${JSON.stringify(newest)}`,
          );
        }
      }
    };

    // Track every real shell spawned via POST /api/terminals so killSpawnedShells can tear them down.
    const spawnedShellIds: string[] = [];

    const spawnShell: LoomDaemon["spawnShell"] = async (opts = {}) => {
      const project = opts.project ?? await createProject(`shell-${randomUUID().slice(0, 8)}`);
      const term = await apiPost<{ id: string; label: string }>(baseURL, "/api/terminals", {
        projectId: project.id,
        command: opts.command, // undefined ⇒ the daemon's detected default shell (cross-platform)
        label: opts.label,
      });
      spawnedShellIds.push(term.id);
      return { id: term.id, project, projectName: project.name, label: term.label };
    };

    const killSpawnedShells: LoomDaemon["killSpawnedShells"] = async () => {
      if (spawnedShellIds.length === 0) return;
      const ids = spawnedShellIds.splice(0); // clear as we kill — DELETE is idempotent for an already-gone id
      for (const id of ids) {
        try { await fetch(`${baseURL}/api/terminals/${id}`, { method: "DELETE" }); } catch { /* best-effort */ }
      }
    };

    await use({ baseURL, loomHome, loopbackSecret, createProject, createTask, seedProjectMemory, seedUsageSample, seedCompanion, seedCompanionTurns, seedCompanionReplyDelivered, seedCompanionHome, seedCompanionConversations, seedLiveSession, exitSeededSession, respawnSeededPty, enqueueMessage, seedOrchestrationEvent, seedScheduleDeferral, seedMainlineWatermark, seedMailSendEvents, seedQuestion, spawnShell, killSpawnedShells, archiveSeededSessions, deleteSeededCompanionConfigs, resolveSeededQuestions, supersedeSeededCrashAbandonments });

    // Teardown: assert nothing spawned a real claude across the WHOLE session (defense in depth beyond
    // the post-boot check), then shut down gracefully, hard-kill as a backstop, and clean up disk.
    assertNoRealClaudeSpawn(log, "teardown — full session log");
    try { await fetch(`${baseURL}/internal/shutdown`, { method: "POST" }); } catch { /* daemon may already be down */ }
    await Promise.race([
      new Promise<void>((resolve) => child.once("exit", () => resolve())),
      sleep(SHUTDOWN_TIMEOUT_MS),
    ]);
    if (child.exitCode === null && !child.killed) { try { child.kill(); } catch { /* best-effort */ } }
    for (let i = 0; i < 5; i++) {
      try { rmSync(scratchRoot, { recursive: true, force: true }); break; }
      catch { await sleep(300); } // Windows may briefly hold a WAL/db handle after kill
    }
  }, { scope: "worker" }],

  // Convenience: a page whose relative navigations resolve against the isolated daemon's real origin.
  loomPage: async ({ page, loomDaemon }, use) => {
    await page.goto(loomDaemon.baseURL + "/");
    await use(page);
  },
});

// Card 8206994d. `ProfileEditor.submit()` (pages/Profiles.tsx) checks `planGrantSave()` before calling
// `onSave` — a save that changes `role`, or a human-only grant key (harness/browserTesting/
// documentConversion/vaultWrite/connections/capabilities/allowDelta), is a "widening" and is held behind
// a `grant-reach-confirm` panel unless `useAllAgents()` (lib/useAllAgents.ts, ONE `GET /api/agents`) has
// already resolved. If that request hasn't settled yet, `planGrantSave` fails CLOSED (@decision 3c4e0df6)
// and returns `confirm-unknown` even when the profile truly has zero bound agents — so a Save click just
// opens an unhandled confirm instead of landing, with no write and no error. A spec that opens the
// Profiles editor, changes a widening field, and expects an ordinary immediate save MUST open it through
// one of these two helpers instead of a bare `page.goto` — never through its own copy of the pattern.
//
// The one deliberate exception: a spec exercising the fail-closed path ITSELF (profile-grant-reach.spec.ts's
// FAIL-CLOSED tests) must route AROUND these, since they exist precisely to hold `/api/agents` unresolved.
//
// Two variants because `ProfileEditor` mounts (and therefore fires `useAllAgents()`) at two different
// moments depending on how the editor is opened: immediately, for a `?profile=<id>` deep link, or only
// after a sidebar row click, for a bare `/actors` navigation. Registering `waitForResponse` before
// whichever one actually triggers the request — and awaiting it after — covers both.

/** Deep-linked open (`?profile=<id>` or similar): `ProfileEditor` mounts on navigation itself. */
export async function gotoActorsReady(page: Page, baseURL: string, path = "/actors"): Promise<void> {
  const agentsReady = page.waitForResponse((r) => r.url().includes("/api/agents") && r.ok());
  await page.goto(`${baseURL}${path}`);
  await agentsReady;
}

/** Sidebar-click open: `ProfileEditor` mounts only once the named row is clicked. */
export async function openActorsProfile(page: Page, baseURL: string, profileName: string, path = "/actors"): Promise<void> {
  const agentsReady = page.waitForResponse((r) => r.url().includes("/api/agents") && r.ok());
  await page.goto(`${baseURL}${path}`);
  await page.getByRole("button").filter({ hasText: profileName }).first().click();
  await agentsReady;
}

/**
 * The selected (or unselected) segment of a PAGE's own `Segmented` sub-tab control — never the Atlas
 * NODE's tab row, and never another radiogroup that happens to sit on the same page.
 *
 * Shared here rather than declared per spec because the two kinds of node tab row have to be filtered
 * by ONE rule or they drift: a WORKSPACE node tab (card 41eab0eb) hosts its page inside a panel
 * wrapper, so a read scoped to that panel already leaves the node's row outside it, while a PROJECT
 * node tab (card 25c08fba) renders its row INSIDE `main` — `/repository?tab=git` is exactly that — so
 * a panel/`main` scope does not reach it and only this selector keeps the count at one.
 *
 * Each of the three filters earns its place:
 *   • `.loom-segment` is `Segmented`'s own class (components/ui, on every segment for the shared
 *     phosphor focus ring) and no other control carries it. It is load-bearing, not decoration:
 *     `RolePicker` and `HarnessPicker` are ALSO `role="radio"`, and `/skills → /actors?tab=skills`
 *     lands on a page that renders them, so a bare `[role="radio"]` would resolve a role card as
 *     readily as a sub-tab. It names the primitive without naming a page or a label.
 *   • `role="radio"`/`aria-checked` is what `Segmented` emits since card 3f28f1c3 — it is a
 *     single-choice swapper, not a genuine ARIA tab (no call site associates a `role="tabpanel"`).
 *     `atlasHome`'s `NodeTabs` kept `role="tab"`, so the role alone now excludes the node rows.
 *   • `:not([data-testid^="atlas-tab-"])` (every NodeTabs link carries that stem) stays as a
 *     structural backstop, so a node row that ever adopts the page control's role still cannot
 *     satisfy this selector.
 */
export const PAGE_SUB_TAB = (selected: boolean) =>
  `.loom-segment[role="radio"][aria-checked="${selected}"]:not([data-testid^="atlas-tab-"])`;

export { expect } from "@playwright/test";
