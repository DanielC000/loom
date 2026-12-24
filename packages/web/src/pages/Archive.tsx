import { useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ArchivedSessionListItem } from "@loom/shared";
import { api, orchStatusQuery } from "../lib/api";
import { useActiveProject } from "../lib/activeProject";
import { TranscriptPane } from "../components/TranscriptPane";
import { ContextUsage } from "../components/fleet";
import { Panel, Button, Input, SectionLabel, StatusPill, Chip, Badge } from "../components/ui";
import { color, font, tone, fs } from "../theme";
import { roleDisplay } from "../lib/roleDisplay";
import { ARCHIVE_INVALIDATE_KEYS } from "../lib/archiveInvalidate";

// Per-project Archive: every STOPPED session of the header's active project (sessions auto-archive on
// exit, so Archive = all stopped sessions). Structured as a searchable manager → worker fold-out tree:
// each manager is a top-level row with the workers it spawned NESTED and folding out under it; orphan/
// plain sessions (no manager in the set) sit at top level. Nesting keys off `dispatchedBySessionId`
// (falling back to `parentSessionId` only when the server had no spawn_worker event to resolve from) —
// NOT `parentSessionId` alone (card af87a9ff). This is a HISTORICAL view, so it shows who actually
// dispatched the worker, not who owns it now; the live fleet views (Overview/Mission Control/Terminals)
// correctly keep nesting by `parentSessionId` — see that field's own doc comment in @loom/shared. Managers
// fold COLLAPSED by default so a large archive stays scannable. View a session's captured transcript
// snapshot, Resume it back to the live rail (clears archived_at), or Delete permanently. Scoped to the
// active project (useActiveProject) — NOT god-eye; the cross-project view lives elsewhere.
//
// Pages accumulate via TRUE offset paging (React Query's useInfiniteQuery), not a client-grown `limit` —
// a grown-limit request would eventually exceed the server's MAX_ARCHIVED_PAGE clamp and get silently
// truncated, dead-ending "Load more" forever while `total` kept claiming more rows existed. Each page
// stays a small, bounded ARCHIVE_PAGE_SIZE request; `hasNextPage` (derived from `total` vs. rows loaded
// so far) tells the truth about whether every row is reachable.
//
// @decision af87a9ff — a recycled manager's still-live worker gets REPARENTED onto its successor,
// which is why nesting can't key off parentSessionId alone; TRUE offset paging avoids a client-grown
// limit silently truncating past the server's clamp.
const ARCHIVE_PAGE_SIZE = 100;

