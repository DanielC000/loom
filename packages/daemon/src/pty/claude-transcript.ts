import { holdsNothing, holdsNothingSync } from "./listed-entry.js";
import { readTranscriptText } from "./transcript-text.js";
import fs from "node:fs";
import path from "node:path";
import { lineTimestamp, type TranscriptTurn, type TranscriptParseOpts } from "./adapter.js";
import { claudeUserSettingsDir } from "./claude-config.js";
import { claudeAbsoluteRules, assertGlobSafeRoot } from "./permission-rules.js";
import { realpathDeepestExisting, canonicalizeExistingPath, comparisonKey } from "../projects/repos.js";

/**
 * @decision 2b099e48 — this file OWNS every `~/.claude/projects/...` literal path and Claude Code
 * transcript wire-format assumption; never duplicate them in `sessions/transcript.ts` or elsewhere.
 * `TranscriptTurn` itself lives in `pty/adapter.ts` (the harness-agnostic contract), re-exported here.
 */
export type { TranscriptTurn };

/**
 * Claude encodes a project's transcript dir by replacing EVERY non-alphanumeric char in the cwd
 * with '-' (verified against real `~/.claude/projects` dirs: `C:\…` → `C--…`, `tmp.x` → `tmp-x`,
 * `immo_trend` → `immo-trend`). The old version only replaced `:\/` — so any cwd with a `.` or `_`
 * (e.g. a worktree under `~/.loom`, or an underscored repo) computed the WRONG dir and transcript
 * reads silently returned nothing. `resolveTranscriptFile` adds a scan fallback so a future
 * encoding change can't re-break this (the engine session id is globally unique).
 */
export function encodeProjectDir(cwd: string): string {
  return path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-");
}

/** Absolute path to a session's engine transcript JSONL on disk (the COMPUTED/expected path).
 * @decision a92a0913 — the base is `claudeConfigHome()` (claude-config.ts), never a raw `os.homedir()`
 * call here — it honours CLAUDE_CONFIG_DIR exactly like the engine itself does; read fresh per call. */
export function engineTranscriptPath(cwd: string, engineSessionId: string): string {
  return path.join(claudeProjectsRoot(), encodeProjectDir(cwd), `${engineSessionId}.jsonl`);
}

/**
 * Card ac90ca8e — the CLI's own gitignore-style `permissions.deny` rule (`Read(<glob>)`, `~/` expands
 * to the engine's homedir) that covers the WHOLE transcript root every engine session's `.jsonl` lives
 * under — i.e. every project dir this file's own `encodeProjectDir` can produce, not one session's
 * single file. `pty/host.ts`'s `withTranscriptRootDenyForSpawn` (the single `createPty` spawn
 * chokepoint, since card 3388be4d) unions this into a spawn's `permission.deny` for `assistant`,
 * `auditor` and `workspace-auditor` roles (card 44fa586a), closing the native Read/Glob bypass of
 * `transcript_read`'s owner-turn + DM-scope + project-scope gate (that tool reads exactly this root —
 * see engineTranscriptPath above — so a companion refused there could otherwise read the identical
 * bytes off disk with no such checks). Lives HERE (the adapter module), not at the host.ts call site,
 * per this file's own header: every `~/.claude/projects/...` literal is owned by the harness adapter alone.
 */
// Kept EXACTLY as-is (byte-identical argv when CLAUDE_CONFIG_DIR is unset) — callers use
// transcriptRootReadDenyRules() below instead of this bare constant directly.
export const TRANSCRIPT_ROOT_READ_DENY_RULE = "Read(~/.claude/projects/**)";

/**
 * The transcript-root deny rule(s) for the CURRENT process env. Always includes
 * {@link TRANSCRIPT_ROOT_READ_DENY_RULE} unconditionally (byte-identical to before this function
 * existed when CLAUDE_CONFIG_DIR is unset) — PLUS, only when CLAUDE_CONFIG_DIR is set, an ADDITIONAL
 * absolute-path rule pointed at the real relocated root (`claudeAbsoluteRules`, `pty/permission-rules.ts`:
 * the documented `//` form, plus on win32 only the plain `C:/…` sibling).
 *
 * @decision a92a0913 — all applicable rules apply once CLAUDE_CONFIG_DIR is set, never a replace:
 * neither absolute-path FORM is proven to be the one the real `Read()` parser honours — see this
 * file's own decision record (round 3) for the win32 sibling's rationale. Read fresh per call.
 */
