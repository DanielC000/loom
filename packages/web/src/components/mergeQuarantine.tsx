import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { api, InternalRouteError } from "../lib/api";
import { errorText } from "../lib/loopbackCredential";
import {
  clearHeadline, confirmCopy, enteredAgo, groupByOrphanFile, orphanReferenceCount, pointerText, projectForRepoPath,
  quarantineTags, responseRows, type JoinableProject, type MergeQuarantineClearResponse, type MergeQuarantineItem,
} from "../lib/mergeQuarantine";
import { Badge, Button, Dot, Meter, Panel, SectionLabel, StatusPill } from "./ui";
import { color, font, fs, radius, space } from "../theme";

// The merge-quarantine panel (card 77986602, owner pick C + A's pointer, request 50715e0d; mockups in the
// vault at Mockups/2026-12-19 Merge quarantine/). `MergeQuarantineSection` is the Gates page's "Quarantined
// repos" section; `MergeQuarantinePointer` is the one line the project Git tab shows while any of that
// project's repos is quarantined. Wire shapes and every derivation live in lib/mergeQuarantine.ts.

const LIST_KEY = ["merge-quarantine-list"] as const;

/** The daemon-wide latch list. Polled slowly: a latch is rare and changes on a human's clear or a restart. */
export function useMergeQuarantineList() {
  return useQuery({
    queryKey: LIST_KEY,
    queryFn: ({ signal }) => api.mergeQuarantineList(signal),
    refetchInterval: 15_000,
    retry: false,
  });
}

interface ClearResult { resp: MergeQuarantineClearResponse; at: string; }