export default function Archive() {
  const qc = useQueryClient();
  const { projectId } = useActiveProject();
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [rawQuery, setRawQuery] = useState("");
  const [query, setQuery] = useState(""); // debounced
  useEffect(() => { const t = setTimeout(() => setQuery(rawQuery), 200); return () => clearTimeout(t); }, [rawQuery]);

  // Search (card b9161ad2) is applied SERVER-SIDE (`?q=`, matched against id/agent/role/task/branch)
  // rather than filtered over whatever pages happen to be loaded — so it reaches the full archived set,
  // not just what's been "load more"'d so far. `query` in the queryKey means a new search resets paging
  // (a fresh page-0 fetch under the new filter) rather than re-filtering already-accumulated pages.
  const archived = useInfiniteQuery({
    queryKey: ["archive", projectId, query],
    queryFn: ({ pageParam, signal }) => api.archivedSessions(projectId, { limit: ARCHIVE_PAGE_SIZE, offset: pageParam, q: query || undefined }, signal),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => {
      const loaded = allPages.reduce((n, p) => n + p.items.length, 0);
      return loaded < lastPage.total ? loaded : undefined;
    },
    enabled: !!projectId,
    // Refetching an infinite query re-runs EVERY already-loaded page's queryFn in sequence — fine for a
    // single page, but polling that every 4s once the human has clicked "Load more" a few times would
    // re-fetch the whole accumulated set on a timer (the cost this card exists to cut). So only auto-poll
    // while just the first page is loaded (the common case: a session that just auto-archived should
    // still surface promptly); once more pages are loaded, rely on the explicit Restore/Delete
    // invalidation below rather than a background timer.
    refetchInterval: (q) => ((q.state.data?.pages.length ?? 1) <= 1 ? 4000 : false),
  });

  // Deleting the last session of a paused manager lifts that manager's pause, so say it while one stands.
  const orch = useQuery({ ...orchStatusQuery() });
  const managerPause = (orch.data?.pausedScopes ?? []).some((s) => s !== "global");
  const deleteQuestion = "Permanently delete this archived session and its transcript snapshot? This cannot be undone."
    + (managerPause ? " A manager is paused: deleting the last session of that manager also lifts its pause." : "");
  const invalidate = () => {
    ARCHIVE_INVALIDATE_KEYS.forEach((queryKey) => qc.invalidateQueries({ queryKey }));
  };
  const restore = useMutation({
    mutationFn: (id: string) => api.restoreSession(id),
    onSuccess: invalidate,
  });
  const del = useMutation({
    mutationFn: (id: string) => api.deleteArchivedSession(id),
    onSuccess: (_r, id) => { if (sessionId === id) setSessionId(null); invalidate(); },
  });

  const rows = useMemo(() => archived.data?.pages.flatMap((p) => p.items) ?? [], [archived.data]);
  const total = archived.data?.pages[0]?.total ?? 0;
  const hasMore = archived.hasNextPage ?? false;
  // Selection resolves from the loaded pages, so the transcript stays put even when search hides its row.
  const selected = rows.find((r) => r.id === sessionId) ?? null;

  // Rows already reflect the active `q` filter (applied server-side, see the query above) — just build
  // the manager → worker tree, newest-archived first at every level (archivedAt desc, falling back to
  // lastActivity).
  const nodes = useMemo(() => buildTree(rows), [rows]);

  const searching = query.trim().length > 0;

  return (
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 16 }}>
      {/* LEFT: search + the manager → worker fold-out tree */}
      <div style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
          <SectionLabel style={{ margin: 0 }}>
            Archived sessions ({rows.length}{hasMore ? ` of ${total}` : ""})
          </SectionLabel>
          <span style={{ flex: 1 }} />
        </div>
        <Input
          placeholder="Search id · agent · role · task · branch…"
          value={rawQuery}
          onChange={(e) => setRawQuery(e.currentTarget.value)}
          style={{ marginBottom: 10 }}
        />
        <div style={{ maxHeight: "70vh", overflowY: "auto", display: "flex", flexDirection: "column", gap: 8, paddingRight: 4 }}>
          {!projectId && (
            <p style={{ color: color.text3, fontSize: fs.body }}>No project selected.</p>
          )}
          {projectId && rows.length === 0 && !searching && (
            <p style={{ color: color.text3, fontSize: fs.body }}>
              No archived sessions in this project. Sessions are archived automatically when they exit.
            </p>
          )}
          {projectId && rows.length === 0 && searching && (
            <p style={{ color: color.text3, fontSize: fs.body }}>No archived sessions match “{query}”.</p>
          )}
          {nodes.map((n) => (
            <TreeNodeView key={n.session.id} node={n} forceOpen={searching}
              sessionId={sessionId} onSelect={setSessionId}
              onRestore={(id) => restore.mutate(id)} restoring={restore.isPending}
              onDelete={(id) => { if (window.confirm(deleteQuestion)) del.mutate(id); }}
              deleting={del.isPending} />
          ))}
          {hasMore && (
            <Button onClick={() => archived.fetchNextPage()} disabled={archived.isFetchingNextPage}>
              {archived.isFetchingNextPage ? "Loading…" : `Load more (${rows.length} of ${total})`}
            </Button>
          )}
        </div>
      </div>

      {/* RIGHT: the selected session's stored transcript snapshot */}
      <div>
        <SectionLabel>{selected ? `Transcript · ${selected.id.slice(0, 8)}` : "Transcript"}</SectionLabel>
        <Panel style={{ height: "76vh", padding: 6 }}>
          {!selected && <span style={{ color: color.text3, fontSize: fs.sm }}>Select an archived session to view its stored transcript.</span>}
          {/* Always attempt the real read rather than gating on `snapshotExists` — that flag is only a
              cheap, bulk-computed hint about the ARCHIVE snapshot and can be false while a transcript is
              still readable from the raw engine JSONL (a failed on-exit snapshot, card 0138c09b); the
              transcript route itself falls back to that raw path and TranscriptPane already renders its
              own "no turns" message when genuinely nothing exists. */}
          {selected && <TranscriptPane sessionId={selected.id} />}
        </Panel>
      </div>
    </div>
  );
}