export function transcriptRootReadDenyRules(): string[] {
  const rules = [TRANSCRIPT_ROOT_READ_DENY_RULE];
  if (process.env.CLAUDE_CONFIG_DIR) {
    rules.push(...rulesOverBases(relocatedRootBases(), "/**"));
  }
  return rules;
}

/**
 * `p` with trailing dots/spaces removed from every segment after the drive/UNC root — win32 only (a trailing
 * dot or space is a real, distinct name on POSIX, so other platforms return `p` unchanged). A segment made only
 * of dots/spaces is kept as-is (never emptied). A SUPERSET model of Win32 normalization (GetFullPath measured: only
 * the FINAL segment loses all trailing dots/spaces, a middle one loses one period) — harmless, it only adds candidates. Pure; `platform` is a TEST seam, production never passes it.
 */
export function win32StrippedSpelling(p: string, platform: string = process.platform): string {
  if (platform !== "win32") return p;
  const { root } = path.win32.parse(p);
  const segs = p.slice(root.length).split(/[\\/]+/);
  const out = segs.map((s) => {
    const t = s.replace(/[. ]+$/, "");
    return t === "" ? s : t;
  });
  return root + out.join("\\");
}

/**
 * The base paths the relocated transcript root's `Read()` rules are built over: the RAW root, plus each
 * DISTINCT realpath (compared UNFOLDED via `comparisonKey`), so a junction/symlink/8.3 alias of the configured
 * dir or of its `projects` child is denied too, even when `projects` does not exist yet.
 * Glob-safety is asserted on the raw root AND the UNFOLDED realpath, never the forward-slashed twin.
 *
 * @decision a92a0913 — realpath rule added beside the raw one (never instead of it). A trailing-dot alias
 * cannot be realpath'd (ENOENT, falls back to the raw spelling); on win32 a dot/space-stripped sibling is
 * added as a hedge ({@link win32StrippedSpelling}) — engine behaviour unmeasured. Only called
 * when CLAUDE_CONFIG_DIR is set.
 *
 * @decision 4719181f — assert on the UNFOLDED realpath.
 */
function relocatedRootBases(): string[] {
  const root = claudeProjectsRoot();
  // @decision a92a0913 — win32-only HEDGE for a name-stripping creator (Node keeps `cfg.` literally; engine
  // behaviour UNMEASURED); adds a deny rule, and may REFUSE a spawn whose existing stripped sibling is glob-unsafe.
  const strippedRoot = win32StrippedSpelling(root);
  const strippedCfg = win32StrippedSpelling(claudeUserSettingsDir());
  const strippedCandidates =
    strippedRoot === root && strippedCfg === claudeUserSettingsDir()
      ? []
      : [realpathDeepestExisting(strippedRoot), path.join(realpathDeepestExisting(strippedCfg), "projects")];
  // One deepest-existing-ancestor walk, applied at two sites: the whole root (a link planted AT `projects`
  // resolves to its target) and the root's PARENT joined with "projects" (the link-NAME spelling under the
  // real config dir — dropping it would be narrower than the old scheme). A link at ANY ancestor above a
  // not-yet-created config dir is folded by either walk.
  const cfgDir = claudeUserSettingsDir();
  const realProjects = realpathDeepestExisting(root);
  const realViaConfigDir = path.join(realpathDeepestExisting(cfgDir), "projects");
  // @decision a92a0913 — keep the RAW-spelling realpaths beside the walked ones: the walk folds `..`
  // lexically, POSIX realpath(3) physically (`/x/link/../cfg`); both together keep old ⊆ new by construction.
  const rawRealProjects = canonicalizeExistingPath(root);
  const rawRealViaConfigDir = path.join(canonicalizeExistingPath(cfgDir), "projects");
  assertGlobSafeRoot("CLAUDE_CONFIG_DIR", [process.env.CLAUDE_CONFIG_DIR, root, realProjects, realViaConfigDir, rawRealProjects, rawRealViaConfigDir]);
  // The stripped sibling is its OWN assert (own label): an EXISTING `cfg` that realpaths to a glob-unsafe dir
  // now refuses a spawn that used to proceed — fail-closed, same rule as every other spliced path (4719181f).
  assertGlobSafeRoot("dot/space-stripped sibling of CLAUDE_CONFIG_DIR", strippedCandidates);
  const seen = new Set([comparisonKey(path.resolve(root))]);
  const bases = [root];
  for (const real of [realProjects, realViaConfigDir, rawRealProjects, rawRealViaConfigDir, ...strippedCandidates]) {
    const key = comparisonKey(real);
    if (seen.has(key)) continue;
    seen.add(key);
    bases.push(real.replace(/\\/g, "/"));
  }
  return bases;
}

