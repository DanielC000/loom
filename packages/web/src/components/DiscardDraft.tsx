import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, ApiError, type HumanDraftPeek } from "../lib/api";
import { errorText } from "../lib/loopbackCredential";
import { Button } from "./ui";
import { color, font, fs, radius } from "../theme";

// Card a33bdfc0: discard a session's stranded raw-terminal draft from the queue strip's "Unsent text" readout.
// Owner rule: a person's unfinished input is never destroyed without an explicit click, so this is
// confirm-gated AND the confirm shows the exact text that will go. The daemon only shows a draft it can read
// exactly (no paste, emoji, or arrow / history / completion edits); otherwise the dialog says so and offers no discard. The
// discard sends back the hash of the text shown, so a draft that changed since is refused, never cleared.

export function DiscardDraftButton({ sessionId }: { sessionId: string }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); trigger.current?.focus(); };
  return (
    <>
      <Button ref={trigger} variant="default" onClick={() => setOpen(true)} data-testid="discard-draft-start"
        title="Review the unsent text in this terminal and discard it" style={{ padding: "1px 8px" }}>
        Discard draft…
      </Button>
      {open && <DiscardDraftConfirm sessionId={sessionId} onClose={close} />}
    </>
  );
}

const reasonOf = (e: unknown): string | null =>
  e instanceof ApiError && typeof e.body?.reason === "string" ? e.body.reason : null;

function failureText(e: unknown): string {
  if (e instanceof ApiError && e.status === 403) return "Only available on the machine running Loom.";
  return errorText(e);
}

function DiscardDraftConfirm({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [changed, setChanged] = useState(false);
  const peek = useMutation({ meta: { inlineError: true }, mutationFn: () => api.peekHumanDraft(sessionId) });
  const discard = useMutation({
    meta: { inlineError: true },
    mutationFn: (hash: string) => api.discardHumanDraft(sessionId, hash),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["queue", sessionId] }); onClose(); },
    onError: (e) => {
      // The draft moved under the dialog: show what is there now and ask for a fresh look.
      const reason = reasonOf(e);
      if (reason === "draft-changed" || reason === "draft-inexact" || reason === "no-draft") {
        setChanged(reason === "draft-changed");
        discard.reset();
        peek.mutate();
      }
    },
  });
  // Read the draft once, when the dialog opens.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only read; a re-read is an explicit action
  useEffect(() => { peek.mutate(); }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const draft = peek.data;
  const busy = peek.isPending || discard.isPending;
  const state: "loading" | "error" | "none" | "inexact" | "exact" =
    peek.isError ? "error" : !draft ? "loading" : !draft.present ? "none" : draft.exact ? "exact" : "inexact";

  return (
    <div onClick={onClose} role="dialog" aria-modal aria-labelledby="discard-draft-title" data-testid="discard-draft-confirm"
      data-state={state}
      style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", zIndex: 60, display: "flex",
        alignItems: "flex-start", justifyContent: "center", padding: "12vh 16px", overflowY: "auto" }}>
      <div onClick={(e) => e.stopPropagation()}
        style={{ width: "min(560px, 92vw)", background: color.surface, border: `1px solid ${color.attn}`,
          borderRadius: radius.base, padding: 16, display: "flex", flexDirection: "column", gap: 12, boxSizing: "border-box" }}>
        <span id="discard-draft-title" style={{ fontFamily: font.ui, fontSize: fs.body, fontWeight: 600, color: color.text }}>
          {state !== "inexact" ? "Discard the unsent text in this terminal?"
            : draft?.inexactReason === "typed-during-clear" || draft?.inexactReason === "prompt-during-clear"
              ? "Loom stopped clearing this draft" : "Loom can't clear this draft"}
        </span>
        <DialogBody state={state} draft={draft} changed={changed} error={peek.error} />
        {discard.isError && (
          <span data-testid="discard-draft-error" role="alert" style={{ fontSize: fs.sm, lineHeight: 1.6, color: color.attnFg }}>
            {failureText(discard.error)}
          </span>
        )}
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          {state === "exact" ? (
            <>
              <Button autoFocus onClick={onClose} data-testid="discard-draft-keep">Keep it</Button>
              <Button variant="danger" disabled={busy} data-testid="discard-draft-go"
                onClick={() => draft?.hash && discard.mutate(draft.hash)}>
                {discard.isPending ? "Discarding…" : "Discard draft"}
              </Button>
            </>
          ) : (
            <Button autoFocus onClick={onClose} data-testid="discard-draft-close">Close</Button>
          )}
        </div>
      </div>
    </div>
  );
}

// Why Loom won't clear a draft it can't read exactly. A part-way discard has its own words: the human has to finish it.
function inexactText(reason: HumanDraftPeek["inexactReason"] | undefined): string {
  if (reason === "typed-during-clear") return "You typed while Loom was clearing this draft. Clear the rest in the terminal.";
  if (reason === "prompt-during-clear") return "A prompt appeared while Loom was clearing this draft. Answer it, then clear the rest in the terminal.";
  return "It contains pasted text or an emoji, or was edited with arrow, history or completion keys, so Loom can't be sure what it says. Clear it in the terminal instead.";
}

function DialogBody({ state, draft, changed, error }: {
  state: "loading" | "error" | "none" | "inexact" | "exact"; draft: HumanDraftPeek | undefined; changed: boolean; error: unknown;
}) {
  const prose: React.CSSProperties = { fontSize: fs.sm, lineHeight: 1.6, color: color.text2 };
  if (state === "loading") return <span style={{ ...prose, color: color.text3 }}>Reading the draft…</span>;
  if (state === "error") return <span role="alert" style={{ ...prose, color: color.attnFg }}>{failureText(error)}</span>;
  if (state === "none") {
    return <span data-testid="discard-draft-none" style={prose}>There's no unsent text in this terminal any more.</span>;
  }
  if (state === "inexact") {
    return (
      <span data-testid="discard-draft-inexact" data-reason={draft?.inexactReason ?? "untracked-input"} style={prose}>
        {inexactText(draft?.inexactReason)}
      </span>
    );
  }
  const d = draft!;
  // Code points, not UTF-16 units. An exact draft has no surrogate or combining mark (the daemon refuses those),
  // so this is also the number of characters the person sees.
  const chars = Array.from(d.text).length;
  const meta = [`${chars} character${chars === 1 ? "" : "s"}`];
  if (d.images > 0) meta.push(`${d.images} pasted image${d.images === 1 ? "" : "s"}, not shown`);
  return (
    <>
      {changed && (
        <span data-testid="discard-draft-changed" role="alert" style={{ ...prose, color: color.attnText, fontWeight: 600 }}>
          The draft changed. Review it again.
        </span>
      )}
      <span style={prose}>It is deleted from the session's input. It isn't sent, and it can't be recovered.</span>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={{ fontFamily: font.ui, fontSize: fs.xs, color: color.text3 }}>{meta.join(" · ")}</span>
        <pre data-testid="discard-draft-text" tabIndex={0} aria-label="The unsent text"
          style={{ margin: 0, maxHeight: 240, overflow: "auto", padding: "8px 10px", background: color.inset,
            border: `1px solid ${color.line}`, borderRadius: radius.base, fontFamily: font.mono, fontSize: fs.mono,
            color: color.text, lineHeight: 1.5, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
          {d.text}
        </pre>
      </div>
    </>
  );
}