// ── tree shape ───────────────────────────────────────────────────────────────────
// A top-level entry: one session plus the workers it spawned (empty for a plain/orphan session). The
// fold-out only renders when `children` is non-empty.
type TreeNode = { session: ArchivedSessionListItem; children: ArchivedSessionListItem[] };

const archTs = (s: ArchivedSessionListItem) => Date.parse(s.archivedAt ?? s.lastActivity ?? "") || 0;

// `rows` already reflect the active search (`?q=` applied server-side, see the query above) — this just
// nests them into a manager → worker tree. A session nests under its DISPATCHER (the manager that
// actually spawned it, per `dispatchedBySessionId` — falling back to `parentSessionId` only for a row
// the server couldn't resolve a spawn_worker event for) only when that manager is ALSO present in `rows`
// (i.e. also matched the search, or no search is active); otherwise it surfaces at top level — that
// covers managers (no dispatcher) AND orphan workers (manager didn't match, or isn't archived in this
// project).
function buildTree(rows: ArchivedSessionListItem[]): TreeNode[] {
  const idSet = new Set(rows.map((s) => s.id));
  const dispatcherOf = (s: ArchivedSessionListItem) => s.dispatchedBySessionId ?? s.parentSessionId;
  const childrenByParent = new Map<string, ArchivedSessionListItem[]>();
  const topLevel: ArchivedSessionListItem[] = [];
  for (const s of rows) {
    const dispatcher = dispatcherOf(s);
    if (dispatcher && idSet.has(dispatcher)) {
      const arr = childrenByParent.get(dispatcher) ?? [];
      arr.push(s);
      childrenByParent.set(dispatcher, arr);
    } else {
      topLevel.push(s);
    }
  }

  const nodes: TreeNode[] = topLevel.map((s) => ({
    session: s,
    children: (childrenByParent.get(s.id) ?? []).sort((a, b) => archTs(b) - archTs(a)),
  }));
  // Newest-archived top-level first — a manager ranks by its freshest activity (itself or any worker),
  // so an actively-worked manager floats up even if it exited before its workers.
  const nodeTs = (n: TreeNode) => Math.max(archTs(n.session), ...n.children.map(archTs));
  nodes.sort((a, b) => nodeTs(b) - nodeTs(a));

  return nodes;
}

// ── tree components ──────────────────────────────────────────────────────────────
function TreeNodeView({ node, forceOpen, sessionId, onSelect, onRestore, restoring, onDelete, deleting }:
  { node: TreeNode; forceOpen: boolean; sessionId: string | null; onSelect: (id: string) => void;
    onRestore: (id: string) => void; restoring: boolean; onDelete: (id: string) => void; deleting: boolean }) {
  // Managers fold COLLAPSED by default so a large archive stays scannable; search forces them open.
  const [collapsed, setCollapsed] = useState(true);
  const hasChildren = node.children.length > 0;
  const open = forceOpen || !collapsed;
  return (
    <div>
      <div style={{ display: "flex", alignItems: "stretch", gap: 6 }}>
        {hasChildren ? (
          <button onClick={() => setCollapsed((c) => !c)} aria-expanded={open}
            title={`${node.children.length} worker${node.children.length === 1 ? "" : "s"} — click to ${open ? "collapse" : "expand"}`}
            style={{
              display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 2,
              width: 26, flexShrink: 0, cursor: "pointer", padding: 0,
              background: "transparent", border: "none", color: color.text3,
            }}>
            <span style={{ fontSize: fs.sm }}>{open ? "▾" : "▸"}</span>
            <span style={{ fontSize: fs.sm, color: color.text2 }}>{node.children.length}</span>
          </button>
        ) : (
          <span style={{ width: 26, flexShrink: 0 }} />
        )}
        <div style={{ flex: 1, minWidth: 0 }}>
          <ArchiveRow s={node.session} selected={node.session.id === sessionId}
            onSelect={() => onSelect(node.session.id)}
            onRestore={() => onRestore(node.session.id)} restoring={restoring}
            onDelete={() => onDelete(node.session.id)} deleting={deleting} />
        </div>
      </div>
      {hasChildren && open && (
        <div style={{ marginTop: 8, marginLeft: 12, paddingLeft: 14, borderLeft: `1px solid ${color.line}`, display: "flex", flexDirection: "column", gap: 8 }}>
          {node.children.map((s) => (
            <ArchiveRow key={s.id} s={s} selected={s.id === sessionId}
              onSelect={() => onSelect(s.id)}
              onRestore={() => onRestore(s.id)} restoring={restoring}
              onDelete={() => onDelete(s.id)} deleting={deleting} />
          ))}
        </div>
      )}
    </div>
  );
}

