import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { SessionModalHold } from "@loom/shared";
import { api, ApiError } from "../lib/api";
import { errorText } from "../lib/loopbackCredential";
import { relativeTime } from "../lib/atlasHome";
import {
  RESUME_BUTTON_LABEL, RESUME_BUTTON_LABEL_COMPACT, RESUME_CONFIRM_MS, modalHoldSignatureLabel, resumeButtonState,
  resumeClickForces,
} from "../lib/modalHold";
import { Button, Dot } from "./ui";
import { color, font, fs, radius, wash } from "../theme";

// Card 20ff76de's human release of a session held on an unrecognized on-screen prompt
// (POST /api/sessions/:id/modal-hold/release, human-only REST, never an agent tool). ONE hook + ONE button,
// mounted by the fleet attention rows, the session page (card 91d182c6) and the terminal cards' header
// (card e47d421b, via TerminalCard's `offerResume`), so they cannot drift.

/** The release mutation plus the button state derived from it (lib/modalHold.ts owns the rules). */
export function useReleaseModalHold(sessionId: string) {
  const qc = useQueryClient();
  const [confirmUntil, setConfirmUntil] = useState(0);
  const release = useMutation({
    meta: { inlineError: true },
    mutationFn: (force: boolean) => api.releaseModalHold(sessionId, force),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["allSessions"] }),
    onError: (e) => { if (e instanceof ApiError && e.body?.stillOnScreen === true) setConfirmUntil(Date.now() + RESUME_CONFIRM_MS); },
  });
  // Disarm the confirm when its window lapses, so a stale second click re-checks the screen instead of forcing.
  useEffect(() => {
    if (confirmUntil === 0) return;
    const t = window.setTimeout(() => setConfirmUntil(0), Math.max(0, confirmUntil - Date.now()));
    return () => window.clearTimeout(t);
  }, [confirmUntil]);
  const softRefused = release.isError && release.error instanceof ApiError && release.error.body?.stillOnScreen === true;
  const state = resumeButtonState({
    pending: release.isPending,
    failed: release.isError,
    softRefused,
    errorMessage: release.isError ? errorText(release.error) : "",
    confirmArmed: Date.now() < confirmUntil,
  });
  return {
    state,
    label: RESUME_BUTTON_LABEL[state],
    errorMessage: release.isError ? errorText(release.error) : null,
    resume: () => release.mutate(resumeClickForces(state)),
  };
}

const RESUME_TITLE = "Only after you resolved the prompt in the session's terminal: resume this session's held deliveries";

/**
 * `compact` is the terminal card header's sizing (card e47d421b): the cluster's own `0 8px` padding, the
 * shorter confirm wording (the full sentence rides the title), and a danger dot, because on a tile this
 * button is the only sign the session is held. The hook, and so the stillOnScreen → force flow, is the same.
 */
export function ResumeDeliveriesButton({ sessionId, variant = "default", compact = false }: {
  sessionId: string; variant?: "default" | "primary"; compact?: boolean;
}) {
  const r = useReleaseModalHold(sessionId);
  const label = compact ? RESUME_BUTTON_LABEL_COMPACT[r.state] : r.label;
  const title = r.errorMessage ?? (compact && r.state === "confirm" ? `${RESUME_BUTTON_LABEL.confirm} ${RESUME_TITLE}` : RESUME_TITLE);
  return (
    <Button variant={r.state === "confirm" ? "danger" : variant} disabled={r.state === "pending"}
      data-testid="resume-deliveries" data-state={r.state} title={title}
      style={compact ? { padding: "0 8px", display: "inline-flex", alignItems: "center", gap: 6, whiteSpace: "nowrap" } : undefined}
      onClick={(ev) => { ev.stopPropagation(); r.resume(); }}>
      {compact && r.state !== "confirm" && <Dot tone="danger" />}
      {label}
    </Button>
  );
}

/** Re-renders every 30s so "held 4m" keeps counting while nothing else about the row changes. */
function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, []);
  return now;
}

/**
 * The session page's notice for a held session (card 91d182c6): why it's held, since when, what to do,
 * and the Resume control. Rendered above the terminal because that is where the human resolves the prompt.
 */
export function ModalHoldNotice({ sessionId, hold }: { sessionId: string; hold: SessionModalHold }) {
  const now = useMinuteClock();
  const since = new Date(hold.since);
  return (
    <section data-testid="modal-hold-notice" role="status" aria-label="Deliveries paused"
      style={{
        display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap",
        padding: "8px 12px", borderRadius: radius.sm,
        border: `1px solid ${color.dangerLine}`, borderLeft: `3px solid ${color.danger}`,
        background: wash(color.danger, 6),
      }}>
      <div style={{ display: "flex", flexDirection: "column", gap: 2, flex: "1 1 320px", minWidth: 0 }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: fs.sm, fontWeight: 600, color: color.dangerText }}>
          <Dot tone="danger" />Deliveries paused
        </span>
        <span style={{ fontSize: fs.sm, color: color.text2, lineHeight: 1.45 }}>
          A prompt is waiting on this session's screen, so Loom is holding every message to it.
          Answer the prompt in the terminal below, then resume.
        </span>
        <span style={{ fontSize: fs.sm, color: color.text3 }}>
          Detected{" "}
          <span data-testid="modal-hold-signature" style={{ fontFamily: font.mono, fontSize: fs.mono, color: color.text2 }}>
            {modalHoldSignatureLabel(hold)}
          </span>
          {" · held since "}
          <time data-testid="modal-hold-since" dateTime={hold.since} title={since.toLocaleString()}>
            {since.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
          </time>
          {` (${relativeTime(hold.since, now)})`}
        </span>
      </div>
      <ResumeDeliveriesButton sessionId={sessionId} variant="primary" />
    </section>
  );
}
