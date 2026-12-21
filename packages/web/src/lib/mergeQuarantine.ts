/**
 * The merge-quarantine panel's wire shapes and pure derivations (card 77986602). JSX-free, so every rule
 * here is unit-tested by `test/merge-quarantine.mjs`; the React surface is `components/mergeQuarantine.tsx`.
 *
 * The server is the truth. Everything below is derived ONLY from fields the two human-only routes return:
 *   GET  /internal/merge-quarantine/list           -> { ok, items: MergeQuarantineItem[] }
 *   POST /internal/merge-quarantine/clear-by-path  -> MergeQuarantineClearResponse   (body: { repoPath })
 * The list carries NO `kind` and NO `stillBlockedCoOccupants` (only a clear response names co-occupants),
 * and it cannot tell a boot-pending latch from an active one. Nothing here invents those.
 *
 * @decision 77986602 — every row clears by `repoPath` through `/clear-by-path`, never by latch id (a
 * PASS-2 orphan's stem is refused by id, card 3dcb1892), and `reason` / `alsoReleasedWarning` are shown
 * VERBATIM: the headline is derived from the response's booleans and arrays, never from reading its text.
 */

/** MIRRORS the list route's item (packages/daemon/src/gateway/server.ts, `GET /internal/merge-quarantine/list`). */
export interface MergeQuarantineItem {
  id: string;
  ids: string[];
  repoPath: string;
  branch: string;
  reason: string;
  opId: string | null;
  /** Epoch milliseconds. */
  enteredAt: number;
  orphanLatchFiles: string[];
  placeholder: boolean;
  registered: boolean;
}
export interface MergeQuarantineList { ok: boolean; items: MergeQuarantineItem[]; }

export interface StillBlockedCoOccupant { repoPath: string; route?: unknown; [k: string]: unknown; }

/** MIRRORS `POST /internal/merge-quarantine/clear-by-path`'s `{repoPath}` response. Every optional field is
 *  absent when the daemon has nothing to say; the panel prints each one that is present. */
export interface MergeQuarantineClearResponse {
  ok: boolean;
  wasQuarantined: boolean;
  repoPath: string;
  reason?: string;
  liftedRepoPaths: string[];
  releasedStillBlockedRepoPaths: unknown[];
  provenanceUnknown?: unknown;
  alsoReleasedRepoPaths?: string[];
  alsoReleasedWarning?: string;
  stillBlockedCoOccupants: StillBlockedCoOccupant[];
  stillQuarantined?: boolean;
  latchKept?: boolean;
  referencingRepoPaths?: string[];
  contentKeptRepoPaths?: string[];
  contentKeptBlockedBy?: unknown[];
  [k: string]: unknown;
}

/** The daemon's own placeholder branch strings (packages/daemon/src/git/merge-quarantine.ts). Copied, not
 *  imported: web is a separate bundler package. Only UNREADABLE is told apart; an UNRESOLVED placeholder is
 *  just a boot placeholder, because the list can't say whether it is a degraded path or a fresh orphan. */
export const PLACEHOLDER_BRANCH_UNREADABLE = "(unknown — boot found this latch unreadable, not corrupt)";

export type QuarantineTagTone = "attn" | "danger" | "muted";
export interface QuarantineTag { tone: QuarantineTagTone; label: string; }

/** The row's tags, from list fields only. */
export function quarantineTags(item: MergeQuarantineItem): QuarantineTag[] {
  const tags: QuarantineTag[] = [];
  if (item.branch === PLACEHOLDER_BRANCH_UNREADABLE) tags.push({ tone: "attn", label: "Unreadable latch" });
  else if (item.placeholder) tags.push({ tone: "attn", label: "Boot placeholder" });
  else tags.push({ tone: "muted", label: "Kill not confirmed" });
  if (item.orphanLatchFiles.length > 0) tags.push({ tone: "danger", label: "Orphan latch file" });
  if (!item.registered) tags.push({ tone: "muted", label: "Not in any project" });
  return tags;
}

/**
 * A path folded for the DISPLAY-ONLY project join: separators unified, a trailing separator dropped, and
 * case folded for a Windows-shaped path (drive letter or UNC). This only decides which project NAME a row
 * shows and which project chip it falls under; it never addresses a clear (that always sends the exact
 * recorded `repoPath`), so an over-match here can mislabel a row, never clear the wrong repo.
 */
export function foldRepoPath(p: string): string {
  let s = p.replace(/\\/g, "/");
  while (s.length > 1 && s.endsWith("/") && !/^[A-Za-z]:\/$/.test(s)) s = s.slice(0, -1);
  return /^[A-Za-z]:\//.test(s) || s.startsWith("//") ? s.toLowerCase() : s;
}

export interface JoinableProject { id: string; name: string; repoPath: string; repos?: { key: string; path: string }[]; }
export interface ProjectJoin { projectId: string; projectName: string; repoKey: string; }

/** Which project (and which of its registry repos) a latch's `repoPath` belongs to, or null. A client-side
 *  join: the list carries no project field. The primary repo reads as repoKey "primary". */
