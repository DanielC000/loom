import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type QueuedMessage } from "../lib/api";
import {
  clearQueueDraft, getQueueDraft, getQueueEditing, isQueueExpanded, pruneQueueDrafts, setQueueDraft,
  setQueueEditing, setQueueExpanded,
} from "../lib/queueDrafts";
import { drainBlockReadout } from "../lib/drainBlock";
import { ClearRateLimitButton } from "./RateLimitClear";
import { RecycleExhaustedButton } from "./RecycleExhausted";
import { DiscardDraftButton } from "./DiscardDraft";
import { Button, Dot } from "./ui";
import { color, font, radius, fs } from "../theme";

// ── SessionQueue — the "ledger bar" for a session's QUEUED inbound messages ─────────────────────────
//
// @decision sha:8e890be3 — the ledger bar's CONSTANT footprint (never growing with backlog depth) is a
// deliberately chosen direction (owner-approved 2026-07-06), not an incidental default — don't let it
// grow/shrink with queue depth.
//
// When ≥1 message is held (session busy / human mid-compose) the queue renders as ONE constant-height
// "ledger bar" directly under the terminal: an amber tick, "QUEUED (n)", a one-line peek of the next-up
// message, and a chevron. The bar's footprint NEVER changes with backlog depth — a card with 1 queued and
// a card with 50 queued look identical at rest — and (in TerminalCard's HUG height model) the bar GROWS
// THE CARD rather than shrinking the terminal: TerminalCard excludes this element from the terminal's
// height budget, so the terminal region holds a fixed height in every queue state. Clicking the bar
// expands a BOUNDED, internally-scrollable drawer listing every queued message with its full affordances;
// collapse returns to the one-liner. Renders nothing when empty, so it stays completely out of the way.
//
// Three row species share the one FIFO and render together in the drawer:
//   • 'human' entries (composer turns) are fully adjustable: reorder (↑/↓), edit in place (✎), remove (✕);
//   • Loom nudges ('warning' kind — idle/context watchdog, restart/memory-recall injections like
//     [loom:worker-idle]) are Loom's OWN text: the human may reorder (↑/↓) and remove (✕) them, but not
//     rewrite them (editing a Loom nudge is meaningless);
//   • agent-authored entries ('system' source + 'agent' kind — worker reports / manager direction) render
//     READ-ONLY — the human never rewrites or reorders an agent's message out from under it (the daemon
//     mutators refuse it too).
// They still drain on their own (next turn boundary / reconcile tick). Every mutation is id-addressed: the
// FIFO head can drain between the 3s poll and a click, so an id op targets exactly one entry and is a
// harmless no-op once it has drained.
//
// Reorder moves a MUTABLE entry (human + Loom-nudge) only among the OTHER mutable entries (agent-authored
// entries hold their slot), so ↑/↓ sends the mutable ids' desired order and the daemon permutes them
// within those slots.

// Which entries the human may act on: their OWN composer turns PLUS Loom's OWN 'warning' nudges. An
// agent-authored entry (system source + 'agent' kind) stays read-only. Mirrors the daemon's isHumanMutable.
const isMutable = (m: QueuedMessage) => m.source === "human" || m.kind === "warning";
// Edit (rewrite in place) is reserved for the human's own composed turns — a Loom nudge is deletable /
// reorderable but not editable.
const isEditable = (m: QueuedMessage) => m.source === "human";

// Bounded drawer height (px) — the approved mockup's cap. Beyond it, the drawer scrolls internally so the
// footprint stays bounded no matter how deep the backlog is.
const DRAWER_MAX_H = 118;