/** `Read()` rules for every base from {@link relocatedRootBases} with `suffix`, de-duplicated. */
function rulesOverBases(bases: readonly string[], suffix: string): string[] {
  return [...new Set(bases.flatMap((b) => claudeAbsoluteRules("Read", b, suffix)))];
}

/**
 * @decision d78f8217 — worker-role per-other-project transcript deny (31613c1e's approved option (d)):
 * a DENY-LIST over a DB-derived set, so it FAILS OPEN on anything unenumerated — best-effort, NEVER a
 * structural guarantee. Carry that limit verbatim wherever cited (31613c1e's LEAD RULING).
 *
 * @decision a92a0913 — the two home-relative rules are kept EXACTLY as-is (byte-identical when
 * CLAUDE_CONFIG_DIR is unset); when it IS set, two additional absolute-path siblings are appended, plus
 * (win32 only) two more plain-slashed siblings — same reasoning as {@link transcriptRootReadDenyRules}.
 */
export function otherProjectTranscriptDenyRules(otherProjectId: string, otherProjectRepoPath: string): string[] {
  const rules = [
    `Read(~/.claude/projects/*-${otherProjectId}-*/**)`,
    `Read(~/.claude/projects/${encodeProjectDir(otherProjectRepoPath)}/**)`,
  ];
  if (process.env.CLAUDE_CONFIG_DIR) {
    const bases = relocatedRootBases();
    rules.push(
      ...rulesOverBases(bases, `/*-${otherProjectId}-*/**`),
      ...rulesOverBases(bases, `/${encodeProjectDir(otherProjectRepoPath)}/**`),
    );
  }
  return rules;
}

/**
 * Locate a session's transcript file robustly: the computed path first (fast, correct for the
 * common case), else scan `~/.claude/projects/*` for `<engineSessionId>.jsonl` — the id is a
 * globally-unique UUID, so a match is unambiguous regardless of how Claude encoded the dir. Returns
 * null if not found.
 *
 * @decision f432cbb8 — MUST stay synchronous (the hottest caller runs inside the M2 busy-gate drain
 * window's "no `await`" invariant); resolvedPathCache below bounds the cost instead. Do not cache the
 * readdir scan itself — a TTL'd listing misses a file rotation writes into an already-scanned dir.
 */
export const RESOLVED_PATH_CACHE_MAX = 500; // mirrors walkState's MAX_TRACKED_WALKS bound in sessions/transcript.ts — never grows unbounded
const resolvedPathCache = new Map<string, string>(); // engineSessionId -> last-resolved fallback-scan hit

function rememberResolvedPath(engineSessionId: string, filePath: string): void {
  resolvedPathCache.delete(engineSessionId); // re-insert at the end (Map iteration order) as most-recent
  resolvedPathCache.set(engineSessionId, filePath);
  if (resolvedPathCache.size > RESOLVED_PATH_CACHE_MAX) {
    const oldest = resolvedPathCache.keys().next().value;
    if (oldest !== undefined) resolvedPathCache.delete(oldest);
  }
}

/**
 * The real on-disk root every engine session's transcript lives under — the one place this literal is
 * constructed (see this file's own header doc on why every `~/.claude/projects/...` path lives HERE). A
 * FUNCTION, read fresh per call (never a module-level const captured once at import).
 *
 * @decision a92a0913 — NOT simply `path.join(claudeConfigHome(), "projects")`: unlike `claudeJsonPath`,
 * the UNSET fallback nests one level deeper, under `.claude/` — never drop that nesting to "simplify".
 */
export function claudeProjectsRoot(): string {
  return path.join(claudeUserSettingsDir(), "projects");
}

