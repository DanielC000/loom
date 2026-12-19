import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { composerBoxEstablished, NO_COMPOSER_TEXT } from "@loom/shared";
import { api, ApiError, type HumanDraftPeek } from "../lib/api";
import { errorText } from "../lib/loopbackCredential";
import { Button } from "./ui";
import { color, font, fs, radius } from "../theme";

// Card a33bdfc0: discard a session's stranded raw-terminal draft from the queue strip's "Unsent text" readout.
// Owner rule: a person's unfinished input is never destroyed without an explicit click, so this is
// confirm-gated AND the confirm shows the text that will go. Two kinds of draft reach it:
//  - an EXACT draft (typed plain text the daemon tracked keystroke by keystroke): shown verbatim, deleted with
//    backspaces, gone when the request returns.
//  - a draft Loom cannot replay (a paste, an arrow / history / completion edit, an uncertain Enter or Esc; card
//    8eb004fb): shown as the TERMINAL SCREEN shows it, or marked unreadable. Clearing is PENDING until a later screen
//    check, so the dialog stays open, waits for it, and then reports whether the hold was released or is still held.
// Either way the discard sends back a hash of what was shown, so a draft that changed since is refused, never cleared.
// When claude's input box is not on screen (a dialog is up) there is no discard at all.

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

/** How often, and for how long, the dialog re-reads the draft while a screen-verified clear is pending. */
const VERIFY_POLL_MS = 400;
const VERIFY_POLL_MAX_MS = 10_000;

/** A screen whose claude input box is NOT established: Loom will not type into it. The daemon's discard uses the same
 *  allowlist predicate (`composerBoxEstablished`, @loom/shared), so the button is offered exactly when a discard can run. */
const noComposer = (screen: HumanDraftPeek["screen"]): boolean => !!screen && !composerBoxEstablished(screen);