// ── Gates section ─────────────────────────────────────────────────────────────
export function MergeQuarantineSection({ projects, projectFilter, filterLabel }: {
  projects: readonly JoinableProject[];
  /** A projectId, or "*" for every latch. */
  projectFilter: string;
  filterLabel: string | null;
}) {
  const qc = useQueryClient();
  const list = useMergeQuarantineList();
  const [confirming, setConfirming] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, ClearResult>>({});
  const [clearErrors, setClearErrors] = useState<Record<string, string>>({});
  // repoPath -> the repoPath whose clear named it in `stillBlockedCoOccupants`. Replaced by every response:
  // the server's latest word wins.
  const [flagged, setFlagged] = useState<Record<string, string>>({});
  const [dismissed, setDismissed] = useState<Record<string, string>>({});
  // The most rows each orphan file has been seen blocking on this page, so a clear can read as progress.
  const peakClaimants = useRef(new Map<string, number>());

  const clear = useMutation({
    meta: { inlineError: true },
    mutationFn: (repoPath: string) => api.mergeQuarantineClearByPath(repoPath),
    onMutate: (repoPath) => {
      setConfirming(null);
      setClearErrors((e) => { const n = { ...e }; delete n[repoPath]; return n; });
    },
    onSuccess: async (resp, repoPath) => {
      setResults((r) => ({ ...r, [repoPath]: { resp, at: new Date().toISOString() } }));
      setDismissed((d) => { const n = { ...d }; delete n[repoPath]; return n; });
      const next: Record<string, string> = {};
      for (const co of resp.stillBlockedCoOccupants ?? []) if (typeof co?.repoPath === "string") next[co.repoPath] = repoPath;
      setFlagged(next);
      await qc.invalidateQueries({ queryKey: LIST_KEY });
    },
    onError: (e, repoPath) => setClearErrors((m) => ({ ...m, [repoPath]: errorText(e) })),
  });

  const all = list.data?.items ?? [];
  for (const it of all) {
    for (const f of it.orphanLatchFiles.slice(0, 1)) {
      peakClaimants.current.set(f, Math.max(peakClaimants.current.get(f) ?? 0, orphanReferenceCount(all, f)));
    }
  }
  const joined = (it: MergeQuarantineItem) => projectForRepoPath(projects, it.repoPath);
  const shown = projectFilter === "*" ? all : all.filter((it) => joined(it)?.projectId === projectFilter);
  const listed = new Set(all.map((i) => i.repoPath));
  // A clear whose repo is gone from the server's own list is a receipt: the response stays readable.
  const receipts = list.isSuccess
    ? Object.entries(results).filter(([p, r]) => !listed.has(p) && dismissed[p] !== r.at).sort(([, a], [, b]) => b.at.localeCompare(a.at))
    : [];
  const { groups, lone } = groupByOrphanFile(shown);

  const entry = (it: MergeQuarantineItem, inGroup: boolean) => (
    <QuarantineEntry
      key={it.repoPath}
      item={it}
      inGroup={inGroup}
      project={joined(it)}
      otherClaimants={it.orphanLatchFiles[0] ? orphanReferenceCount(all, it.orphanLatchFiles[0]) - 1 : 0}
      confirming={confirming === it.repoPath}
      pending={clear.isPending && clear.variables === it.repoPath}
      anyPending={clear.isPending}
      result={results[it.repoPath]}
      clearError={clearErrors[it.repoPath]}
      flaggedBy={flagged[it.repoPath]}
      onAsk={() => { setConfirming(it.repoPath); setClearErrors((e) => { const n = { ...e }; delete n[it.repoPath]; return n; }); }}
      onCancel={() => setConfirming(null)}
      onConfirm={() => clear.mutate(it.repoPath)}
    />
  );

  const count = all.length;
  return (
    <section data-testid="merge-quarantine-section" aria-labelledby="merge-quarantine-title">
      <Panel style={{ padding: 16, ...(count > 0 ? { boxShadow: `inset 3px 0 0 ${color.danger}` } : null) }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap", marginBottom: space(3) }}>
          <SectionLabel id="merge-quarantine-title" style={{ margin: 0 }}>Quarantined repos</SectionLabel>
          {count > 0 && <StatusPill tone="danger" solid label={`${count} refuse${count === 1 ? "s" : ""} merges`} data-testid="merge-quarantine-count" />}
          <span style={{ fontSize: fs.sm, color: color.text3 }}>A quarantined repo refuses every merge until you clear it.</span>
        </div>

        {list.isLoading ? (
          <LoadingRows />
        ) : list.isError ? (
          <LoadError error={list.error} retrying={list.isFetching} onRetry={() => void list.refetch()} />
        ) : (
          <>
            {receipts.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 10 }}>
                {receipts.map(([p, r]) => (
                  <div key={p} data-testid="merge-quarantine-receipt" data-repo-path={p}
                    style={{ ...entryBox, boxShadow: `inset 3px 0 0 ${color.live}` }}>
                    <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap" }}>
                      <span style={pathStyle}>{p}</span>
                      <span style={{ fontSize: fs.sm, color: color.text3 }}>{r.resp.wasQuarantined === false ? "no longer listed" : "cleared · no longer listed"}</span>
                      <Button variant="ghost" style={{ marginLeft: "auto", fontSize: fs.sm }} onClick={() => setDismissed((d) => ({ ...d, [p]: r.at }))}>Dismiss</Button>
                    </div>
                    <ResponseBlock repoPath={p} result={r} />
                  </div>
                ))}
              </div>
            )}

            {shown.length === 0 ? (
              <EmptyState scope={projectFilter === "*" ? null : filterLabel} />
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {groups.map((g) => {
                  const remaining = orphanReferenceCount(all, g.file);
                  const peak = Math.max(peakClaimants.current.get(g.file) ?? remaining, remaining);
                  const cleared = peak - remaining;
                  return (
                    <div key={g.file} data-testid="merge-quarantine-orphan-group" data-orphan-file={g.file}
                      style={{ border: `1px solid ${color.line}`, borderRadius: radius.lg, padding: 12, display: "flex", flexDirection: "column", gap: 10 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                        <span style={{ fontSize: fs.body, fontWeight: 600, color: color.text }}>
                          Orphan latch file <code style={monoInline}>{g.file}</code>
                        </span>
                        {peak > 1 && (
                          <span aria-label={`${cleared} of ${peak} referencing repos cleared`} title={`${cleared} of ${peak} cleared`}>
                            <Meter value={cleared} max={peak} tone="live" width={72} />
                          </span>
                        )}
                        <span style={{ fontSize: fs.sm, color: color.text3 }}>
                          {remaining} repo{remaining === 1 ? "" : "s"} still reference{remaining === 1 ? "s" : ""} it
                          {cleared > 0 ? ` · cleared ${cleared} of ${peak}` : ""}
                          {g.items.length !== remaining ? ` · ${g.items.length} shown by this filter` : ""}
                        </span>
                      </div>
                      <p style={{ margin: 0, fontSize: fs.sm, color: color.text2, maxWidth: "80ch", lineHeight: 1.55 }}>
                        Corrupt and matching no registered repo, so it has no entry of its own: boot quarantined every registered repo on it, and a clear by its id is refused. Clear each repo below. The last clear deletes the file; until then a restart quarantines all of them again.
                      </p>
                      {g.items.map((it) => entry(it, true))}
                    </div>
                  );
                })}
                {lone.map((it) => entry(it, false))}
              </div>
            )}
          </>
        )}
      </Panel>
    </section>
  );
}