export function projectForRepoPath(projects: readonly JoinableProject[], repoPath: string): ProjectJoin | null {
  const want = foldRepoPath(repoPath);
  for (const p of projects) {
    if (foldRepoPath(p.repoPath) === want) return { projectId: p.id, projectName: p.name, repoKey: "primary" };
    for (const r of p.repos ?? []) {
      if (foldRepoPath(r.path) === want) return { projectId: p.id, projectName: p.name, repoKey: r.key };
    }
  }
  return null;
}

export interface OrphanGroup { file: string; items: MergeQuarantineItem[]; }

/** Rows that name an orphan latch file are grouped under their FIRST named file (one file blocks them all);
 *  the rest stay as lone rows. Order is the list's own order within each bucket. */
export function groupByOrphanFile(items: readonly MergeQuarantineItem[]): { groups: OrphanGroup[]; lone: MergeQuarantineItem[] } {
  const byFile = new Map<string, MergeQuarantineItem[]>();
  const lone: MergeQuarantineItem[] = [];
  for (const it of items) {
    const f = it.orphanLatchFiles[0];
    if (f === undefined) { lone.push(it); continue; }
    const arr = byFile.get(f);
    if (arr) arr.push(it); else byFile.set(f, [it]);
  }
  return { groups: [...byFile].map(([file, its]) => ({ file, items: its })), lone };
}

/** How many listed rows still reference `file` (the whole list, never a filtered subset). */
export function orphanReferenceCount(items: readonly MergeQuarantineItem[], file: string): number {
  return items.filter((i) => i.orphanLatchFiles.includes(file)).length;
}

export type ClearHeadlineTone = "live" | "danger" | "muted";
/** The response's headline, from its booleans/arrays ONLY (never its prose). */
export function clearHeadline(resp: MergeQuarantineClearResponse, repoPath: string): { tone: ClearHeadlineTone; label: string } {
  if (resp.stillQuarantined) return { tone: "danger", label: "Still quarantined" };
  if (resp.wasQuarantined === false) return { tone: "muted", label: "Was not quarantined" };
  if (resp.liftedRepoPaths.includes(repoPath)) return { tone: "live", label: "Lifted" };
  return { tone: "muted", label: "Not lifted" };
}

/** A list-valued response field as display lines: a string as-is, an object by its `repoPath` when it has
 *  one, anything else as JSON. Never reworded. */
export function responseListLines(value: readonly unknown[]): string[] {
  return value.map((v) => {
    if (typeof v === "string") return v;
    if (v && typeof v === "object" && typeof (v as { repoPath?: unknown }).repoPath === "string") return (v as { repoPath: string }).repoPath;
    return JSON.stringify(v);
  });
}

/** Keys the response renders as their own labelled rows, in this order. Anything else the daemon adds later
 *  still shows, under the raw-response disclosure. */
export const VERBATIM_TEXT_KEYS = ["reason", "alsoReleasedWarning"] as const;
export const LIST_KEYS = [
  "liftedRepoPaths", "stillBlockedCoOccupants", "referencingRepoPaths", "alsoReleasedRepoPaths",
  "releasedStillBlockedRepoPaths", "contentKeptRepoPaths", "contentKeptBlockedBy",
] as const;

/** The rows of a clear response, field by field. `liftedRepoPaths` always shows (an empty list is an answer);
 *  every other list only when non-empty. */
export function responseRows(resp: MergeQuarantineClearResponse): { key: string; text?: string; lines?: string[] }[] {
  const rows: { key: string; text?: string; lines?: string[] }[] = [];
  for (const k of VERBATIM_TEXT_KEYS) {
    const v = resp[k];
    if (typeof v === "string") rows.push({ key: k, text: v });
  }
  for (const k of LIST_KEYS) {
    const v = resp[k];
    if (!Array.isArray(v)) continue;
    if (k !== "liftedRepoPaths" && v.length === 0) continue;
    rows.push({ key: k, lines: responseListLines(v) });
  }
  return rows;
}

/** The confirm step's copy. `otherClaimants` = how many OTHER listed rows reference the same orphan file. */
export function confirmCopy(item: MergeQuarantineItem, otherClaimants: number): { title: string; body: string[]; go: string; stay: string } {
  return {
    title: "Clear this quarantine?",
    body: [
      "This lifts a fail-closed safety latch. Loom will merge into this repo again as soon as it's cleared.",
      item.placeholder
        ? "Loom couldn't read or resolve this latch at boot, so it can't tell you what it was protecting. Clear it only if you know the repo is in a good state."
        : "First check that no git, sh or hook process is still running for this repo. The latch's reason says how.",
      ...(otherClaimants > 0
        ? [`The orphan latch file stays on disk while ${otherClaimants} other ${otherClaimants === 1 ? "repo still references" : "repos still reference"} it. Until the last one is cleared, a restart quarantines every registered repo again.`]
        : []),
    ],
    go: "Clear quarantine",
    stay: "Keep it",
  };
}

/** "12m ago" / "3h 22m ago" / "2d ago", from epoch ms. */
export function enteredAgo(enteredAt: number, now: number): string {
  const m = Math.floor(Math.max(0, now - enteredAt) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/** The Git tab pointer's one line, or null when this project has no quarantined repo. */
export function pointerText(inProject: number): string | null {
  if (inProject <= 0) return null;
  return inProject === 1
    ? "1 repo in this project is quarantined. It refuses every merge until you clear it."
    : `${inProject} repos in this project are quarantined. They refuse every merge until you clear them.`;
}