export function resolveTranscriptFile(cwd: string, engineSessionId: string): string | null {
  const direct = engineTranscriptPath(cwd, engineSessionId);
  if (fs.existsSync(direct)) return direct;

  const cachedHit = resolvedPathCache.get(engineSessionId);
  if (cachedHit !== undefined) {
    if (fs.existsSync(cachedHit)) {
      // Card 422a8c66: a hit must refresh recency (delete + re-set, same as a fresh insert below) or
      // this degenerates into insertion-order FIFO — an id resolved on every call would still get
      // evicted on schedule just because something else was inserted after it, never because it went
      // cold. Mirrors card 5b7884c4's identical fix to codex-transcript.ts's resolvedPathCache.
      rememberResolvedPath(engineSessionId, cachedHit);
      return cachedHit;
    }
    resolvedPathCache.delete(engineSessionId); // stale — the file moved/vanished since caching; rescan for real
  }

  let found: string | null = null;
  try {
    // @decision 7d70b27b — correct-by-design: real engine session ids are Claude-CLI-minted UUIDs, so
    // cross-session collision here is implausible; a hermetic test must mint UUID-shaped ids too.
    const projectsRoot = claudeProjectsRoot();
    for (const dir of fs.readdirSync(projectsRoot)) {
      const f = path.join(projectsRoot, dir, `${engineSessionId}.jsonl`);
      if (fs.existsSync(f)) { found = f; break; }
    }
  } catch { /* projects dir missing — nothing to find */ }
  if (found !== null) rememberResolvedPath(engineSessionId, found);
  return found;
}

/** "absent" is the one answer that may justify a delete; "unknown" = the look itself failed. */
export type TranscriptLook = "present" | "absent" | "unknown";

/**
 * `rootMissing`: the root itself is simply not there (not a link whose target is away).
 *
 * @decision 20ddf9da — `partial` is what was still seen beside a failure. It proves presence only: never read a
 * missing id out of it.
 */
export type TranscriptListing =
  /** `vanished`: a folder went away between being named and being read, so what it held was not seen. */
  | { ids: Set<string>; vanished?: boolean }
  | { error: string; rootMissing?: boolean; partial?: Set<string> };

const errorCode = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? "UNKNOWN";

/**
 * The FULL set of engine session ids that have a transcript anywhere under `~/.claude/projects`, in ONE pass,
 * for a bulk "is X still resumable" question across many sessions: one listing of the root, then one per
 * project dir, one `fs.promises` operation at a time so it never holds the event loop.
 *
 * "Read" and "could not read" are different answers: any failure, for the root (absent included) or for one
 * project dir, returns `{ error }` and no set, because a partial set reads every missing id as gone. A project
 * dir that vanished between the two listings, or a plain file in the root, holds none ({@link holdsNothing}).
 *
 * @decision c62544fa — never turn a listing failure into an empty or partial set: a sweep deletes by it.
 */
export async function listAllTranscriptIdsAsync(root: string = claudeProjectsRoot()): Promise<TranscriptListing> {
  const ids = new Set<string>();
  let projectDirs: string[];
  try { projectDirs = await fs.promises.readdir(root); } catch (e) {
    return { error: errorCode(e), rootMissing: errorCode(e) === "ENOENT" && await holdsNothing(root) };
  }
  let failed: string | undefined;
  let vanished = false;
  for (const dir of projectDirs) {
    let files: string[];
    try {
      files = await fs.promises.readdir(path.join(root, dir));
    } catch (e) {
      const code = errorCode(e);
      if ((code === "ENOENT" || code === "ENOTDIR") && await holdsNothing(path.join(root, dir))) {
        vanished ||= code === "ENOENT";
        continue;
      }
      failed ??= code;
      continue;
    }
    for (const f of files) {
      if (f.endsWith(".jsonl")) ids.add(f.slice(0, -".jsonl".length));
    }
  }
  return failed ? { error: failed, partial: ids } : { ids, vanished };
}

/** {@link listAllTranscriptIdsAsync} for a caller that cannot await (`resume()`): same answers. */
export function listAllTranscriptIdsSync(root: string = claudeProjectsRoot()): TranscriptListing {
  const ids = new Set<string>();
  let projectDirs: string[];
  try { projectDirs = fs.readdirSync(root); } catch (e) {
    return { error: errorCode(e), rootMissing: errorCode(e) === "ENOENT" && holdsNothingSync(root) };
  }
  let failed: string | undefined;
  let vanished = false;
  for (const dir of projectDirs) {
    let files: string[];
    try {
      files = fs.readdirSync(path.join(root, dir));
    } catch (e) {
      const code = errorCode(e);
      if ((code === "ENOENT" || code === "ENOTDIR") && holdsNothingSync(path.join(root, dir))) {
        vanished ||= code === "ENOENT";
        continue;
      }
      failed ??= code;
      continue;
    }
    for (const f of files) {
      if (f.endsWith(".jsonl")) ids.add(f.slice(0, -".jsonl".length));
    }
  }
  return failed ? { error: failed, partial: ids } : { ids, vanished };
}