// ── one latch ─────────────────────────────────────────────────────────────────
function QuarantineEntry({
  item, inGroup, project, otherClaimants, confirming, pending, anyPending, result, clearError, flaggedBy, onAsk, onCancel, onConfirm,
}: {
  item: MergeQuarantineItem;
  inGroup: boolean;
  project: { projectName: string; repoKey: string } | null;
  otherClaimants: number;
  confirming: boolean;
  pending: boolean;
  anyPending: boolean;
  result: ClearResult | undefined;
  clearError: string | undefined;
  flaggedBy: string | undefined;
  onAsk: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  const askRef = useRef<HTMLButtonElement>(null);
  const still = result?.resp.stillQuarantined === true;
  const edge = flaggedBy ? color.attn : still ? color.danger : null;
  const entered = new Date(item.enteredAt);
  const enteredIso = Number.isNaN(entered.getTime()) ? String(item.enteredAt) : entered.toISOString();
  const meta: ReactNode[] = [
    project
      ? <span key="p">{project.projectName}{project.repoKey !== "primary" ? <> · repo <code style={monoMeta}>{project.repoKey}</code></> : null}</span>
      : <span key="p">No project</span>,
    <span key="b">branch <code style={monoMeta}>{item.branch}</code></span>,
    <span key="e" title={enteredIso}>entered {enteredAgo(item.enteredAt, Date.now())}</span>,
    ...(item.opId ? [<span key="o">op <code style={monoMeta}>{item.opId.slice(0, 8)}</code></span>] : []),
    <span key="l" title={item.ids.join("\n")}>latch <code style={monoMeta}>{item.id.slice(0, 10)}…</code>{item.ids.length > 1 ? ` +${item.ids.length - 1}` : ""}</span>,
  ];
  return (
    <div data-testid="merge-quarantine-entry" data-repo-path={item.repoPath} data-in-orphan-group={inGroup ? "true" : undefined}
      style={{ ...entryBox, ...(edge ? { boxShadow: `inset 0 0 0 1px ${edge}` } : null) }}>
      <div style={{ display: "flex", alignItems: "flex-start", gap: 12 }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={pathStyle}>{item.repoPath}</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "2px 14px", marginTop: 4, fontSize: fs.sm, color: color.text3 }}>{meta}</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
            {quarantineTags(item).map((t) => <Badge key={t.label} tone={t.tone}>{t.label}</Badge>)}
          </div>
        </div>
        <Button ref={askRef} variant="danger" disabled={anyPending} onClick={onAsk}
          style={{ fontSize: fs.sm, flex: "none" }} aria-expanded={confirming}>
          {pending ? "Clearing…" : "Clear…"}
        </Button>
      </div>

      <div style={{ marginTop: 10, display: "flex", alignItems: "baseline", gap: 8 }}>
        <span style={{ fontSize: fs.xs, fontWeight: 700, color: color.text3 }}>reason</span>
        <button type="button" className="loom-btn loom-btn-ghost" onClick={() => setOpen((o) => !o)} aria-expanded={open}
          style={{ fontSize: fs.sm, padding: "0 6px", borderRadius: radius.sm, color: color.accentFg, cursor: "pointer" }}>
          {open ? "Show less" : "Show full reason"}
        </button>
      </div>
      <div data-testid="merge-quarantine-reason" style={{ ...codeBlock, marginTop: 6, maxWidth: "100ch" }}>
        <div style={open ? undefined : clampStyle}>{item.reason}</div>
      </div>

      {flaggedBy && (
        <div data-testid="merge-quarantine-flag" style={{ marginTop: 8, fontSize: fs.sm, color: color.attnText }}>
          Named in <code style={monoInline}>stillBlockedCoOccupants</code> by the clear of <code style={monoInline}>{flaggedBy}</code>
        </div>
      )}

      {confirming && <ConfirmClear item={item} otherClaimants={otherClaimants} onCancel={() => { onCancel(); askRef.current?.focus(); }} onConfirm={onConfirm} />}

      {clearError && (
        <div role="alert" data-testid="merge-quarantine-clear-error" style={errorBox}>
          <span>The clear didn't reach the daemon, so nothing changed: <code style={monoInline}>{clearError}</code></span>
          <Button onClick={onConfirm} disabled={anyPending} style={{ fontSize: fs.sm }}>Try again</Button>
        </div>
      )}

      {result && <ResponseBlock repoPath={item.repoPath} result={result} />}
    </div>
  );
}

