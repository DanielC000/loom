import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { errorText } from "../lib/loopbackCredential";
import { exhaustedNextStep } from "../lib/drainBlock";
import { Button } from "./ui";
import { color, font, fs } from "../theme";

// Card 3a21b728: a human recycles a CONTEXT-EXHAUSTED manager / Platform Lead onto a fresh successor
// (POST /api/sessions/:id/recycle, human-only loopback REST, no MCP tool). Mounted by the session page's
// queue strip only when the readout offers the "recycle-exhausted" action, so it never shows for a
// non-exhausted session, a worker, a companion or a plain session. Confirm-gated: the old session is retired.
// The human writes no summary, so the successor re-orients from its resume doc and the board.
// Card 5b26d672: the session page's standing notice for a context-exhausted session, keyed on the session ROW's
// `contextExhaustedAt` rather than on the queue (the daemon only reports the `context-exhausted` drain block while
// messages are held, so an exhausted manager with an empty queue showed no control). It is the page's ONE owner of
// the recycle button: the queue strip beside it is told (`hideRecycle`) not to render a second one. Role rules
// come from drainBlock.ts's `exhaustedNextStep`, the same function the strip's wording uses.
export function ContextExhaustedNotice({ sessionId, role }: { sessionId: string; role: string | null }) {
  const step = exhaustedNextStep(role);
  return (
    <div data-testid="context-exhausted-notice" role="status"
      style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontFamily: font.ui, fontSize: fs.xs, color: color.text3, lineHeight: 1.45 }}>
      <span>
        <span style={{ color: color.attnFg, fontWeight: 600 }}>Context full.</span> {step.text}
      </span>
      {step.action === "recycle-exhausted" && <RecycleExhaustedButton sessionId={sessionId} />}
    </div>
  );
}

export function RecycleExhaustedButton({ sessionId }: { sessionId: string }) {
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const recycle = useMutation({
    meta: { inlineError: true },
    mutationFn: () => api.recycleExhaustedSession(sessionId),
    onSuccess: () => {
      setConfirming(false);
      qc.invalidateQueries({ queryKey: ["allSessions"] });
      qc.invalidateQueries({ queryKey: ["queue", sessionId] });
    },
  });
  const note: React.CSSProperties = { fontFamily: font.ui, fontSize: fs.xs, color: color.text3, lineHeight: 1.45 };
  const result = recycle.data;
  if (result?.halted) {
    return (
      <span data-testid="recycle-exhausted-halted" role="alert" style={{ ...note, color: color.attnFg }}>
        Recycled, but the handoff is incomplete, so this session stays live: {result.failedSteps.join(", ") || "unknown step"} did not transfer.
        A fresh session was started and both sessions were told who owns what now.
      </span>
    );
  }
  if (result) {
    return <span data-testid="recycle-exhausted-done" role="status" style={note}>Recycled onto a fresh session.</span>;
  }
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
      {confirming ? (
        <>
          <span style={note}>Retire this session and start a fresh one? It writes no handoff, so the new session re-reads its resume doc and the board.</span>
          <Button variant="danger" disabled={recycle.isPending} onClick={() => recycle.mutate()} data-testid="recycle-exhausted-go"
            style={{ padding: "1px 8px" }}>
            {recycle.isPending ? "Recycling…" : "Confirm recycle"}
          </Button>
          <Button variant="ghost" disabled={recycle.isPending} onClick={() => setConfirming(false)} style={{ padding: "1px 8px" }}>Cancel</Button>
        </>
      ) : (
        <Button variant="default" onClick={() => setConfirming(true)} data-testid="recycle-exhausted-start" style={{ padding: "1px 8px" }}
          title="Recycle this context-exhausted session onto a fresh one">
          Recycle onto a fresh session
        </Button>
      )}
      {recycle.error && <span data-testid="recycle-exhausted-error" style={{ ...note, color: color.attnFg }}>{errorText(recycle.error)}</span>}
    </span>
  );
}