/** Looks for ONE session's transcript directly, in every project dir. */
export async function lookForClaudeTranscript(engineSessionId: string, root: string = claudeProjectsRoot()): Promise<TranscriptLook> {
  try {
    for (const dir of await fs.promises.readdir(root)) {
      try {
        await fs.promises.stat(path.join(root, dir, `${engineSessionId}.jsonl`));
        return "present";
      } catch (e) {
        const code = errorCode(e);
        if (code !== "ENOENT" && code !== "ENOTDIR") return "unknown";
        // A link whose target is away answers the same as a folder without the file: list it to tell them apart.
        const entry = path.join(root, dir);
        const st = await fs.promises.lstat(entry).catch((err) => { if (errorCode(err) === "ENOENT") return null; throw err; });
        if (st?.isSymbolicLink()) await fs.promises.readdir(entry);
      }
    }
    await fs.promises.readdir(root); // a root that went away mid-look made every stat read ENOENT
    return "absent";
  } catch {
    return "unknown";
  }
}

/** Whether a session is still resumable (its engine transcript file still exists). */
export function engineTranscriptExists(cwd: string, engineSessionId: string): boolean {
  return resolveTranscriptFile(cwd, engineSessionId) !== null;
}

/**
 * Per-tool-result body cap (chars) retained in a rendered turn. Tool results were previously collapsed
 * to a bare "-> tool result" placeholder, so an auditor reading a transcript could only see the agent's
 * paraphrase — never the actual error string / structured return (delivered flags, error codes, exit
 * statuses) needed to VERIFY a claim. We now keep the body, truncated to this cap: 2 KB comfortably fits
 * the small structured returns that matter for verification while bounding a giant file-read/log dump.
 */
export const TOOL_RESULT_BODY_CAP = 2048;

/**
 * @decision sha:0045c9df — repairs a CONFIRMED engine-side JSONL comment-marker corruption at READ
 * time (can't fix at the source). Do not weaken the leading `\ `/`\*` position check — it's what
 * keeps the repair from false-positiving on real content, e.g. a mid-line backslash in a Windows path.
 */
const LINE_DECORATION_RE = /^[ \t]*(?:\d+[:\t-])?[ \t]*/;
function repairMangledCommentMarkers(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const prefixLen = LINE_DECORATION_RE.exec(line)![0].length;
      const rest = line.slice(prefixLen);
      if (rest.startsWith("\\ ")) return line.slice(0, prefixLen) + "//" + rest.slice(1);
      if (rest.startsWith("\\*")) return line.slice(0, prefixLen) + "/" + rest.slice(1);
      return line;
    })
    .join("\n");
}

/** Pull the human-readable body out of a tool_result content block (string or array-of-blocks form). */
function toolResultBody(c: Record<string, unknown>): string {
  const content = c.content;
  if (typeof content === "string") return repairMangledCommentMarkers(content);
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const p of content) {
      if (typeof p === "string") parts.push(p);
      else if (p && typeof p === "object") {
        const b = p as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
        // A tool that RETURNS an image (e.g. a browser/Playwright screenshot) has an "image" sub-block
        // here — mirror the top-level image handling in extractText so the turn doesn't fall back to
        // the bare "-> tool result" placeholder with no indication an image came back.
        else if (b.type === "image") parts.push("[image]");
      }
    }
    return repairMangledCommentMarkers(parts.join("\n"));
  }
  return "";
}