// The confirm step before a clear. Starts focused on "Keep it" (the safe choice); Escape cancels.
function ConfirmClear({ item, otherClaimants, onCancel, onConfirm }: {
  item: MergeQuarantineItem; otherClaimants: number; onCancel: () => void; onConfirm: () => void;
}) {
  const keepRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { keepRef.current?.focus(); }, []);
  const c = confirmCopy(item, otherClaimants);
  return (
    <div role="group" aria-label={c.title} data-testid="merge-quarantine-confirm"
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onCancel(); } }}
      style={{ marginTop: 12, padding: 14, borderRadius: radius.base, background: color.dangerSoft, boxShadow: `inset 0 0 0 1px ${color.dangerLine}` }}>
      <div style={{ fontSize: fs.body, fontWeight: 600, color: color.text }}>{c.title}</div>
      {c.body.map((b) => <p key={b} style={{ margin: "6px 0 0", fontSize: fs.sm, color: color.text2, maxWidth: "80ch", lineHeight: 1.55 }}>{b}</p>)}
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 12 }}>
        <Button variant="danger" className="loom-btn-danger-solid" onClick={onConfirm} style={{ fontSize: fs.sm }}>{c.go}</Button>
        <Button ref={keepRef} variant="ghost" onClick={onCancel} style={{ fontSize: fs.sm }}>{c.stay}</Button>
        <span style={{ marginLeft: "auto", fontSize: fs.xs, color: color.text3 }}>
          POST clear-by-path · <code style={monoInline}>{item.repoPath}</code>
        </span>
      </div>
    </div>
  );
}