export function SessionQueue({
  sessionId, pending: bulkPending, onMutated, hideRecycle,
}: {
  sessionId: string;
  /** The page already owns the recycle control (SessionNode's context-exhausted notice, card 5b26d672), so the
   *  readout keeps its wording but renders no second button. */
  hideRecycle?: boolean;
  /** Pre-fetched pending list from a shared parent-level bulk query (Overview/Terminals batching — see
   * useSessionQueuesBulk). When supplied, this card skips its own per-session 3s poll entirely. */
  pending?: QueuedMessage[];
  /** Called after a mutation (delete/edit/reorder) settles, in place of invalidating this card's own
   * per-session query — only meaningful (and required) alongside `pending`, whose owning bulk query
   * this card doesn't otherwise know how to invalidate. */
  onMutated?: () => void;
}) {
  const qc = useQueryClient();
  const bulkMode = bulkPending !== undefined;
  const q = useQuery({
    queryKey: ["queue", sessionId],
    queryFn: ({ signal }) => api.sessionQueue(sessionId, signal),
    refetchInterval: 3000,
    enabled: !bulkMode,
  });
  // Drawer + editing row are SEEDED FROM, and written back to, the per-session store (lib/queueDrafts.ts)
  // rather than being plain component state. The editor's in-progress text lives there too, and all three
  // are needed: a restored draft that nothing re-opens is a draft the user can never reach again. The
  // Atlas session node is what made this reachable — its Diff tab is a ROUTE, so a Terminal→Diff hop
  // unmounts the whole strip (card 525c8ad9 review round 2).
  const [expanded, setExpandedState] = useState(() => isQueueExpanded(sessionId));
  const [editingId, setEditingIdState] = useState<string | null>(() => getQueueEditing(sessionId));
  const setExpanded = (open: boolean) => { setQueueExpanded(sessionId, open); setExpandedState(open); };
  const setEditingId = (id: string | null) => { setQueueEditing(sessionId, id); setEditingIdState(id); };
  const pending = bulkMode ? bulkPending! : (q.data?.pending ?? []);
  // Card c0990900: why the queue isn't draining, from the per-session poll only. The bulk grids (Overview,
  // Terminals) get no readout: their batched read carries no drainBlock, and the session row's copy can lag
  // an in-memory-only change such as a raw-terminal draft, so a stale reason there would mislead.
  // Card 3a21b728: what a human can do about a full context depends on the session's role, which this strip
  // only needs (and so only fetches, off the shared allSessions key) while the block IS context-exhausted.
  const exhausted = !bulkMode && q.data?.drainBlock?.reason === "context-exhausted";
  const roleQ = useQuery({ queryKey: ["allSessions"], queryFn: ({ signal }) => api.allSessions(signal), enabled: exhausted });
  const role = exhausted && roleQ.data ? (roleQ.data.find((s) => s.id === sessionId)?.role ?? null) : undefined;
  const readout = bulkMode ? null : drainBlockReadout(q.data?.drainBlock, role);

  // Reading the queue is the ONLY moment this component learns that an entry is gone — drained at a
  // turn boundary, re-minted under a fresh id, or deleted from another surface — and none of those
  // paths goes through the editor. So each read prunes the session's stored drafts down to the ids
  // actually present; without it the store only ever grows, for the lifetime of the tab.
  //
  // Keyed on the id LIST, not the array identity: the 3s poll hands back a fresh array every time, so
  // depending on `pending` itself would re-run this effect on every tick for no change. It must also
  // sit above the `pending.length === 0` early return further down — a hook after a conditional return
  // is a hook that stops running exactly when the list empties, which is when there is most to prune
  // (and React would reject the reordering anyway).
  const presentIds = pending.map((m) => m.id);
  const presentKey = presentIds.join("\u0000");
  useEffect(() => {
    if (pruneQueueDrafts(sessionId, presentKey ? presentKey.split("\u0000") : [])) setEditingIdState(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- presentKey IS the list, by value
  }, [sessionId, presentKey]);

  const invalidate = () => (bulkMode ? onMutated?.() : qc.invalidateQueries({ queryKey: ["queue", sessionId] }));
  const del = useMutation({
    mutationFn: (id: string) => api.deleteQueued(sessionId, id),
    // A removed entry can never be edited again, so its draft is dead weight — drop it rather than
    // leaving it to be re-seeded onto whatever entry id the daemon mints next.
    onSettled: (_r, _e, id) => { clearQueueDraft(sessionId, id); invalidate(); },
  });
  const reorder = useMutation({ mutationFn: (ids: string[]) => api.reorderQueued(sessionId, ids), onSettled: invalidate });
  const edit = useMutation({
    mutationFn: ({ id, text }: { id: string; text: string }) => api.editQueued(sessionId, id, text),
    onSuccess: (_r, v) => { clearQueueDraft(sessionId, v.id); setEditingId(null); invalidate(); },
  });
  const mutating = del.isPending || reorder.isPending || edit.isPending;

  if (pending.length === 0) return null;

  // Reorder operates on the MUTABLE entries only (human turns + Loom nudges) — agent-authored entries keep
  // their slot (the daemon pins them). Move the entry `id` by `dir` (±1) within that ordering and send it.
  const movableIds = pending.filter(isMutable).map((m) => m.id);
  const move = (id: string, dir: -1 | 1) => {
    const k = movableIds.indexOf(id);
    const j = k + dir;
    if (k < 0 || j < 0 || j >= movableIds.length) return;
    const order = [...movableIds];
    [order[k], order[j]] = [order[j]!, order[k]!];
    reorder.mutate(order);
  };

  const peek = pending[0]!.text.replace(/\s+/g, " ").trim();

  return (
    <div style={{ marginTop: 6 }}>
      {/* The constant-height ledger bar. Its height is invariant to backlog depth (always one peek line);
          click anywhere on it to expand / collapse the drawer. */}
      <div
        data-testid="queue-ledger-bar"
        onClick={() => setExpanded(!expanded)}
        title={expanded ? "Collapse the queue" : "Expand to reorder / edit / remove queued messages"}
        style={{
          display: "flex", alignItems: "center", gap: 8, cursor: "pointer", userSelect: "none",
          background: color.inset, border: `1px solid ${expanded ? color.lineStrong : color.line}`,
          borderRadius: radius.base, padding: "5px 8px",
        }}
      >
        <Dot tone="work" />
        <span style={{ fontFamily: font.ui, fontSize: fs.xs, color: color.text3, flexShrink: 0 }}>
          Queued <span style={{ color: color.workText }}>({pending.length})</span>
        </span>
        {expanded ? (
          <span style={{ flex: 1, minWidth: 0, fontFamily: font.ui, fontSize: fs.xs, color: color.text3 }}>
            Manage · reorder · edit
          </span>
        ) : (
          <>
            <span style={{ fontFamily: font.ui, fontSize: fs.xs, color: color.text3, flexShrink: 0 }}>Next</span>
            <span title={pending[0]!.text} style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: fs.sm, color: color.text2 }}>
              {peek}
            </span>
          </>
        )}
        <span aria-hidden style={{ marginLeft: "auto", flexShrink: 0, color: color.text3, fontSize: fs.mono, fontFamily: font.mono }}>
          {expanded ? "▾" : "▸"}
        </span>
      </div>

      {readout && (
        <div data-testid="queue-drain-block" data-reason={q.data?.drainBlock?.reason} role="status"
          style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", padding: "4px 8px 0" }}>
          <span style={{ flex: "1 1 260px", minWidth: 0, fontFamily: font.ui, fontSize: fs.xs, color: color.text3, lineHeight: 1.45 }}>
            <span data-testid="queue-drain-block-label" style={{ color: readout.needs === "you" ? color.attnFg : color.text2, fontWeight: 600 }}>
              Not sending: {readout.label}.
            </span>{" "}
            {readout.detail}
          </span>
          {readout.action === "clear-rate-limit" && <ClearRateLimitButton sessionId={sessionId} size="sm" />}
          {readout.action === "recycle-exhausted" && !hideRecycle && <RecycleExhaustedButton sessionId={sessionId} />}
          {readout.action === "discard-draft" && <DiscardDraftButton sessionId={sessionId} />}
        </div>
      )}

      {/* Bounded, internally-scrollable drawer — the full queue with its per-entry controls. It grows the
          card (in HUG mode) rather than the terminal, then scrolls once it hits DRAWER_MAX_H. */}
      {expanded && (
        <div
          data-testid="queue-drawer"
          style={{
            marginTop: 4, background: color.inset, border: `1px solid ${color.line}`, borderRadius: radius.base,
            padding: 4, maxHeight: DRAWER_MAX_H, overflowY: "auto", display: "flex", flexDirection: "column", gap: 3,
          }}
        >
          {pending.map((m) => {
            const mIdx = isMutable(m) ? movableIds.indexOf(m.id) : -1;
            return (
              <QueueRow
                key={m.id}
                sessionId={sessionId}
                m={m}
                canUp={mIdx > 0}
                canDown={mIdx >= 0 && mIdx < movableIds.length - 1}
                editing={editingId === m.id}
                busy={mutating}
                onEditStart={() => setEditingId(m.id)}
                // Cancel is a DECISION to discard, so it clears the draft — unlike an unmount, which is
                // not one and is exactly what the store exists to survive.
                onEditCancel={() => { clearQueueDraft(sessionId, m.id); setEditingId(null); }}
                onEditSave={(text) => edit.mutate({ id: m.id, text })}
                onDelete={() => del.mutate(m.id)}
                onUp={() => move(m.id, -1)}
                onDown={() => move(m.id, 1)}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

function QueueRow({
  sessionId, m, canUp, canDown, editing, busy, onEditStart, onEditCancel, onEditSave, onDelete, onUp, onDown,
}: {
  sessionId: string;
  m: QueuedMessage;
  canUp: boolean;
  canDown: boolean;
  editing: boolean;
  busy: boolean;
  onEditStart: () => void;
  onEditCancel: () => void;
  onEditSave: (text: string) => void;
  onDelete: () => void;
  onUp: () => void;
  onDown: () => void;
}) {
  const rowStyle = { display: "flex", gap: 6, alignItems: editing ? "flex-start" : "center", padding: "2px 4px", borderRadius: radius.sm } as const;
  const preview = m.text.replace(/\s+/g, " ").trim();

  // Agent-authored entries (worker reports / manager direction) are READ-ONLY: a calm cyan-dot row, no
  // controls, no edit. The human never rewrites or reorders another agent's message out from under it.
  if (!isMutable(m)) {
    return (
      <div style={rowStyle} title={`${m.text}\n\n(worker / agent message — read-only)`}>
        <Dot tone="muted" />
        <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: fs.sm, color: color.text2 }}>
          {preview}
        </span>
        <span style={{ fontFamily: font.ui, fontSize: fs.xs, color: color.text3 }}>worker</span>
      </div>
    );
  }

  const editable = isEditable(m);

  if (editing && editable) {
    // Seeds from the STORE when this entry has an unfinished draft, else from the entry's current
    // text — so re-opening an editor you were part-way through resumes it rather than discarding it.
    return <div style={rowStyle}><QueueEditor sessionId={sessionId} entryId={m.id} initial={m.text} busy={busy} onSave={onEditSave} onCancel={onEditCancel} /></div>;
  }

  // Mutable rows: the human's own composer turns (amber dot, editable) and Loom's own operational nudges
  // ('warning' kind — a muted dot + a "loom" tag, removable/reorderable but not editable).
  return (
    <div style={rowStyle}>
      <div style={{ display: "inline-flex", gap: 2 }}>
        <IconBtn title="Move up" disabled={!canUp || busy} onClick={onUp}>↑</IconBtn>
        <IconBtn title="Move down" disabled={!canDown || busy} onClick={onDown}>↓</IconBtn>
      </div>
      <Dot tone="muted" />
      <span
        onClick={editable ? onEditStart : undefined}
        title={editable ? m.text : `${m.text}\n\n(Loom nudge — remove or reorder, not editable)`}
        style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: fs.sm, color: color.text2, cursor: editable ? "text" : "default" }}
      >
        {preview}
      </span>
      {editable
        ? <IconBtn title="Edit this queued message" disabled={busy} onClick={onEditStart}>✎</IconBtn>
        : <span style={{ fontFamily: font.ui, fontSize: fs.xs, color: color.text3 }}>loom</span>}
      <IconBtn title="Remove from queue" variant="danger" disabled={busy} onClick={onDelete}>✕</IconBtn>
    </div>
  );
}

function QueueEditor({ sessionId, entryId, initial, busy, onSave, onCancel }: {
  sessionId: string;
  entryId: string;
  initial: string;
  busy: boolean;
  onSave: (text: string) => void;
  onCancel: () => void;
}) {
  // Seeded from the per-session store, falling back to the entry's CURRENT text. The initializer is
  // lazy, so it runs on mount only — which is what makes this survive an unmount instead of racing one.
  const [draft, setDraftState] = useState(() => getQueueDraft(sessionId, entryId) ?? initial);
  const setDraft = (text: string) => { setQueueDraft(sessionId, entryId, text); setDraftState(text); };
  const submit = () => { if (draft.trim()) onSave(draft); };
  return (
    <div style={{ flex: 1, minWidth: 0, display: "flex", gap: 4, alignItems: "stretch" }}>
      <textarea
        value={draft}
        autoFocus
        rows={2}
        data-testid="queue-editor-input"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
          else if (e.key === "Escape") { e.preventDefault(); onCancel(); }
        }}
        style={{ flex: 1, minWidth: 0, resize: "vertical", boxSizing: "border-box", background: color.inset, color: color.text, border: `1px solid ${color.lineStrong}`, borderRadius: radius.sm, padding: "4px 6px", fontFamily: font.ui, fontSize: fs.sm }}
      />
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <Button variant="primary" disabled={!draft.trim() || busy} onClick={submit} style={{ padding: "2px 8px", fontSize: fs.sm }}>Save</Button>
        <Button disabled={busy} onClick={onCancel} style={{ padding: "2px 8px", fontSize: fs.sm }}>Cancel</Button>
      </div>
    </div>
  );
}

// Compact ghost icon-button for the per-row controls (↑ ↓ ✎ ✕) — tight padding so a row stays one line tall.
function IconBtn({ title, disabled, variant, onClick, children }: { title: string; disabled?: boolean; variant?: "ghost" | "danger"; onClick: () => void; children: React.ReactNode }) {
  return (
    <Button
      variant={variant ?? "ghost"}
      title={title}
      disabled={disabled}
      onClick={onClick}
      style={{ padding: "0 6px", fontSize: fs.sm, lineHeight: "20px", minWidth: 0 }}
    >
      {children}
    </Button>
  );
}