// A short correlation tag (last 8 chars of the full tool_use_id) embedded in both a tool_use turn's
// "[tool]" marker and its matching tool_result turn's "-> tool result" marker, so a reader scanning a
// transcript with many interleaved tool calls can visually pair a result back to its call — full ids
// are long opaque tokens (`toolu_01…`) that add noise; the tail is enough to disambiguate within one
// transcript (same convention as a git short SHA) without a schema change or a UI rendering change.
function shortToolTag(id: unknown): string {
  return typeof id === "string" && id.length > 0 ? ` {${id.slice(-8)}}` : "";
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  // The turn markers are kept ASCII ("[tool]" / "-> tool result") ON PURPOSE: a rendered transcript is
  // read on Windows too, where a downstream char-slice / print of the text crashes if it carries non-ASCII
  // glyphs that don't round-trip cp1252 (the old "⚙"/"↳" markers did exactly that). Keeping OUR injected
  // markup ASCII removes that hazard from the part of the transcript Loom controls.
  for (const c of content as Array<Record<string, unknown> | null>) {
    if (typeof c !== "object" || c === null) continue; // not a block
    if (c.type === "text" && typeof c.text === "string") parts.push(c.text);
    // NOT truncated (card 68d85015 — previously a fixed 200-char slice, which silently ate a large
    // tool-call argument such as a worker_report body). A fixed cap here has no size that's ever right —
    // spill, don't widen: the full argument becomes part of this turn's `text`, so it's bounded the SAME
    // way the rest of the turn is — pageTranscript's per-page char budget, then spillableTurnsResponse's
    // overflow-to-scratch-file for a turn too large to inline — never truncated at the source.
    else if (c.type === "tool_use") parts.push(`[tool]${shortToolTag(c.id)} ${String(c.name ?? "")}(${JSON.stringify(c.input ?? {})})`);
    // A pasted screenshot with no caption text is a content array of ONLY an "image" block — without
    // this, the whole turn produces no text and parseTranscriptFile's `text.trim()` check drops it
    // silently (no placeholder at all, unlike the tool_result case right below), so an auditor can't
    // even tell a turn happened there.
    else if (c.type === "image") parts.push("[image]");
    else if (c.type === "tool_result") {
      // Retain the body (truncated) instead of collapsing to a bare placeholder, so an auditor can
      // verify error strings / structured returns rather than read only the agent's paraphrase.
      const tag = shortToolTag(c.tool_use_id);
      const errFlag = c.is_error === true ? " (error)" : "";
      const body = toolResultBody(c).trim();
      if (!body) { parts.push(`-> tool result${tag}${errFlag}`); continue; }
      const shown = body.length > TOOL_RESULT_BODY_CAP
        ? `${body.slice(0, TOOL_RESULT_BODY_CAP)}... [+${body.length - TOOL_RESULT_BODY_CAP} chars truncated]`
        : body;
      parts.push(`-> tool result${tag}${errFlag}: ${shown}`);
    }
  }
  return parts.join("\n");
}

/**
 * Claude Code submits a tool's result back to the engine as a JSONL entry with `type: "user"` — the
 * Anthropic Messages API models a tool_result as a "user"-role turn even though no human typed it. A
 * REAL human turn's content is a string or an array of "text"/"image" blocks; a tool-result submission's
 * content is an array of ONLY "tool_result" blocks. Reclassify the latter so the transcript view doesn't
 * mislabel a tool's output as something the human typed.
 */
function classifyRole(engineType: "user" | "assistant", content: unknown): TranscriptTurn["role"] {
  if (engineType === "assistant") return "assistant";
  if (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((b) => b !== null && typeof b === "object" && (b as Record<string, unknown>).type === "tool_result")
  ) {
    return "tool_result";
  }
  return "user";
}

/**
 * Parse one transcript JSONL file at `file` into clean, ordered turns — shared by every consumer that
 * needs to render a Claude engine transcript, live or archived (a Loom archive snapshot is a raw copy of
 * the same engine JSONL, so the wire format is identical either way; see `sessions/transcript.ts`'s
 * `readArchivedTranscript`, which imports this).
 */
export function parseTranscriptFile(file: string, opts: TranscriptParseOpts = {}): TranscriptTurn[] {
  const raw = readTranscriptText(file); // throws when the file is there and cannot be read
  if (raw === null) return [];
  const turns: TranscriptTurn[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let o: Record<string, unknown>;
    try { o = JSON.parse(line); } catch { continue; }
    // `o?.`: a line may be JSON `null`, and a throw here reaches callers that run in a timer.
    if (o?.type !== "user" && o?.type !== "assistant") continue; // skip system/meta/summary and non-objects
    const msg = o.message as { content?: unknown } | undefined;
    const text = extractText(msg?.content);
    if (!text.trim()) continue;
    const turn: TranscriptTurn = { role: classifyRole(o.type, msg?.content), text };
    const ts = opts.withTs ? lineTimestamp(o) : undefined;
    if (ts !== undefined) turn.ts = ts;
    turns.push(turn);
  }
  return turns;
}

/**
 * Render Claude's session JSONL into a clean, ordered transcript — the canonical
 * "read past conversation" surface (terminal scrollback is best-effort live-only).
 */
export function readTranscript(cwd: string, engineSessionId: string, opts: TranscriptParseOpts = {}): TranscriptTurn[] {
  const file = resolveTranscriptFile(cwd, engineSessionId);
  if (!file) return [];
  return parseTranscriptFile(file, opts);
}