// The server's answer, field by field. `reason` / `alsoReleasedWarning` print exactly as returned.
function ResponseBlock({ repoPath, result }: { repoPath: string; result: ClearResult }) {
  const { resp, at } = result;
  const head = clearHeadline(resp, repoPath);
  const rows = responseRows(resp);
  return (
    <div data-testid="merge-quarantine-response" data-headline={head.label}
      style={{ marginTop: 12, padding: 12, borderRadius: radius.base, background: color.inset, boxShadow: `inset 0 0 0 1px ${color.line}` }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
        <StatusPill tone={head.tone} label={head.label} />
        {resp.latchKept && <Badge tone="danger">latchKept</Badge>}
        <span style={{ fontSize: fs.sm, color: color.text2 }}>Server response</span>
        <span style={{ marginLeft: "auto", fontFamily: font.mono, fontSize: fs.xs, color: color.text3 }}>{at}</span>
      </div>
      <dl style={{ display: "grid", gridTemplateColumns: "max-content minmax(0, 1fr)", gap: "6px 16px", margin: 0 }}>
        {rows.map((r) => (
          <div key={r.key} style={{ display: "contents" }}>
            <dt style={{ fontFamily: font.mono, fontSize: fs.xs, color: color.text3, paddingTop: 2 }}>{r.key}</dt>
            <dd data-field={r.key} style={{
              margin: 0, fontFamily: font.mono, fontSize: fs.mono, color: color.text, whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.55,
              ...(r.text !== undefined ? { borderLeft: `2px solid ${color.lineStrong}`, paddingLeft: 10, maxWidth: "100ch" } : null),
            }}>
              {r.text !== undefined ? r.text : r.lines && r.lines.length > 0 ? r.lines.join("\n") : "[]"}
            </dd>
          </div>
        ))}
      </dl>
      <details style={{ marginTop: 10 }}>
        <summary style={{ cursor: "pointer", fontSize: fs.sm, color: color.text3 }}>Raw response</summary>
        <pre style={{ ...codeBlock, marginTop: 6, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{JSON.stringify(resp, null, 2)}</pre>
      </details>
    </div>
  );
}

function LoadingRows() {
  return (
    <div data-testid="merge-quarantine-loading" aria-busy="true" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {[92, 84, 88].map((w) => <div key={w} style={{ height: 10, width: `${w}%`, background: color.surface2, borderRadius: radius.sm }} />)}
      <span style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)" }}>Loading merge quarantines…</span>
    </div>
  );
}

function LoadError({ error, retrying, onRetry }: { error: unknown; retrying: boolean; onRetry: () => void }) {
  const status = error instanceof InternalRouteError ? error.status : null;
  return (
    <div role="alert" data-testid="merge-quarantine-error" style={{ ...errorBox, marginTop: 0 }}>
      <span>
        Couldn't load merge quarantines.{" "}
        {status !== null ? <>The daemon answered <code style={monoInline}>{status}</code> <code style={monoInline}>{errorText(error)}</code>.</> : <code style={monoInline}>{errorText(error)}</code>}
        {status === 403 ? " This list only loads from the machine the daemon runs on." : ""}
      </span>
      <Button onClick={onRetry} disabled={retrying} style={{ fontSize: fs.sm }}>{retrying ? "Trying…" : "Try again"}</Button>
    </div>
  );
}

function EmptyState({ scope }: { scope: string | null }) {
  return (
    <div data-testid="merge-quarantine-empty" style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
      <span aria-hidden style={{ flex: "none", width: 22, height: 22, borderRadius: radius.pill, background: color.liveSoft, color: color.liveText, display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: fs.sm, fontWeight: 700 }}>✓</span>
      <div>
        <div style={{ fontSize: fs.body, fontWeight: 600, color: color.text }}>No repo is quarantined{scope ? ` in ${scope}` : ""}</div>
        <p style={{ margin: "4px 0 0", fontSize: fs.sm, color: color.text2, maxWidth: "72ch", lineHeight: 1.55 }}>
          Merges can land{scope ? " here" : " everywhere"}. A quarantine appears here when Loom can't confirm a killed git process is gone, or when boot finds a latch file it can't read.
        </p>
      </div>
    </div>
  );
}

// ── Git tab pointer ───────────────────────────────────────────────────────────
/** One line on a project's Git tab while any of its repos is quarantined. Renders nothing otherwise, and
 *  nothing when the list can't be read (the Gates section is where a read failure is reported). */
export function MergeQuarantinePointer({ projectId, projects }: { projectId: string; projects: readonly JoinableProject[] }) {
  const navigate = useNavigate();
  const list = useMergeQuarantineList();
  const n = (list.data?.items ?? []).filter((it) => projectForRepoPath(projects, it.repoPath)?.projectId === projectId).length;
  const text = pointerText(n);
  if (!text) return null;
  return (
    <Panel data-testid="merge-quarantine-pointer" style={{ marginTop: 12, padding: "10px 14px", boxShadow: `inset 3px 0 0 ${color.danger}` }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <Dot tone="danger" />
        <span style={{ fontSize: fs.sm, color: color.text }}>{text}</span>
        <Button onClick={() => navigate("/gates")} style={{ marginLeft: "auto", fontSize: fs.sm }}>Open Gates</Button>
      </div>
    </Panel>
  );
}

// ── shared styles ─────────────────────────────────────────────────────────────
const monoInline: CSSProperties = { fontFamily: font.mono, fontSize: fs.mono, color: color.text };
// Inside the muted meta line an id/branch reads as data, not as a second headline.
const monoMeta: CSSProperties = { ...monoInline, color: color.text2 };
const pathStyle: CSSProperties = { fontFamily: font.mono, fontSize: fs.mono, color: color.text, overflowWrap: "anywhere" };
const entryBox: CSSProperties = { padding: 12, borderRadius: radius.base, background: color.surface, boxShadow: `inset 0 0 0 1px ${color.line}` };
const codeBlock: CSSProperties = { padding: "8px 10px", borderRadius: radius.sm, background: color.inset, fontFamily: font.mono, fontSize: fs.mono, color: color.text2, lineHeight: 1.55, overflowWrap: "anywhere" };
const clampStyle: CSSProperties = { display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" };
const errorBox: CSSProperties = {
  marginTop: 12, padding: "10px 12px", borderRadius: radius.base, background: color.dangerSoft, color: color.dangerText,
  fontSize: fs.sm, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap",
};