function DiscardDraftConfirm({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [changed, setChanged] = useState(false);
  // "verifying" = Ctrl-U sent, the screen check not finished; `verified` = the draft as re-read after it.
  const [verifying, setVerifying] = useState(false);
  const [outcome, setOutcome] = useState<{ draft: HumanDraftPeek | null } | null>(null);
  const peek = useMutation({ meta: { inlineError: true }, mutationFn: () => api.peekHumanDraft(sessionId) });
  const discard = useMutation({
    meta: { inlineError: true },
    mutationFn: (hash: string) => api.discardHumanDraft(sessionId, hash),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["queue", sessionId] });
      if (res.pending) setVerifying(true); else onClose();
    },
    onError: (e) => {
      // The draft moved under the dialog: show what is there now and ask for a fresh look.
      const reason = reasonOf(e);
      if (reason === "draft-changed" || reason === "no-draft" || reason === "no-composer") {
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
  // While the clear is pending, re-read the draft until the daemon says it is no longer clearing (or give up and
  // show whatever is there): that read is the outcome, released or still held.
  useEffect(() => {
    if (!verifying) return;
    const t0 = Date.now();
    let live = true;
    const tick = async () => {
      let res: HumanDraftPeek | null = null;
      try { res = await api.peekHumanDraft(sessionId); } catch { /* retry until the cap */ }
      if (!live) return;
      if ((res && !res.clearing) || Date.now() - t0 > VERIFY_POLL_MAX_MS) {
        setOutcome({ draft: res }); setVerifying(false);
        qc.invalidateQueries({ queryKey: ["queue", sessionId] });
        return;
      }
      timer = setTimeout(tick, VERIFY_POLL_MS);
    };
    let timer = setTimeout(tick, VERIFY_POLL_MS);
    return () => { live = false; clearTimeout(timer); };
  }, [verifying, sessionId, qc]);

  const draft = peek.data;
  const busy = peek.isPending || discard.isPending;
  const state: DraftState =
    verifying ? "verifying" : outcome ? "outcome"
      : peek.isError || (draft?.present && !draft.exact && !draft.screen) ? "error"
        : !draft ? "loading" : !draft.present ? "none" : draft.exact ? "exact" : noComposer(draft.screen) ? "blocked" : "screen";
  const goHash = state === "exact" ? draft?.hash : state === "screen" ? draft?.screen?.hash : null;
  const goLabel = state === "screen" ? screenGoLabel(draft?.screen) : "Discard draft";

  return (
    <div onClick={onClose} role="dialog" aria-modal aria-labelledby="discard-draft-title" data-testid="discard-draft-confirm"
      data-state={state}
      style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", zIndex: 60, display: "flex",
        alignItems: "flex-start", justifyContent: "center", padding: "12vh 16px", overflowY: "auto" }}>
      <div onClick={(e) => e.stopPropagation()}
        style={{ width: "min(560px, 92vw)", background: color.surface, border: `1px solid ${color.attn}`,
          borderRadius: radius.base, padding: 16, display: "flex", flexDirection: "column", gap: 12, boxSizing: "border-box" }}>
        <span id="discard-draft-title" style={{ fontFamily: font.ui, fontSize: fs.body, fontWeight: 600, color: color.text }}>
          {state === "screen" ? "Clear the unsent text in this terminal?"
            : state === "verifying" ? "Clearing the unsent text…"
            : state === "outcome" ? (outcomeReleased(outcome?.draft) ? "The terminal is clear" : "Still held")
            : state === "blocked" ? "Loom can't clear this draft"
            : "Discard the unsent text in this terminal?"}
        </span>
        <DialogBody state={state} draft={state === "outcome" ? outcome?.draft ?? undefined : draft} changed={changed} error={peek.error} />
        {discard.isError && (
          <span data-testid="discard-draft-error" role="alert" style={{ fontSize: fs.sm, lineHeight: 1.6, color: color.attnFg }}>
            {failureText(discard.error)}
          </span>
        )}
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          {state === "exact" || state === "screen" ? (
            <>
              <Button autoFocus onClick={onClose} data-testid="discard-draft-keep">Keep it</Button>
              <Button variant="danger" disabled={busy} data-testid="discard-draft-go"
                onClick={() => goHash && discard.mutate(goHash)}>
                {discard.isPending ? "Discarding…" : goLabel}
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

// What a discard that did not finish says: the human has to finish it in the terminal. The default covers an
// untracked draft that is simply being offered for confirmation (no earlier attempt).
function inexactText(reason: HumanDraftPeek["inexactReason"] | undefined): string {
  if (reason === "typed-during-clear") return "You typed while Loom was clearing this draft. Clear the rest in the terminal.";
  if (reason === "prompt-during-clear") return "A prompt appeared while Loom was clearing this draft. Answer it, then clear the rest in the terminal.";
  if (reason === "unverified-after-clear") return "Still held: Loom sent Ctrl-U but the terminal doesn't look empty, so it kept the hold. Clear it in the terminal (Ctrl-U).";
  return "It contains pasted text or an emoji, or was edited with arrow, history or completion keys, so Loom can't be sure what it says.";
}

type DraftState = "loading" | "error" | "none" | "exact" | "screen" | "blocked" | "verifying" | "outcome";

/** After a pending clear: released = the re-read finds no held draft. Anything else (still present, or unreadable) is held. */
const outcomeReleased = (d: HumanDraftPeek | null | undefined): boolean => !!d && !d.present;

// Card 8eb004fb: what the primary button of a screen-read discard says, by what the screen showed.
function screenGoLabel(screen: HumanDraftPeek["screen"]): string {
  if (!screen?.readable) return "Clear with Ctrl-U";
  return screen.empty ? "Release the hold" : "Discard draft";
}

function DialogBody({ state, draft, changed, error }: {
  state: DraftState; draft: HumanDraftPeek | undefined; changed: boolean; error: unknown;
}) {
  const prose: React.CSSProperties = { fontSize: fs.sm, lineHeight: 1.6, color: color.text2 };
  if (state === "loading") return <span style={{ ...prose, color: color.text3 }}>Reading the draft…</span>;
  if (state === "error") return <span role="alert" style={{ ...prose, color: color.attnFg }}>{error ? failureText(error) : "Loom couldn't read this draft. Try again."}</span>;
  if (state === "none") {
    return <span data-testid="discard-draft-none" style={prose}>There's no unsent text in this terminal any more.</span>;
  }
  if (state === "verifying") {
    return <span data-testid="discard-draft-verifying" style={{ ...prose, color: color.text3 }}>Ctrl-U sent. Checking the terminal screen before releasing queued messages…</span>;
  }
  if (state === "outcome") {
    if (outcomeReleased(draft)) {
      return <span data-testid="discard-draft-outcome" data-outcome="released" style={prose}>The terminal's composer is empty. Loom released the hold and queued messages are being delivered.</span>;
    }
    return (
      <span data-testid="discard-draft-outcome" data-outcome="held" data-reason={draft?.inexactReason ?? (draft?.exact ? "exact" : "unknown")} style={{ ...prose, color: color.attnText }}>
        {draft?.exact ? "Still held: the terminal still holds unsent text. Clear it in the terminal (Ctrl-U)."
          : draft ? inexactText(draft.inexactReason) : "Loom couldn't confirm the result. If messages stay held, clear the terminal's input yourself (Ctrl-U)."}
      </span>
    );
  }
  if (state === "blocked") {
    return (
      <span data-testid="discard-draft-nocomposer" data-rolled={draft?.screen?.rolled ? "true" : "false"} style={prose}>
        {draft?.screen?.rolled ? NO_COMPOSER_TEXT.unverified : NO_COMPOSER_TEXT.dialog}
      </span>
    );
  }
  if (state === "screen") return <ScreenBody draft={draft!} changed={changed} prose={prose} />;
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

// Card 8eb004fb: the confirm for a draft Loom cannot replay keystroke by keystroke (an uncertain Enter, a Tab or arrow
// on a suggestion, a double Esc, a paste). What is shown is read off the TERMINAL SCREEN, never off Loom's own
// keystroke count. Clearing sends Ctrl-U (one press per composer line) and releases the hold only if the screen then
// reads as an empty composer; otherwise the hold stays and says so.
function ScreenBody({ draft, changed, prose }: { draft: HumanDraftPeek; changed: boolean; prose: React.CSSProperties }) {
  const screen = draft.screen!;
  const stopped = draft.inexactReason === "typed-during-clear" || draft.inexactReason === "prompt-during-clear" || draft.inexactReason === "unverified-after-clear";
  return (
    <>
      {changed && (
        <span data-testid="discard-draft-changed" role="alert" style={{ ...prose, color: color.attnText, fontWeight: 600 }}>
          The terminal changed. Review it again.
        </span>
      )}
      {stopped && (
        <span data-testid="discard-draft-stopped" data-reason={draft.inexactReason ?? ""} style={{ ...prose, color: color.attnText }}>
          {inexactText(draft.inexactReason)}
        </span>
      )}
      {!screen.readable ? (
        <span data-testid="discard-draft-screen-unreadable" style={prose}>
          Composer text unreadable. Loom can't show you what is in it. Clearing moves the cursor to the end and presses Ctrl-U line by line, and nothing is sent. This confirm is tied to the draft length and hold Loom was tracking when you opened it, not to the screen: if you type in the terminal before you confirm, it refuses and asks you to look again.
        </span>
      ) : screen.empty ? (
        <span data-testid="discard-draft-screen-empty" style={prose}>
          The terminal's composer looks empty, but Loom still can't be sure and is holding queued messages. Releasing sends Ctrl-E and Ctrl-U (harmless on an empty line), checks the screen, then delivers.
        </span>
      ) : (
        <>
          <span style={prose}>Ctrl-U deletes this from the session's input. It isn't sent, and it can't be recovered.</span>
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ fontFamily: font.ui, fontSize: fs.xs, color: color.text3 }}>
              As the terminal shows it · {screen.rows} line{screen.rows === 1 ? "" : "s"}
            </span>
            <pre data-testid="discard-draft-screen-text" tabIndex={0} aria-label="The unsent text, as the terminal shows it"
              style={{ margin: 0, maxHeight: 240, overflow: "auto", padding: "8px 10px", background: color.inset,
                border: `1px solid ${color.line}`, borderRadius: radius.base, fontFamily: font.mono, fontSize: fs.mono,
                color: color.text, lineHeight: 1.5, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
              {screen.text}
            </pre>
          </div>
        </>
      )}
    </>
  );
}