function ArchiveRow({ s, selected, onSelect, onRestore, restoring, onDelete, deleting }:
  { s: ArchivedSessionListItem; selected: boolean; onSelect: () => void;
    onRestore: () => void; restoring: boolean; onDelete: () => void; deleting: boolean }) {
  const dead = s.resumability === "dead";
  const t = roleDisplay(s.role).tone;
  const ts = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : "—");
  return (
    <Panel selected={selected} onClick={onSelect} style={{ padding: "8px 10px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ fontFamily: font.mono, fontSize: fs.mono, color: tone[t], fontWeight: s.role === "manager" ? 700 : 400 }}>
          {s.role === "manager" ? "★ " : ""}{s.id.slice(0, 8)} · {roleDisplay(s.role).short}
        </span>
        <span style={{ flex: 1 }} />
        {/* A cheap, bulk-computed hint (archive snapshot presence) — NOT a guarantee either way; a
            missing snapshot doesn't mean no transcript is viewable (the raw engine JSONL can still be
            there, see the transcript panel's own fallback), so this reads "snapshot", not "transcript". */}
        {s.snapshotExists ? <Badge tone="muted">snapshot</Badge> : <Badge tone="muted">no snapshot</Badge>}
        <StatusPill tone={dead ? "danger" : "muted"} label={dead ? "dead · view-only" : s.processState} />
      </div>
      <div style={{ marginTop: 8, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <Chip label="agent" value={s.agentName} />
        {s.taskId && <Chip label="task" value={s.taskId.slice(0, 8)} tone="muted" />}
        {s.branch && <Chip label="branch" value={s.branch} tone="muted" />}
        {/* How much context this session had consumed when it exited — the SAME renderer the live fleet
            rows use (components/fleet's ContextUsage), so the two can never drift on how it's computed.
            A session that never completed a turn has NO reading at all: that renders as an explicit "—",
            never as an empty meter or 0%, so "never measured" stays distinguishable from a measured 0%. */}
        <Chip label="context" value={
          <ContextUsage ctxInputTokens={s.ctxInputTokens} model={s.model} ctxWindowTokens={s.ctxWindowTokens}
            unmeasured={<span title="Never measured — this session completed no turn, so no context reading was ever recorded. Not the same as 0%." style={{ color: color.text3 }}>—</span>} />
        } />
        <Chip label="created" value={ts(s.createdAt)} />
        <Chip label="exited" value={ts(s.lastActivity)} />
        <Chip label="archived" value={ts(s.archivedAt)} />
      </div>
      <div style={{ marginTop: 8, display: "flex", gap: 6 }}>
        <Button disabled={restoring} title={dead ? "Restore to the rail (view-only — a dead session can't resume)" : "Resume — return this session to the live rail"}
          onClick={(ev) => { ev.stopPropagation(); onRestore(); }}>{dead ? "Restore" : "Resume"}</Button>
        <Button variant="danger" disabled={deleting} title="Permanently delete this session row + its transcript snapshot"
          onClick={(ev) => { ev.stopPropagation(); onDelete(); }}>Delete</Button>
      </div>
    </Panel>
  );
}