/**
 * Card 66ff7321 — the terminal "Prompt is too long" / context-exhaustion api-error record. Keyed
 * on this NAMED allowlist (never widen to a generic api-error/invalid_request match — every OTHER
 * `isApiErrorMessage` class, e.g. a rate-limit or billing error, is OUT OF SCOPE and must never
 * notify as exhaustion): today exactly one pattern, the literal text the real specimen (worker
 * 09e8c9f1, 2026-11-02) carried.
 * @decision 66ff7321 — add a FUTURE variant text here, never loosen the record-shape predicate below.
 */
export const CONTEXT_EXHAUSTION_TEXT_PATTERNS: readonly RegExp[] = [/^Prompt is too long/i];

export interface ContextExhaustionMatch {
  /** The record's own `error` field verbatim (e.g. "invalid_request") — recorded, never required to
   *  equal a specific value, so a future CLI variant is still captured rather than silently missed. */
  error?: string;
  /** The matched assistant-text content, verbatim. */
  matchedText: string;
}

/** @decision 41950a38 — n=1 (one specimen) — classifies THIS byte-pattern only; never a general loss-
 *  confirmation. Deliberately NOT a suppression — the "possible LOSS" alarm still fires unchanged, this
 *  only enriches the wording. */
export function isEngineTaskNotification(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith("<task-notification>") && trimmed.endsWith("</task-notification>");
}

/**
 * A genuine new human-authored turn (`type:"user"` whose content is NOT purely tool_result blocks —
 * see `classifyRole`'s identical distinction above). A tool-result submission is also `type:"user"` on
 * the wire but is bookkeeping for the SAME turn, never a new one, so it must not count here.
 *
 * @decision 66ff7321 — do not drop the `isMeta` check below: a real `type:"user"` record the CLI
 * stamps `isMeta:true` (its own metaTexts/hook-caveat content) is never human-authored and must not
 * count as a genuine turn, even though its content shape otherwise passes every check below.
 */
function isGenuineUserTurn(rec: Record<string, unknown>): boolean {
  if (rec.type !== "user") return false;
  if (rec.isMeta === true) return false;
  const content = (rec.message as { content?: unknown } | undefined)?.content;
  // A typed slash-command ECHO (`<command-name>…`) is not a recovery signal: a failed `/compact`
  // (or `/context`, `/cost`) after an exhaustion marker must not reset it. A SUCCESSFUL /compact
  // still supersedes via the compact_boundary/summary check at the call site. This shape is
  // BINARY-DERIVED and UNVERIFIED against a real transcript (66ff7321 record, round 3 section); if the
  // real shape differs this is a no-op, never a regression.
  if (typeof content === "string") return !content.trimStart().startsWith("<command-name>");
  if (!Array.isArray(content)) return false;
  const first = content[0] as Record<string, unknown> | null | undefined;
  if (first && typeof first === "object" && first.type === "text" && typeof first.text === "string"
    && first.text.trimStart().startsWith("<command-name>")) return false;
  return !(content.length > 0 &&
    content.every((b) => b !== null && typeof b === "object" && (b as Record<string, unknown>).type === "tool_result"));
}

/**
 * The FIRST genuine user turn stamped in [`sinceIso`, `beforeIso`) (an unstamped one counts): `"turn"`, or
 * `"command"` when it is a slash command (which says nothing about a first prompt), or `"none"`. The lower bound
 * keeps a fork's copied history out. THROWS when the file cannot be read, so "unreadable" is never "no turn".
 */
export function firstUserTurnSince(cwd: string, engineSessionId: string, sinceIso: string, beforeIso?: string | null): "turn" | "command" | "none" {
  const file = resolveTranscriptFile(cwd, engineSessionId);
  if (!file) throw new Error("transcript not found");
  const since = Date.parse(sinceIso);
  const before = beforeIso ? Date.parse(beforeIso) : Infinity;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let o: Record<string, unknown>;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.isSidechain === true || o.type !== "user" || o.isMeta === true) continue;
    const content = (o.message as { content?: unknown } | undefined)?.content;
    const blocks = typeof content === "string" ? [content] : Array.isArray(content) ? content.map((b) => (b as { text?: unknown } | null)?.text) : [];
    const command = blocks.some((t) => typeof t === "string" && t.trimStart().startsWith("<command-name>"));
    // @decision c4734171 — the engine's own notification is no proof that anything Loom typed arrived.
    // A record that also holds a block of something else is not skipped. The engine's `origin` stands for the tag
    // only where there is at most one text block.
    const texts = blocks.filter((t): t is string => typeof t === "string");
    if ((texts.length > 0 && texts.every(isEngineTaskNotification))
      || (texts.length <= 1 && (o.origin as { kind?: unknown } | undefined)?.kind === "task-notification")) continue;
    if (!command && !isGenuineUserTurn(o)) continue;
    const at = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : NaN;
    if (!Number.isNaN(at) && (at < since || at >= before)) continue;
    return command ? "command" : "turn";
  }
  return "none";
}

/**
 * Detect the terminal context-exhaustion record in `tailText` (an arbitrary byte-bounded SUFFIX of a
 * transcript file — its first line may be a truncated JSON fragment, skipped rather than a parse
 * failure). Keys on the RECORD SHAPE (`type:"assistant"` + `message.model === "<synthetic>"` +
 * `isApiErrorMessage === true` + text matching {@link CONTEXT_EXHAUSTION_TEXT_PATTERNS}), never a
 * bare substring scan, and returns non-null ONLY when that record is also the LATEST
 * `type:"assistant"` record in `tailText` — a later real (non-synthetic-model) assistant record means
 * the session went on to produce real output and is no longer exhausted.
 * @decision 66ff7321 — a marker is ALSO superseded by a later genuine user turn with no assistant
 * reply yet, or by a compact-boundary/summary record (round-2 fix, record has the real wire shapes).
 *
 * @decision 5f825506 — `notBeforeMs` rejects only a record it can PROVE predates the current turn;
 * any ambiguity (missing/unparseable timestamp, or omitted cutoff) fails open to the old behaviour.
 */
export function detectContextExhaustionInTail(tailText: string, notBeforeMs?: number | null): ContextExhaustionMatch | null {
  let latest: ContextExhaustionMatch | null = null;
  for (const rawLine of tailText.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let rec: Record<string, unknown>;
    try { rec = JSON.parse(line); } catch { continue; } // a bounded tail's first line may be a truncated fragment
    if (rec.type === "assistant") {
      const message = rec.message as { model?: unknown; content?: unknown } | undefined;
      const content = message?.content;
      const firstBlock = Array.isArray(content) ? (content[0] as Record<string, unknown> | undefined) : undefined;
      const text = firstBlock?.type === "text" && typeof firstBlock.text === "string" ? firstBlock.text : undefined;
      const shapeMatch = message?.model === "<synthetic>" && rec.isApiErrorMessage === true
        && typeof text === "string" && CONTEXT_EXHAUSTION_TEXT_PATTERNS.some((re) => re.test(text));
      // @decision 5f825506 — a shape-match that's PROVABLY from before the current turn started is not
      // a match at all (see this function's own doc above for the fail-open rules on a missing/
      // unparseable timestamp or an exact tie).
      const recTs = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) : NaN;
      const isStale = shapeMatch && notBeforeMs != null && !Number.isNaN(recTs) && recTs < notBeforeMs;
      const isMatch = shapeMatch && !isStale;
      latest = isMatch ? { error: typeof rec.error === "string" ? rec.error : undefined, matchedText: text as string } : null;
      continue;
    }
    if (isGenuineUserTurn(rec) || rec.type === "summary" || (rec.type === "system" && rec.subtype === "compact_boundary")) {
      latest = null;
    }
  }
  return latest;
}

/**
 * POSITIVE recovery evidence in `tailText` (a byte-bounded transcript suffix): true ONLY when, after the
 * latest context-exhaustion marker (or anywhere in the tail if no marker is in it), the tail holds a
 * non-synthetic ASSISTANT record, a `summary`, or a `system`/`compact_boundary`. A user record never counts
 * (it is the first step of every failing retry, including a failed `/compact` slash-command record); an
 * empty or unparseable tail is false ("keep watching"), never "recovered". Distinct from
 * {@link detectContextExhaustionInTail}'s null, which also reads null for a user record after the marker.
 */
export function hasRecoveryEvidenceInTail(tailText: string): boolean {
  let evidence = false;
  for (const rawLine of tailText.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let rec: Record<string, unknown>;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type === "assistant") {
      const message = rec.message as { model?: unknown; content?: unknown } | undefined;
      const synthetic = message?.model === "<synthetic>" || rec.isApiErrorMessage === true;
      evidence = !synthetic;
    } else if (rec.type === "summary" || (rec.type === "system" && rec.subtype === "compact_boundary")) {
      evidence = true;
    }
  }
  return evidence;
}
